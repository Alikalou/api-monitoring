import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../src/monitoring/scheduler.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, initial = [{ id: '1', interval_ms: 10000 }], unresolved = []) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const state = {
    schedules: initial, executions: unresolved, attempts: [],
    updates: [], errors: [], polls: 0, progressReads: 0
  };
  const scheduler = createScheduler({
    getEnabledEndpointSchedules: async () => {
      state.polls++;
      if (state.readError) throw state.readError;
      return state.readGate ? state.readGate.promise : state.schedules;
    },
    getInProgressExecutions: async () => {
      state.progressReads++;
      return state.executions;
    },
    updateExecution: async (id, changes) => {
      state.updates.push({ id, ...changes });
      state.executions = state.executions.filter((row) => row.id !== id);
    },
    coordinateCheck: (id, signal, onExecutionCreated) => {
      const completion = deferred();
      const executionId = String(state.attempts.length + 1);
      state.attempts.push({ id, executionId, signal, start: Date.now(), ...completion });
      onExecutionCreated(executionId);
      return completion.promise;
    },
    now: Date.now,
    onError: (error) => state.errors.push(error)
  });
  async function tick(ms) {
    t.mock.timers.tick(ms);
    await flush();
  }
  async function finish(index) {
    state.attempts[index].resolve();
    await flush();
  }
  // Ensure failed assertions do not leave active work or timers running.
  t.after(async () => {
    const stopping = scheduler.stop();
    state.readGate?.resolve([]);
    for (const attempt of state.attempts) attempt.resolve();
    await stopping;
  });
  return { state, scheduler, tick, finish };
}

test('starts enabled endpoints independently and compensates for workflow duration', async (t) => {
  const { state, scheduler, tick, finish } = setup(t, [
    { id: '1', interval_ms: 10000 },
    { id: '2', interval_ms: 6000 }
  ]);
  await scheduler.start();
  assert.deepEqual(state.attempts.map((a) => a.id), ['1', '2']);
  await tick(2000);
  await finish(0);
  await finish(1);
  await tick(3999);
  assert.equal(state.attempts.length, 2);
  await tick(1);
  assert.deepEqual([state.attempts[2].id, state.attempts[2].start], ['2', 6000]);
  await tick(4000);
  assert.deepEqual([state.attempts[3].id, state.attempts[3].start], ['1', 10000]);
});

test('never overlaps a long workflow and starts a successor without intentional delay', async (t) => {
  const { state, scheduler, tick, finish } = setup(t, [{ id: '1', interval_ms: 1000 }]);
  await scheduler.start();
  await tick(4000);
  assert.equal(state.attempts.length, 1);
  await finish(0);
  await tick(1);
  assert.equal(state.attempts.length, 2);
  assert.ok(state.attempts[1].start <= 4001);
});

test('replaces a scheduled timer from the time of reconciliation', async (t) => {
  const { state, scheduler, tick, finish } = setup(t);
  await scheduler.start();
  await finish(0);
  state.schedules = [{ id: '1', interval_ms: 3000 }];
  await tick(2000);
  await tick(2999);
  assert.equal(state.attempts.length, 1);
  await tick(1);
  assert.equal(state.attempts[1].start, 5000);
});

test('applies new interval after active workflow finishes', async (t) => {
  const { state, scheduler, tick, finish } = setup(t);
  await scheduler.start();
  state.schedules = [{ id: '1', interval_ms: 5000 }];
  await tick(2000);
  assert.equal(state.attempts.length, 1);
  await finish(0);
  await tick(2999);
  assert.equal(state.attempts.length, 1);
  await tick(1);
  assert.equal(state.attempts[1].start, 5000);
});

test('discovers new enabled endpoints and removes pending timers for disabled or deleted endpoints', async (t) => {
  const { state, scheduler, tick, finish } = setup(t);
  await scheduler.start();
  await finish(0);
  state.schedules = [{ id: '2', interval_ms: 20000 }];
  await tick(2000);
  assert.deepEqual(state.attempts.map((a) => a.id), ['1', '2']);
  await tick(10000);
  assert.equal(state.attempts.length, 2);
  state.schedules.push({ id: '1', interval_ms: 10000 });
  await tick(2000);
  assert.deepEqual(state.attempts.map((a) => a.id), ['1', '2', '1']);
});

