import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import axios from 'axios';
import { Readable } from 'node:stream';
import { coordinateCheck } from '../src/monitoring/check-coordinator.js';
import { Scheduler } from '../src/monitoring/scheduler.js';
import { pool } from '../src/db.js';
import {
  createEndpoint,
  getEndpoints,
  getEndpointById,
  getEnabledEndpoints,
  archiveEndpoint,
  restoreEndpoint,
  lockEndpointById,
  getMonitoringConfigAndCancellationRequests,
  updateEndpointConfiguration,
  updateEndpointOperationalState,
  deleteEndpoint
} from '../src/repositories/endpoints.js';
import {
  createExecution,
  updateExecution,
  getExecutionById,
  getExecutionsByEndpointId,
  getExecutions,
  getActiveExecutionByEndpointId,
  getInProgressExecutions
} from '../src/repositories/executions.js';
import {
  createManualExecutionRequest,
  getManualExecutionRequestById,
  getPendingManualExecutionRequestByEndpointId,
  getPendingManualExecutionRequests,
  acceptManualExecutionRequest,
  rejectManualExecutionRequest
} from '../src/repositories/manual-execution-requests.js';

const database = process.env.PGDATABASE;
if (!/^api_monitoring_test_[a-f0-9]{32}$/.test(database ?? '')) {
  throw new Error('Run the integration suite using npm test');
}

let verifiedDatabase = false;

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, database);
  const migrations = await pool.query('SELECT name FROM schema_migrations');
  assert.ok(migrations.rows.some(({ name }) => name === '001_initial.sql'));
  verifiedDatabase = true;
});

afterEach(async () => {
  if (verifiedDatabase) {
    await pool.query('TRUNCATE manual_execution_requests, monitoring_executions, endpoints RESTART IDENTITY');
  }
});

after(async () => {
  await pool.end();
});

function endpointConfig(overrides = {}) {
  return {
    name: 'Test endpoint',
    url: 'https://example.test/health',
    http_method: 'GET',
    interval_ms: 1000,
    timeout_ms: 500,
    expected_status_code: 200,
    latency_threshold_ms: 250,
    ...overrides
  };
}

function time(seconds = 0) {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
}

function startExecution(endpointId, startedAt = time()) {
  return createExecution({ endpoint_id: endpointId, started_at: startedAt });
}

function healthyResult(finishedAt = time(1)) {
  return {
    execution_status: 'COMPLETED',
    finished_at: finishedAt,
    resulting_health_status: 'HEALTHY',
    response_status_code: 200,
    response_latency_ms: 12
  };
}

test('scheduler: recovers interrupted executions before checking enabled endpoints', async (t) => {
  const enabled = await createEndpoint(endpointConfig());
  const disabled = await createEndpoint(endpointConfig({ enabled: false }));
  const completed = await startExecution(enabled.id);
  await updateExecution(completed.id, healthyResult());
  await updateEndpointOperationalState(enabled.id, {
    health_status: 'HEALTHY',
    active_failure_codes: [],
    last_completed_at: time(1),
    last_transition_at: time(1)
  });
  const interrupted = await startExecution(enabled.id, time(2));
  const draining = await startExecution(disabled.id);
  await updateExecution(draining.id, { cancellation_requested_at: time(1) });
  const before = await getEndpoints();
  const checks = [];
  const scheduler = new Scheduler({
    async check(id) {
      checks.push({ id, unresolved: await getInProgressExecutions() });
    }
  });
  t.after(() => scheduler.stop());

  await scheduler.start();
  await scheduler.stop();
  assert.deepEqual(checks, [{ id: enabled.id, unresolved: [] }]);
  assert.deepEqual(await getEndpoints(), before);
  for (const execution of [interrupted, draining]) {
    const recovered = await getExecutionById(execution.id);
    assert.equal(recovered.execution_status, 'FAILED');
    assert.ok(recovered.execution_error);
    assert.ok(recovered.finished_at >= recovered.started_at);
  }
  assert.equal((await getExecutionById(completed.id)).execution_status, 'COMPLETED');
});

test('scheduler: reads cancellation requests for active executions on disabled endpoints', async () => {
  const endpoint = await createEndpoint(endpointConfig({ enabled: false }));
  const execution = await startExecution(endpoint.id);
  await updateExecution(execution.id, { cancellation_requested_at: time(1) });
  const [config] = await getMonitoringConfigAndCancellationRequests();
  assert.equal(config.cancellation_execution_id, execution.id);
  await updateExecution(execution.id, { execution_status: 'CANCELLED', finished_at: time(2) });
  const [finished] = await getMonitoringConfigAndCancellationRequests();
  assert.equal(finished.cancellation_execution_id, null);
});

