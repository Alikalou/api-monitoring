import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import axios from 'axios';
import { pool } from '../src/db.js';
import { executeCheck } from '../src/monitoring/check-coordinator.js';

function fixture(t, options = {}) {
  const endpoint = {
    id: '1', enabled: true, url: 'http://example.test/health',
    http_method: 'GET', request_headers: {}, request_body: null,
    timeout_ms: 500, expected_status_code: 200, latency_threshold_ms: 250,
    expected_response_format: null, health_status: 'UNKNOWN',
    ...options.endpoint
  };
  const calls = [];
  const logs = [];
  const execution = { id: '2', endpoint_id: endpoint.id, execution_status: 'IN_PROGRESS' };
  const rows = (row) => ({ rows: row ? [row] : [] });
  function update(sql, values) {
    const fields = [...sql.matchAll(/(\w+) = \$\d+/g)].map((match) => match[1]).slice(0, values.length - 1);
    return Object.fromEntries(fields.map((field, index) => [field, values[index + 1]]));
  }

  t.mock.method(console, 'error', (message) => logs.push(message));
  t.mock.method(pool, 'query', async (sql, values) => {
    if (sql.startsWith('SELECT * FROM endpoints')) {
      calls.push('retrieve');
      return rows(options.missing ? null : endpoint);
    }
    if (sql.startsWith('INSERT INTO monitoring_executions')) {
      calls.push('create');
      if (options.creationError) throw options.creationError;
      return rows(execution);
    }
    assert.match(sql, /UPDATE monitoring_executions/);
    const changes = update(sql, values);
    calls.push(changes.execution_status);
    if (options.terminalError) throw options.terminalError;
    return rows({ ...execution, ...changes });
  });

  const client = {
    async query(sql, values) {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) {
        calls.push(sql);
        if (sql === 'BEGIN') options.onBegin?.();
        return rows();
      }
      if (sql.startsWith('UPDATE monitoring_executions')) {
        calls.push('execution update');
        assert.equal(values[0], execution.id);
        return rows(options.executionMissing ? null : { ...execution, ...update(sql, values) });
      }
      assert.match(sql, /UPDATE endpoints/);
      calls.push('endpoint update');
      assert.equal(values[0], endpoint.id);
      if (options.stateError) throw options.stateError;
      const changes = update(sql, values);
      options.onStateUpdate?.(changes);
      return rows({ ...endpoint, ...changes });
    },
    release(error) {
      calls.push('release');
      assert.equal(error, undefined);
    }
  };

  t.mock.method(pool, 'connect', async () => {
    calls.push('connect');
    return client;
  });
  t.mock.method(axios, 'request', options.request ?? (async () => {
    calls.push('request');
    return {
      status: options.status ?? 200,
      headers: { toJSON: () => ({}) },
      data: Readable.from([Buffer.from('{}')])
    };
  }));
  return { calls, logs };
}

for (const [name, previous, status, expected, codes] of [
  ['healthy', 'UNKNOWN', 200, 'HEALTHY', []],
  ['unhealthy', 'HEALTHY', 503, 'UNHEALTHY', ['AF-05']],
  ['recovery', 'UNHEALTHY', 200, 'HEALTHY', []],
  ['unchanged', 'HEALTHY', 200, 'HEALTHY', []]
]) {
  test('completes ' + name + ' execution atomically', async (t) => {
    let state;
    const { calls, logs } = fixture(t, {
      endpoint: { health_status: previous }, status,
      onStateUpdate: (update) => { state = update; }
    });
    const result = await executeCheck('1', undefined, {
      onExecutionStarted: (id) => { assert.equal(id, '2'); calls.push('register'); }
    });
    assert.deepEqual(calls, ['retrieve', 'create', 'register', 'request', 'connect', 'BEGIN',
      'execution update', 'endpoint update', 'COMMIT', 'release']);
    assert.equal(result.execution_status, 'COMPLETED');
    assert.equal(result.resulting_health_status, expected);
    assert.equal(result.response_status_code, status);
    assert.ok(Number.isInteger(result.response_latency_ms));
    assert.deepEqual(result.failure_codes, codes);
    assert.equal(state.health_status, expected);
    assert.deepEqual(state.active_failure_codes, codes);
    assert.equal(state.last_completed_at, result.finished_at);
    assert.equal(Object.hasOwn(state, 'last_transition_at'), previous !== expected);
    if (previous !== expected) assert.equal(state.last_transition_at, result.finished_at);
    assert.deepEqual(logs, []);
  });
}

test('skips a disabled endpoint without creating an execution', async (t) => {
  const { calls } = fixture(t, { endpoint: { enabled: false } });
  assert.equal(await executeCheck('1'), null);
  assert.deepEqual(calls, ['retrieve']);
});

test('skips a missing endpoint', async (t) => {
  const { calls } = fixture(t, { missing: true });
  assert.equal(await executeCheck('1'), null);
  assert.deepEqual(calls, ['retrieve']);
});

test('manual cancellation terminates without updating endpoint health', async (t) => {
  const controller = new AbortController();
  const { calls } = fixture(t, {
    request: ({ signal }) => new Promise((resolve, reject) => {
      queueMicrotask(() => controller.abort());
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })
  });
  const result = await executeCheck('1', controller.signal);
  assert.equal(result.execution_status, 'CANCELLED');
  assert.deepEqual(calls, ['retrieve', 'create', 'CANCELLED']);
});

