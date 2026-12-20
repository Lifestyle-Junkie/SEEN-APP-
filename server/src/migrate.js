import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { pool } from './db.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDirectory = resolve(here, '../migrations');

try {
  await pool.query(`CREATE TABLE IF NOT EXISTS api_migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);

  const migrations = (await readdir(migrationsDirectory))
    .filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort();

  for (const migrationName of migrations) {
    const alreadyApplied = await pool.query('SELECT 1 FROM api_migrations WHERE name=$1', [migrationName]);
    if (alreadyApplied.rowCount) {
      console.log(`Migration ${migrationName} is already applied.`);
      continue;
    }

    const sql = await readFile(resolve(migrationsDirectory,migrationName),'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO api_migrations (name) VALUES ($1)', [migrationName]);
      await client.query('COMMIT');
      console.log(`Applied migration ${migrationName}.`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
} catch (error) {
  console.error('Database migration failed:', error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