test('migration: existing enabled and disabled endpoints remain unarchived', async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE SCHEMA upgrade_test');
    await client.query('SET LOCAL search_path TO upgrade_test');
    for (const name of ['001_initial.sql', '002_extend_failure_taxonomy.sql']) {
      await client.query(await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
    }
    await client.query(`
      INSERT INTO endpoints (name, url, http_method, interval_ms, timeout_ms,
        expected_status_code, latency_threshold_ms, enabled)
      VALUES ('Enabled', 'https://example.test', 'GET', 1000, 500, 200, 250, true),
             ('Disabled', 'https://example.test', 'GET', 1000, 500, 200, 250, false)
    `);
    const migration = new URL('../migrations/003_endpoint_archiving_and_manual_requests.sql', import.meta.url);
    await client.query(await readFile(migration, 'utf8'));
    const { rows } = await client.query('SELECT enabled, archived_at FROM endpoints ORDER BY id');
    assert.deepEqual(rows, [
      { enabled: true, archived_at: null },
      { enabled: false, archived_at: null }
    ]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('endpoints: archived endpoints must be disabled', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const violation = { code: '23514', constraint: 'endpoints_archived_enabled_check' };
  await assert.rejects(
    pool.query('UPDATE endpoints SET archived_at = now() WHERE id = $1', [endpoint.id]),
    violation
  );
  await pool.query('UPDATE endpoints SET enabled = false, archived_at = now() WHERE id = $1', [endpoint.id]);
  await assert.rejects(updateEndpointConfiguration(endpoint.id, { enabled: true }), violation);
});

test('endpoints: creation, defaults, retrieval and missing records', async () => {
  const config = endpointConfig({ name: "Endpoint'; --" });
  const endpoint = await createEndpoint(config);

  assert.equal(typeof endpoint.id, 'string');
  for (const [field, value] of Object.entries(config)) {
    assert.equal(endpoint[field], value);
  }
  assert.equal(endpoint.enabled, true);
  assert.equal(endpoint.archived_at, null);
  assert.deepEqual(endpoint.request_headers, {});
  assert.equal(endpoint.request_body, null);
  assert.equal(endpoint.expected_response_format, null);
  assert.equal(endpoint.health_status, 'UNKNOWN');
  assert.deepEqual(endpoint.active_failure_codes, []);
  assert.equal(endpoint.last_completed_at, null);
  assert.equal(endpoint.last_transition_at, null);
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
  assert.deepEqual(await getEndpoints(), [endpoint]);
  assert.equal(await getEndpointById('-1'), null);
  assert.equal(await updateEndpointConfiguration('-1', { name: 'Missing' }), null);
  assert.equal(await deleteEndpoint('-1'), false);
});

test('endpoints: partial updates, JSON headers and enabled filtering', async () => {
  const headers = { Accept: 'application/json', 'X-Test': ['a', 'b'] };
  const first = await createEndpoint(endpointConfig({
    request_headers: headers,
    request_body: 'payload',
    expected_response_format: 'json'
  }));
  const second = await createEndpoint(endpointConfig({ name: 'Disabled', enabled: false }));

  assert.deepEqual(first.request_headers, headers);
  assert.deepEqual((await getEndpointById(first.id)).request_headers, headers);
  assert.deepEqual(await getEnabledEndpoints(), [first]);

  const updated = await updateEndpointConfiguration(first.id, {
    request_headers: { 'X-Updated': 'yes' },
    request_body: null,
    expected_response_format: null,
    enabled: false
  });
  assert.deepEqual(updated.request_headers, { 'X-Updated': 'yes' });
  assert.equal(updated.request_body, null);
  assert.equal(updated.expected_response_format, null);
  assert.equal(updated.timeout_ms, first.timeout_ms);
  assert.equal(updated.url, first.url);
  assert.deepEqual(await getEndpointById(first.id), updated);
  assert.deepEqual(await getEnabledEndpoints(), []);

  const enabledSecond = await updateEndpointConfiguration(second.id, { enabled: true });
  assert.deepEqual(await getEnabledEndpoints(), [enabledSecond]);
  assert.deepEqual((await getEndpoints()).map(({ id }) => id), [first.id, second.id]);
});

test('endpoints: validation rejects empty, unsupported and undefined fields', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const invalidChanges = [
    {}, null, [], { name: undefined }, { enabled: undefined },
    { health_status: 'HEALTHY' }, { active_failure_codes: [] },
    { last_completed_at: time() }, { last_transition_at: time() },
    { id: '100' }, { 'name = NULL --': 'invalid' }
  ];

  for (const changes of invalidChanges) {
    await assert.rejects(updateEndpointConfiguration(endpoint.id, changes), TypeError);
  }
  await assert.rejects(createEndpoint({}), TypeError);
  await assert.rejects(createEndpoint(endpointConfig({ request_body: undefined })), TypeError);
  await assert.rejects(createEndpoint(endpointConfig({ health_status: 'UNKNOWN' })), TypeError);
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
});

test('endpoints: configuration constraints reject invalid database values', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const invalid = [
    [{ name: '' }, 'endpoints_name_check'],
    [{ url: 'ftp://example.test' }, 'endpoints_url_check'],
    [{ http_method: 'BAD METHOD' }, 'endpoints_http_method_check'],
    [{ request_headers: [] }, 'endpoints_request_headers_check'],
    [{ request_headers: null }, 'endpoints_request_headers_check'],
    [{ interval_ms: 0 }, 'endpoints_interval_check'],
    [{ timeout_ms: -1 }, 'endpoints_timeout_check'],
    [{ expected_status_code: 600 }, 'endpoints_expected_status_check'],
    [{ latency_threshold_ms: 0 }, 'endpoints_latency_threshold_check'],
    [{ expected_response_format: '' }, 'endpoints_expected_response_format_check']
  ];

  for (const [changes, constraint] of invalid) {
    await assert.rejects(updateEndpointConfiguration(endpoint.id, changes), { code: '23514', constraint });
  }
  await assert.rejects(createEndpoint({ name: 'Incomplete' }), { code: '23502' });
  await assert.rejects(updateEndpointConfiguration(endpoint.id, { name: null }), { code: '23502' });
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
});

test('endpoints: configuration changes preserve operational health', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  // Seed a previously assessed endpoint to test writes to configuration only.
  await pool.query(
    `UPDATE endpoints
     SET health_status = 'UNHEALTHY', active_failure_codes = ARRAY['AF-01'],
         last_completed_at = $2, last_transition_at = $3
     WHERE id = $1`,
    [endpoint.id, time(2), time(1)]
  );

  const updated = await updateEndpointConfiguration(endpoint.id, { enabled: false, name: 'Renamed' });
  assert.equal(updated.enabled, false);
  assert.equal(updated.name, 'Renamed');
  assert.equal(updated.health_status, 'UNHEALTHY');
  assert.deepEqual(updated.active_failure_codes, ['AF-01']);
  assert.deepEqual(updated.last_completed_at, time(2));
  assert.deepEqual(updated.last_transition_at, time(1));
});

test('endpoints: enabled deletion is rejected and disabled idle deletion succeeds', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  await assert.rejects(deleteEndpoint(endpoint.id), {
    code: '23514', message: /must be disabled/
  });
  assert.ok(await getEndpointById(endpoint.id));
  await updateEndpointConfiguration(endpoint.id, { enabled: false });
  assert.equal(await deleteEndpoint(endpoint.id), true);
  assert.equal(await getEndpointById(endpoint.id), null);
});

