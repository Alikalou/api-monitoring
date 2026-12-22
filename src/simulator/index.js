import { startSimulator } from './server.js';

const simulator = await startSimulator({
  endpointCount: Number(process.env.SIMULATOR_ENDPOINT_COUNT ?? 3),
  basePort: Number(process.env.SIMULATOR_BASE_PORT ?? 8443),
  controlPort: Number(process.env.SIMULATOR_CONTROL_PORT ?? 8080),
  certificateDirectory: process.env.SIMULATOR_CERT_DIR
});

console.log(`Simulator control: ${simulator.controlUrl}`);
for (const endpoint of simulator.endpoints) console.log(`Endpoint ${endpoint.id}: ${endpoint.url}`);

async function shutdown() {
  await simulator.close();
  console.log('Simulator stopped');
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
