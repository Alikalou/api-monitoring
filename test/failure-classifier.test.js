import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyFailures } from '../src/monitoring/failure-classifier.js';

const expectations = Object.freeze({
  expectedStatusCode: 200,
  latencyThresholdMs: 100,
  expectedResponseFormat: 'json'
});
const response = Object.freeze({
  outcome: 'RESPONSE', durationMs: 50, statusCode: 200, headers: {}, body: '{"ok":true}'
});
const classify = (overrides = {}, config = {}) =>
  classifyFailures({ ...response, ...overrides }, { ...expectations, ...config });
const assertCodes = (result, codes) => assert.deepEqual(result, { failureCodes: codes });

test('healthy responses and exact latency threshold', () => {
  assertCodes(classify(), []);
  assertCodes(classify({ durationMs: 100 }), []);
  assertCodes(classify({ durationMs: 100.01 }), ['AF-06']);
  assertCodes(classify({ statusCode: 204, body: '' }, {
    expectedStatusCode: 204, expectedResponseFormat: null
  }), []);
});

test('transport code mapping and ambiguous transport fallback', () => {
  const groups = {
    'AF-01': ['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ENODATA'],
    'AF-02': ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'],
    'AF-03': ['CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
      'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
    'AF-08': ['ERR_NETWORK', 'ECONNABORTED', 'ETIMEDOUT', 'EPROTO', 'HPE_INVALID_HEADER_TOKEN',
      'Z_DATA_ERROR', 'ERR_STREAM_PREMATURE_CLOSE', 'FUTURE_TRANSPORT_CODE']
  };
  for (const [failure, codes] of Object.entries(groups)) {
    for (const errorCode of codes) {
      assertCodes(classifyFailures({ outcome: 'TRANSPORT_ERROR', durationMs: 300, errorCode,
        errorMessage: 'misleading ECONNREFUSED text' }, expectations), [failure]);
    }
  }
});

test('deadline timeout is AF-04 only', () => {
  assertCodes(classifyFailures({ outcome: 'TIMEOUT', durationMs: 1000 }, expectations), ['AF-04']);
});

test('each response failure can occur independently', () => {
  assertCodes(classify({ statusCode: 503 }), ['AF-05']);
  assertCodes(classify({ durationMs: 101 }), ['AF-06']);
  assertCodes(classify({ body: 'not JSON' }), ['AF-07']);
});

test('all applicable response failures are evaluated in code order', () => {
  assertCodes(classify({ statusCode: 503, durationMs: 101, body: 'not JSON' }), ['AF-05', 'AF-06', 'AF-07']);
  assertCodes(classify({ statusCode: 503, body: 'not JSON' }), ['AF-05', 'AF-07']);
  assertCodes(classify({ durationMs: 101, body: 'not JSON' }), ['AF-06', 'AF-07']);
  assertCodes(classify({ statusCode: 503, durationMs: 101 }), ['AF-05', 'AF-06']);
});

test('JSON syntax only, independent of headers and business semantics', () => {
  for (const body of ['null', 'false', '42', '"text"', '[]', '{}', ' {"ok":false} ']) {
    assertCodes(classify({ body, headers: { 'content-type': 'text/plain' } }), []);
  }
  for (const body of ['', ' ', '{', 'undefined']) assertCodes(classify({ body }), ['AF-07']);
  assertCodes(classify({ body: 'not JSON' }, { expectedResponseFormat: null }), []);
  assertCodes(classify({}, { expectedResponseFormat: 'JSON' }), []);
  assertCodes(classifyFailures({ ...response, body: 'not JSON' }, {
    expectedStatusCode: 200, latencyThresholdMs: 100
  }), []);
});

test('cancellation, internal failures and unknown outcomes cannot produce assessments', () => {
  for (const outcome of ['CANCELLED', 'FAILED', 'UNKNOWN', undefined]) {
    assert.throws(() => classify({ outcome }), TypeError);
  }
  assert.throws(() => classifyFailures(new Error('executor failure'), expectations), TypeError);
});

test('malformed observations and monitoring expectations are rejected', () => {
  for (const invalid of [null, [], undefined]) {
    assert.throws(() => classifyFailures(invalid, expectations), TypeError);
    assert.throws(() => classifyFailures(response, invalid), TypeError);
  }
  for (const durationMs of [-1, Infinity, NaN, '50', undefined]) {
    assert.throws(() => classify({ durationMs }), TypeError);
  }
  for (const statusCode of [99, 600, '200', 200.5, undefined]) {
    assert.throws(() => classify({ statusCode }), TypeError);
    assert.throws(() => classify({}, { expectedStatusCode: statusCode }), TypeError);
  }
  for (const latencyThresholdMs of [0, -1, Infinity, 1.5, '100', undefined]) {
    assert.throws(() => classify({}, { latencyThresholdMs }), TypeError);
  }
  for (const expectedResponseFormat of ['', 'XML', 1]) {
    assert.throws(() => classify({}, { expectedResponseFormat }), TypeError);
  }
  assert.throws(() => classify({ body: null }), TypeError);
  assert.throws(() => classify({ outcome: 'TRANSPORT_ERROR', errorCode: ' ' }), TypeError);
  assert.throws(() => classify({ outcome: 'TRANSPORT_ERROR' }), TypeError);
});