test('executions: creation defaults, retrieval and nonexistent records', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);

  assert.equal(typeof execution.id, 'string');
  assert.equal(execution.endpoint_id, endpoint.id);
  assert.deepEqual(execution.started_at, time());
  assert.equal(execution.execution_status, 'IN_PROGRESS');
  assert.deepEqual(execution.failure_codes, []);
  for (const field of [
    'finished_at', 'response_status_code', 'response_latency_ms',
    'resulting_health_status', 'execution_error', 'cancellation_requested_at'
  ]) {
    assert.equal(execution[field], null);
  }
  assert.deepEqual(await getExecutionById(execution.id), execution);
  assert.equal(await getExecutionById('-1'), null);
  assert.equal(await updateExecution('-1', { response_latency_ms: 1 }), null);
  assert.deepEqual(await getExecutionsByEndpointId('-1'), []);
});

test('executions: completed healthy and unhealthy results persist', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const first = await startExecution(endpoint.id);
  const healthy = await updateExecution(first.id, healthyResult());
  assert.equal(healthy.execution_status, 'COMPLETED');
  assert.equal(healthy.resulting_health_status, 'HEALTHY');
  assert.equal(healthy.response_status_code, 200);
  assert.equal(healthy.response_latency_ms, 12);
  assert.deepEqual(healthy.failure_codes, []);
  assert.deepEqual(healthy.finished_at, time(1));

  const second = await startExecution(endpoint.id, time(2));
  const unhealthy = await updateExecution(second.id, {
    execution_status: 'COMPLETED',
    finished_at: time(3),
    resulting_health_status: 'UNHEALTHY',
    response_status_code: 503,
    response_latency_ms: 900,
    failure_codes: ['AF-01', 'AF-07']
  });
  assert.deepEqual(unhealthy.failure_codes, ['AF-01', 'AF-07']);
  assert.equal(unhealthy.resulting_health_status, 'UNHEALTHY');
  assert.deepEqual(await getExecutionById(second.id), unhealthy);
  assert.deepEqual(await getExecutionById(first.id), healthy);
  assert.equal(await updateExecution(first.id, { response_latency_ms: 50 }), null);
  assert.deepEqual(await getExecutionById(first.id), healthy);
});

test('executions: failed and cancelled results persist', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const first = await startExecution(endpoint.id);
  const failed = await updateExecution(first.id, {
    execution_status: 'FAILED', finished_at: time(1), execution_error: 'Interrupted'
  });
  assert.equal(failed.execution_status, 'FAILED');
  assert.equal(failed.execution_error, 'Interrupted');
  assert.equal(failed.resulting_health_status, null);
  assert.deepEqual(failed.failure_codes, []);
  assert.deepEqual(await getExecutionById(first.id), failed);

  const second = await startExecution(endpoint.id, time(2));
  const requested = await updateExecution(second.id, { cancellation_requested_at: time(3) });
  assert.deepEqual(requested.cancellation_requested_at, time(3));
  assert.equal(requested.execution_status, 'IN_PROGRESS');
  const cancelled = await updateExecution(second.id, {
    execution_status: 'CANCELLED', finished_at: time(4)
  });
  assert.equal(cancelled.execution_status, 'CANCELLED');
  assert.equal(cancelled.resulting_health_status, null);
  assert.deepEqual(cancelled.cancellation_requested_at, time(3));
  assert.deepEqual(await getExecutionById(second.id), cancelled);
});

test('executions: history ordering, pagination, time filtering and endpoint isolation', async () => {
  const first = await createEndpoint(endpointConfig());
  const second = await createEndpoint(endpointConfig());
  const earliest = await startExecution(first.id, time(1));
  await updateExecution(earliest.id, healthyResult(time(2)));
  const tied = await startExecution(first.id, time(1));
  await updateExecution(tied.id, healthyResult(time(3)));
  const latest = await startExecution(first.id, time(4));
  await startExecution(second.id, time(5));

  const ids = (rows) => rows.map(({ id }) => id);
  assert.deepEqual(ids(await getExecutionsByEndpointId(first.id)), [latest.id, tied.id, earliest.id]);
  assert.deepEqual(ids(await getExecutionsByEndpointId(first.id, { limit: 1, offset: 1 })), [tied.id]);
  assert.deepEqual(ids(await getExecutionsByEndpointId(first.id, { from: time(1), to: time(4) })), [tied.id, earliest.id]);
  assert.deepEqual(ids(await getExecutionsByEndpointId(first.id, { from: time(4) })), [latest.id]);
  assert.deepEqual(ids(await getExecutionsByEndpointId(first.id, { to: time(1) })), []);
});

test('executions: unresolved executions include disabled endpoints and are ordered oldest first', async () => {
  const first = await createEndpoint(endpointConfig());
  const second = await createEndpoint(endpointConfig({ enabled: false }));
  const third = await createEndpoint(endpointConfig());
  const latest = await startExecution(first.id, time(4));
  const earliest = await startExecution(second.id, time(2));
  const completed = await startExecution(third.id);
  await updateExecution(completed.id, healthyResult());

  assert.deepEqual(await getInProgressExecutions(), [earliest, latest]);
});

test('executions: input validation rejects invalid creation, updates and history options', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const invalidCreates = [
    {}, null, [], { endpoint_id: endpoint.id },
    { endpoint_id: endpoint.id, started_at: undefined },
    { endpoint_id: endpoint.id, started_at: time(), execution_status: 'COMPLETED' }
  ];
  for (const input of invalidCreates) {
    await assert.rejects(createExecution(input), TypeError);
  }

  const invalidUpdates = [
    {}, null, [], { finished_at: undefined }, { failure_codes: undefined },
    { id: '100' }, { endpoint_id: '-1' }, { started_at: time() }, { unknown: 1 }
  ];
  for (const input of invalidUpdates) {
    await assert.rejects(updateExecution(execution.id, input), TypeError);
  }
  await assert.rejects(updateExecution(undefined, { response_latency_ms: 1 }), TypeError);
  await assert.rejects(getExecutionById(undefined), TypeError);
  await assert.rejects(getExecutionsByEndpointId(undefined), TypeError);
  await assert.rejects(getExecutionsByEndpointId(endpoint.id, { limit: undefined }), TypeError);
  await assert.rejects(getExecutionsByEndpointId(endpoint.id, { sort: 'ASC' }), TypeError);
  assert.deepEqual(await getExecutionById(execution.id), execution);
});

