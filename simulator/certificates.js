import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function generateCertificates(directory) {
  mkdirSync(directory, { recursive: true });
  const run = (...args) => execFileSync('openssl', args, {
    cwd: directory, stdio: ['ignore', 'ignore', 'pipe']
  });

  // A private local CA signs the healthy certificate; a different, self-signed
  // certificate produces the TLS fault. Neither key belongs in version control.
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365',
    '-subj', '/CN=API Simulator Local CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', 'ca.key', '-out', 'ca.pem');
  run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
    '-keyout', 'valid.key', '-out', 'valid.csr');
  writeFileSync(join(directory, 'server.ext'),
    'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n');
  run('x509', '-req', '-in', 'valid.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-days', '365', '-extfile', 'server.ext', '-out', 'valid.pem');
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-keyout', 'invalid.key', '-out', 'invalid.pem');
}

export function readCertificates(directory) {
  const read = (name) => readFileSync(join(directory, name));
  return {
    ca: read('ca.pem'),
    valid: { key: read('valid.key'), cert: read('valid.pem') },
    invalid: { key: read('invalid.key'), cert: read('invalid.pem') }
  };
}
