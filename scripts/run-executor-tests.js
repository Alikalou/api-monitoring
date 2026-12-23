import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'request-executor-test-'));
const options = {
  cwd: new URL('../', import.meta.url),
  stdio: 'inherit'
};

try {
  execFileSync(process.execPath, ['scripts/generate-simulator-certs.js', directory], options);
  execFileSync(process.execPath, ['--test', 'test/request-executor.test.js'], {
    ...options,
    env: {
      ...process.env,
      EXECUTOR_TEST_CERT_DIR: directory,
      NODE_EXTRA_CA_CERTS: join(directory, 'ca.cert.pem')
    }
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