test('integrity: endpoint foreign key and simultaneous execution uniqueness', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  await assert.rejects(startExecution('-1'), {
    code: '23503', constraint: 'monitoring_executions_endpoint_id_fkey'
  });

  const results = await Promise.allSettled([
    startExecution(endpoint.id), startExecution(endpoint.id)
  ]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  const rejected = results.find(({ status }) => status === 'rejected');
  assert.equal(rejected.reason.code, '23505');
  assert.equal(rejected.reason.constraint, 'monitoring_executions_one_in_progress_idx');
  assert.equal((await getExecutionsByEndpointId(endpoint.id)).length, 1);
});

test('integrity: invalid execution states, timestamps, failures and response values are rejected', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const completed = { execution_status: 'COMPLETED', finished_at: time(1) };
  const invalid = [
    [{ finished_at: time(1) }, 'monitoring_executions_finished_at_check'],
    [{ execution_status: 'COMPLETED', resulting_health_status: 'HEALTHY' }, 'monitoring_executions_finished_at_check'],
    [{ ...healthyResult(time(-1)) }, 'monitoring_executions_finished_at_check'],
    [completed, 'monitoring_executions_result_check'],
    [{ ...completed, resulting_health_status: 'UNKNOWN' }, 'monitoring_executions_result_check'],
    [{ ...completed, resulting_health_status: 'UNHEALTHY' }, 'monitoring_executions_result_check'],
    [{ ...healthyResult(), failure_codes: ['AF-01'] }, 'monitoring_executions_result_check'],
    [{ resulting_health_status: 'HEALTHY' }, 'monitoring_executions_result_check'],
    [{ failure_codes: ['AF-01'] }, 'monitoring_executions_result_check'],
    [{ ...completed, resulting_health_status: 'UNHEALTHY', failure_codes: ['AF-99'] }, 'monitoring_executions_failure_codes_check'],
    [{ ...completed, resulting_health_status: 'UNHEALTHY', failure_codes: [null] }, 'monitoring_executions_failure_codes_check'],
    [{ response_status_code: 99 }, 'monitoring_executions_response_status_check'],
    [{ response_latency_ms: -1 }, 'monitoring_executions_response_latency_check'],
    [{ execution_status: 'FAILED', finished_at: time(1) }, 'monitoring_executions_error_check'],
    [{ execution_error: 'Unexpected' }, 'monitoring_executions_error_check'],
    [{ cancellation_requested_at: time(-1) }, 'monitoring_executions_cancellation_check'],
    [{ execution_status: 'CANCELLED', finished_at: time(1), cancellation_requested_at: time(2) }, 'monitoring_executions_cancellation_check']
  ];
  for (const [changes, constraint] of invalid) {
    await assert.rejects(updateExecution(execution.id, changes), { code: '23514', constraint });
  }
  await assert.rejects(updateExecution(execution.id, { execution_status: 'INVALID' }), { code: '22P02' });
  assert.deepEqual(await getExecutionById(execution.id), execution);
});

test('integrity: endpoint health constraints reject inconsistent operational state', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  await assert.rejects(pool.query(
    "UPDATE endpoints SET active_failure_codes = ARRAY['AF-01'] WHERE id = $1", [endpoint.id]
  ), { code: '23514', constraint: 'endpoints_health_failures_check' });
  await assert.rejects(pool.query(
    "UPDATE endpoints SET health_status = 'HEALTHY' WHERE id = $1", [endpoint.id]
  ), { code: '23514', constraint: 'endpoints_health_timestamps_check' });
  await assert.rejects(pool.query(
    `UPDATE endpoints SET health_status = 'UNHEALTHY', active_failure_codes = ARRAY['AF-99'],
     last_completed_at = $2, last_transition_at = $2 WHERE id = $1`, [endpoint.id, time()]
  ), { code: '23514', constraint: 'endpoints_failure_codes_check' });
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
});

test('integrity: active execution blocks deletion and eligible deletion cascades history', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const other = await createEndpoint(endpointConfig());
  const history = await startExecution(endpoint.id);
  await updateExecution(history.id, healthyResult());
  const active = await startExecution(endpoint.id, time(2));
  const otherExecution = await startExecution(other.id);
  await updateEndpointConfiguration(endpoint.id, { enabled: false });

  await assert.rejects(deleteEndpoint(endpoint.id), {
    code: '23514', message: /has an active execution/
  });
  assert.deepEqual((await getExecutionsByEndpointId(endpoint.id)).map(({ id }) => id), [active.id, history.id]);
  await updateExecution(active.id, { execution_status: 'CANCELLED', finished_at: time(3) });
  assert.equal(await deleteEndpoint(endpoint.id), true);
  assert.equal(await getEndpointById(endpoint.id), null);
  assert.deepEqual(await getExecutionsByEndpointId(endpoint.id), []);
  assert.equal(await getExecutionById(history.id), null);
  assert.equal(await getExecutionById(active.id), null);
  assert.deepEqual(await getExecutionById(otherExecution.id), otherExecution);
});

function insertManualRequest(endpointId, status, executionId = null, reason = null) {
  return pool.query(`
    INSERT INTO manual_execution_requests (endpoint_id, status, execution_id, rejection_reason)
    VALUES ($1, $2, $3, $4) RETURNING *
  `, [endpointId, status, executionId, reason]);
}

