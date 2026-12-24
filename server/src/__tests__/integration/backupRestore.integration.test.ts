/**
 * Integration test: restore is all-or-nothing and round-trips a real dump (E7-R12).
 *
 * Uses the real pg_dump, gzip and psql against the test database, with BACKUP_DIR in a temp folder.
 * (a) A dump that fails halfway (creates a probe table, then selects from a missing table) through
 *     POST /api/backup/restore answers 500 RESTORE_FAILED; the probe table is not left behind, the
 *     journal count is unchanged and a pre-restore safety backup exists.
 * (c) A truncated .sql.gz (valid prefix, cut before the gzip trailer) answers 400 BACKUP_FILE_INVALID
 *     before any safety backup or psql run: psql would otherwise commit the decompressed prefix.
 * (b) A backup made by createBackup from the test database is restored into a scratch database
 *     (created here, dropped in afterAll) and has the same row counts.
 * Skipped with a message when psql or pg_dump 16+ is missing, or (b only) the role cannot create
 * databases; under CI a missing client fails instead, so the test is never skipped silently there.
 * No fiscal year is created.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { psql, scratchDatabase, scratchSupport } from '../helpers/scratchDatabase';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { createBackup, restoreBackup } from '../../services/backupService';
import backupRouter from '../../routes/backup';

const DB_URL = process.env.DATABASE_URL ?? '';
const { tools: toolsOk, createDb: canCreateDb } = scratchSupport('backupRestore.integration');
const d = toolsOk ? describe : describe.skip;
const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const probe = `it_restore_probe_${tag}`;
const scratch = scratchDatabase('entaris_restore_probe');

let prisma: PrismaClient;
let pool: Pool;
let dir: string;

beforeAll(async () => {
  if (!toolsOk) return;
  pool = new Pool({ connectionString: DB_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-restore-'));
  vi.stubEnv('BACKUP_DIR', dir);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (toolsOk) {
    // Only reached when the all-or-nothing guarantee regressed and the probe survived.
    psql(DB_URL, `DROP TABLE IF EXISTS ${probe}`);
    scratch.drop();
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

/** Runs fn in a transaction that is always rolled back, with route handlers bound to it. */
async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

d('backup restore against a real database', () => {
  it('(a) rolls back a dump that fails halfway and answers 500', async () => {
    const bad = `bad-${tag}.sql.gz`;
    fs.writeFileSync(
      path.join(dir, bad),
      zlib.gzipSync(`CREATE TABLE ${probe} (x int);\nINSERT INTO ${probe} VALUES (1);\nSELECT * FROM it_no_such_table_${tag};\n`),
    );

    await inRollback(async (tx) => {
      const journalsBefore = Number(psql(DB_URL, 'SELECT count(*) FROM journal_entries'));
      const actor = await createCapUser(tx, [], { superAdmin: true });

      const r = await callRoute(backupRouter, 'post', '/restore', { body: { filename: bad }, ...actor });

      expect(r.status).toBe(500);
      expect(r.body.code).toBe('RESTORE_FAILED');
      expect(r.body.error).toContain('data tidak berubah');
      expect(r.body.safetyBackup).toMatch(/^pre-restore-/);
      expect(fs.existsSync(path.join(dir, r.body.safetyBackup))).toBe(true);
      expect(psql(DB_URL, `SELECT to_regclass('public.${probe}') IS NULL`)).toBe('t');
      expect(Number(psql(DB_URL, 'SELECT count(*) FROM journal_entries'))).toBe(journalsBefore);
    });
  }, 120_000);

  it('(c) refuses a truncated archive before taking a safety backup or running psql', async () => {
    const cut = `cut-${tag}.sql.gz`;
    const whole = zlib.gzipSync(`CREATE TABLE ${probe} (x int);\nINSERT INTO ${probe} VALUES (1);\n${'SELECT 1;\n'.repeat(200)}`);
    fs.writeFileSync(path.join(dir, cut), whole.subarray(0, whole.length - 12));
    const safetyBefore = fs.readdirSync(dir).filter((f) => f.startsWith('pre-restore-')).length;

    await inRollback(async (tx) => {
      const actor = await createCapUser(tx, [], { superAdmin: true });

      const r = await callRoute(backupRouter, 'post', '/restore', { body: { filename: cut }, ...actor });

      expect(r.status).toBe(400);
      expect(r.body.code).toBe('BACKUP_FILE_INVALID');
      expect(r.body.error).toContain('Data tidak berubah');
      expect(fs.readdirSync(dir).filter((f) => f.startsWith('pre-restore-'))).toHaveLength(safetyBefore);
      expect(psql(DB_URL, `SELECT to_regclass('public.${probe}') IS NULL`)).toBe('t');
    });
  }, 120_000);

  it.skipIf(!canCreateDb)('(b) restores a createBackup dump into a scratch database with the same rows', async () => {
    const dump = await createBackup('backup');
    scratch.create();

    const { safetyBackup } = await restoreBackup(path.join(dir, dump.filename), { databaseUrl: scratch.url });

    expect(safetyBackup).toMatch(/^pre-restore-/);
    for (const table of ['_prisma_migrations', '_loose_sql_migrations', 'accounts', 'users', 'roles']) {
      const sql = `SELECT count(*) FROM ${table}`;
      expect(psql(scratch.url, sql), table).toBe(psql(DB_URL, sql));
    }
  }, 180_000);
});
