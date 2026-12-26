// Runtime state is derived from the entry's timer, workflow and enabled flag.
// An entry is retained while a disabled endpoint drains its active workflow.
export function createScheduler({
  getEnabledEndpointSchedules,
  getInProgressExecutions,
  updateExecution,
  coordinateCheck,
  pollIntervalMs = 2000,
  now = () => performance.now(),
  onError = (error) => console.error('Monitoring scheduler:', error)
}) {
  const endpoints = new Map();
  let stopping = false;
  let startPromise;
  let stopPromise;
  let pollTimer;
  let pollPromise;

  function clearTimer(entry) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  function schedule(entry, delay) {
    if (stopping || !entry.enabled) return;
    const timer = setTimeout(() => {
      if (entry.timer !== timer) return;
      entry.timer = undefined;
      startCheck(entry);
    }, Math.ceil(delay));
    entry.timer = timer;
  }

  function startCheck(entry) {
    if (stopping || !entry.enabled || endpoints.get(entry.id) !== entry) return;
    const started = now();
    const active = { controller: new AbortController(), executionId: undefined };
    entry.active = active;

    // Claim the runtime entry before calling the asynchronous coordinator.
    active.promise = Promise.resolve().then(() =>
      coordinateCheck(entry.id, active.controller.signal, (id) => {
        active.executionId = id;
      })
    ).catch(onError).finally(() => {
      entry.active = undefined;
      if (stopping || !entry.enabled) {
        endpoints.delete(entry.id);
        return;
      }
      schedule(entry, Math.max(0, entry.intervalMs - (now() - started)));
    });
  }

  function reconcile(schedules) {
    const desired = new Map(schedules.map((row) => [row.id, row.interval_ms]));

    for (const [id, entry] of endpoints) {
      if (!desired.has(id)) {
        entry.enabled = false;
        clearTimer(entry);
        if (!entry.active) endpoints.delete(id);
        continue;
      }

      const intervalMs = desired.get(id);
      entry.enabled = true;
      if (entry.intervalMs !== intervalMs) {
        entry.intervalMs = intervalMs;
        if (entry.timer !== undefined) {
          clearTimer(entry);
          schedule(entry, intervalMs);
        }
      }
      desired.delete(id);
    }

    for (const [id, intervalMs] of desired) {
      const entry = { id, intervalMs, enabled: true };
      endpoints.set(id, entry);
      startCheck(entry);
    }
  }

  async function poll() {
    try {
      const schedules = await getEnabledEndpointSchedules();
      if (!stopping) reconcile(schedules);
    } catch (error) {
      // A failed read is not an empty set of enabled endpoints.
      onError(error);
    }

    if (stopping) return;
    try {
      const executions = await getInProgressExecutions();
      if (stopping) return;
      for (const execution of executions) {
        if (execution.cancellation_requested_at == null) continue;
        const active = endpoints.get(execution.endpoint_id)?.active;
        if (active?.executionId === execution.id) {
          active.controller.abort();
        }
      }
    } catch (error) {
      onError(error);
    }
  }

  function pollAndReschedule() {
    if (stopping) return Promise.resolve();
    pollPromise = poll().finally(() => {
      if (!stopping) {
        pollTimer = setTimeout(() => {
          pollTimer = undefined;
          void pollAndReschedule();
        }, pollIntervalMs);
      }
    });
    return pollPromise;
  }

  // Only the single monitoring engine may perform startup recovery.
  async function initialize() {
    const unresolved = await getInProgressExecutions();
    for (const execution of unresolved) {
      await updateExecution(execution.id, {
        execution_status: 'FAILED',
        finished_at: new Date(Math.max(
          Date.now(),
          new Date(execution.started_at).getTime(),
          execution.cancellation_requested_at == null
            ? 0
            : new Date(execution.cancellation_requested_at).getTime()
        )),
        execution_error: 'Monitoring engine stopped before execution completed'
      });
    }
    if (!stopping) await pollAndReschedule();
  }

  function start() {
    if (stopping) throw new Error('Scheduler has stopped');
    startPromise ??= initialize();
    return startPromise;
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    clearTimeout(pollTimer);
    for (const entry of endpoints.values()) clearTimer(entry);

    stopPromise = (async () => {
      // A poll already awaiting a DB read must finish without applying changes.
      await Promise.allSettled([startPromise, pollPromise]);
      await Promise.allSettled(
        [...endpoints.values()].map((entry) => entry.active?.promise)
      );
      endpoints.clear();
    })();
    return stopPromise;
  }

  return { start, stop };
}
