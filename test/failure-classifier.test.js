import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailures } from '../src/monitoring/failure-classifier.js';

const expectations = Object.freeze({
  expectedStatusCode: 200,
  latencyThresholdMs: 250,
  expectedResponseFormat: 'json'
});

function response(overrides = {}) {
  return {
    outcome: 'RESPONSE',
    durationMs: 100,
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: '{"status":"ok"}',
    ...overrides
  };
}

function transportError(errorCode, errorMessage = 'Transport failed') {
  return {
    outcome: 'TRANSPORT_ERROR',
    durationMs: 100,
    errorCode,
    errorMessage
  };
}

test('classifies DNS, connection and TLS failures by their reported codes', () => {
  const cases = [
    ['AF-01', ['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME', 'EAI_NODATA']],
    ['AF-02', ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EHOSTDOWN',
      'ENETUNREACH', 'ENETDOWN', 'ENETRESET', 'EPIPE', 'EADDRNOTAVAIL']],
    ['AF-03', ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
      'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
      'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']]
  ];

  for (const [failureCode, errorCodes] of cases) {
    for (const errorCode of errorCodes) {
      assert.deepEqual(classifyFailures(transportError(errorCode), expectations), {
        failureCodes: [failureCode]
      }, errorCode);
    }
  }
});

test('uses AF-08 for ambiguous, protocol and unknown transport errors', () => {
  const codes = [
    'ERR_NETWORK', 'ECONNABORTED', 'ETIMEDOUT', 'EPROTO',
    'ERR_STREAM_PREMATURE_CLOSE', 'HPE_INVALID_CONSTANT', 'Z_DATA_ERROR',
    'ERR_TLS_UNKNOWN', 'CERT_UNKNOWN', 'ERR_SSL_UNKNOWN', 'FUTURE_TRANSPORT_ERROR', 'UNABLE_TO_DO_SOMETHING'
  ];

  for (const code of codes) {
    const observation = transportError(code, 'DNS ENOTFOUND, TLS certificate, connection refused');

    assert.deepEqual(classifyFailures(observation, expectations), {
      failureCodes: ['AF-08']
    }, code);
  }

  assert.deepEqual(classifyFailures(transportError('ECONNREFUSED', 'DNS resolution failure'), expectations), {
    failureCodes: ['AF-02']
  });
});

test('classifies transport observations without diagnostic text', () => {
  const observation = { outcome: 'TRANSPORT_ERROR', durationMs: 100, errorCode: 'ENOTFOUND' };
  assert.deepEqual(classifyFailures(observation, expectations), { failureCodes: ['AF-01'] });
  for (const errorMessage of ['', ' ', null]) {
    assert.deepEqual(classifyFailures({ ...observation, errorMessage }, expectations), {
      failureCodes: ['AF-01']
    });
  }
});

test('propagates unexpected JSON parser errors', (t) => {
  const failure = new RangeError('Parser failed');
  t.mock.method(JSON, 'parse', () => { throw failure; });
  assert.throws(() => classifyFailures(response(), expectations), (error) => error === failure);
});

test('classifies a request deadline as AF-04 independently of response expectations', () => {
  assert.deepEqual(classifyFailures({ outcome: 'TIMEOUT', durationMs: 1000 }, expectations), {
    failureCodes: ['AF-04']
  });
});

test('returns no failures for a matching response with valid JSON', () => {
  assert.deepEqual(classifyFailures(response(), expectations), { failureCodes: [] });
  assert.deepEqual(classifyFailures(response({ statusCode: 503 }), {
    ...expectations,
    expectedStatusCode: 503
  }), { failureCodes: [] });
});

test('classifies an unexpected status as AF-05', () => {
  assert.deepEqual(classifyFailures(response({ statusCode: 201 }), expectations), {
    failureCodes: ['AF-05']
  });
});

test('classifies performance degradation only above the latency threshold', () => {
  for (const durationMs of [0, 249.999, 250]) {
    assert.deepEqual(classifyFailures(response({ durationMs }), expectations), {
      failureCodes: []
    });
  }

  for (const durationMs of [250.001, 251, 1000]) {
    assert.deepEqual(classifyFailures(response({ durationMs }), expectations), {
      failureCodes: ['AF-06']
    });
  }
});

