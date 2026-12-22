import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, Agent } from 'node:https';
import { performance } from 'node:perf_hooks';
import { generateCertificates, readCertificates } from '../simulator/certificates.js';
import { startSimulator } from '../simulator/server.js';

let directory, simulator, certificates, targets, agent;

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'api-simulator-'));
  generateCertificates(directory);
  certificates = readCertificates(directory);
  agent = new Agent({ keepAlive: true, ca: certificates.ca });
  simulator = await startSimulator({ certificates, basePort: 0, controlPort: 0 });
  targets = simulator.endpoints();
});

after(async () => {
  agent?.destroy();
  try { await simulator?.close(); }
  finally { if (directory) rmSync(directory, { recursive: true, force: true }); }
});

async function control(id, patch) {
  const url = simulator.controlUrl + '/control/endpoints' + (id ? '/' + id : '');
  const response = await fetch(url, patch === undefined ? {} : {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch)
  });
  return { status: response.status, body: await response.json() };
}

async function set(id, behavior, options = {}) {
  const result = await control(id, { behavior, ...options });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.behavior, behavior);
  assert.equal(result.body.url, targets[Number(id) - 1].url);
  return result.body;
}

function check(id, { deadline = 3000, trusted = true } = {}) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = request(targets[Number(id) - 1].url, {
      agent: trusted ? agent : false,
      signal: AbortSignal.timeout(deadline)
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode, body, elapsed: performance.now() - started
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function healthy(id) {
  await set(id, 'healthy');
  const response = await check(id);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { status: 'ok' });
}

test('three HTTPS targets, valid trusted JSON and separate control', async () => {
  const result = await control();
  assert.equal(result.status, 200);
  assert.equal(result.body.length, 3);
  assert.equal(new Set(targets.map(t => t.url)).size, 3);
  await Promise.all(targets.map(t => healthy(t.id)));
  await assert.rejects(check('1', { trusted: false }), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
});

test('real TCP refusal and recovery, even after keep-alive traffic', async () => {
  await healthy('1');
  await set('1', 'connection_failure');
  await assert.rejects(check('1'), { code: 'ECONNREFUSED' });
  assert.equal((await check('2')).status, 200);
  await healthy('1');
});

test('real TLS validation failure and recovery, even with session reuse', async () => {
  await healthy('1');
  await set('1', 'tls_failure');
  await assert.rejects(check('1'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  assert.equal((await check('2')).status, 200);
  await healthy('1');
});

test('response delay exceeds request deadline, then recovery', async () => {
  await set('1', 'timeout', { delayMs: 1500 });
  await assert.rejects(check('1', { deadline: 200 }), { code: 'ABORT_ERR' });
  await healthy('1');
});

test('unexpected HTTP status and body, then recovery', async () => {
  await set('1', 'http_failure', { statusCode: 503, body: '{"error":"unavailable"}' });
  const response = await check('1');
  assert.equal(response.status, 503);
  assert.deepEqual(JSON.parse(response.body), { error: 'unavailable' });
  await healthy('1');
});

test('slow response exceeds threshold but arrives before deadline, then recovery', async () => {
  await set('1', 'slow', { delayMs: 300 });
  const response = await check('1', { deadline: 2000 });
  assert.equal(response.status, 200);
  assert.ok(response.elapsed >= 250);
  assert.ok(response.elapsed < 2000);
  await healthy('1');
});

test('malformed JSON despite HTTP 200, then recovery', async () => {
  await set('1', 'invalid_format', { body: '{broken' });
  const response = await check('1');
  assert.equal(response.status, 200);
  assert.throws(() => JSON.parse(response.body), SyntaxError);
  await healthy('1');
});

test('three simultaneous distinct behaviors do not block or interfere', async () => {
  await set('1', 'slow', { delayMs: 900 });
  await set('2', 'http_failure');
  await healthy('3');
  let pending = true;
  const slowCheck = check('1').finally(() => { pending = false; });
  try {
    const [failed, good] = await Promise.all([check('2'), check('3')]);
    assert.equal(failed.status, 500);
    assert.equal(good.status, 200);
    assert.equal(pending, true);
    assert.equal((await control('1')).body.behavior, 'slow');
    assert.equal((await control('2')).body.behavior, 'http_failure');
  } finally {
    await slowCheck;
    await Promise.all(targets.map(t => healthy(t.id)));
  }
});

test('control remains available with all listeners stopped; direct TCP/TLS transitions', async () => {
  await Promise.all(targets.map(t => set(t.id, 'connection_failure')));
  assert.equal((await control()).body.length, 3);
  await Promise.all(targets.map(t => assert.rejects(check(t.id), { code: 'ECONNREFUSED' })));
  await set('1', 'tls_failure');
  await assert.rejects(check('1'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  await set('1', 'connection_failure');
  await assert.rejects(check('1'), { code: 'ECONNREFUSED' });
  await set('1', 'tls_failure');
  await set('1', 'http_failure');
  assert.equal((await check('1')).status, 500);
  await Promise.all(targets.map(t => healthy(t.id)));
});

test('invalid changes are rejected without mutating configuration', async () => {
  await healthy('1');
  for (const patch of [
    {}, { behavior: 'unknown' }, { behavior: 'slow', delayMs: -1 },
    { behavior: 'http_failure', statusCode: 200 }, { behavior: 'healthy', body: 'invalid' },
    { behavior: 'invalid_format', body: '{}' }, { behavior: 'tls_failure', delayMs: 10 },
    { behavior: null }, { unexpected: 123 }
  ]) assert.equal((await control('1', patch)).status, 400);
  assert.equal((await control('1')).body.behavior, 'healthy');
  assert.equal((await control('999')).status, 404);
  assert.equal((await check('1')).status, 200);
});

test('additional endpoints can be provisioned without altering default simulator', async () => {
  const extra = await startSimulator({ certificates, count: 5, basePort: 0, controlPort: 0 });
  try { assert.equal(extra.endpoints().length, 5); }
  finally { await extra.close(); }
  assert.equal((await control()).body.length, 3);
});
