import { pool } from '../db.js';
import {
  getEndpointById,
  updateEndpointOperationalState
} from '../repositories/endpoints.js';
import { createExecution, updateExecution } from '../repositories/executions.js';
import { executeRequest } from './request-executor.js';
import { classifyFailures } from './failure-classifier.js';
import { buildOperationalStateUpdate } from './operational-state-manager.js';

function requireUpdated(row, message) {
  if (!row) {
    throw new Error(message);
  }

  return row;
}

function errorDescription(stage, error) {
  // Avoid logging database details or complete request/error objects.
  if (typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)) {
    return stage + ' failed (' + error.code + ')';
  }

  if (['request execution', 'failure classification', 'operational state update'].includes(stage)
      && typeof error?.message === 'string') {
    return stage + ' failed: ' + error.message;
  }

  return stage + ' failed';
}

async function persistCompletedExecution(executionId, endpointId, observation, state) {
  const client = await pool.connect();
  let transactionStarted = false;
  let releaseError;

  try {
    await client.query('BEGIN');
    transactionStarted = true;

    const execution = requireUpdated(await updateExecution(executionId, {
      execution_status: 'COMPLETED',
      finished_at: state.last_completed_at,
      response_status_code: observation.outcome === 'RESPONSE' ? observation.statusCode : null,
      response_latency_ms: observation.outcome === 'RESPONSE' ? Math.round(observation.durationMs) : null,
      failure_codes: state.active_failure_codes,
      resulting_health_status: state.health_status
    }, client), 'Execution is no longer in progress');

    requireUpdated(
      await updateEndpointOperationalState(endpointId, state, client),
      'Endpoint no longer exists'
    );

    await client.query('COMMIT');
    return execution;
  } catch (error) {
    if (!transactionStarted) {
      releaseError = error;
    } else {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        releaseError = rollbackError;
        console.error(errorDescription('execution rollback', rollbackError));
      }
    }

    throw error;
  } finally {
    client.release(releaseError);
  }
}

// The caller owns the AbortController and supplies a synchronous callback
// to register the execution ID for operator cancellation.
export async function executeCheck(endpointId, signal, { onExecutionStarted = () => {} } = {}) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new TypeError('signal must be an AbortSignal');
  }

  if (typeof onExecutionStarted !== 'function') {
    throw new TypeError('onExecutionStarted must be a function');
  }

  let execution;
  let stage = 'endpoint retrieval';

  try {
    const endpoint = await getEndpointById(endpointId);

    if (!endpoint?.enabled || signal?.aborted) {
      return null;
    }

    stage = 'execution creation';
    execution = await createExecution({
      endpoint_id: endpoint.id,
      started_at: new Date()
    });

    stage = 'execution registration';
    onExecutionStarted(execution.id);

    stage = 'request execution';
    const observation = await executeRequest({
      url: endpoint.url,
      method: endpoint.http_method,
      headers: endpoint.request_headers,
      body: endpoint.request_body,
      timeoutMs: endpoint.timeout_ms
    }, signal);

    // The executor explicitly distinguishes an operator abort from a timeout.
    // Never interpret an unrelated exception as cancellation based on signal.aborted.
    // A cancellation arriving after a normal observation but before finalization
    // can still be honored; a timeout that already won remains a timeout.
    if (observation.outcome === 'CANCELLED' ||
        (signal?.aborted && ['RESPONSE', 'TRANSPORT_ERROR'].includes(observation.outcome))) {
      stage = 'cancellation persistence';
      return requireUpdated(await updateExecution(execution.id, {
        execution_status: 'CANCELLED',
        finished_at: new Date()
      }), 'Execution is no longer in progress');
    }

    stage = 'failure classification';
    const { failureCodes } = classifyFailures(observation, {
      expectedStatusCode: endpoint.expected_status_code,
      latencyThresholdMs: endpoint.latency_threshold_ms,
      expectedResponseFormat: endpoint.expected_response_format
    });

    stage = 'operational state update';
    const state = buildOperationalStateUpdate(endpoint.health_status, failureCodes);

    // Finalization is not abortable. Later signals cannot change its outcome.
    stage = 'result persistence';
    return await persistCompletedExecution(execution.id, endpoint.id, observation, state);
  } catch (error) {
    const description = errorDescription(stage, error);
    console.error(description);

    // No record exists to update, or the intended terminal cancellation
    // could not be persisted. Leave reconciliation to application startup.
    if (!execution || stage === 'cancellation persistence') {
      throw error;
    }

    try {
      // The repository only updates IN_PROGRESS rows, including after an
      // uncertain COMMIT outcome; never overwrite an already terminal result.
      return requireUpdated(await updateExecution(execution.id, {
        execution_status: 'FAILED',
        finished_at: new Date(),
        execution_error: description
      }), 'Execution is no longer in progress');
    } catch (persistenceError) {
      console.error(errorDescription('failure persistence', persistenceError));
      throw new AggregateError([error, persistenceError], 'Could not persist execution failure');
    }
  }
}