test('allows a disabled active workflow to drain without rescheduling', async (t) => {
  const { state, scheduler, tick, finish } = setup(t);
  await scheduler.start();
  state.schedules = [];
  await tick(2000);
  assert.equal(state.attempts[0].signal.aborted, false);
  await finish(0);
  await tick(20000);
  assert.equal(state.attempts.length, 1);
});

test('re-enables a draining endpoint without starting a duplicate workflow', async (t) => {
  const { state, scheduler, tick, finish } = setup(t);
  await scheduler.start();
  state.schedules = [];
  await tick(2000);
  state.schedules = [{ id: '1', interval_ms: 6000 }];
  await tick(2000);
  assert.equal(state.attempts.length, 1);
  await finish(0);
  await tick(2000);
  assert.equal(state.attempts[1].start, 6000);
});

test('cancels only the matching execution, including while draining', async (t) => {
  const { state, scheduler, tick, finish } = setup(t);
  await scheduler.start();
  state.schedules = [];
  state.executions = [
    { id: 'unrelated', endpoint_id: '1', cancellation_requested_at: new Date() }
  ];
  await tick(2000);
  assert.equal(state.attempts[0].signal.aborted, false);
  state.executions = [
    { id: '1', endpoint_id: '1', cancellation_requested_at: new Date() }
  ];
  await tick(2000);
  assert.equal(state.attempts[0].signal.aborted, true);
  await finish(0);
  state.schedules = [{ id: '1', interval_ms: 10000 }];
  await tick(2000);
  assert.equal(state.attempts.length, 2);
  assert.equal(state.attempts[1].signal.aborted, false);
});

test('marks unresolved executions FAILED before starting checks', async (t) => {
  const { state, scheduler } = setup(t, [{ id: '1', interval_ms: 10000 }], [
    { id: 'old', endpoint_id: '1', started_at: new Date(10), cancellation_requested_at: new Date(20) }
  ]);
  await scheduler.start();
  assert.equal(state.updates.length, 1);
  assert.equal(state.updates[0].id, 'old');
  assert.equal(state.updates[0].execution_status, 'FAILED');
  assert.equal(state.updates[0].finished_at.getTime(), 20);
  assert.ok(state.updates[0].execution_error);
  assert.equal(state.attempts.length, 1);
});

test('gracefully drains active work, clears timers and prevents further polling', async (t) => {
  const { state, scheduler, tick, finish } = setup(t, [
    { id: '1', interval_ms: 10000 },
    { id: '2', interval_ms: 10000 }
  ]);
  await scheduler.start();
  await finish(0);
  let stopped = false;
  const stopping = scheduler.stop().then(() => { stopped = true; });
  await tick(20000);
  assert.equal(stopped, false);
  assert.equal(state.attempts[1].signal.aborted, false);
  assert.equal(state.attempts.length, 2);
  assert.equal(state.polls, 1);
  await finish(1);
  await stopping;
  assert.equal(stopped, true);
  assert.equal(state.attempts.length, 2);
});

test('does not apply an in-flight polling result during shutdown', async (t) => {
  const { state, scheduler, tick, finish } = setup(t);
  await scheduler.start();
  await finish(0);
  state.readGate = deferred();
  await tick(2000);
  const stopping = scheduler.stop();
  state.readGate.resolve([{ id: '2', interval_ms: 10000 }]);
  await stopping;
  assert.equal(state.attempts.length, 1);
});

test('does not overlap reconciliation polls and keeps schedules on failed reads', async (t) => {
  const { state, scheduler, tick, finish } = setup(t);
  await scheduler.start();
  await finish(0);
  state.readGate = deferred();
  await tick(2000);
  await tick(4000);
  assert.equal(state.polls, 2);
  state.readGate.reject(new Error('temporary database failure'));
  state.readGate = undefined;
  await flush();
  assert.equal(state.errors.length, 1);
  await tick(2000);
  assert.equal(state.polls, 3);
  await tick(2000);
  assert.equal(state.attempts[1].start, 10000);
});

test('logs coordinator errors and retains the scheduling lifecycle', async (t) => {
  const { state, scheduler, tick } = setup(t);
  await scheduler.start();
  state.attempts[0].reject(new Error('coordinator failed'));
  await flush();
  assert.equal(state.errors.length, 1);
  await tick(10000);
  assert.equal(state.attempts.length, 2);
});
