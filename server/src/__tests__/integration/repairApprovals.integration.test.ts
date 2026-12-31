/**
 * Integration test of the approval of a data repair (step 12, numbers 22 and 23): the request, the decision on
 * /audit-logs/repair-runs/approvals, and its single use by a repair of the command line or an older script.
 *
 * Everything runs in a rolled-back transaction; the repair renames an account of the test.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { requirePerm } from '../../middleware/auth';
import auditRouter from '../../routes/audit';
import { applyApproved as applySideRecalc } from '../../scripts/repair/e2-party-side-recalc';
import { applyApproved as applyPartyOpening, toWrite as openingRows } from '../../scripts/repair/e2-party-opening-audit';
import { plainPlanHash, requestPlainApproval, takeApprovalFlags, withPlainApproval, type PlainPlan } from '../../scripts/repair/lib/plainApproval';
import { planPartyOpeningAudit } from '../../services/ledger/partyOpeningAudit';
import { planPartySideRecalc } from '../../services/ledger/partySides';
import { invalidatePermissionCache } from '../../services/permissionService';
import { APPROVAL_TTL_MS, requestRepairApproval } from '../../services/repair/repairApprovalRequests';
import { requireRepairApproval } from '../../services/repair/repairPermit';
import { approvalIdIn } from '../helpers/repairApprovalFixture';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const SCRIPT = 'e2-uji-persetujuan';
type Actor = { userId: string; role: string; via?: string };
interface World { tx: Tx; owner: Actor; accountant: Actor; ids: string[] }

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
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { user: actor }); next(); });
  app.use('/api/audit-logs', requirePerm('audit'), auditRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/audit-logs/repair-runs/approvals`;
});

afterAll(async () => {
  if (!hasDb) return;
  await new Promise((resolve) => { server.close(resolve); });
  await prisma.$disconnect();
  await pool.end();
});

class Rollback extends Error {}
async function inWorld(fn: (w: World) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const owner = await createCapUser(tx, [], { superAdmin: true });
      const accountant = await createCapUser(tx, [], { perms: { audit: 'edit', fiscal_years: 'edit', journal: 'edit' } });
      const ids: string[] = [];
      for (const letter of ['A', 'B']) {
        const { id } = await tx.account.create({ data: { accountNumber: `1.99.${owner.userId.slice(0, 6)}${letter}`, name: 'nama lama', accountType: 'ASSET', rootType: 'ASSET' } });
        ids.push(id);
      }
      actor = owner;
      await fn({ tx, owner, accountant, ids });
      throw new Rollback();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  } finally {
    state.tx = null;
    invalidatePermissionCache();
  }
}

async function call(method: 'GET' | 'POST', path = '', body?: unknown, as: Actor = actor): Promise<{ status: number; body: any }> {
  const previous = actor;
  actor = as;
  try {
    const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  } finally {
    actor = previous;
  }
}

/** GET as an English reader. */
async function english(path: string): Promise<any> {
  const res = await fetch(`${base}${path}`, { headers: { 'x-entaris-lang': 'en' } });
  return res.json();
}

type Row = { id: string; to: string };
const planOf = (rows: readonly Row[]): PlainPlan<Row> => ({ script: SCRIPT, rows, show: (r) => ({ key: r.id, action: 'rename', detail: r.to }) });

/** The way an older script asks and applies, with its flags. */
async function ask(w: World, rows: readonly Row[]): Promise<string> {
  const lines: string[] = [];
  const { approval } = takeApprovalFlags(['--request-approval', '--operator-user', w.accountant.role]);
  await requestPlainApproval(approval, planOf(rows), (line) => lines.push(line));
  return approvalIdIn(lines.join('\n'));
}

const apply = (id: string, rows: readonly Row[]) => withPlainApproval(takeApprovalFlags(['--apply', '--approval', id]).approval, planOf(rows), async (tx, by) => {
  for (const r of rows) await tx.account.update({ where: { id: r.id }, data: { name: r.to } });
  return by;
});

const rowsOf = (w: World): Row[] => w.ids.map((id) => ({ id, to: 'nama baru' }));

/** Everything a refused repair must leave as it was. */
async function footprint({ tx, ids }: World) {
  const [names, accounts, journals, ledger, audits] = await Promise.all([
    tx.account.findMany({ where: { id: { in: ids } }, select: { name: true } }), tx.account.count(), tx.journalEntry.count(), tx.accountingLedgerEntry.count(), tx.auditLog.count(),
  ]);
  return { names: names.map((n) => n.name), accounts, journals, ledger, audits };
}

