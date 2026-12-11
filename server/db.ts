import pg from 'pg';
import { readdirSync, readFileSync } from 'node:fs';
import { config } from './config.ts';

pg.types.setTypeParser(1082, (v) => v); // DATE stays 'YYYY-MM-DD'

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30_000,
  statement_timeout: 15_000,
});

export type Db = { query: (text: string, params?: any[]) => Promise<pg.QueryResult<any>> };

export const q = async <T = any>(text: string, params?: any[]): Promise<T[]> => (await pool.query(text, params)).rows;
export const q1 = async <T = any>(text: string, params?: any[]): Promise<T | undefined> => (await q<T>(text, params))[0];

export async function tx<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function migrate(): Promise<string[]> {
  const dir = new URL('./migrations/', import.meta.url);
  const applied: string[] = [];
  await tx(async (db) => {
    await db.query('select pg_advisory_xact_lock(7426001)');
    await db.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await db.query('select name from schema_migrations')).rows.map((r) => r.name));
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      await db.query(readFileSync(new URL(f, dir), 'utf8'));
      await db.query('insert into schema_migrations (name) values ($1)', [f]);
      applied.push(f);
    }
  });
  return applied;
}

// Cross-instance change notifications. Payloads are topic names only - never PHI.
export const notify = (db: Db, topic: 'calls' | 'members' | 'pcrs' | 'messages' | 'stock' | 'fleet') => db.query('select pg_notify($1, $2)', ['ems', topic]);
