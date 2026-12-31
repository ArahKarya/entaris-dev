/**
 * Integration test of the repair history (PR-11.U1): GET /audit-logs/repair-runs and /repair-runs/:runId,
 * over HTTP behind the same guard as in index.ts.
 *
 * Fixture year 2516 (unique to this file). Everything runs in a rolled-back transaction. The runs of
 * the sample script come from the real run framework; runs that need a time of their own are written as
 * its audit rows, dated in 2516 so that they are the newest of the list.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@prisma/client';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { buildRouteInventory } from '../../ai/catalog/inventoryRoutes';
import { requirePerm } from '../../middleware/auth';
import auditRouter from '../../routes/audit';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { invalidatePermissionCache } from '../../services/permissionService';
import { recordRepairItem } from '../../services/repair/repairAudit';
import { rowFingerprint, type RepairPlanRow } from '../../services/repair/repairPlan';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { legacyJournal } from '../helpers/repairFixture';
import { runRepairInTx } from '../helpers/repairRun';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2516;
const NOW = new Date(`${Y}-06-01T03:00:00Z`);
const SCRIPT = 'e11-uji-riwayat';
const FIXED = 'catatan benar';

type Actor = { userId: string; role: string };
let prisma: PrismaClient;
let pool: Pool;
let server: Server;
let base = '';
let actor: Actor;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, { user: actor }); next(); });
  app.use('/api/audit-logs', requirePerm('audit'), auditRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/audit-logs`;
});

afterAll(async () => {
  if (!hasDb) return;
  await new Promise((resolve) => { server.close(resolve); });
  await prisma.$disconnect();
  await pool.end();
});

class Rollback extends Error {}
async function inRollback(fn: (tx: Tx) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      actor = await createCapUser(tx, [], { perms: { audit: 'view' } });
      await fn(tx);
      throw new Rollback();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  } finally {
    state.tx = null;
    invalidatePermissionCache();
  }
}

/** `body` is the JSON of the route. */
async function get(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: await res.json() };
}

/** Corrects the narration of the given journals; the one noted 'final' cannot be taken back. */
function noteScript(ids: readonly string[]): RepairScript {
  const plan = async (tx: Tx): Promise<RepairPlanRow[]> =>
    (await tx.journalEntry.findMany({ where: { id: { in: [...ids] }, narration: { not: FIXED } } })).map((je) => {
      const cls = je.narration === 'final' ? 'irreversible' : 'repair';
      return {
        key: `JE-${je.id}`, cls, action: 'fix-note', fingerprint: rowFingerprint(cls, 'fix-note', { note: je.narration }), fiscalYear: null,
        yearClosed: false, originFiscalYear: null, originClosed: false, amount: null, detail: { document: je.entryNumber },
      };
    });
  const noteOf = async (tx: Tx, id: string) => (await tx.journalEntry.findUniqueOrThrow({ where: { id } })).narration;
  return {
    name: SCRIPT, version: 1, plan,
    step: {
      ledger: false,
      lock: async () => undefined,
      current: async (tx) => new Map((await plan(tx)).map((r) => [r.key, r.fingerprint])),
      apply: async (tx, { row }, ctx) => {
        const id = row.key.slice(3);
        const before = { note: await noteOf(tx, id) };
        await tx.journalEntry.update({ where: { id }, data: { narration: FIXED } });
        await recordRepairItem(tx, ctx, {
          action: 'fix-note', entityType: 'JournalEntry', entityId: id, before, after: { note: FIXED },
          undo: row.cls === 'irreversible' ? null : { kind: 'restore-columns' },
        });
      },
    },
    undo: {
      'restore-columns': {
        periods: async () => [],
        current: async (tx, item) => ({ note: await noteOf(tx, item.entityId) }),
        undo: async (tx, { entityId, before }) => {
          await tx.journalEntry.update({ where: { id: entityId }, data: { narration: (before as { note: string }).note } });
        },
      },
    },
  };
}

async function journals(tx: Tx, notes: readonly string[]): Promise<string[]> {
  const fy = await createFiscalYear(tx, { year: Y });
  const { accountId } = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'SALES' } });
  const ids: string[] = [];
  for (const narration of notes) {
    const lines = [{ accountId, debit: 100 }, { accountId, credit: 100 }];
    ids.push((await legacyJournal(tx, { fyId: fy.id, userId: actor.userId }, { day: `${Y}-04-10`, narration, lines })).id);
  }
  return ids;
}