test('a request timeout completes normally as AF-04', async (t) => {
  const { calls } = fixture(t, {
    endpoint: { timeout_ms: 10 },
    request: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })
  });
  const result = await executeCheck('1');
  assert.equal(result.execution_status, 'COMPLETED');
  assert.equal(result.resulting_health_status, 'UNHEALTHY');
  assert.equal(result.response_status_code, null);
  assert.equal(result.response_latency_ms, null);
  assert.deepEqual(result.failure_codes, ['AF-04']);
  assert.ok(calls.includes('COMMIT'));
});

test('cancellation during finalization does not alter completion', async (t) => {
  const controller = new AbortController();
  const { calls } = fixture(t, { onBegin: () => controller.abort() });
  const result = await executeCheck('1', controller.signal);
  assert.equal(result.execution_status, 'COMPLETED');
  assert.ok(controller.signal.aborted);
  assert.ok(!calls.includes('CANCELLED'));
});

test('an internal classifier exception produces FAILED with no health update', async (t) => {
  const { calls, logs } = fixture(t, { endpoint: { expected_response_format: 'xml' } });
  const result = await executeCheck('1');
  assert.equal(result.execution_status, 'FAILED');
  assert.match(result.execution_error, /failure classification/);
  assert.deepEqual(calls, ['retrieve', 'create', 'request', 'FAILED']);
  assert.equal(logs.length, 1);
});

test('unrelated exception remains FAILED even if the signal was aborted', async (t) => {
  const controller = new AbortController();
  const { calls } = fixture(t, { endpoint: { url: 'invalid' } });
  const result = await executeCheck('1', controller.signal, {
    onExecutionStarted: () => controller.abort()
  });
  assert.equal(result.execution_status, 'FAILED');
  assert.deepEqual(calls, ['retrieve', 'create', 'FAILED']);
});

test('result persistence failure rolls back both updates and records FAILED', async (t) => {
  const { calls, logs } = fixture(t, {
    stateError: Object.assign(new Error('invalid'), { code: '23514' })
  });
  const result = await executeCheck('1');
  assert.equal(result.execution_status, 'FAILED');
  assert.match(result.execution_error, /23514/);
  assert.deepEqual(calls.slice(-5), ['execution update', 'endpoint update', 'ROLLBACK', 'release', 'FAILED']);
  assert.equal(logs.length, 1);
});

test('does not update health when the execution row is already terminal', async (t) => {
  const { calls } = fixture(t, { executionMissing: true, terminalError: new Error('not active') });
  await assert.rejects(executeCheck('1'), AggregateError);
  assert.ok(calls.includes('ROLLBACK'));
  assert.ok(!calls.includes('endpoint update'));
});

test('terminal persistence failure logs both errors and rejects', async (t) => {
  const { calls, logs } = fixture(t, {
    endpoint: { expected_response_format: 'xml' },
    terminalError: Object.assign(new Error('unavailable'), { code: 'ECONNREFUSED' })
  });
  await assert.rejects(executeCheck('1'), (error) => error instanceof AggregateError && error.errors.length === 2);
  assert.deepEqual(calls, ['retrieve', 'create', 'request', 'FAILED']);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /failure classification/);
  assert.match(logs[1], /ECONNREFUSED/);
});

test('creation failure is logged without attempting to update an unknown execution', async (t) => {
  const { calls, logs } = fixture(t, {
    creationError: Object.assign(new Error('duplicate'), { code: '23505' })
  });
  await assert.rejects(executeCheck('1'), { code: '23505' });
  assert.deepEqual(calls, ['retrieve', 'create']);
  assert.match(logs[0], /23505/);
});

test('cancellation persistence failure remains unresolved for startup reconciliation', async (t) => {
  const controller = new AbortController();
  const { calls, logs } = fixture(t, {
    terminalError: Object.assign(new Error('unavailable'), { code: 'ECONNREFUSED' })
  });
  await assert.rejects(executeCheck('1', controller.signal, {
    onExecutionStarted: () => controller.abort()
  }), { code: 'ECONNREFUSED' });
  assert.deepEqual(calls, ['retrieve', 'create', 'CANCELLED']);
  assert.match(logs[0], /cancellation persistence/);
});

test('a timeout remains AF-04 even when the caller subsequently aborts', async (t) => {
  const controller = new AbortController();
  fixture(t, {
    endpoint: { timeout_ms: 10 },
    request: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        controller.abort();
        reject(new Error('deadline reached'));
      }, { once: true });
    })
  });
  const result = await executeCheck('1', controller.signal);
  assert.equal(result.execution_status, 'COMPLETED');
  assert.deepEqual(result.failure_codes, ['AF-04']);
});

test('transport observations complete normally without response fields', async (t) => {
  fixture(t, {
    request: async () => {
      throw Object.assign(new Error('DNS lookup failed'), { code: 'ENOTFOUND' });
    }
  });
  const result = await executeCheck('1');
  assert.equal(result.execution_status, 'COMPLETED');
  assert.deepEqual(result.failure_codes, ['AF-01']);
  assert.equal(result.response_status_code, null);
  assert.equal(result.response_latency_ms, null);
});

test('does not create a record when cancelled before the check starts', async (t) => {
  const controller = new AbortController();
  controller.abort();
  const { calls } = fixture(t);
  assert.equal(await executeCheck('1', controller.signal), null);
  assert.deepEqual(calls, ['retrieve']);
});
