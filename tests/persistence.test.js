import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pool } from '../src/db.js';
import {
  createEndpoint,
  getEndpoints,
  getEndpointById,
  getEnabledEndpoints,
  updateEndpoint,
  deleteEndpoint
} from '../src/repositories/endpoints.js';
import {
  createExecution,
  updateExecution,
  getExecutionById,
  getExecutionsByEndpointId,
  getInProgressExecutions
} from '../src/repositories/executions.js';

const testDatabase = 'api_monitoring_test';
let ready = false;

async function resetDatabase() {
  await pool.query('TRUNCATE monitoring_executions, endpoints');
}

before(async () => {
  // Fail closed before migrating or deleting data.
  assert.equal(process.env.PGDATABASE, testDatabase);
  assert.ok(['localhost', '127.0.0.1', '::1'].includes(process.env.PGHOST),
    'Integration tests require a local PostgreSQL server');

  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, testDatabase);

  // The existing migration runner owns and closes its pool.
  execFileSync(process.execPath, [
    fileURLToPath(new URL('../src/migrate.js', import.meta.url))
  ], { env: process.env, stdio: 'inherit' });

  ready = true;
});

beforeEach(async () => {
  assert.ok(ready, 'Test database setup did not complete');
  await resetDatabase();
});

after(async () => {
  try {
    if (ready) await resetDatabase();
  } finally {
    await pool.end();
  }
});

const start = new Date('2026-01-01T12:00:00Z');
const finish = new Date('2026-01-01T12:00:01Z');

function endpointConfig(overrides = {}) {
  return {
    name: 'Integration test API',
    url: 'http://localhost:8080/health',
    http_method: 'GET',
    interval_ms: 30000,
    timeout_ms: 5000,
    expected_status_code: 200,
    latency_threshold_ms: 1000,
    ...overrides
  };
}

async function startExecution(endpointId, startedAt = start) {
  return createExecution({ endpoint_id: endpointId, started_at: startedAt });
}

function completed(overrides = {}) {
  return {
    execution_status: 'COMPLETED',
    finished_at: finish,
    resulting_health_status: 'HEALTHY',
    response_status_code: 200,
    response_latency_ms: 50,
    ...overrides
  };
}

// Seed finalized history independently of updateExecution so a defective update
// query cannot prevent testing history retrieval or deletion constraints.
async function seedCompleted(endpointId, startedAt) {
  const { rows } = await pool.query(
    `INSERT INTO monitoring_executions
       (endpoint_id, started_at, finished_at, execution_status, resulting_health_status)
     VALUES ($1, $2, $2, 'COMPLETED', 'HEALTHY')
     RETURNING *`,
    [endpointId, startedAt]
  );
  return rows[0];
}

test('endpoint creation and retrieval preserve configuration and defaults', async () => {
  const config = endpointConfig({
    name: "O'Reilly API",
    request_headers: { Accept: 'application/json', 'X-Test': 'value' },
    request_body: 'test body'
  });
  const row = await createEndpoint(config);
  const stored = await getEndpointById(row.id);
  for (const [key, value] of Object.entries(config)) {
    assert.deepEqual(stored[key], value);
  }
  assert.equal(stored.enabled, true);
  assert.equal(stored.health_status, 'UNKNOWN');
  assert.deepEqual(stored.active_failure_codes, []);
  assert.equal(stored.last_completed_at, null);
  assert.deepEqual(await getEndpoints(), [stored]);
  assert.equal(await getEndpointById('0'), null);
});

test('enabled endpoint retrieval excludes disabled endpoints', async () => {
  const enabled = await createEndpoint(endpointConfig());
  await createEndpoint(endpointConfig({ enabled: false }));
  assert.deepEqual((await getEnabledEndpoints()).map(row => row.id), [enabled.id]);
  assert.equal((await getEndpoints()).length, 2);
});

test('endpoint update changes only supplied fields and serializes headers', async () => {
  const row = await createEndpoint(endpointConfig());
  const changes = { name: 'Changed', enabled: false, request_headers: { 'X-New': 'value' } };
  const updated = await updateEndpoint(row.id, changes);
  assert.deepEqual(updated, { ...row, ...changes });
  assert.deepEqual(await getEndpointById(row.id), updated);
  assert.equal(await updateEndpoint('0', { enabled: false }), null);
});