d('approval of a data repair', () => {
  it('request, approval with a memo, one run: the run writes and the approval is used up', async () => {
    await inWorld(async (w) => {
      const id = await ask(w, rowsOf(w));
      expect(await ask(w, [...rowsOf(w)].reverse())).toBe(id);
      const listed = await call('GET', '?status=open');
      expect(listed.body.data).toContainEqual(expect.objectContaining({ id, script: SCRIPT, action: 'run', status: 'Pending', rowCount: 2, requestedBy: `Uji ${w.accountant.role}` }));
      expect(listed.body.data.find((r: { id: string }) => r.id === id).summary).toBe('2 baris akan ditulis');
      expect(await english(`/${id}`)).toMatchObject({ summary: '2 rows will be written' });
      const detail = await call('GET', `/${id}`);
      expect(detail.body.manifest).toEqual({ rows: rowsOf(w).map((r) => ({ key: r.id, action: 'rename', detail: r.to })), omitted: 0, accounts: [] });

      expect((await call('POST', `/${id}/approve`, { note: 'tanpa memo' })).status).toBe(400);
      const approved = await call('POST', `/${id}/approve`, { memoNumber: ' MEMO-1 ', note: 'sesuai lampiran' });
      expect(approved).toMatchObject({ status: 200, body: { status: 'Approved', memoNumber: 'MEMO-1', approvedBy: `Uji ${w.owner.role}`, note: 'sesuai lampiran' } });
      expect((await call('POST', `/${id}/approve`, { memoNumber: 'MEMO-2' }))).toMatchObject({ status: 409, body: { code: 'REPAIR_APPROVAL_STATE' } });

      expect(await apply(id, rowsOf(w))).toBe(`Uji ${w.owner.role} (MEMO-1)`);
      expect((await footprint(w)).names).toEqual(['nama baru', 'nama baru']);
      const used = await w.tx.repairApproval.findUniqueOrThrow({ where: { id } });
      expect(used).toMatchObject({ status: 'Used', runId: expect.any(String), usedAt: expect.any(Date) });
      await expect(apply(id, rowsOf(w))).rejects.toMatchObject({ code: 'REPAIR_APPROVAL_USED' });
      // Screen check M3: once used it says what was written, in the reader's language.
      expect((await call('GET', `/${id}`)).body.summary).toBe('2 baris ditulis');
      expect((await english('')).data.find((r: { id: string }) => r.id === id).summary).toBe('2 rows written');
    });
  }, 60_000);

  it('without, pending, rejected, revoked, expired, used or changed: refused by its code, nothing written', async () => {
    await inWorld(async (w) => {
      const rows = rowsOf(w);
      const id = await ask(w, rows);
      const before = await footprint(w);
      const refused = async (code: string, plan: readonly Row[] = rows, approvalId = id) => {
        await expect(apply(approvalId, plan)).rejects.toMatchObject({ code });
        expect(await footprint(w)).toEqual(before);
      };
      await refused('REPAIR_APPROVAL_MISSING', rows, 'tidak-ada');
      await refused('REPAIR_APPROVAL_NOT_APPROVED');
      expect((await call('POST', `/${id}/approve`, { memoNumber: 'MEMO-1' })).status).toBe(200);
      await refused('REPAIR_APPROVAL_MISMATCH', [{ ...rows[0], to: 'nama lain' }, rows[1]]);
      await refused('REPAIR_APPROVAL_MISMATCH', rows.slice(1));
      const input = { script: SCRIPT, action: 'run' as const, planHash: plainPlanHash(planOf(rows)), approvalId: id };
      for (const other of [{ script: 'e2-lain' }, { action: 'undo' as const }, { approvalHash: 'keputusan lain' }]) {
        await expect(requireRepairApproval(w.tx, { ...input, ...other })).rejects.toMatchObject({ code: 'REPAIR_APPROVAL_MISMATCH' });
      }

      await w.tx.repairApproval.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await refused('REPAIR_APPROVAL_EXPIRED');
      expect((await call('GET', `/${id}`)).body.status).toBe('Expired');
      const second = await ask(w, rows);
      expect(second).not.toBe(id);
      expect((await call('POST', `/${second}/reject`, {})).status).toBe(400);
      expect((await call('POST', `/${second}/reject`, { note: 'angka salah' })).body).toMatchObject({ status: 'Rejected', note: 'angka salah' });
      await refused('REPAIR_APPROVAL_NOT_APPROVED', rows, second);
      const third = await ask(w, rows);
      await call('POST', `/${third}/approve`, { memoNumber: 'MEMO-3' });
      expect((await call('POST', `/${third}/revoke`, { note: 'ditunda' })).body.status).toBe('Revoked');
      await refused('REPAIR_APPROVAL_NOT_APPROVED', rows, third);
    });
  }, 60_000);

  it('a script that measures again writes only what was approved: a party that changed since is refused', async () => {
    await inWorld(async (w) => {
      const { id } = await w.tx.party.create({ data: { name: 'IT-RA Customer', partyType: 'Customer', receivableOutstanding: 500, outstandingAmount: 500 } });
      const stored = () => w.tx.party.findUniqueOrThrow({ where: { id }, select: { receivableOutstanding: true, openingReceivable: true, openingOutstanding: true } });
      const set = (data: object) => w.tx.party.update({ where: { id }, data });

      const sides = (await planPartySideRecalc(w.tx, [id])).filter((r) => r.changes);
      expect(sides).toHaveLength(1);
      await set({ receivableOutstanding: 700, outstandingAmount: 700 });
      const changed = await stored();
      await expect(applySideRecalc(w.tx, sides, 'Uji (M-1)')).rejects.toMatchObject({ code: 'REPAIR_APPROVAL_MISMATCH' });
      expect(await stored()).toEqual(changed);
      await set({ receivableOutstanding: 500, outstandingAmount: 500 });
      expect(await applySideRecalc(w.tx, sides, 'Uji (M-1)')).toEqual([id]);

      const opening = openingRows(await planPartyOpeningAudit(w.tx, [id]));
      const list = { ...opening, rows: [{ partyId: id, name: 'IT-RA Customer', cls: 'opening-from-single-journal' as const, from: '0.00/0.00', to: '900.00/0.00' }] };
      const before = await stored();
      await expect(applyPartyOpening(w.tx, list, 'Uji (M-1)')).rejects.toMatchObject({ code: 'REPAIR_APPROVAL_MISMATCH' });
      expect(await stored()).toEqual(before);
    });
  }, 60_000);

  it('holds for 7 days, and a failed write leaves it unused', async () => {
    await inWorld(async (w) => {
      const now = new Date('2516-06-01T03:00:00Z');
      const { id } = await requestRepairApproval(w.tx, { script: SCRIPT, action: 'run', planHash: 'h', rowCount: 1, summary: 'uji', manifest: {}, requestedBy: w.accountant.userId, now });
      await call('POST', `/${id}/approve`, { memoNumber: 'MEMO-1' });
      const row = await w.tx.repairApproval.findUniqueOrThrow({ where: { id } });
      expect(row.expiresAt!.getTime() - row.approvedAt!.getTime()).toBe(APPROVAL_TTL_MS);

      const rows = rowsOf(w);
      const other = await ask(w, rows);
      await call('POST', `/${other}/approve`, { memoNumber: 'MEMO-1' });
      const { approval } = takeApprovalFlags(['--apply', '--approval', other]);
      await expect(withPlainApproval(approval, planOf(rows), () => Promise.reject(new Error('gagal buatan')))).rejects.toThrow('gagal buatan');
      expect(await w.tx.repairApproval.findUniqueOrThrow({ where: { id: other } })).toMatchObject({ status: 'Approved', runId: null });
    });
  }, 60_000);

  it('only a Super Admin in person decides: not the Accountant, not an agent of the Super Admin', async () => {
    await inWorld(async (w) => {
      const id = await ask(w, rowsOf(w));
      const agent = { ...w.owner, via: 'mcp' };
      for (const as of [w.accountant, agent]) {
        for (const [step, body] of [['approve', { memoNumber: 'MEMO-1' }], ['reject', { note: 'x' }], ['revoke', { note: 'x' }], ['confirm', {}]] as const) {
          expect(await call('POST', `/${id}/${step}`, body, as)).toMatchObject({ status: 403, body: { code: 'USER_SUPER_ADMIN_ONLY' } });
        }
      }
      expect((await call('GET', `/${id}`, undefined, w.accountant)).body.status).toBe('Pending');
    });
  }, 60_000);

  it('a repair of the upgrade waits for a confirmation, and nothing else decides it', async () => {
    await inWorld(async (w) => {
      const { id } = await w.tx.repairApproval.create({
        data: { script: 'pre-upgrade', action: 'run', planHash: 'u1', approvalHash: 'u1', source: 'upgrade', requestedBy: 'Petugas upgrade', memoNumber: 'MEMO-UP', summary: 'uji' },
      });
      expect((await call('GET', `/${id}`)).body).toMatchObject({ source: 'upgrade', status: 'Pending', requestedBy: 'Petugas upgrade', approvedBy: null });
      for (const [step, body] of [['approve', { memoNumber: 'X' }], ['reject', { note: 'x' }]] as const) expect((await call('POST', `/${id}/${step}`, body)).status).toBe(409);
      expect((await call('POST', `/${id}/confirm`, {})).body).toMatchObject({ status: 'Used', memoNumber: 'MEMO-UP', approvedBy: `Uji ${w.owner.role}`, runId: `upgrade-${id}` });
      const screen = await ask(w, rowsOf(w));
      expect((await call('POST', `/${screen}/confirm`, {})).status).toBe(409);
      expect((await call('GET', '/tidak-ada')).status).toBe(404);
    });
  }, 60_000);
});