test('manual requests: pending defaults and uniqueness per endpoint', async () => {
  const first = await createEndpoint(endpointConfig());
  const second = await createEndpoint(endpointConfig());
  const { rows: [request] } = await pool.query(
    'INSERT INTO manual_execution_requests (endpoint_id) VALUES ($1) RETURNING *',
    [first.id]
  );
  assert.equal(typeof request.id, 'string');
  assert.ok(request.requested_at instanceof Date);
  assert.equal(request.status, 'PENDING');
  assert.equal(request.execution_id, null);
  assert.equal(request.rejection_reason, null);
  await assert.rejects(insertManualRequest(first.id, 'PENDING'), {
    code: '23505', constraint: 'manual_execution_requests_one_pending_idx'
  });
  await insertManualRequest(second.id, 'PENDING');
  await pool.query(`
    UPDATE manual_execution_requests SET status = 'REJECTED', rejection_reason = 'ENDPOINT_DISABLED'
    WHERE id = $1
  `, [request.id]);
  await insertManualRequest(first.id, 'PENDING');
});

test('manual requests: status and rejection reason are restricted', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  await assert.rejects(insertManualRequest(endpoint.id, 'IN_PROGRESS'), { code: '22P02' });
  await assert.rejects(insertManualRequest(endpoint.id, null), { code: '23502' });
  await assert.rejects(
    insertManualRequest(endpoint.id, 'REJECTED', null, 'UNKNOWN'),
    { code: '22P02' }
  );
  for (const reason of ['ENDPOINT_DISABLED', 'ENDPOINT_ARCHIVED']) {
    await insertManualRequest(endpoint.id, 'REJECTED', null, reason);
  }
});

test('manual requests: status determines execution and rejection reason requirements', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const executionViolation = { code: '23514', constraint: 'manual_execution_requests_execution_check' };
  const reasonViolation = { code: '23514', constraint: 'manual_execution_requests_rejection_reason_check' };
  await assert.rejects(insertManualRequest(endpoint.id, 'ACCEPTED'), executionViolation);
  await assert.rejects(insertManualRequest(endpoint.id, 'PENDING', execution.id), executionViolation);
  await assert.rejects(
    insertManualRequest(endpoint.id, 'REJECTED', execution.id, 'ENDPOINT_DISABLED'),
    executionViolation
  );
  await assert.rejects(insertManualRequest(endpoint.id, 'REJECTED'), reasonViolation);
  await assert.rejects(
    insertManualRequest(endpoint.id, 'PENDING', null, 'ENDPOINT_DISABLED'),
    reasonViolation
  );
  await assert.rejects(
    insertManualRequest(endpoint.id, 'ACCEPTED', execution.id, 'ENDPOINT_ARCHIVED'),
    reasonViolation
  );
});

test('manual requests: endpoint and execution references must exist and match', async () => {
  const first = await createEndpoint(endpointConfig());
  const second = await createEndpoint(endpointConfig());
  const execution = await startExecution(first.id);
  await assert.rejects(insertManualRequest('-1', 'PENDING'), {
    code: '23503', constraint: 'manual_execution_requests_endpoint_id_fkey'
  });
  const violation = { code: '23503', constraint: 'manual_execution_requests_execution_fkey' };
  await assert.rejects(insertManualRequest(first.id, 'ACCEPTED', '-1'), violation);
  await assert.rejects(insertManualRequest(second.id, 'ACCEPTED', execution.id), violation);
  await insertManualRequest(first.id, 'ACCEPTED', execution.id);
  await assert.rejects(insertManualRequest(first.id, 'ACCEPTED', execution.id), {
    code: '23505', constraint: 'manual_execution_requests_execution_id_key'
  });
});

test('manual requests: endpoint deletion cascades through requests and executions', async () => {
  const endpoint = await createEndpoint(endpointConfig({ enabled: false }));
  const execution = await startExecution(endpoint.id);
  await updateExecution(execution.id, healthyResult());
  await insertManualRequest(endpoint.id, 'ACCEPTED', execution.id);
  await insertManualRequest(endpoint.id, 'PENDING');
  await assert.rejects(pool.query('DELETE FROM monitoring_executions WHERE id = $1', [execution.id]), {
    code: '23503', constraint: 'manual_execution_requests_execution_fkey'
  });
  assert.equal(await deleteEndpoint(endpoint.id), true);
  const { rowCount } = await pool.query('SELECT id FROM manual_execution_requests');
  assert.equal(rowCount, 0);
});

test('transactions: execution update commits on the supplied client', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await updateExecution(execution.id, healthyResult(), client);
    assert.equal(updated.execution_status, 'COMPLETED');
    assert.deepEqual(await getExecutionById(execution.id), execution);
    await client.query('COMMIT');
    assert.deepEqual(await getExecutionById(execution.id), updated);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

test('transactions: execution update rolls back on the supplied client', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const execution = await startExecution(endpoint.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await updateExecution(execution.id, healthyResult(), client);
    assert.equal(updated.execution_status, 'COMPLETED');
    await assert.rejects(client.query(
      "UPDATE endpoints SET health_status = 'HEALTHY' WHERE id = $1", [endpoint.id]
    ), { code: '23514' });
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  }
  assert.deepEqual(await getExecutionById(execution.id), execution);
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
});

function mockResponse(t, status = 200, body = '{}') {
  return t.mock.method(axios, 'request', async () => ({
    status,
    headers: { toJSON: () => ({}) },
    data: Readable.from([Buffer.from(body)])
  }));
}

