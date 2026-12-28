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

export async function createEndpoint(config, client = pool) {
  const entries = configurationEntries(config);

  const columns = entries.map(([field]) => field);
  const values = entries.map(([, value]) => value);
  const placeholders = entries.map((_, index) => `$${index + 1}`);

  const { rows } = await client.query(
    `INSERT INTO endpoints (${columns.join(', ')})
         VALUES (${placeholders.join(', ')})
         RETURNING *`,
    values
  );

  return rows[0];
}

// Lifecycle states are mutually exclusive; the API may normalize its query parameters.
export async function getEndpoints(options = {}, client = pool) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some(key => key !== 'state')) {
    throw new TypeError('Unsupported endpoint list options');
  }

  const { state } = options;
  let where = '';
  if (Object.hasOwn(options, 'state')) {
    switch (state) {
      case 'ENABLED': where = 'WHERE enabled = TRUE AND archived_at IS NULL'; break;
      case 'DISABLED': where = 'WHERE enabled = FALSE AND archived_at IS NULL'; break;
      case 'ARCHIVED': where = 'WHERE archived_at IS NOT NULL'; break;
      default: throw new TypeError('Invalid endpoint lifecycle state');
    }
  }

  const { rows } = await client.query(
    `SELECT * FROM endpoints ${where} ORDER BY id`
  );
  return rows;
}

export async function getEndpointById(id, client = pool) {
  const { rows } = await client.query(
    'SELECT * FROM endpoints WHERE id = $1',
    [id]
  );

  return rows[0] ?? null;
}

export async function getEnabledEndpoints(client = pool) {
  return getEndpoints({ state: 'ENABLED' }, client);
}

// The caller must issue BEGIN on this dedicated checked-out client, then
// COMMIT or ROLLBACK after all related decisions and writes.
export async function lockEndpointById(id, client) {
  if (!client || typeof client.query !== 'function' || typeof client.release !== 'function') {
    throw new TypeError('Endpoint locking requires a dedicated transaction client');
  }
  const { rows } = await client.query(
    'SELECT * FROM endpoints WHERE id = $1 FOR UPDATE', [id]
  );
  return rows[0] ?? null;
}

export async function archiveEndpoint(id, client = pool) {
  const { rows } = await client.query(
    `UPDATE endpoints
     SET enabled = FALSE, archived_at = COALESCE(archived_at, now())
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rows[0] ?? null;
}

export async function restoreEndpoint(id, client = pool) {
  const { rows } = await client.query(
    `UPDATE endpoints SET enabled = FALSE, archived_at = NULL
     WHERE id = $1 AND archived_at IS NOT NULL RETURNING *`,
    [id]
  );
  return rows[0] ?? null;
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

export async function updateEndpointConfiguration(id, changes, client = pool) {
  return updateEndpointFields(id, configurationEntries(changes), client);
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