test('classifies invalid or empty JSON as AF-07 without evaluating content type', () => {
  for (const body of ['', ' ', '{invalid}', '{"status":}', 'not JSON', 'undefined']) {
    assert.deepEqual(classifyFailures(response({ body }), expectations), {
      failureCodes: ['AF-07']
    });
  }

  for (const body of ['null', 'true', '42', '"text"', '[]', '{}', '  {"value":1} \n']) {
    const observation = response({ body, headers: { 'content-type': 'text/plain' } });
    assert.deepEqual(classifyFailures(observation, expectations), { failureCodes: [] });
  }
});

test('skips response format checking when no format is configured', () => {
  const observation = response({ body: 'not JSON' });

  assert.deepEqual(classifyFailures(observation, {
    ...expectations,
    expectedResponseFormat: null
  }), { failureCodes: [] });

  assert.deepEqual(classifyFailures(observation, {
    expectedStatusCode: 200,
    latencyThresholdMs: 250
  }), { failureCodes: [] });
});

test('evaluates every response rule independently and returns failures in code order', () => {
  for (const [overrides, failureCodes] of [
    [{ statusCode: 503, durationMs: 300 }, ['AF-05', 'AF-06']],
    [{ statusCode: 503, body: 'not JSON' }, ['AF-05', 'AF-07']],
    [{ durationMs: 300, body: 'not JSON' }, ['AF-06', 'AF-07']],
    [{ statusCode: 503, durationMs: 300, body: 'not JSON' }, ['AF-05', 'AF-06', 'AF-07']]
  ]) {
    assert.deepEqual(classifyFailures(response(overrides), expectations), { failureCodes });
  }
});

test('rejects cancellation, internal execution errors and incomplete assessments', () => {
  const observations = [
    { outcome: 'CANCELLED', durationMs: 100 },
    { outcome: 'FAILED', durationMs: 100 },
    { outcome: 'IN_PROGRESS', durationMs: 100 },
    { outcome: 'INTERNAL_ERROR', durationMs: 100 },
    new Error('Executor failed'),
    {}, null, undefined, []
  ];

  for (const observation of observations) {
    assert.throws(() => classifyFailures(observation, expectations), TypeError);
  }
});

test('rejects invalid monitoring expectations for every completed outcome', () => {
  const invalidExpectations = [
    null, undefined, [], {},
    ...[99, 600, 200.5, '200', NaN].map((expectedStatusCode) => ({
      ...expectations, expectedStatusCode
    })),
    ...[0, -1, 1.5, '250', NaN, Infinity, 2147483648].map((latencyThresholdMs) => ({
      ...expectations, latencyThresholdMs
    })),
    ...['', 'xml', 'text', 'application/json', 'JSON', true, {}].map((expectedResponseFormat) => ({
      ...expectations, expectedResponseFormat
    }))
  ];

  for (const invalid of invalidExpectations) {
    for (const observation of [response(), transportError('ECONNRESET'), { outcome: 'TIMEOUT', durationMs: 250 }]) {
      assert.throws(() => classifyFailures(observation, invalid));
    }
  }
});

test('rejects malformed response or transport observations and invalid durations', () => {
  for (const durationMs of [-1, NaN, Infinity, '100', undefined]) {
    for (const observation of [response(), transportError('ECONNRESET'), { outcome: 'TIMEOUT' }]) {
      assert.throws(() => classifyFailures({ ...observation, durationMs }, expectations), RangeError);
    }
  }

  for (const statusCode of [99, 600, 200.5, '200', undefined]) {
    assert.throws(() => classifyFailures(response({ statusCode }), expectations), RangeError);
  }

  for (const body of [null, {}, undefined, 42]) {
    assert.throws(() => classifyFailures(response({ body }), expectations), TypeError);
  }

  for (const headers of [null, [], 'headers', undefined]) {
    assert.throws(() => classifyFailures(response({ headers }), expectations), TypeError);
  }

  for (const invalid of ['', ' ', null, undefined, 42]) {
    assert.throws(() => classifyFailures(transportError(invalid), expectations), TypeError);
  }
});

test('is deterministic, synchronous and does not mutate observations or expectations', () => {
  const observation = Object.freeze(response({ statusCode: 503, durationMs: 300, body: 'invalid' }));
  Object.freeze(observation.headers);

  const first = classifyFailures(observation, expectations);
  const second = classifyFailures(observation, expectations);

  assert.deepEqual(first, { failureCodes: ['AF-05', 'AF-06', 'AF-07'] });
  assert.deepEqual(second, first);
  assert.notEqual(first.failureCodes, second.failureCodes);
});
