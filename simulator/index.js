import { resolve } from 'node:path';
import { generateCertificates, readCertificates } from './certificates.js';
import { startSimulator } from './server.js';

const directory = resolve(process.env.SIM_CERT_DIR ?? 'simulator/.certificates');
if (process.argv.includes('--generate-certs')) {
  generateCertificates(directory);
  console.log('Local certificates generated in ' + directory);
} else {
  const simulator = await startSimulator({
    certificates: readCertificates(directory),
    count: Number(process.env.SIM_COUNT ?? 3),
    basePort: Number(process.env.SIM_BASE_PORT ?? 3101),
    controlPort: Number(process.env.SIM_CONTROL_PORT ?? 3100)
  });
  console.log('Control: ' + simulator.controlUrl + '/control/endpoints');
  for (const endpoint of simulator.endpoints()) console.log(endpoint.url);
  console.log('DNS failure target: https://simulator.invalid/api/1');

  const shutdown = async () => {
    try { await simulator.close(); }
    catch (error) { console.error(error); process.exitCode = 1; }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