test('endpoint input validation rejects empty, unknown and undefined fields', async () => {
  const row = await createEndpoint(endpointConfig());
  for (const invalid of [{}, { unknown: true }, { enabled: false, name: undefined }]) {
    await assert.rejects(createEndpoint(invalid), TypeError);
    await assert.rejects(updateEndpoint(row.id, invalid), TypeError);
  }
  assert.deepEqual(await getEndpoints(), [row]);
});

test('database rejects invalid endpoint configurations', async () => {
  await assert.rejects(createEndpoint(endpointConfig({ interval_ms: 0 })), {
    code: '23514', constraint: 'endpoints_interval_check'
  });
  await assert.rejects(createEndpoint(endpointConfig({ request_headers: [] })), {
    code: '23514', constraint: 'endpoints_request_headers_check'
  });
  assert.deepEqual(await getEndpoints(), []);
});

test('enabled endpoints cannot be deleted; disabled inactive endpoints can', async () => {
  const row = await createEndpoint(endpointConfig());
  await assert.rejects(deleteEndpoint(row.id), { code: '23514' });
  assert.ok(await getEndpointById(row.id));
  await updateEndpoint(row.id, { enabled: false });
  assert.equal(await deleteEndpoint(row.id), true);
  assert.equal(await getEndpointById(row.id), null);
  assert.equal(await deleteEndpoint(row.id), false);
});

test('execution creation defaults to IN_PROGRESS and is retrievable', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  assert.equal(execution.endpoint_id, endpoint.id);
  assert.equal(execution.execution_status, 'IN_PROGRESS');
  assert.deepEqual(execution.started_at, start);
  assert.equal(execution.finished_at, null);
  assert.deepEqual(execution.failure_codes, []);
  assert.equal(execution.resulting_health_status, null);
  assert.equal(execution.execution_error, null);
  assert.deepEqual(await getExecutionById(execution.id), execution);
  assert.equal(await getExecutionById('0'), null);
});

test('completed execution persists an unhealthy result and failure codes', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const changes = completed({
    resulting_health_status: 'UNHEALTHY',
    response_status_code: 500,
    response_latency_ms: 1500,
    failure_codes: ['AF-05', 'AF-06']
  });
  const updated = await updateExecution(execution.id, changes);
  assert.deepEqual(updated, { ...execution, ...changes });
  assert.deepEqual(await getExecutionById(execution.id), updated);
});

test('failed execution persists error information', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const changes = {
    execution_status: 'FAILED',
    finished_at: finish,
    execution_error: 'Application interrupted'
  };
  assert.deepEqual(await updateExecution(execution.id, changes), { ...execution, ...changes });
  assert.deepEqual(await getExecutionById(execution.id), { ...execution, ...changes });
});

test('cancellation request and final cancellation are persisted', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const request = { cancellation_requested_at: start };
  const requested = await updateExecution(execution.id, request);
  assert.equal(requested.execution_status, 'IN_PROGRESS');
  assert.deepEqual(requested.cancellation_requested_at, start);
  const changes = { execution_status: 'CANCELLED', finished_at: finish };
  const result = await updateExecution(execution.id, changes);
  assert.deepEqual(result, { ...execution, ...request, ...changes });
  assert.deepEqual(await getExecutionById(execution.id), result);
});

test('a finalized execution cannot be overwritten', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await seedCompleted(endpoint.id, start);
  assert.equal(await updateExecution(execution.id, {
    execution_status: 'FAILED', execution_error: 'Late update'
  }), null);
  assert.deepEqual(await getExecutionById(execution.id), execution);
  assert.equal(await updateExecution('0', { response_latency_ms: 1 }), null);
});

test('execution input validation rejects invalid fields and missing arguments', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  for (const invalid of [
    {}, { endpoint_id: endpoint.id }, { endpoint_id: endpoint.id, started_at: undefined },
    { endpoint_id: endpoint.id, started_at: start, execution_status: 'FAILED' }
  ]) {
    await assert.rejects(createExecution(invalid), TypeError);
  }
  for (const invalid of [{}, { endpoint_id: endpoint.id }, { finished_at: undefined }]) {
    await assert.rejects(updateExecution(execution.id, invalid), TypeError);
  }
  await assert.rejects(updateExecution(undefined, { response_latency_ms: 5 }), TypeError);
  await assert.rejects(getExecutionById(undefined), TypeError);
  await assert.rejects(getExecutionsByEndpointId(undefined), TypeError);
  await assert.rejects(getExecutionsByEndpointId(endpoint.id, { limit: undefined }), TypeError);
  await assert.rejects(getExecutionsByEndpointId(endpoint.id, { unknown: true }), TypeError);
  assert.deepEqual(await getExecutionById(execution.id), execution);
});

