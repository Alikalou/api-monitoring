import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { pool } from '../src/db.js';
import { Scheduler } from '../src/monitoring/scheduler.js';

function setup(t, rows, check) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const queries = t.mock.method(pool, 'query', async sql => ({
    rows: sql.includes('FROM endpoints') ? rows : []
  }));
  const checks = [];
  const scheduler = new Scheduler({
    now: Date.now,
    check: check ?? function (endpointId, signal, created) {
      const id = String(checks.length + 1);
      const { promise, resolve } = Promise.withResolvers();
      checks.push({ endpointId, signal, resolve });
      created(id);
      return promise;
    }
  });
  t.after(async () => {
    for (const check of checks) check.resolve();
    await scheduler.stop();
  });
  return { scheduler, checks, queries };
}

async function advance(t, ms) {
  t.mock.timers.tick(ms);
  await setImmediate();
}

test('independent checks use the latest interval and subtract the entire workflow duration', async t => {
  const first = { id: '1', enabled: true, interval_ms: 5000 };
  const second = { id: '2', enabled: true, interval_ms: 1000 };
  const { scheduler, checks } = setup(t, [first, second]);
  await Promise.all([scheduler.start(), scheduler.start()]);
  assert.deepEqual(checks.map(check => check.endpointId), ['1', '2']);

  first.interval_ms = 3000;
  await advance(t, 2000);
  assert.equal(checks.length, 2);
  checks[0].resolve();
  checks[1].resolve();
  await setImmediate();
  await advance(t, 1);
  assert.equal(checks[2].endpointId, '2');
  await advance(t, 998);
  assert.equal(checks.length, 3);
  await advance(t, 1);
  assert.equal(checks[3].endpointId, '1');
});

test('reconciliation replaces timers and drains disabled endpoints across re-enabling', async t => {
  const first = { id: '1', enabled: true, interval_ms: 5000 };
  const second = { id: '2', enabled: false, interval_ms: 1000 };
  const rows = [first, second];
  const { scheduler, checks } = setup(t, rows);
  await scheduler.start();
  checks[0].resolve();
  await setImmediate();
  first.interval_ms = 1000;
  second.enabled = true;
  await advance(t, 2000);
  assert.equal(checks[1].endpointId, '2');
  await advance(t, 999);
  assert.equal(checks.length, 2);
  await advance(t, 1);
  assert.equal(checks[2].endpointId, '1');

  second.enabled = false;
  rows.shift();
  await advance(t, 1000);
  assert.ok(checks.every(check => !check.signal.aborted));
  checks[2].resolve();
  second.enabled = true;
  await advance(t, 2000);
  assert.equal(checks.length, 3);
  checks[1].resolve();
  await setImmediate();
  await advance(t, 1);
  assert.equal(checks[3].endpointId, '2');
  second.enabled = false;
  await advance(t, 1999);
  checks[3].resolve();
  await setImmediate();
  await advance(t, 2000);
  assert.equal(checks.length, 4);
});

test('cancellation targets only the matching execution, including while draining', async t => {
  const config = { id: '1', enabled: true, interval_ms: 1000 };
  const { scheduler, checks } = setup(t, [config]);
  await scheduler.start();
  config.cancellation_execution_id = '1';
  await advance(t, 2000);
  assert.equal(checks[0].signal.aborted, true);
  checks[0].resolve();
  await setImmediate();
  await advance(t, 2000);
  assert.equal(checks[1].signal.aborted, false);
  config.enabled = false;
  config.cancellation_execution_id = '2';
  await advance(t, 2000);
  assert.equal(checks[1].signal.aborted, true);
});

test('disabling or deleting a scheduled endpoint clears its pending timer', async t => {
  const first = { id: '1', enabled: true, interval_ms: 3000 };
  const rows = [first, { id: '2', enabled: true, interval_ms: 3000 }];
  const { scheduler, checks } = setup(t, rows);
  await scheduler.start();
  for (const check of checks) check.resolve();
  await setImmediate();
  first.enabled = false;
  rows.pop();
  await advance(t, 2000);
  await advance(t, 1000);
  assert.equal(checks.length, 2);
});

test('poll and workflow failures preserve timers and allow retries', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  const check = t.mock.fn(async () => { throw new Error('Workflow failed'); });
  const { scheduler, queries } = setup(t, [{ id: '1', enabled: true, interval_ms: 3000 }], check);
  await scheduler.start();
  queries.mock.mockImplementationOnce(async () => { throw new Error('Poll failed'); });
  await advance(t, 2000);
  await advance(t, 1000);
  assert.equal(check.mock.callCount(), 2);
  assert.equal(errors.mock.callCount(), 3);
  await advance(t, 1000);
  assert.equal(queries.mock.callCount(), 4);
});

test('shutdown waits for active checks and ignores a late poll without overlapping polls', async t => {
  const rows = [{ id: '1', enabled: true, interval_ms: 1000 }];
  const { scheduler, checks, queries } = setup(t, rows);
  await scheduler.start();
  const poll = Promise.withResolvers();
  queries.mock.mockImplementationOnce(() => poll.promise);
  await advance(t, 2000);
  await advance(t, 6000);
  assert.equal(queries.mock.callCount(), 3);
  const stopped = scheduler.stop();
  assert.equal(scheduler.stop(), stopped);
  poll.resolve({ rows: [...rows, { id: '2', enabled: true, interval_ms: 1000 }] });
  await setImmediate();
  assert.equal(checks.length, 1);
  assert.equal(checks[0].signal.aborted, false);
  assert.equal(await Promise.race([stopped, Promise.resolve('pending')]), 'pending');
  checks[0].resolve();
  await stopped;
  await advance(t, 5000);
  assert.equal(queries.mock.callCount(), 3);
  assert.equal(checks.length, 1);
});
