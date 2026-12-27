import { getMonitoringConfigAndCancellationRequests } from '../repositories/endpoints.js';
import { getInProgressExecutions, updateExecution } from '../repositories/executions.js';
import { coordinateCheck } from './check-coordinator.js';

const pollIntervalMs = 2000;

async function recoverExecutions() {
  for (const execution of await getInProgressExecutions()) {
    const finishedAt = Math.max(
      Date.now(), execution.started_at, execution.cancellation_requested_at
    );
    await updateExecution(execution.id, {
      execution_status: 'FAILED',
      finished_at: new Date(finishedAt),
      execution_error: 'Monitoring stopped before the execution finished'
    });
  }
}

export class Scheduler {
  #endpoints = new Map();
  #running = false;
  #startup;
  #polling;
  #pollTimer;
  #shutdown;
  #check;
  #now;

  constructor({ check = coordinateCheck, now = () => performance.now() } = {}) {
    this.#check = check;
    this.#now = now;
  }

  start() {
    if (this.#shutdown) {
      throw new Error('Scheduler is shutting down');
    }
    if (!this.#running) {
      this.#running = true;
      this.#startup = this.#initialize();
    }
    return this.#startup;
  }

  async #initialize() {
    try {
      await recoverExecutions();
      if (this.#running) {
        await this.#reconcile();
      }
    } catch (error) {
      this.#running = false;
      throw error;
    }
    this.#schedulePoll();
  }

  #schedulePoll() {
    if (!this.#running) return;

    this.#pollTimer = setTimeout(() => {
      this.#polling = this.#reconcile()
        .catch(error => console.error('Scheduler reconciliation failed', error))
        .finally(() => this.#schedulePoll());
    }, pollIntervalMs);
  }

  async #reconcile() {
    const configurations = await getMonitoringConfigAndCancellationRequests();
    if (!this.#running) return;

    const seen = new Set();
    for (const config of configurations) {
      const { id, enabled, interval_ms, cancellation_execution_id } = config;
      seen.add(id);
      const endpoint = this.#endpoints.get(id);
      if (cancellation_execution_id != null && endpoint?.active?.id === cancellation_execution_id) {
        endpoint.active.controller.abort();
      }

      if (!enabled) {
        this.#disable(id);
      } else if (!endpoint) {
        const runtime = { id, enabled, intervalMs: interval_ms };
        this.#endpoints.set(id, runtime);
        this.#run(runtime);
      } else {
        endpoint.enabled = true;
        if (endpoint.intervalMs === interval_ms) continue;

        endpoint.intervalMs = interval_ms;
        if (endpoint.active) continue;

        clearTimeout(endpoint.timer);
        this.#schedule(endpoint, interval_ms);
      }
    }

    for (const id of this.#endpoints.keys()) {
      if (!seen.has(id)) this.#disable(id);
    }
  }

  #disable(id) {
    const endpoint = this.#endpoints.get(id);
    if (!endpoint) return;

    endpoint.enabled = false;
    if (!endpoint.active) {
      clearTimeout(endpoint.timer);
      this.#endpoints.delete(id);
    }
  }

  #schedule(endpoint, delay) {
    endpoint.timer = setTimeout(() => this.#run(endpoint), delay);
  }

  #run(endpoint) {
    if (!this.#running || !endpoint.enabled) return;

    endpoint.timer = undefined;
    const active = { controller: new AbortController() };
    endpoint.active = active;
    active.workflow = this.#execute(endpoint, active);
  }

  async #execute(endpoint, active) {
    const started = this.#now();
    try {
      await this.#check(endpoint.id, active.controller.signal, id => {
        active.id = id;
      });
    } catch (error) {
      console.error('Monitoring workflow failed for endpoint', endpoint.id, error);
    } finally {
      endpoint.active = undefined;
      if (this.#running && endpoint.enabled) {
        const duration = this.#now() - started;
        this.#schedule(endpoint, Math.max(0, endpoint.intervalMs - duration));
      } else {
        this.#endpoints.delete(endpoint.id);
      }
    }
  }

  stop() {
    if (this.#shutdown) return this.#shutdown;

    this.#running = false;
    clearTimeout(this.#pollTimer);
    const pending = [this.#startup, this.#polling];
    for (const endpoint of this.#endpoints.values()) {
      clearTimeout(endpoint.timer);
      if (endpoint.active) pending.push(endpoint.active.workflow);
    }
    this.#shutdown = Promise.allSettled(pending).then(() => {
      this.#endpoints.clear();
      this.#shutdown = undefined;
    });
    return this.#shutdown;
  }
}
