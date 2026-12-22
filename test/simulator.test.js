import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { Agent, get } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startSimulator } from '../src/simulator/server.js';

let directory;
let simulator;
let ca;
let endpoints;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'api-simulator-test-'));
  execFileSync(process.execPath, ['scripts/generate-simulator-certs.js', directory], {
    cwd: new URL('../', import.meta.url), stdio: 'inherit'
  });
  ca = await readFile(join(directory, 'ca.cert.pem'));
  simulator = await startSimulator({ basePort: 0, controlPort: 0, certificateDirectory: directory });
  endpoints = simulator.endpoints;
});

afterEach(async () => {
  if (simulator) {
    await Promise.all(endpoints.map(({ id }) => patch(id, { behavior: 'healthy', body: { status: 'ok' } })));
  }
});

after(async () => {
  try {
    await simulator?.close();
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

async function control(id = '', options) {
  const response = await fetch(`${simulator.controlUrl}${id ? `/${id}` : ''}`, options);
  return { status: response.status, body: await response.json() };
}

async function patch(id, changes, status = 200) {
  const result = await control(id, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(changes)
  });
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
}

function request(endpoint, { deadline = 5000, agent = false, onSent } = {}) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = get(endpoint.url, {
      ca, agent, rejectUnauthorized: true, signal: AbortSignal.timeout(deadline)
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('error', reject);
      response.on('end', () => resolve({
        status: response.statusCode,
        body,
        contentType: response.headers['content-type'],
        duration: performance.now() - started,
        reusedSocket: req.reusedSocket
      }));
    });
    if (onSent) req.once('finish', onSent);
    req.on('error', reject);
  });
}

async function assertHealthy(endpoint) {
  const result = await request(endpoint);
  assert.equal(result.status, 200);
  assert.match(result.contentType, /^application\/json/);
  assert.deepEqual(JSON.parse(result.body), { status: 'ok' });
}

async function recover(endpoint) {
  const restored = await patch(endpoint.id, { behavior: 'healthy', body: { status: 'ok' } });
  assert.equal(restored.url, endpoint.url);
  await assertHealthy(endpoint);
}

test('three healthy HTTPS endpoints, control retrieval and configurable JSON responses', async () => {
  assert.equal(endpoints.length, 3);
  assert.equal(new Set(endpoints.map(({ url }) => url)).size, 3);
  assert.deepEqual((await control()).body, endpoints);
  assert.deepEqual((await control(endpoints[0].id)).body, endpoints[0]);
  await Promise.all(endpoints.map(assertHealthy));

  const endpoint = endpoints[0];
  const body = { message: 'custom', values: [1, 2] };
  const configured = await patch(endpoint.id, { body });
  assert.equal(configured.url, endpoint.url);
  assert.deepEqual(JSON.parse((await request(endpoint)).body), body);
  await assertHealthy(endpoints[1]);
});

test('control validation rejects unsupported behaviors, fields and invalid values', async () => {
  const endpoint = endpoints[0];
  assert.equal((await control('missing')).status, 404);
  await patch('missing', { behavior: 'healthy' }, 404);
  for (const changes of [
    {}, { behavior: 'unknown' }, { behavior: ['healthy'] }, { port: 1234 },
    { behavior: 'timeout', delayMs: 0 }, { behavior: 'slow_response', delayMs: 1.5 },
    { behavior: 'http_failure', statusCode: 200 }, { behavior: 'http_failure', statusCode: 600 },
    { behavior: 'invalid_format', body: {} }, { behavior: 'invalid_format', body: '{}' },
    { behavior: 'connection_failure', body: 'ignored' }
  ]) {
    await patch(endpoint.id, changes, 400);
  }
  assert.equal((await control(endpoint.id)).body.behavior, 'healthy');
  await assertHealthy(endpoint);
});

test('AF-02: stops TCP listeners, preserves control and restores original URLs', async () => {
  for (const endpoint of endpoints) {
    const changed = await patch(endpoint.id, { behavior: 'connection_failure' });
    assert.equal(changed.url, endpoint.url);
    await assert.rejects(request(endpoint), { code: 'ECONNREFUSED' });
  }
  const listed = await control();
  assert.equal(listed.status, 200);
  assert.ok(listed.body.every(({ behavior }) => behavior === 'connection_failure'));
  await recover(endpoints[0]);
  await assert.rejects(request(endpoints[1]), { code: 'ECONNREFUSED' });
  await Promise.all(endpoints.slice(1).map(recover));
});

