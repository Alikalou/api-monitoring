import { pool } from '../db.js';

const configurationFields = new Set([
  'name',
  'url',
  'http_method',
  'request_headers',
  'request_body',
  'enabled',
  'interval_ms',
  'timeout_ms',
  'expected_status_code',
  'latency_threshold_ms',
  'expected_response_format'
]);

function configurationEntries(config) {
  if (
    config === null ||
    typeof config !== 'object' ||
    Array.isArray(config)
  ) {
    throw new TypeError(
      'Endpoint configuration must be an object'
    );
  }

  const entries = Object.entries(config);

  if (entries.length === 0) {
    throw new TypeError(
      'Endpoint configuration cannot be empty'
    );
  }

  for (const [field, value] of entries) {
    if (!configurationFields.has(field)) {
      throw new TypeError(
        `Unsupported endpoint configuration field: ${field}`
      );
    }

    if (value === undefined) {
      throw new TypeError(
        `Undefined value for configuration field: ${field}`
      );
    }
  }

  return entries.map(([field, value]) => [
    field,
    field === 'request_headers' ? JSON.stringify(value) : value
  ]);
}

export async function createEndpoint(config) {
  const entries = configurationEntries(config);

  const columns = entries.map(([field]) => field);
  const values = entries.map(([, value]) => value);
  const placeholders = entries.map((_, index) => `$${index + 1}`);

  const { rows } = await pool.query(
    `INSERT INTO endpoints (${columns.join(', ')})
         VALUES (${placeholders.join(', ')})
         RETURNING *`,
    values
  );

  return rows[0];
}

export async function getEndpoints() {
  const { rows } = await pool.query(
    'SELECT * FROM endpoints ORDER BY id'
  );

  return rows;
}

export async function getEndpointById(id) {
  const { rows } = await pool.query(
    'SELECT * FROM endpoints WHERE id = $1',
    [id]
  );

  return rows[0] ?? null;
}

export async function getEnabledEndpoints() {
  const { rows } = await pool.query(
    'SELECT * FROM endpoints WHERE enabled = TRUE ORDER BY id'
  );

  return rows;
}

export async function getMonitoringConfigAndCancellationRequests() {
  const { rows } = await pool.query(
    `SELECT e.id, e.enabled, e.interval_ms, x.id AS cancellation_execution_id
     FROM endpoints e
     LEFT JOIN monitoring_executions x
       ON x.endpoint_id = e.id
      AND x.execution_status = 'IN_PROGRESS'
      AND x.cancellation_requested_at IS NOT NULL`
  );

  return rows;
}

export async function updateEndpointConfiguration(id, changes) {
  return updateEndpointFields(id, configurationEntries(changes), pool);
}

export async function updateEndpointOperationalState(id, state, client = pool) {
  const entries = [
    ['health_status', state.health_status],
    ['active_failure_codes', state.active_failure_codes],
    ['last_completed_at', state.last_completed_at]
  ];

  if (Object.hasOwn(state, 'last_transition_at')) {
    entries.push(['last_transition_at', state.last_transition_at]);
  }

  return updateEndpointFields(id, entries, client);
}

async function updateEndpointFields(id, entries, client) {
  const assignments = entries.map(
    ([field], index) => `${field} = $${index + 2}`
  );

  const values = entries.map(([, value]) => value);

  const { rows } = await client.query(
    `UPDATE endpoints
         SET ${assignments.join(', ')}
         WHERE id = $1
         RETURNING *`,
    [id, ...values]
  );

  return rows[0] ?? null;
}

export async function deleteEndpoint(id) {
  const { rowCount } = await pool.query(
    'DELETE FROM endpoints WHERE id = $1',
    [id]
  );

  return rowCount === 1;
}
