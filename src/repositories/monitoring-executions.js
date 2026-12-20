import { pool } from '../db.js';

const executionFields = new Set([
  'finished_at',
  'execution_status',
  'response_status_code',
  'response_latency_ms',
  'failure_codes',
  'resulting_health_status',
  'execution_error',
  'cancellation_requested_at'
]);

function executionEntries(changes) {
  if (
    changes === null ||
    typeof changes !== 'object' ||
    Array.isArray(changes)
  ) {
    throw new TypeError('Execution changes must be an object');
  }

  const entries = Object.entries(changes);

  if (entries.length === 0) {
    throw new TypeError('Execution changes cannot be empty');
  }

  for (const [field, value] of entries) {
    if (!executionFields.has(field)) {
      throw new TypeError(`Unsupported execution field: ${field}`);
    }

    if (value === undefined) {
      throw new TypeError(`Undefined value for execution field: ${field}`);
    }
  }

  return entries;
}

export async function createMonitoringExecution(endpointId, startedAt) {
  if (endpointId === undefined || startedAt === undefined) {
    throw new TypeError('Endpoint ID and start time are required');
  }

  const { rows } = await pool.query(
    `INSERT INTO monitoring_executions (endpoint_id, started_at)
         VALUES ($1, $2)
         RETURNING *`,
    [endpointId, startedAt]
  );

  return rows[0];
}

export async function getMonitoringExecutionById(id) {
  const { rows } = await pool.query(
    'SELECT * FROM monitoring_executions WHERE id = $1',
    [id]
  );

  return rows[0] ?? null;
}

export async function getMonitoringExecutionsByEndpointId(endpointId) {
  const { rows } = await pool.query(
    `SELECT * FROM monitoring_executions
         WHERE endpoint_id = $1
         ORDER BY started_at DESC, id DESC`,
    [endpointId]
  );

  return rows;
}

export async function getInProgressMonitoringExecutions() {
  const { rows } = await pool.query(
    `SELECT * FROM monitoring_executions
         WHERE execution_status = 'IN_PROGRESS'
         ORDER BY started_at, id`
  );

  return rows;
}

export async function updateMonitoringExecution(id, changes, client = pool) {
  const entries = executionEntries(changes);

  const assignments = entries.map(
    ([field], index) => `${field} = $${index + 2}`
  );

  const values = entries.map(([, value]) => value);

  // Terminal executions are immutable; a caller can supply a transaction client.
  const { rows } = await client.query(
    `UPDATE monitoring_executions
         SET ${assignments.join(', ')}
         WHERE id = $1 AND execution_status = 'IN_PROGRESS'
         RETURNING *`,
    [id, ...values]
  );

  return rows[0] ?? null;
}
