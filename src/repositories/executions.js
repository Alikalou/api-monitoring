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
const listFields = new Set(['endpointId', 'status', 'health', 'from', 'to', 'limit', 'cursor']);
const executionStatuses = new Set(['IN_PROGRESS', 'COMPLETED', 'FAILED', 'CANCELLED']);
const healthStatuses = new Set(['HEALTHY', 'UNHEALTHY']);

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

export async function createExecution(execution, client = pool) {
  const entries = executionEntries(execution, creationFields);
  if (entries.length !== creationFields.size) {
    throw new TypeError('Execution requires endpoint_id and started_at');
  }

  const { endpoint_id, started_at } = Object.fromEntries(entries);
  const { rows } = await client.query(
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

export async function getExecutionById(id, client = pool) {
  if (id === undefined) {
    throw new TypeError('Execution id is required');
  }

  const { rows } = await client.query(
    'SELECT * FROM monitoring_executions WHERE id = $1',
    [id]
  );

  return rows[0] ?? null;
}

// Legacy history interface retained for existing callers. New consumers use getExecutions.
export async function getExecutionsByEndpointId(endpointId, options = {}, client = pool) {
  if (endpointId === undefined) {
    throw new TypeError('Endpoint id is required');
  }

  const entries = executionEntries(options, historyFields);
  const { from = null, to = null, limit = null, offset = 0 } =
    Object.fromEntries(entries);

  const { rows } = await client.query(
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

export async function getInProgressExecutions(client = pool) {
  const { rows } = await client.query(
    `SELECT * FROM monitoring_executions
     WHERE execution_status = 'IN_PROGRESS'
     ORDER BY started_at, id`
  );

  return rows;
}

export async function getActiveExecutionByEndpointId(endpointId, client = pool) {
  if (endpointId === undefined) {
    throw new TypeError('Endpoint id is required');
  }
  const { rows } = await client.query(
    `SELECT * FROM monitoring_executions
     WHERE endpoint_id = $1 AND execution_status = 'IN_PROGRESS'`,
    [endpointId]
  );
  return rows[0] ?? null;
}

// Returns a page across all endpoints, or one endpoint when endpointId is set.
// The cursor is an exact UTC timestamp string (microseconds) and BIGINT id
// string, not a JavaScript Date or Number, which can lose database precision.
export async function getExecutions(options = {}, client = pool) {
  const {
    endpointId, status, health, from, to, limit = 50, cursor
  } = Object.fromEntries(executionEntries(options, listFields));

  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError('Execution page limit must be an integer between 1 and 100');
  }
  if (status !== undefined && !executionStatuses.has(status)) {
    throw new TypeError('Invalid execution status filter');
  }
  if (health !== undefined && !healthStatuses.has(health)) {
    throw new TypeError('Invalid resulting health filter');
  }

  if (cursor !== undefined) {
    const entries = executionEntries(cursor, new Set(['started_at', 'id']));
    if (entries.length !== 2 || typeof cursor.started_at !== 'string'
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.started_at)
        || typeof cursor.id !== 'string' || !/^\d+$/.test(cursor.id)) {
      throw new TypeError('Invalid execution cursor');
    }
  }

  const values = [];
  const bind = value => '$' + values.push(value);
  const conditions = [];
  if (endpointId !== undefined) conditions.push(`endpoint_id = ${bind(endpointId)}`);
  if (status !== undefined) conditions.push(`execution_status = ${bind(status)}`);
  if (health !== undefined) conditions.push(`resulting_health_status = ${bind(health)}`);
  if (from != null) conditions.push(`started_at >= ${bind(from)}`);
  if (to != null) conditions.push(`started_at < ${bind(to)}`);
  if (cursor !== undefined) {
    conditions.push(`(started_at, id) < (${bind(cursor.started_at)}::timestamptz, ${bind(cursor.id)}::bigint)`);
  }

  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const { rows } = await client.query(
    `SELECT *, to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_started_at
     FROM monitoring_executions
     ${where}
     ORDER BY started_at DESC, id DESC
     LIMIT ${bind(limit + 1)}`,
    values
  );

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit
    ? { started_at: last.cursor_started_at, id: last.id }
    : null;

  return {
    executions: page.map(({ cursor_started_at, ...execution }) => execution),
    nextCursor
  };
}