test('AF-03: untrusted TLS certificate breaks verification even after a keep-alive request', async () => {
  const endpoint = endpoints[0];
  const agent = new Agent({ ca, keepAlive: true });
  try {
    assert.equal((await request(endpoint, { agent })).status, 200);
    assert.equal((await request(endpoint, { agent })).reusedSocket, true);
    const changed = await patch(endpoint.id, { behavior: 'tls_failure' });
    assert.equal(changed.url, endpoint.url);
    await assert.rejects(request(endpoint, { agent }), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    await assertHealthy(endpoints[1]);
    await recover(endpoint);
    assert.equal((await request(endpoint, { agent })).status, 200);
  } finally {
    agent.destroy();
  }
});

test('AF-04: delayed real HTTPS response exceeds the client request deadline', async () => {
  const endpoint = endpoints[0];
  await patch(endpoint.id, { behavior: 'timeout', delayMs: 1000 });
  await assert.rejects(request(endpoint, { deadline: 100 }), (error) =>
    error.code === 'ABORT_ERR' && error.cause?.name === 'TimeoutError');
  const result = await request(endpoint, { deadline: 3000 });
  assert.equal(result.status, 200);
  assert.ok(result.duration >= 950);
  await assertHealthy(endpoints[1]);
  await recover(endpoint);
});

test('AF-05: configurable unexpected HTTP status and response body', async () => {
  const endpoint = endpoints[0];
  await patch(endpoint.id, { behavior: 'http_failure', statusCode: 429, body: { message: 'busy' } });
  const result = await request(endpoint);
  assert.equal(result.status, 429);
  assert.deepEqual(JSON.parse(result.body), { message: 'busy' });
  await patch(endpoint.id, { statusCode: 502 });
  assert.equal((await request(endpoint)).status, 502);
  await patch(endpoint.id, { statusCode: 201 });
  assert.equal((await request(endpoint)).status, 201);
  await assertHealthy(endpoints[1]);
  await recover(endpoint);
});

test('AF-06: asynchronous delays allow concurrent requests to independent endpoints', async () => {
  const [first, second, third] = endpoints;
  await Promise.all([first, second].map(({ id }) => patch(id, { behavior: 'slow_response', delayMs: 650 })));
  const completed = [];
  const slowRequests = [first, second].map((endpoint) => request(endpoint, { deadline: 4000 })
    .then((result) => { completed.push(endpoint.id); return result; }));
  await assertHealthy(third);
  assert.deepEqual(completed, []);
  const results = await Promise.all(slowRequests);
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.ok(result.duration >= 600);
    assert.ok(result.duration < 4000);
  }
  await Promise.all([first, second].map(recover));
});

test('HTTP configuration changes preserve keep-alive connections and in-flight request configuration', async () => {
  const endpoint = endpoints[0];
  const agent = new Agent({ ca, keepAlive: true, maxSockets: 1 });
  let pending;
  try {
    assert.equal((await request(endpoint, { agent })).status, 200);
    await patch(endpoint.id, {
      behavior: 'slow_response', delayMs: 1200, body: { configuration: 'original' }
    });

    let completed = false;
    const sent = Promise.withResolvers();
    pending = request(endpoint, { agent, onSent: sent.resolve }).then((result) => {
      completed = true;
      return result;
    });
    await Promise.race([sent.promise, pending]);
    // Let the listener receive the request while its configured response timer is active.
    await delay(75);
    assert.equal(completed, false);

    const updated = await patch(endpoint.id, {
      behavior: 'http_failure', statusCode: 429, body: { configuration: 'updated' }
    });
    assert.equal(updated.url, endpoint.url);
    const subsequent = await request(endpoint);
    assert.equal(subsequent.status, 429);
    assert.deepEqual(JSON.parse(subsequent.body), { configuration: 'updated' });

    const original = await pending;
    assert.equal(original.reusedSocket, true);
    assert.equal(original.status, 200);
    assert.deepEqual(JSON.parse(original.body), { configuration: 'original' });
    assert.ok(original.duration >= 1150);

    const reused = await request(endpoint, { agent });
    assert.equal(reused.reusedSocket, true);
    assert.equal(reused.status, 429);
    assert.deepEqual(JSON.parse(reused.body), { configuration: 'updated' });

    await patch(endpoint.id, { behavior: 'healthy' });
    const healthy = await request(endpoint, { agent });
    assert.equal(healthy.reusedSocket, true);
    assert.equal(healthy.status, 200);
    assert.deepEqual(JSON.parse(healthy.body), { status: 'ok' });
  } finally {
    agent.destroy();
    await pending?.catch(() => {});
  }
});

test('AF-07: response body violates expected JSON format', async () => {
  const endpoint = endpoints[0];
  await patch(endpoint.id, { behavior: 'invalid_format', body: '<html>invalid</html>' });
  const result = await request(endpoint);
  assert.equal(result.status, 200);
  assert.match(result.contentType, /^application\/json(?:;|$)/);
  assert.equal(result.body, '<html>invalid</html>');
  assert.throws(() => JSON.parse(result.body), SyntaxError);
  await assertHealthy(endpoints[1]);
  await recover(endpoint);
});

test('repeated direct transitions between TCP, TLS and other failure states', async () => {
  const endpoint = endpoints[0];
  for (let iteration = 0; iteration < 2; iteration++) {
    assert.equal((await patch(endpoint.id, { behavior: 'connection_failure' })).url, endpoint.url);
    await assert.rejects(request(endpoint), { code: 'ECONNREFUSED' });
    assert.equal((await patch(endpoint.id, { behavior: 'tls_failure' })).url, endpoint.url);
    await assert.rejects(request(endpoint), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    assert.equal((await patch(endpoint.id, { behavior: 'http_failure' })).url, endpoint.url);
    assert.equal((await request(endpoint)).status, 503);
    assert.equal((await patch(endpoint.id, { behavior: 'connection_failure' })).url, endpoint.url);
    assert.equal((await patch(endpoint.id, { behavior: 'slow_response', delayMs: 100 })).url, endpoint.url);
    assert.equal((await request(endpoint)).status, 200);
  }
  await recover(endpoint);
});

test('additional independently configured endpoint listeners can be provisioned', async () => {
  const extra = await startSimulator({ endpointCount: 4, basePort: 0, controlPort: 0, certificateDirectory: directory });
  try {
    assert.equal(extra.endpoints.length, 4);
    await Promise.all(extra.endpoints.map(assertHealthy));
    const response = await fetch(extra.controlUrl);
    assert.equal((await response.json()).length, 4);
  } finally {
    await extra.close();
  }
});
