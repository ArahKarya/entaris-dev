/**
 * A database of its own for tests of backup, restore and data reset, which cannot run in a transaction
 * that is rolled back. Needs psql and pg_dump 16+ and a role that may create databases.
 */
import { execFileSync } from 'node:child_process';

const DB_URL = process.env.DATABASE_URL ?? '';

function clientMajor(cmd: string): number {
  try {
    const m = /(\d+)(?:\.\d+)?/.exec(execFileSync(cmd, ['--version'], { encoding: 'utf8' }));
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

/** Runs one SQL text; psql rejects Prisma's `?schema=` parameter. */
export function psql(url: string, sql: string): string {
  return execFileSync('psql', [url.replace(/\?.*$/, ''), '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' }).trim();
}

export const hasPgTools = clientMajor('psql') >= 16 && clientMajor('pg_dump') >= 16;

function mayCreateDatabase(): boolean {
  if (!DB_URL || !hasPgTools) return false;
  try {
    return psql(DB_URL, 'SELECT rolcreatedb OR rolsuper FROM pg_roles WHERE rolname = current_user') === 't';
  } catch {
    return false;
  }
}

/** Under CI missing client tools fail the file, so these tests are never skipped silently there. */
export function scratchSupport(file: string): { tools: boolean; createDb: boolean } {
  if (DB_URL && !hasPgTools) {
    if (process.env.CI) throw new Error(`${file} needs psql and pg_dump 16+ (install postgresql-client-16)`);
    console.warn(`${file}: skipped, psql/pg_dump 16+ not found`);
  }
  const createDb = mayCreateDatabase();
  if (DB_URL && hasPgTools && !createDb) console.warn(`${file}: cases on a scratch database skipped, the database role has no CREATEDB`);
  return { tools: !!DB_URL && hasPgTools, createDb };
}

export interface ScratchDatabase { name: string; url: string; created: () => boolean; create: () => void; drop: () => void }

/** An empty database next to the test database; `drop` does nothing before `create`. */
export function scratchDatabase(prefix: string): ScratchDatabase {
  const name = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const url = DB_URL && Object.assign(new URL(DB_URL), { pathname: `/${name}` }).toString();
  let created = false;
  return {
    name,
    url,
    created: () => created,
    create: () => { psql(DB_URL, `CREATE DATABASE ${name}`); created = true; },
    drop: () => { if (created) psql(DB_URL, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); },
  };
}
