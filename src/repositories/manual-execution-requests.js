import { pool } from '../db.js';

const rejectionReasons = new Set(['ENDPOINT_DISABLED', 'ENDPOINT_ARCHIVED']);

function requireId(id, name) {
  if (id == null) throw new TypeError(`${name} is required`);
}

export async function createManualExecutionRequest(endpointId, client = pool) {
  requireId(endpointId, 'Endpoint id');
  const { rows } = await client.query(
    'INSERT INTO manual_execution_requests (endpoint_id) VALUES ($1) RETURNING *',
    [endpointId]
  );
  return rows[0];
}

export async function getManualExecutionRequestById(id, client = pool) {
  requireId(id, 'Manual request id');
  const { rows } = await client.query(
    'SELECT * FROM manual_execution_requests WHERE id = $1', [id]
  );
  return rows[0] ?? null;
}

export async function getPendingManualExecutionRequestByEndpointId(endpointId, client = pool) {
  requireId(endpointId, 'Endpoint id');
  const { rows } = await client.query(
    `SELECT * FROM manual_execution_requests
     WHERE endpoint_id = $1 AND status = 'PENDING'`,
    [endpointId]
  );
  return rows[0] ?? null;
}

export async function getPendingManualExecutionRequests(client = pool) {
  const { rows } = await client.query(
    `SELECT * FROM manual_execution_requests WHERE status = 'PENDING'
     ORDER BY requested_at, id`
  );
  return rows;
}

export async function acceptManualExecutionRequest(id, executionId, client = pool) {
  requireId(id, 'Manual request id');
  requireId(executionId, 'Execution id');
  const { rows } = await client.query(
    `UPDATE manual_execution_requests SET status = 'ACCEPTED', execution_id = $2
     WHERE id = $1 AND status = 'PENDING' RETURNING *`,
    [id, executionId]
  );
  return rows[0] ?? null;
}

export async function rejectManualExecutionRequest(id, reason, client = pool) {
  requireId(id, 'Manual request id');
  if (!rejectionReasons.has(reason)) throw new TypeError('Invalid manual request rejection reason');
  const { rows } = await client.query(
    `UPDATE manual_execution_requests SET status = 'REJECTED', rejection_reason = $2
     WHERE id = $1 AND status = 'PENDING' RETURNING *`,
    [id, reason]
  );
  return rows[0] ?? null;
}
