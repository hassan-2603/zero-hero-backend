import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

const UP_FILES = [
  '001_zero_hero_schema.sql',
  '002_hardened_sl_exit_fields.sql',
  '003_remove_paper_mode.sql',
  '004_zebu_encrypted_credentials.sql',
  '005_zero_reserved_margin.sql',
  '006_observation_time_1429.sql',
];
const DOWN_FILES = [
  '006_observation_time_1429.down.sql',
  '005_zero_reserved_margin.down.sql',
  '004_zebu_encrypted_credentials.down.sql',
  '003_remove_paper_mode.down.sql',
  '002_hardened_sl_exit_fields.down.sql',
  '001_zero_hero_schema.down.sql',
];

export async function runMigrations(
  pool: Pool,
  direction: 'up' | 'down' = 'up'
): Promise<string[]> {
  const executed: string[] = [];
  const files = direction === 'up' ? UP_FILES : DOWN_FILES;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const fileName of files) {
      const sqlPath = path.join(MIGRATIONS_DIR, fileName);
      const sql = fs.readFileSync(sqlPath, 'utf8');
      await client.query(sql);
      executed.push(fileName);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return executed;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const direction = process.argv[2] === 'down' ? 'down' : 'up';
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is not set.');
    process.exit(1);
  }
  const pool = new Pool({ connectionString });
  runMigrations(pool, direction)
    .then((files) => {
      console.log(`Migration (${direction}) completed:`, files.join(', '));
      return pool.end();
    })
    .catch((err) => {
      console.error(`Migration (${direction}) failed:`, err);
      void pool.end();
      process.exit(1);
    });
}
