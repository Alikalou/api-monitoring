import { pool } from '../db.js';
import { getEnabledEndpointSchedules } from '../repositories/endpoints.js';
import { getInProgressExecutions, updateExecution } from '../repositories/executions.js';
import { coordinateCheck } from './check-coordinator.js';
import { createScheduler } from './scheduler.js';

const scheduler = createScheduler({
  getEnabledEndpointSchedules,
  getInProgressExecutions,
  updateExecution,
  coordinateCheck
});

let shutdownPromise;
function shutdown() {
  shutdownPromise ??= (async () => {
    await scheduler.stop();
    await pool.end();
  })();
  return shutdownPromise;
}

function handleSignal() {
  void shutdown().catch((error) => {
    console.error('Monitoring engine shutdown failed', error);
    process.exitCode = 1;
  });
}

process.on('SIGINT', handleSignal);
process.on('SIGTERM', handleSignal);

try {
  await scheduler.start();
} catch (error) {
  console.error('Monitoring engine startup failed', error);
  process.exitCode = 1;
  await shutdown();
}
