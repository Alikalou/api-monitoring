import { readdir, readFile } from 'node:fs/promises';
import { pool } from './db.js';

const migrationsDirectory = new URL(
  '../migrations/',
  import.meta.url
);

try {
  // Discover migration files
  const migrations = (await readdir(migrationsDirectory))
    .filter((name) => name.endsWith('.sql'))
    .sort();

  // Acquire a dedicated database connection
  const client = await pool.connect();

  try {
    // Begin transaction and acquire migration lock
    await client.query('BEGIN');

    await client.query(`
            SELECT pg_advisory_xact_lock(
                hashtext('api-monitoring:migrations')
            )
        `);

    // Initialize migration tracking table
    await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                name        TEXT        PRIMARY KEY,
                applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        `);

    // Identify applied and pending migrations
    const { rows } = await client.query(
      'SELECT name FROM schema_migrations'
    );

    const applied = new Set(
      rows.map((row) => row.name)
    );

    const pending = migrations.filter(
      (name) => !applied.has(name)
    );

    // Execute and record pending migrations
    for (const name of pending) {
      const sql = await readFile(
        new URL(name, migrationsDirectory),
        'utf8'
      );

      await client.query(sql);

      await client.query(
        'INSERT INTO schema_migrations (name) VALUES ($1)',
        [name]
      );
    }

    // Commit transaction and report results
    await client.query('COMMIT');

    console.log(
      pending.length
        ? `Applied migrations: ${pending.join(', ')}`
        : 'No pending migrations'
    );

  } catch (error) {
    await client.query('ROLLBACK');
    throw error;

  } finally {
    client.release();
  }

} finally {
  await pool.end();
}