test('database rejects invalid execution states and failure codes', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  await assert.rejects(updateExecution(execution.id, { execution_status: 'FAILED' }), {
    code: '23514'
  });
  await assert.rejects(updateExecution(execution.id, completed({
    resulting_health_status: 'UNHEALTHY', failure_codes: ['AF-99']
  })), { code: '23514', constraint: 'monitoring_executions_failure_codes_check' });
  await assert.rejects(updateExecution(execution.id, completed({
    resulting_health_status: 'UNHEALTHY', failure_codes: []
  })), { code: '23514', constraint: 'monitoring_executions_result_check' });
  assert.deepEqual(await getExecutionById(execution.id), execution);
});

test('history is endpoint-scoped, newest-first, and supports time bounds and paging', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const other = await createEndpoint(endpointConfig());
  const t1 = start;
  const t2 = new Date(start.getTime() + 60000);
  const t3 = new Date(start.getTime() + 120000);
  const first = await seedCompleted(endpoint.id, t1);
  const second = await seedCompleted(endpoint.id, t2);
  const tied = await seedCompleted(endpoint.id, t2);
  const latest = await startExecution(endpoint.id, t3);
  await seedCompleted(other.id, t3);

  const ids = rows => rows.map(row => row.id);
  assert.deepEqual(ids(await getExecutionsByEndpointId(endpoint.id)),
    [latest.id, tied.id, second.id, first.id]);
  assert.deepEqual(ids(await getExecutionsByEndpointId(endpoint.id, { from: t2, to: t3 })),
    [tied.id, second.id]);
  assert.deepEqual(ids(await getExecutionsByEndpointId(endpoint.id, { limit: 2, offset: 1 })),
    [tied.id, second.id]);
  assert.deepEqual(await getExecutionsByEndpointId('0'), []);
});

test('restart recovery retrieves only IN_PROGRESS executions in start order', async () => {
  const a = await createEndpoint(endpointConfig());
  const b = await createEndpoint(endpointConfig());
  await seedCompleted(a.id, start);
  const later = await startExecution(a.id, finish);
  const earlier = await startExecution(b.id, start);
  assert.deepEqual((await getInProgressExecutions()).map(row => row.id),
    [earlier.id, later.id]);
});

test('database prevents two IN_PROGRESS executions for a single endpoint', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const results = await Promise.allSettled([
    startExecution(endpoint.id), startExecution(endpoint.id, finish)
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.equal(rejected.reason.code, '23505');
  assert.equal(rejected.reason.constraint, 'monitoring_executions_one_in_progress_idx');
  assert.equal((await getInProgressExecutions()).length, 1);
});

test('disabled endpoint with an active execution cannot be deleted', async () => {
  const endpoint = await createEndpoint(endpointConfig({ enabled: false }));
  const execution = await startExecution(endpoint.id);
  await assert.rejects(deleteEndpoint(endpoint.id), { code: '23514' });
  assert.ok(await getExecutionById(execution.id));
  assert.ok(await getEndpointById(endpoint.id));
});

test('deleting an eligible endpoint cascades to its finalized execution history', async () => {
  const endpoint = await createEndpoint(endpointConfig({ enabled: false }));
  const execution = await seedCompleted(endpoint.id, start);
  assert.equal(await deleteEndpoint(endpoint.id), true);
  assert.equal(await getExecutionById(execution.id), null);
});

test('transaction commit makes update visible through another pooled connection', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await updateExecution(execution.id, completed(), client);
    assert.equal(updated.execution_status, 'COMPLETED');
    assert.equal((await getExecutionById(execution.id)).execution_status, 'IN_PROGRESS');
    await client.query('COMMIT');
    assert.equal((await getExecutionById(execution.id)).execution_status, 'COMPLETED');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

test('transaction rollback leaves the execution unchanged', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await updateExecution(execution.id, completed(), client);
    assert.equal(updated.execution_status, 'COMPLETED');
  } finally {
    await client.query('ROLLBACK').finally(() => client.release());
  }
  assert.deepEqual(await getExecutionById(execution.id), execution);
});