test('coordinator: publishes the active ID and completes using the initial snapshot', async (t) => {
  const endpoint = await createEndpoint(endpointConfig({
    http_method: 'POST',
    request_headers: { 'X-Test': 'value' },
    request_body: 'payload',
    expected_response_format: 'json'
  }));
  let active;
  const request = t.mock.method(axios, 'request', async () => {
    assert.equal((await active).execution_status, 'IN_PROGRESS');
    await updateEndpointConfiguration(endpoint.id, { expected_status_code: 201 });
    return {
      status: 200,
      headers: { toJSON: () => ({}) },
      data: Readable.from([Buffer.from('{}')])
    };
  });
  const result = await coordinateCheck(endpoint.id, new AbortController().signal, (id) => {
    active = getExecutionById(id);
  });

  assert.equal(result.id, (await active).id);
  assert.equal(result.execution_status, 'COMPLETED');
  assert.equal(result.resulting_health_status, 'HEALTHY');
  assert.equal(result.response_status_code, 200);
  assert.ok(Number.isInteger(result.response_latency_ms));
  assert.deepEqual(result.failure_codes, []);
  const [options] = request.mock.calls[0].arguments;
  assert.equal(options.url, endpoint.url);
  assert.equal(options.method, 'POST');
  assert.deepEqual(options.headers, endpoint.request_headers);
  assert.equal(options.data, 'payload');
  assert.deepEqual(await getExecutionById(result.id), result);
  const updated = await getEndpointById(endpoint.id);
  assert.equal(updated.expected_status_code, 201);
  assert.equal(updated.health_status, 'HEALTHY');
  assert.deepEqual(updated.last_completed_at, result.finished_at);
  assert.deepEqual(updated.last_transition_at, result.finished_at);
});

test('coordinator: records unhealthy assessments and immediate recovery', async (t) => {
  const endpoint = await createEndpoint(endpointConfig({ expected_response_format: 'json' }));
  const response = mockResponse(t, 503, 'invalid');
  const signal = new AbortController().signal;
  const failedCheck = await coordinateCheck(endpoint.id, signal);
  assert.equal(failedCheck.execution_status, 'COMPLETED');
  assert.equal(failedCheck.resulting_health_status, 'UNHEALTHY');
  assert.deepEqual(failedCheck.failure_codes, ['AF-05', 'AF-07']);
  const unhealthy = await getEndpointById(endpoint.id);
  assert.equal(unhealthy.health_status, 'UNHEALTHY');
  assert.deepEqual(unhealthy.active_failure_codes, failedCheck.failure_codes);

  response.mock.mockImplementation(async () => {
    throw Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' });
  });
  const transport = await coordinateCheck(endpoint.id, signal);
  assert.equal(transport.execution_status, 'COMPLETED');
  assert.equal(transport.response_status_code, null);
  assert.deepEqual(transport.failure_codes, ['AF-02']);
  const stillUnhealthy = await getEndpointById(endpoint.id);
  assert.deepEqual(stillUnhealthy.active_failure_codes, ['AF-02']);
  assert.deepEqual(stillUnhealthy.last_transition_at, unhealthy.last_transition_at);

  response.mock.restore();
  mockResponse(t);
  const recovered = await coordinateCheck(endpoint.id, signal);
  const healthy = await getEndpointById(endpoint.id);
  assert.equal(recovered.execution_status, 'COMPLETED');
  assert.equal(healthy.health_status, 'HEALTHY');
  assert.deepEqual(healthy.active_failure_codes, []);
  assert.deepEqual(healthy.last_transition_at, recovered.finished_at);
});

test('coordinator: skips disabled and missing endpoints', async (t) => {
  const endpoint = await createEndpoint(endpointConfig({ enabled: false }));
  const request = mockResponse(t);
  const signal = new AbortController().signal;
  assert.equal(await coordinateCheck(endpoint.id, signal), null);
  assert.equal(await coordinateCheck('-1', signal), null);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(await getExecutionsByEndpointId(endpoint.id), []);
});

test('coordinator: an internal exception remains FAILED even with an aborted signal', async (t) => {
  const endpoint = await createEndpoint(endpointConfig({ expected_response_format: 'xml' }));
  mockResponse(t);
  const invalid = await coordinateCheck(endpoint.id, new AbortController().signal);
  assert.equal(invalid.execution_status, 'FAILED');
  assert.equal(invalid.execution_error, 'Unsupported expected response format');

  const controller = new AbortController();
  const failed = await coordinateCheck(endpoint.id, controller.signal, () => {
    controller.abort();
    throw new Error('Runtime registration failed');
  });
  assert.equal(failed.execution_status, 'FAILED');
  assert.equal(failed.execution_error, 'Runtime registration failed');
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
});

test('coordinator: cancellation and timeout follow the executor outcome', async (t) => {
  const endpoint = await createEndpoint(endpointConfig());
  const controller = new AbortController();
  const started = Promise.withResolvers();
  t.mock.method(axios, 'request', ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Request interrupted')), { once: true });
    started.resolve();
  }));

  const pending = coordinateCheck(endpoint.id, controller.signal);
  await started.promise;
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.execution_status, 'CANCELLED');
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);

  await updateEndpointConfiguration(endpoint.id, { timeout_ms: 30 });
  const timeout = await coordinateCheck(endpoint.id, new AbortController().signal);
  assert.equal(timeout.execution_status, 'COMPLETED');
  assert.equal(timeout.resulting_health_status, 'UNHEALTHY');
  assert.deepEqual(timeout.failure_codes, ['AF-04']);
  assert.equal(timeout.response_status_code, null);
  assert.equal((await getEndpointById(endpoint.id)).health_status, 'UNHEALTHY');
});

test('coordinator: cancellation after finalization starts cannot interrupt the commit', async (t) => {
  const endpoint = await createEndpoint(endpointConfig());
  mockResponse(t);
  const controller = new AbortController();
  const connect = pool.connect.bind(pool);
  t.mock.method(pool, 'connect', (...args) => {
    if (args.length === 0) {
      controller.abort();
    }
    return connect(...args);
  });
  const completed = await coordinateCheck(endpoint.id, controller.signal);
  assert.equal(controller.signal.aborted, true);
  assert.equal(completed.execution_status, 'COMPLETED');
  assert.equal((await getEndpointById(endpoint.id)).health_status, 'HEALTHY');
});

