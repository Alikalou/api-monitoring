import { pool } from './db.js';

try {
  const { rows } = await pool.query('SELECT 1 AS result');
  console.log('SELECT 1:', rows[0].result);
} finally {
  await pool.end();
}
