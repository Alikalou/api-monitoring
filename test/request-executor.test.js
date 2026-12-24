import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import axios from 'axios';
import { classifyFailures } from '../src/monitoring/failure-classifier.js';
import { transportFailureCodes } from '../src/monitoring/transport-errors.js';
import { executeRequest } from '../src/monitoring/request-executor.js';
import { startSimulator } from '../src/simulator/server.js';

const responseLimit = 1024 * 1024;

function config(url, overrides = {}) {
  return {
    url,
    method: 'GET',
    headers: {},
    body: null,
    timeoutMs: 5000,
    ...overrides
  };
}

function assertObservation(result, outcome) {
  const fields = {
    RESPONSE: ['statusCode', 'headers', 'body'],
    TRANSPORT_ERROR: ['errorCode', 'errorMessage'],
    TIMEOUT: [],
    CANCELLED: []
  };

  assert.equal(result.outcome, outcome);
  assert.deepEqual(Object.keys(result).sort(), ['outcome', 'durationMs', ...fields[outcome]].sort());
  assert.ok(Number.isFinite(result.durationMs) && result.durationMs >= 0);

  if (outcome === 'TRANSPORT_ERROR') {
    assert.equal(typeof result.errorCode, 'string');
    assert.ok(result.errorCode.length > 0);
    assert.equal(typeof result.errorMessage, 'string');
    assert.ok(result.errorMessage.length > 0);
  }
}

