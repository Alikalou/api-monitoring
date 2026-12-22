import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = resolve(process.argv[2] ?? process.env.SIMULATOR_CERT_DIR ??
  fileURLToPath(new URL('../certs/simulator/', import.meta.url)));
const files = ['ca.cert.pem', 'trusted.key.pem', 'trusted.cert.pem', 'untrusted.key.pem', 'untrusted.cert.pem'];

if (files.every((file) => existsSync(join(directory, file)))) {
  console.log(`Simulator certificates already exist in ${directory}`);
} else {
  if (files.some((file) => existsSync(join(directory, file)))) {
    throw new Error(`Incomplete certificate set in ${directory}; select a new certificate directory`);
  }

  let openssl = process.env.OPENSSL ?? 'openssl';
  if (!process.env.OPENSSL && process.platform === 'win32') {
    try {
      execFileSync(openssl, ['version'], { stdio: 'ignore' });
    } catch {
      const gitPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
      openssl = resolve(gitPath, '../../bin/openssl.exe');
    }
  }

  const temporary = mkdtempSync(join(tmpdir(), 'api-simulator-certs-'));
  try {
    writeFileSync(join(temporary, 'openssl.cnf'), `[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost,IP:127.0.0.1
`);
    const run = (args) => execFileSync(openssl, args, { cwd: temporary, stdio: ['ignore', 'ignore', 'pipe'] });

    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
      '-config', 'openssl.cnf', '-extensions', 'ca', '-subj', '/CN=API Monitoring Simulator CA',
      '-keyout', 'ca.key.pem', '-out', 'ca.cert.pem']);
    run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-config', 'openssl.cnf',
      '-subj', '/CN=localhost', '-keyout', 'trusted.key.pem', '-out', 'trusted.csr.pem']);
    run(['x509', '-req', '-in', 'trusted.csr.pem', '-CA', 'ca.cert.pem', '-CAkey', 'ca.key.pem',
      '-CAcreateserial', '-sha256', '-days', '825', '-extfile', 'openssl.cnf', '-extensions', 'server',
      '-out', 'trusted.cert.pem']);
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '825',
      '-config', 'openssl.cnf', '-extensions', 'server', '-subj', '/CN=localhost',
      '-keyout', 'untrusted.key.pem', '-out', 'untrusted.cert.pem']);

    mkdirSync(directory, { recursive: true });
    for (const file of files) {
      copyFileSync(join(temporary, file), join(directory, file), constants.COPYFILE_EXCL);
    }
    console.log(`Generated simulator certificates in ${directory}`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