test('coordinator: a failure after both writes rolls back the assessment before recording FAILED', async (t) => {
  const endpoint = await createEndpoint(endpointConfig());
  mockResponse(t);
  const connect = pool.connect.bind(pool);
  t.mock.method(pool, 'connect', async function (...args) {
    if (args.length) {
      return connect(...args);
    }
    const client = await connect();
    const query = client.query.bind(client);
    t.mock.method(client, 'query', (...params) => {
      if (params[0] === 'COMMIT') {
        throw new Error('Commit unavailable');
      }
      return query(...params);
    });
    return client;
  });
  const failed = await coordinateCheck(endpoint.id, new AbortController().signal);
  assert.equal(failed.execution_status, 'FAILED');
  assert.equal(failed.execution_error, 'Commit unavailable');
  assert.equal(failed.resulting_health_status, null);
  assert.equal(failed.response_status_code, null);
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
});

test('coordinator: failed terminal persistence logs both errors and rejects', async (t) => {
  const endpoint = await createEndpoint(endpointConfig());
  const original = new Error('Registration failed');
  const persistence = new Error('Database unavailable');
  const log = t.mock.method(console, 'error', () => { });
  let id;
  await assert.rejects(coordinateCheck(endpoint.id, new AbortController().signal, (executionId) => {
    id = executionId;
    t.mock.method(pool, 'query', async () => { throw persistence; });
    throw original;
  }), persistence);
  assert.ok(log.mock.calls.some(({ arguments: args }) => args.includes(original)));
  assert.ok(log.mock.calls.some(({ arguments: args }) => args.includes(persistence)));
  pool.query.mock.restore();
  assert.equal((await getExecutionById(id)).execution_status, 'IN_PROGRESS');
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
  await assert.rejects(coordinateCheck(endpoint.id, new AbortController().signal), {
    code: '23505', constraint: 'monitoring_executions_one_in_progress_idx'
  });
});

test('repository: endpoint lifecycle filtering, archive and restore preserve history', async () => {
  const enabled = await createEndpoint(endpointConfig());
  const disabled = await createEndpoint(endpointConfig({ enabled: false }));
  const execution = await startExecution(enabled.id);
  await updateExecution(execution.id, healthyResult());
  await updateEndpointOperationalState(enabled.id, {
    health_status: 'HEALTHY',
    active_failure_codes: [],
    last_completed_at: time(1),
    last_transition_at: time(1)
  });

  const archived = await archiveEndpoint(enabled.id);
  assert.equal(archived.enabled, false);
  assert.ok(archived.archived_at instanceof Date);
  assert.equal(archived.health_status, 'HEALTHY');
  assert.deepEqual(archived.last_completed_at, time(1));
  assert.deepEqual((await archiveEndpoint(enabled.id)).archived_at, archived.archived_at);
  assert.equal((await archiveEndpoint(disabled.id)).enabled, false);

  const ids = rows => rows.map(({ id }) => id);
  assert.deepEqual(ids(await getEndpoints({ state: 'ARCHIVED' })), [enabled.id, disabled.id]);
  assert.deepEqual(await getEndpoints({ state: 'ENABLED' }), []);
  assert.deepEqual(await getEndpoints({ state: 'DISABLED' }), []);
  assert.deepEqual(await getEnabledEndpoints(), []);
  assert.equal((await getEndpoints()).length, 2);

  const restored = await restoreEndpoint(enabled.id);
  assert.equal(restored.enabled, false);
  assert.equal(restored.archived_at, null);
  assert.equal(restored.health_status, 'HEALTHY');
  assert.deepEqual(ids(await getEndpoints({ state: 'DISABLED' })), [enabled.id]);
  assert.equal((await getExecutionById(execution.id)).execution_status, 'COMPLETED');

  await updateEndpointConfiguration(enabled.id, { enabled: true });
  assert.deepEqual(ids(await getEndpoints({ state: 'ENABLED' })), [enabled.id]);
  assert.equal(await restoreEndpoint(enabled.id), null);
  assert.equal((await getEndpointById(enabled.id)).enabled, true);
  assert.equal(await archiveEndpoint('-1'), null);
  assert.equal(await restoreEndpoint('-1'), null);
  await assert.rejects(getEndpoints({ state: 'INVALID' }), TypeError);
});

test('repository: endpoint lock belongs to supplied transaction and does not lock other endpoints', async () => {
  const first = await createEndpoint(endpointConfig());
  const second = await createEndpoint(endpointConfig());
  await assert.rejects(lockEndpointById(first.id), TypeError);
  await assert.rejects(lockEndpointById(first.id, pool), TypeError);

  const a = await pool.connect();
  const b = await pool.connect();
  try {
    await a.query('BEGIN');
    await b.query('BEGIN');
    assert.deepEqual(await lockEndpointById(first.id, a), first);
    assert.deepEqual(await lockEndpointById(second.id, b), second);
    await assert.rejects(b.query(
      'SELECT * FROM endpoints WHERE id = $1 FOR UPDATE NOWAIT', [first.id]
    ), { code: '55P03' });
    await b.query('ROLLBACK');
    await a.query('COMMIT');
    await b.query('BEGIN');
    assert.deepEqual(await lockEndpointById(first.id, b), first);
  } finally {
    try { await a.query('ROLLBACK'); } finally { a.release(); }
    try { await b.query('ROLLBACK'); } finally { b.release(); }
  }
});

test('repository: lifecycle operations participate in rollback', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockEndpointById(endpoint.id, client);
    await archiveEndpoint(endpoint.id, client);
    assert.equal((await getEndpointById(endpoint.id, client)).enabled, false);
    assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
    await restoreEndpoint(endpoint.id, client);
    assert.equal((await getEndpointById(endpoint.id, client)).archived_at, null);
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
});

