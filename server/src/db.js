import pg from 'pg';
import { config } from './config.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.DATABASE_URL,
  ssl: config.DATABASE_SSL ? true : undefined,
  max: 10,
  idleTimeoutMillis: 300_000,
  keepAlive: true,
  connectionTimeoutMillis: 10_000,
  allowExitOnIdle: false
});

pool.on('error', error => {
  console.error('Unexpected PostgreSQL pool error:', error);
});

// Age always comes from the date of birth given at signup. The stored age is only
// a fallback for older accounts that never gave one. Needs `users u`, `profiles p`.
export const AGE_SQL = 'COALESCE(EXTRACT(YEAR FROM AGE(CURRENT_DATE,u.date_of_birth))::int,p.age)';

export async function withTransaction(callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