/** An audit row of a script run, as repairAuditRow.ts writes it, at a time of the test. */
function auditRow(tx: Tx, runId: string, at: string, row: { action: string; entityType?: string; entityId?: string; newValues?: Prisma.InputJsonValue; meta?: object }) {
  return tx.auditLog.create({
    data: {
      userId: actor.userId, action: row.action, entityType: row.entityType ?? 'RepairRun', entityId: row.entityId ?? runId, via: 'repair',
      newValues: row.newValues, createdAt: new Date(at), viaMeta: { script: SCRIPT, runId, approvedBy: 'Akuntan Uji', approvalRef: 'MEMO-UJI-1', ...row.meta },
    },
  });
}

d('GET /audit-logs/repair-runs', () => {
  it('shows a run together with its undo, and the values before and after', () => inRollback(async (tx) => {
    const [open, final] = await journals(tx, ['biasa', 'final']);
    const script = noteScript([open, final]);
    const approved = await runRepairInTx(script, { mode: 'dry-run', now: NOW, decisions: { [`JE-${final}`]: 'apply' } }, tx);
    const { runId } = await runRepairInTx(script, { mode: 'apply', now: NOW, approved }, tx);
    const find = async () => (await get('/repair-runs?limit=200')).body.data.find((r: { runId: string }) => r.runId === runId);

    expect(await find()).toMatchObject({
      script: SCRIPT, status: 'completed', approvedBy: 'Akuntan Uji', approvalRef: 'MEMO-UJI-1', planHash: approved.manifest.planHash,
      approvalHash: approved.manifest.approvalHash, classes: { repair: 1, irreversible: 1 }, applied: 2, undo: null,
      operator: expect.any(String), startedAt: expect.any(String), endedAt: expect.any(String),
    });

    await runRepairInTx(script, { mode: 'undo', now: NOW, runId }, tx);
    const undone = await find();
    expect(undone).toMatchObject({ status: 'completed', undo: { approvalRef: 'MEMO-UJI-UNDO', items: 1, left: [`JE-${final}`] } });

    const { status, body } = await get(`/repair-runs/${runId}`);
    expect(status).toBe(200);
    expect(body.run).toEqual(undone);
    const changes = body.data.filter((r: { part: string }) => r.part !== 'decision');
    expect(changes).toHaveLength(3);
    expect(changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ part: 'item', rowKey: `JE-${open}`, entityId: open, oldValues: { note: 'biasa' }, newValues: { note: FIXED }, undoKind: 'restore-columns' }),
      expect.objectContaining({ part: 'item', rowKey: `JE-${final}`, oldValues: { note: 'final' }, newValues: { note: FIXED }, undoKind: null }),
    ]));
    expect(changes[2]).toMatchObject({ part: 'undo-item', action: 'fix-note-undo', entityId: open, oldValues: { note: FIXED }, newValues: { note: 'biasa' } });
    expect(body.data.filter((r: { part: string }) => r.part === 'decision')).toEqual([
      expect.objectContaining({ rowKey: `JE-${final}`, newValues: expect.objectContaining({ decision: 'apply' }) }),
    ]);
  }));

  it('shows a run without an end as interrupted, and a failed one as failed', () => inRollback(async (tx) => {
    const classes = { repair: 4, 'closed-year': 2 };
    await auditRow(tx, 'uji-putus', `${Y}-05-02T03:00:00Z`, { action: 'REPAIR_RUN', newValues: { classes } });
    await auditRow(tx, 'uji-gagal', `${Y}-05-01T03:00:00Z`, { action: 'REPAIR_RUN', newValues: { classes } });
    await auditRow(tx, 'uji-gagal', `${Y}-05-01T03:05:00Z`, { action: 'REPAIR_RUN_END', newValues: { status: 'failed', rows: { applied: 1 } } });

    const { body } = await get('/repair-runs?limit=2');
    expect(body).toMatchObject({ page: 1, limit: 2 });
    expect(body.data).toEqual([
      expect.objectContaining({ runId: 'uji-putus', status: 'interrupted', endedAt: null, applied: null, classes, undo: null }),
      expect.objectContaining({ runId: 'uji-gagal', status: 'failed', startedAt: `${Y}-05-01T03:00:00.000Z`, endedAt: `${Y}-05-01T03:05:00.000Z`, applied: 1 }),
    ]);
    const second = (await get('/repair-runs?limit=1&page=2')).body;
    expect(second.data.map((r: { runId: string }) => r.runId)).toEqual(['uji-gagal']);
    expect(second.total).toBe(body.total);
  }));

  it('pages the rows of a run in the order they were written, those of a much later undo included', () => inRollback(async (tx) => {
    const run = 'uji-urut';
    const item = (at: string, seq: number, part = 'item') => auditRow(tx, run, at, { action: 'fix-note', entityType: 'JournalEntry', entityId: `je-${seq}`, meta: { part, seq } });
    await auditRow(tx, run, `${Y}-01-05T03:00:00Z`, { action: 'REPAIR_RUN', meta: { seq: 1 } });
    await item(`${Y}-01-05T03:00:01Z`, 10);
    await item(`${Y}-01-05T03:00:01Z`, 9);
    await auditRow(tx, run, `${Y}-01-05T03:00:02Z`, { action: 'REPAIR_RUN_END', newValues: { status: 'completed' }, meta: { seq: 11 } });
    await item(`${Y}-03-20T03:00:00Z`, 1, 'undo-item');
    await auditRow(tx, run, `${Y}-03-20T03:00:00Z`, { action: 'REPAIR_UNDO', meta: { seq: 2 } });
    await auditRow(tx, 'uji-lain', `${Y}-01-05T03:00:01Z`, { action: 'fix-note', entityType: 'JournalEntry', meta: { part: 'item', seq: 12 } });

    const ids = async (query: string) => {
      const { body } = await get(`/repair-runs/${run}${query}`);
      return { total: body.total, ids: body.data.map((r: { entityId: string }) => r.entityId) };
    };
    expect(await ids('')).toEqual({ total: 3, ids: ['je-9', 'je-10', 'je-1'] });
    expect(await ids('?limit=2&page=2')).toEqual({ total: 3, ids: ['je-1'] });
  }));

  it('groups the rows of older scripts, which have no run', () => inRollback(async (tx) => {
    const old = (at: string, approvedBy: string) => tx.auditLog.create({
      data: {
        userId: actor.userId, action: 'UJI_SKRIP_LAMA', entityType: 'Account', entityId: 'a-1', via: 'repair',
        viaMeta: { script: 'UJI_SKRIP_LAMA', approvedBy }, createdAt: new Date(at),
      },
    });
    await old(`${Y}-02-01T03:00:00Z`, 'Akuntan Uji B');
    await old(`${Y}-02-03T03:00:00Z`, 'Akuntan Uji A');
    await old(`${Y}-02-02T03:00:00Z`, 'Akuntan Uji A');
    await auditRow(tx, 'uji-baru', `${Y}-05-01T03:00:00Z`, { action: 'REPAIR_RUN' });

    const { legacy } = (await get('/repair-runs')).body;
    expect(legacy[0]).toEqual({
      script: 'UJI_SKRIP_LAMA', action: 'UJI_SKRIP_LAMA', rows: 3, approvedBy: ['Akuntan Uji A', 'Akuntan Uji B'],
      firstAt: `${Y}-02-01T03:00:00.000Z`, lastAt: `${Y}-02-03T03:00:00.000Z`,
    });
    expect(legacy.filter((g: { script: string }) => g.script === SCRIPT)).toEqual([]);
  }));

  it('answers 404 for an unknown run, and /audit-logs/:id still opens one entry', () => inRollback(async (tx) => {
    const { id } = await auditRow(tx, 'uji-entri', `${Y}-05-01T03:00:00Z`, { action: 'REPAIR_RUN' });
    expect(await get(`/${id}`)).toMatchObject({ status: 200, body: { id, action: 'REPAIR_RUN' } });
    expect((await get('/tidak-ada')).body).toEqual({ error: 'Catatan audit tidak ditemukan.' });
    expect(await get('/repair-runs/tidak-ada')).toEqual({ status: 404, body: { error: 'Perbaikan data tidak ditemukan.' } });
  }));

  it('refuses a user without the audit right', () => inRollback(async (tx) => {
    await auditRow(tx, 'uji-izin', `${Y}-05-01T03:00:00Z`, { action: 'REPAIR_RUN' });
    actor = await createCapUser(tx, [], { perms: { reports: 'view' } });
    expect((await get('/repair-runs')).status).toBe(403);
    expect((await get('/repair-runs/uji-izin')).status).toBe(403);
  }));
});

it('index.ts mounts the runs read-only, and the approvals, behind the audit right', () => {
  const all = buildRouteInventory().filter((r) => r.path.startsWith('/api/audit-logs/repair-runs'));
  const routes = all.filter((r) => !r.path.startsWith('/api/audit-logs/repair-runs/approvals'));
  expect(all.length).toBeGreaterThan(routes.length);
  expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/audit-logs/repair-runs', 'GET /api/audit-logs/repair-runs/:runId']);
  for (const r of all) expect(r).toMatchObject({ auth: 'authenticated', guards: expect.arrayContaining([expect.objectContaining({ kind: 'requirePerm', args: ['audit'], scope: 'mount' })]) });
});
