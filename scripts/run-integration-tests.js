import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const database = `api_monitoring_test_${randomUUID().replaceAll('-', '')}`;
const admin = new pg.Client({ database: 'postgres' });
let created = false;

try {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${database}"`);
  created = true;
  console.log(`Created integration test database: ${database}`);

  const options = {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, PGDATABASE: database },
    stdio: 'inherit'
  };

  execFileSync(process.execPath, ['src/migrate.js'], options);
  execFileSync(process.execPath, ['--test', 'test/persistence.test.js'], options);
} finally {
  try {
    if (created) {
      await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      console.log(`Removed integration test database: ${database}`);
    }
  } finally {
    await admin.end();
  }
}