async function localServer(t, handler) {
  const server = createServer(handler);
  const sockets = new Set();

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  t.after(async () => {
    if (!server.listening) return;

    const closed = new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    for (const socket of sockets) {
      socket.destroy();
    }
    await closed;
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

// Synchronize tests with the executor's actual first stream read.
function observeResponseStream(t) {
  const received = Promise.withResolvers();
  const request = axios.request;

  t.mock.method(axios, 'request', async function (...args) {
    const response = await request.apply(this, args);
    const stream = response.data;
    const createIterator = stream[Symbol.asyncIterator].bind(stream);

    stream[Symbol.asyncIterator] = () => {
      const iterator = createIterator();
      const next = iterator.next.bind(iterator);

      iterator.next = async (...nextArgs) => {
        const item = await next(...nextArgs);
        if (!item.done) {
          received.resolve(stream);
        }
        return item;
      };

      return iterator;
    };
    return response;
  });

  return received.promise;
}

async function waitForStage(stage, pending) {
  return Promise.race([
    stage,
    pending.then(() => {
      throw new Error('Request completed before the expected execution stage');
    })
  ]);
}

describe('API simulator', { timeout: 20000 }, () => {
  let simulator;
  let endpoint;

  before(async () => {
    assert.ok(process.env.EXECUTOR_TEST_CERT_DIR, 'Run using npm run test:executor');
    simulator = await startSimulator({
      endpointCount: 1,
      basePort: 0,
      controlPort: 0,
      certificateDirectory: process.env.EXECUTOR_TEST_CERT_DIR
    });
    endpoint = simulator.endpoints[0];
  });

  after(async () => {
    await simulator?.close();
  });

  async function configure(changes) {
    const response = await fetch(`${simulator.controlUrl}/${endpoint.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(changes),
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).url, endpoint.url);
  }

  test('collects trusted HTTPS status, headers, JSON text and elapsed duration', async () => {
    await configure({ behavior: 'healthy', body: { message: 'hello', values: [1, 2] } });
    const started = performance.now();
    const result = await executeRequest(config(endpoint.url));

    assertObservation(result, 'RESPONSE');
    assert.equal(result.statusCode, 200);
    assert.equal(Object.getPrototypeOf(result.headers), Object.prototype);
    assert.match(result.headers['content-type'], /^application\/json/);
    assert.equal(result.body, '{"message":"hello","values":[1,2]}');
    assert.ok(result.durationMs <= performance.now() - started);
  });

  test('returns unexpected HTTP statuses as responses', async () => {
    for (const statusCode of [201, 429, 503]) {
      await configure({ behavior: 'http_failure', statusCode, body: { message: 'busy' } });
      const result = await executeRequest(config(endpoint.url));
      assertObservation(result, 'RESPONSE');
      assert.equal(result.statusCode, statusCode);
      assert.equal(result.body, '{"message":"busy"}');
    }
  });

  test('preserves invalid JSON as text', async () => {
    const body = '  {invalid JSON}\n';
    await configure({ behavior: 'invalid_format', body });
    const result = await executeRequest(config(endpoint.url));
    assertObservation(result, 'RESPONSE');
    assert.equal(result.statusCode, 200);
    assert.equal(result.body, body);
  });

  test('observes TCP connection refusal', async () => {
    await configure({ behavior: 'connection_failure' });
    const result = await executeRequest(config(endpoint.url));
    assertObservation(result, 'TRANSPORT_ERROR');
    assert.equal(result.errorCode, 'ECONNREFUSED');
    assert.match(result.errorMessage, /refused/i);
  });

  test('rejects an untrusted TLS certificate and accepts the trusted one again', async () => {
    await configure({ behavior: 'tls_failure' });
    const result = await executeRequest(config(endpoint.url));
    assertObservation(result, 'TRANSPORT_ERROR');
    assert.equal(result.errorCode, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.match(result.errorMessage, /self.signed certificate/i);

    await configure({ behavior: 'healthy' });
    assertObservation(await executeRequest(config(endpoint.url)), 'RESPONSE');
  });

  test('completes a delayed response within its deadline', async () => {
    await configure({ behavior: 'slow_response', delayMs: 150 });
    const result = await executeRequest(config(endpoint.url));
    assertObservation(result, 'RESPONSE');
    assert.equal(result.statusCode, 200);
    assert.ok(result.durationMs >= 150);
  });

  test('times out when response headers are delayed', async () => {
    await configure({ behavior: 'timeout', delayMs: 10000 });
    const result = await executeRequest(config(endpoint.url, { timeoutMs: 250 }));
    assertObservation(result, 'TIMEOUT');
    assert.ok(result.durationMs >= 250);
  });
});

describe('real HTTP requests', { timeout: 15000 }, () => {
  test('transmits methods, custom headers, and exact request bodies', async (t) => {
    const url = await localServer(t, async (request, response) => {
      const chunks = [];
      for await (const chunk of request) {
        chunks.push(chunk);
      }

      response.end(JSON.stringify({
        method: request.method,
        header: request.headers['x-test'],
        repeated: request.headers['x-repeated'],
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });

    const body = '  {"value":"hello 世界"}  ';
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const result = await executeRequest(config(url, {
        method,
        headers: { 'X-Test': 'custom', 'X-Repeated': ['one', 'two'] },
        body
      }));
      assertObservation(result, 'RESPONSE');
      assert.deepEqual(JSON.parse(result.body), {
        method, header: 'custom', repeated: 'one, two', body
      });
    }

    for (const method of ['GET', 'POST']) {
      const result = await executeRequest(config(url, { method }));
      assertObservation(result, 'RESPONSE');
      assert.deepEqual(JSON.parse(result.body), { method, body: '' });
    }
  });

  test('collects bodyless HEAD and 204 responses', async (t) => {
    const url = await localServer(t, (request, response) => {
      response.writeHead(request.method === 'HEAD' ? 200 : 204, { 'X-Test': 'empty' });
      response.end();
    });

    for (const [method, statusCode] of [['HEAD', 200], ['GET', 204]]) {
      const result = await executeRequest(config(url, { method }));
      assertObservation(result, 'RESPONSE');
      assert.equal(result.statusCode, statusCode);
      assert.equal(result.headers['x-test'], 'empty');
      assert.equal(result.body, '');
    }
  });

  test('returns redirects without following them', async (t) => {
    const paths = [];
    const url = await localServer(t, (request, response) => {
      paths.push(request.url);
      response.writeHead(302, { Location: '/target' });
      response.end('redirect');
    });

    const result = await executeRequest(config(`${url}/redirect`));
    assertObservation(result, 'RESPONSE');
    assert.equal(result.statusCode, 302);
    assert.equal(result.headers.location, '/target');
    assert.equal(result.body, 'redirect');
    assert.deepEqual(paths, ['/redirect']);
  });

  test('collects multiple chunks and preserves a split UTF-8 character', async (t) => {
    const received = observeResponseStream(t);
    const started = Promise.withResolvers();
    const body = '  {"message":"你好"}\n';
    const bytes = Buffer.from(body);
    const split = bytes.indexOf(Buffer.from('你')) + 1;
    const url = await localServer(t, (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write(bytes.subarray(0, split));
      started.resolve(response);
    });

    const pending = executeRequest(config(url));
    const response = await waitForStage(started.promise, pending);
    await waitForStage(received, pending);
    response.end(bytes.subarray(split));
    const result = await pending;
    assertObservation(result, 'RESPONSE');
    assert.equal(result.body, body);
  });

  test('observes DNS resolution failure', async () => {
    const result = await executeRequest(config('http://api-monitoring-executor-test.invalid/', {
      timeoutMs: 10000
    }));
    assertObservation(result, 'TRANSPORT_ERROR');
    assert.match(result.errorCode, /^(ENOTFOUND|EAI_AGAIN)$/);
    assert.match(result.errorMessage, /getaddrinfo|lookup|resolve/i);
  });

  test('discards a partial response when its connection closes', async (t) => {
    const received = observeResponseStream(t);
    const started = Promise.withResolvers();
    let requests = 0;
    const url = await localServer(t, (_request, response) => {
      requests++;
      response.write('partial');
      started.resolve(response);
    });

    const pending = executeRequest(config(url));
    const response = await waitForStage(started.promise, pending);
    await waitForStage(received, pending);
    response.destroy();
    const result = await pending;
    assertObservation(result, 'TRANSPORT_ERROR');
    assert.match(result.errorCode, /^(ECONNRESET|ERR_STREAM_PREMATURE_CLOSE)$/);
    assert.equal(requests, 1);
  });

  test('times out after partial response collection and closes the stream', async (t) => {
    const received = observeResponseStream(t);
    const closed = Promise.withResolvers();
    const url = await localServer(t, (_request, response) => {
      response.once('close', closed.resolve);
      response.write('partial');
    });

    const controller = new AbortController();
    const pending = executeRequest(config(url, { timeoutMs: 1000 }), controller.signal);
    const stream = await waitForStage(received, pending);
    const result = await pending;
    await closed.promise;
    assertObservation(result, 'TIMEOUT');
    assert.ok(result.durationMs >= 1000);
    assert.equal(stream.destroyed, true);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  test('does not dispatch an already-cancelled request', async (t) => {
    let requests = 0;
    const url = await localServer(t, (_request, response) => {
      requests++;
      response.end();
    });
    const request = t.mock.method(axios, 'request');
    const controller = new AbortController();
    controller.abort();

    assertObservation(await executeRequest(config(url), controller.signal), 'CANCELLED');
    assert.equal(request.mock.callCount(), 0);
    assert.equal(requests, 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  test('cancels an in-flight request before response headers are sent', async (t) => {
    const started = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const url = await localServer(t, (_request, response) => {
      response.once('close', closed.resolve);
      started.resolve();
    });

    const controller = new AbortController();
    const pending = executeRequest(config(url), controller.signal);
    await waitForStage(started.promise, pending);
    controller.abort();
    assertObservation(await pending, 'CANCELLED');
    await closed.promise;
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  test('cancels during response collection and closes the stream', async (t) => {
    const received = observeResponseStream(t);
    const closed = Promise.withResolvers();
    const url = await localServer(t, (_request, response) => {
      response.once('close', closed.resolve);
      response.write('partial');
    });

    const controller = new AbortController();
    const pending = executeRequest(config(url), controller.signal);
    const stream = await waitForStage(received, pending);
    controller.abort();
    assertObservation(await pending, 'CANCELLED');
    await closed.promise;
    assert.equal(stream.destroyed, true);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  test('accepts the response size boundary and throws on overflow, closing the stream', async (t) => {
    const closed = Promise.withResolvers();
    const url = await localServer(t, (request, response) => {
      if (request.url === '/exact') {
        response.end(Buffer.alloc(responseLimit, 'x'));
      } else {
        response.once('close', closed.resolve);
        response.write(Buffer.alloc(responseLimit + 1, 'x'));
      }
    });

    const exact = await executeRequest(config(`${url}/exact`));
    assertObservation(exact, 'RESPONSE');
    assert.equal(exact.body.length, responseLimit);

    const received = observeResponseStream(t);
    const controller = new AbortController();
    const pending = executeRequest(config(`${url}/oversized`), controller.signal);
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof RangeError);
      assert.equal(error.constructor.name, 'ResponseLimitError');
      assert.match(error.message, /exceeds 1048576 bytes/);
      return true;
    });
    const stream = await received;
    await closed.promise;
    assert.equal(stream.destroyed, true);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
});

// Simulate a stalled event loop and drive competing termination sources explicitly.
// No real time or adapter scheduling is involved in these race tests.
function controlledClock(t) {
  let now = 1000;
  const timers = new Map();

  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const handle = {};
    timers.set(handle, { callback, due: now + delay });
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle) => timers.delete(handle));

  return {
    advance(ms) {
      now += ms;
    },
    runDueTimers() {
      for (const [handle, timer] of timers) {
        if (timer.due <= now) {
          timers.delete(handle);
          timer.callback();
        }
      }
    },
    assertClean() {
      assert.equal(timers.size, 0, 'Executor retained a deadline timer');
    }
  };
}

function adapterResponse(body = 'complete') {
  return {
    data: Readable.from([Buffer.from(body)]),
    status: 200,
    headers: { toJSON: () => ({ 'content-type': 'text/plain' }) }
  };
}

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

describe('deadline and cancellation races', () => {
  const requestConfig = config('http://localhost/', { timeoutMs: 100 });

  test('recognizes an elapsed deadline before a delayed timer callback on response arrival', async (t) => {
    const clock = controlledClock(t);
    const response = adapterResponse();
    const controller = new AbortController();
    t.mock.method(axios, 'request', async () => {
      clock.advance(150);
      return response;
    });

    const result = await executeRequest(requestConfig, controller.signal);
    assertObservation(result, 'TIMEOUT');
    assert.equal(result.durationMs, 150);
    assert.equal(response.data.destroyed, true);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    clock.assertClean();
  });

  test('recognizes an elapsed deadline before handling a transport error', async (t) => {
    const clock = controlledClock(t);
    t.mock.method(axios, 'request', async () => {
      clock.advance(150);
      throw codedError('ECONNRESET', 'connection reset');
    });

    const result = await executeRequest(requestConfig);
    assertObservation(result, 'TIMEOUT');
    assert.equal(result.durationMs, 150);
    clock.assertClean();
  });

  test('recognizes an elapsed deadline during stream collection even before the timer fires', async (t) => {
    const clock = controlledClock(t);
    const response = adapterResponse();
    response.data = Readable.from((async function* () {
      yield Buffer.from('partial');
      clock.advance(150);
      yield Buffer.from('complete');
    })());
    t.mock.method(axios, 'request', async () => response);

    const result = await executeRequest(requestConfig);
    assertObservation(result, 'TIMEOUT');
    assert.equal(result.durationMs, 150);
    assert.equal(response.data.destroyed, true);
    clock.assertClean();
  });

  for (const first of ['CANCELLED', 'TIMEOUT']) {
    test(`${first} preserves its original duration when the other source terminates later`, async (t) => {
      const clock = controlledClock(t);
      const controller = new AbortController();
      const adapter = Promise.withResolvers();
      let internalSignal;
      t.mock.method(axios, 'request', ({ signal }) => {
        internalSignal = signal;
        return adapter.promise;
      });

      const pending = executeRequest(requestConfig, controller.signal);
      clock.advance(first === 'CANCELLED' ? 25 : 100);

      if (first === 'CANCELLED') {
        controller.abort();
      } else {
        clock.runDueTimers();
      }
      const abortedByFirstSource = internalSignal?.aborted;

      // Delay the adapter's rejection until both termination sources have fired.
      clock.advance(150);
      clock.runDueTimers();
      controller.abort();
      adapter.reject(codedError('ECONNRESET', 'aborted request'));

      const result = await pending;
      assert.equal(abortedByFirstSource, true);
      assertObservation(result, first);
      assert.equal(result.durationMs, first === 'CANCELLED' ? 25 : 100);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      clock.assertClean();
    });
  }

  test('deadline wins when external cancellation occurs after the deadline but before its timer', async (t) => {
    const clock = controlledClock(t);
    const controller = new AbortController();
    const adapter = Promise.withResolvers();
    t.mock.method(axios, 'request', () => adapter.promise);

    const pending = executeRequest(requestConfig, controller.signal);
    clock.advance(120);
    controller.abort();
    clock.advance(100);
    adapter.reject(new Error('aborted'));

    const result = await pending;
    assertObservation(result, 'TIMEOUT');
    assert.equal(result.durationMs, 120);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    clock.assertClean();
  });

  test('clears timers and listeners after response, transport error, and thrown errors', async (t) => {
    const clock = controlledClock(t);
    const controller = new AbortController();
    let operation = () => adapterResponse();
    t.mock.method(axios, 'request', async () => operation());

    assertObservation(await executeRequest(requestConfig, controller.signal), 'RESPONSE');
    clock.assertClean();
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

    operation = () => { throw codedError('ECONNRESET', 'connection reset'); };
    assertObservation(await executeRequest(requestConfig, controller.signal), 'TRANSPORT_ERROR');
    clock.assertClean();
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

    operation = () => { throw new Error('internal failure'); };
    await assert.rejects(executeRequest(requestConfig, controller.signal), /executor failed unexpectedly/);
    clock.assertClean();
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

    const oversized = adapterResponse('x'.repeat(responseLimit + 1));
    operation = () => oversized;
    await assert.rejects(executeRequest(requestConfig, controller.signal), RangeError);
    assert.equal(oversized.data.destroyed, true);
    clock.assertClean();
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
});

describe('validation and error diagnostics', () => {
  const valid = config('http://localhost/');

  test('rejects invalid configuration before dispatching a request', async (t) => {
    const request = t.mock.method(axios, 'request');
    const invalid = [
      null, [], undefined,
      { ...valid, url: '/relative' },
      { ...valid, url: 'ftp://localhost/' },
      { ...valid, url: 'http:// invalid/' },
      { ...valid, method: 'BAD METHOD' },
      { ...valid, method: '' },
      { ...valid, headers: null },
      { ...valid, headers: [] },
      { ...valid, headers: { 'Bad Header': 'value' } },
      { ...valid, headers: { 'X-Empty': [] } },
      { ...valid, headers: { 'X-Invalid': [42] } },
      { ...valid, headers: { Authorization: 'secret\nvalue' } },
      { ...valid, body: {} },
      { ...valid, body: undefined }
    ];

    for (const input of invalid) {
      await assert.rejects(executeRequest(input), (error) => {
        assert.ok(error instanceof TypeError);
        assert.ok(!error.message.includes('secret'));
        return true;
      });
    }

    for (const timeoutMs of [0, -1, 1.5, Infinity, NaN, '100', 2147483648]) {
      await assert.rejects(executeRequest({ ...valid, timeoutMs }), RangeError);
    }
    await assert.rejects(executeRequest(valid, {}), TypeError);
    assert.equal(request.mock.callCount(), 0);
  });

  test('observes every mapped transport code and passes it through classification', async (t) => {
    const expectations = { expectedStatusCode: 200, latencyThresholdMs: 250 };
    let code;
    t.mock.method(axios, 'request', async () => { throw codedError(code, 'diagnostic'); });

    for (const [errorCode, failureCode] of transportFailureCodes) {
      code = errorCode;
      const result = await executeRequest(valid);
      assertObservation(result, 'TRANSPORT_ERROR');
      assert.equal(result.errorCode, errorCode);
      assert.equal(result.errorMessage, 'diagnostic');
      assert.deepEqual(classifyFailures(result, expectations), { failureCodes: [failureCode] });
    }
  });

  test('rejects unknown codes even when their prefixes or messages suggest transport errors', async (t) => {
    let code;
    t.mock.method(axios, 'request', async () => { throw codedError(code, 'ENOTFOUND'); });

    for (code of ['EAI_UNKNOWN', 'ERR_TLS_UNKNOWN', 'ERR_SSL_UNKNOWN', 'CERT_UNKNOWN',
      'UNABLE_TO_LOAD_CONFIG', 'HPE_UNKNOWN']) {
      await assert.rejects(executeRequest(valid), /executor failed unexpectedly/);
    }
  });

  test('prefers underlying transport errors in nested cyclic causes and aggregates', async (t) => {
    const native = codedError('ECONNREFUSED', 'connect refused');
    const other = codedError('ENETUNREACH', 'network unreachable');
    const aggregate = new AggregateError([native, other], 'aggregate');
    const wrapper = codedError('ERR_NETWORK', 'generic network failure');
    wrapper.cause = new Error('intermediate', { cause: aggregate });
    native.cause = wrapper;
    t.mock.method(axios, 'request', async () => { throw wrapper; });

    const result = await executeRequest(valid);
    assertObservation(result, 'TRANSPORT_ERROR');
    assert.equal(result.errorCode, 'ECONNREFUSED');
    assert.match(result.errorMessage, /connect refused/);
    assert.match(result.errorMessage, /network unreachable/);
  });

  test('redacts URL credentials, query values, headers and body secrets from transport diagnostics', async (t) => {
    const requestConfig = config('http://user%20secret:pass%40secret@localhost/?token=query%20secret', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer auth-secret',
        Cookie: 'session=cookie-secret',
        'X-Key': ['header-secret', 'second-secret']
      },
      body: '{"nested":{"token":"body-secret"}}'
    });
    const secrets = [
      'user%20secret', 'user secret', 'pass%40secret', 'pass@secret',
      'query%20secret', 'query secret', 'Bearer auth-secret', 'auth-secret',
      'session=cookie-secret', 'cookie-secret', 'header-secret', 'second-secret',
      requestConfig.body, 'body-secret'
    ];
    const underlying = codedError('ECONNRESET', `connection reset: ${secrets.join(' | ')}`);
    const wrapper = codedError('ERR_NETWORK', 'network failure');
    wrapper.cause = underlying;
    wrapper.config = requestConfig;
    t.mock.method(axios, 'request', async () => { throw wrapper; });

    const result = await executeRequest(requestConfig);
    assertObservation(result, 'TRANSPORT_ERROR');
    assert.equal(result.errorCode, 'ECONNRESET');
    assert.match(result.errorMessage, /connection reset/);
    assert.match(result.errorMessage, /\[redacted\]/);
    for (const secret of secrets) {
      assert.ok(!JSON.stringify(result).includes(secret), 'Diagnostic disclosed a configured secret');
    }
  });

  test('throws a sanitized exception for unexpected Axios errors', async (t) => {
    const requestConfig = { ...valid, headers: { Authorization: 'Bearer secret' } };
    const unexpected = new axios.AxiosError('unexpected secret', 'ERR_BAD_OPTION', requestConfig);
    t.mock.method(axios, 'request', async () => { throw unexpected; });

    await assert.rejects(executeRequest(requestConfig), (error) => {
      assert.equal(error.message, 'Request executor failed unexpectedly');
      assert.equal(error.cause, undefined);
      assert.equal(error.config, undefined);
      assert.equal(axios.isAxiosError(error), false);
      return true;
    });
  });

  test('redacts plain text and form-encoded request body values', async (t) => {
    let message;
    t.mock.method(axios, 'request', async () => {
      throw codedError('ECONNRESET', message);
    });

    const plainBody = 'private text payload';
    message = `connection reset: ${plainBody}`;
    const plain = await executeRequest({ ...valid, method: 'POST', body: plainBody });
    assertObservation(plain, 'TRANSPORT_ERROR');
    assert.ok(!plain.errorMessage.includes(plainBody));

    const formBody = 'token=form+secret&other=another%40secret';
    const secrets = [formBody, 'form+secret', 'form secret', 'another%40secret', 'another@secret'];
    message = `connection reset: ${secrets.join(' | ')}`;
    const form = await executeRequest({
      ...valid,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody
    });
    assertObservation(form, 'TRANSPORT_ERROR');
    assert.match(form.errorMessage, /connection reset/);
    for (const secret of secrets) {
      assert.ok(!form.errorMessage.includes(secret), 'Diagnostic disclosed a form body secret');
    }
  });
});
