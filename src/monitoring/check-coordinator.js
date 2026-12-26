import { pool } from '../db.js';
import { getEndpointById, updateEndpointOperationalState } from '../repositories/endpoints.js';
import { createExecution, updateExecution } from '../repositories/executions.js';
import { executeRequest } from './request-executor.js';
import { classifyFailures } from './failure-classifier.js';
import { buildOperationalStateUpdate } from './operational-state-manager.js';

// Finish execution simply updates an execution, but it is our update execution unit dedicated to finishing an exeuction
async function finishExecution(id, changes, client) {
  const updated = await updateExecution(id, changes, client);
  if (!updated) {
    throw new Error('Execution is no longer in progress');
  }
  return updated;
}

// Persist assessment does two things, it finishes an execution and it persist an endpoint.
async function persistAssessment(execution, observation, state) {
  const client = await pool.connect();
  let rollbackError;
  try {
    await client.query('BEGIN');
    const completed = await finishExecution(execution.id, {
      execution_status: 'COMPLETED',
      finished_at: state.last_completed_at,
      response_status_code: observation.statusCode ?? null,
      response_latency_ms: Math.round(observation.durationMs),
      failure_codes: state.active_failure_codes,
      resulting_health_status: state.health_status
    }, client);

    const updated = await updateEndpointOperationalState(execution.endpoint_id, state, client);
    if (!updated) {
      throw new Error('Endpoint disappeared during finalization');
    }

    await client.query('COMMIT');
    return completed;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (failure) {
      rollbackError = failure;
      console.error('Assessment rollback failed', error, failure);
    }
    throw error;
  } finally {
    client.release(rollbackError);
  }
}

export async function coordinateCheck(endpointId, signal, onExecutionCreated) {
  const endpoint = await getEndpointById(endpointId);
  if (!endpoint?.enabled) {
    return null;
  }

  const execution = await createExecution({
    endpoint_id: endpoint.id,
    started_at: new Date()
  });

  let terminal;
  let originalError;
  try {
    onExecutionCreated?.(execution.id);
    const observation = await executeRequest({
      url: endpoint.url,
      method: endpoint.http_method,
      headers: endpoint.request_headers,
      body: endpoint.request_body,
      timeoutMs: endpoint.timeout_ms
    }, signal);

    if (observation.outcome === 'CANCELLED') {
      terminal = { execution_status: 'CANCELLED', finished_at: new Date() };
    } else {
      const { failureCodes } = classifyFailures(observation, {
        expectedStatusCode: endpoint.expected_status_code,
        latencyThresholdMs: endpoint.latency_threshold_ms,
        expectedResponseFormat: endpoint.expected_response_format
      });
      const state = buildOperationalStateUpdate(endpoint.health_status, failureCodes);
      return await persistAssessment(execution, observation, state);
    }
  } catch (error) {
    originalError = error;
    const message = typeof error?.message === 'string' ? error.message.trim() : '';
    terminal = {
      execution_status: 'FAILED',
      finished_at: new Date(),
      execution_error: message || 'Unexpected monitoring execution error'
    };
  }

  try {
    return await finishExecution(execution.id, terminal);
  } catch (persistenceError) {
    if (terminal.execution_status === 'FAILED') {
      console.error('Monitoring execution failed', originalError);
    }
    console.error('Could not persist terminal execution status', persistenceError);
    throw persistenceError;
  }
}