test('repository: execution collection combines endpoint, status, health and date filters', async () => {
  const first = await createEndpoint(endpointConfig());
  const second = await createEndpoint(endpointConfig());
  const healthy = await startExecution(first.id, time(1));
  await updateExecution(healthy.id, healthyResult(time(2)));
  const unhealthy = await startExecution(first.id, time(3));
  await updateExecution(unhealthy.id, {
    execution_status: 'COMPLETED', finished_at: time(4),
    resulting_health_status: 'UNHEALTHY', failure_codes: ['AF-05']
  });
  const active = await startExecution(second.id, time(4));
  assert.equal((await getActiveExecutionByEndpointId(second.id)).id, active.id);
  assert.equal(await getActiveExecutionByEndpointId(first.id), null);

  const ids = page => page.executions.map(({ id }) => id);
  assert.deepEqual(ids(await getExecutions()), [active.id, unhealthy.id, healthy.id]);
  assert.deepEqual(ids(await getExecutions({ endpointId: first.id })), [unhealthy.id, healthy.id]);
  assert.deepEqual(ids(await getExecutions({ status: 'IN_PROGRESS' })), [active.id]);
  assert.deepEqual(ids(await getExecutions({
    endpointId: first.id, status: 'COMPLETED', health: 'UNHEALTHY',
    from: time(3), to: time(4)
  })), [unhealthy.id]);
  assert.deepEqual(ids(await getExecutions({ health: 'HEALTHY', from: time(2) })), []);
  for (const options of [{ status: 'bad' }, { health: 'UNKNOWN' }, { limit: 0 }, { cursor: {} }]) {
    await assert.rejects(getExecutions(options), TypeError);
  }
});

test('repository: cursor pagination preserves exact timestamp and skips new leading records', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const completed = async (startedAt) => {
    const execution = await startExecution(endpoint.id, startedAt);
    await updateExecution(execution.id, healthyResult(time(10)));
    return execution;
  };
  const older = await completed('2026-01-01T00:00:01.123455Z');
  const tiedFirst = await completed('2026-01-01T00:00:01.123456Z');
  const tiedSecond = await completed('2026-01-01T00:00:01.123456Z');
  const newest = await completed('2026-01-01T00:00:01.123457Z');

  const options = { endpointId: endpoint.id, limit: 2 };
  const page1 = await getExecutions(options);
  assert.deepEqual(page1.executions.map(({ id }) => id), [newest.id, tiedSecond.id]);
  assert.deepEqual(page1.nextCursor, {
    started_at: '2026-01-01T00:00:01.123456Z', id: tiedSecond.id
  });

  await completed('2026-01-01T00:00:01.123458Z');
  const page2 = await getExecutions({ ...options, cursor: page1.nextCursor });
  assert.deepEqual(page2.executions.map(({ id }) => id), [tiedFirst.id, older.id]);
  assert.equal(page2.nextCursor, null);
});

test('repository: manual request discovery, acceptance and terminal transition guards', async () => {
  const first = await createEndpoint(endpointConfig());
  const second = await createEndpoint(endpointConfig());
  const pending = await createManualExecutionRequest(first.id);
  const other = await createManualExecutionRequest(second.id);
  assert.equal(pending.status, 'PENDING');
  assert.deepEqual(await getManualExecutionRequestById(pending.id), pending);
  assert.deepEqual(await getPendingManualExecutionRequestByEndpointId(first.id), pending);
  assert.deepEqual((await getPendingManualExecutionRequests()).map(({ id }) => id), [pending.id, other.id]);

  const execution = await startExecution(first.id);
  const accepted = await acceptManualExecutionRequest(pending.id, execution.id);
  assert.equal(accepted.status, 'ACCEPTED');
  assert.equal(accepted.execution_id, execution.id);
  assert.equal(await acceptManualExecutionRequest(pending.id, execution.id), null);
  assert.equal(await rejectManualExecutionRequest(pending.id, 'ENDPOINT_DISABLED'), null);
  assert.equal(await getPendingManualExecutionRequestByEndpointId(first.id), null);
  assert.deepEqual(await getPendingManualExecutionRequests(), [other]);

  const rejected = await rejectManualExecutionRequest(other.id, 'ENDPOINT_ARCHIVED');
  assert.equal(rejected.status, 'REJECTED');
  assert.equal(rejected.rejection_reason, 'ENDPOINT_ARCHIVED');
  assert.equal(await rejectManualExecutionRequest(other.id, 'ENDPOINT_DISABLED'), null);
  assert.equal(await acceptManualExecutionRequest(other.id, execution.id), null);
  assert.equal(await getManualExecutionRequestById('-1'), null);
  assert.deepEqual(await getPendingManualExecutionRequests(), []);
  await assert.rejects(rejectManualExecutionRequest(other.id, 'INVALID'), TypeError);
});

test('repository: manual request admission primitives use the same transaction and roll back', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const client = await pool.connect();
  let request;
  let execution;
  try {
    await client.query('BEGIN');
    await lockEndpointById(endpoint.id, client);
    request = await createManualExecutionRequest(endpoint.id, client);
    assert.deepEqual(await getPendingManualExecutionRequestByEndpointId(endpoint.id, client), request);
    assert.equal(await getManualExecutionRequestById(request.id), null);
    execution = await createExecution({ endpoint_id: endpoint.id, started_at: time() }, client);
    assert.deepEqual(await getActiveExecutionByEndpointId(endpoint.id, client), execution);
    assert.equal(await getExecutionById(execution.id), null);
    assert.equal((await acceptManualExecutionRequest(request.id, execution.id, client)).status, 'ACCEPTED');
    assert.equal(await getPendingManualExecutionRequestByEndpointId(endpoint.id, client), null);
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
  assert.equal(await getManualExecutionRequestById(request.id), null);
  assert.equal(await getExecutionById(execution.id), null);
});

test('repository: manual rejection rolls back with endpoint archive', async () => {
  const endpoint = await createEndpoint(endpointConfig());
  const request = await createManualExecutionRequest(endpoint.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockEndpointById(endpoint.id, client);
    await archiveEndpoint(endpoint.id, client);
    const rejected = await rejectManualExecutionRequest(request.id, 'ENDPOINT_ARCHIVED', client);
    assert.equal(rejected.status, 'REJECTED');
    assert.equal((await getManualExecutionRequestById(request.id)).status, 'PENDING');
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
  assert.deepEqual(await getEndpointById(endpoint.id), endpoint);
  assert.deepEqual(await getManualExecutionRequestById(request.id), request);
});
