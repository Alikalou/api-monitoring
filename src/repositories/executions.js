import { pool } from '../db.js';

const creationFields = new Set(['endpoint_id', 'started_at']);

const updateFields = new Set([
  'finished_at',
  'execution_status',
  'response_status_code',
  'response_latency_ms',
  'failure_codes',
  'resulting_health_status',
  'execution_error',
  'cancellation_requested_at'
]);

const historyFields = new Set(['from', 'to', 'limit', 'offset']);

function executionEntries(data, allowedFields) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new TypeError('Execution data must be an object');
  }

  const entries = Object.entries(data);
  for (const [field, value] of entries) {
    if (!allowedFields.has(field)) {
      throw new TypeError(`Unsupported execution field: ${field}`);
    }

    if (value === undefined) {
      throw new TypeError(`Undefined value for execution field: ${field}`);
    }
  }

  return entries;
}

export async function createExecution(execution) {
  const entries = executionEntries(execution, creationFields);
  if (entries.length !== creationFields.size) {
    throw new TypeError('Execution requires endpoint_id and started_at');
  }

  const { endpoint_id, started_at } = Object.fromEntries(entries);
  const { rows } = await pool.query(
    `INSERT INTO monitoring_executions (endpoint_id, started_at)
     VALUES ($1, $2)
     RETURNING *`,
    [endpoint_id, started_at]
  );

  return rows[0];
}

export async function updateExecution(id, changes, client = pool) {
  if (id === undefined) {
    throw new TypeError('Execution id is required');
  }

  const entries = executionEntries(changes, updateFields);
  if (entries.length === 0) {
    throw new TypeError('Execution update cannot be empty');
  }

  const assignments = entries.map(
    ([field], index) => `${field} = $${index + 2}`
  );
  const values = entries.map(([, value]) => value);

  const { rows } = await client.query(
    `UPDATE monitoring_executions
     SET ${assignments.join(', ')}
     WHERE id = $1 AND execution_status = 'IN_PROGRESS'
     RETURNING *`,
    [id, ...values]
  );

  return rows[0] ?? null;
}

export async function getExecutionById(id) {
  if (id === undefined) {
    throw new TypeError('Execution id is required');
  }

  const { rows } = await pool.query(
    'SELECT * FROM monitoring_executions WHERE id = $1',
    [id]
  );

  return rows[0] ?? null;
}

export async function getExecutionsByEndpointId(endpointId, options = {}) {
  if (endpointId === undefined) {
    throw new TypeError('Endpoint id is required');
  }

  const entries = executionEntries(options, historyFields);
  const { from = null, to = null, limit = null, offset = 0 } =
    Object.fromEntries(entries);

  const { rows } = await pool.query(
    `SELECT * FROM monitoring_executions
     WHERE endpoint_id = $1
       AND ($2::timestamptz IS NULL OR started_at >= $2)
       AND ($3::timestamptz IS NULL OR started_at < $3)
     ORDER BY started_at DESC, id DESC
     LIMIT $4 OFFSET $5`,
    [endpointId, from, to, limit, offset]
  );

  return rows;
}

export async function getInProgressExecutions() {
  const { rows } = await pool.query(
    `SELECT * FROM monitoring_executions
     WHERE execution_status = 'IN_PROGRESS'
     ORDER BY started_at, id`
  );

  return rows;
}
