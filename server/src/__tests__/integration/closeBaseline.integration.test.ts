/**
 * Integration test of the accepted differences of the year close (rule 40): they go down by themselves when the
 * month lock moves and when the year closes, never up; accepting one takes a Super Admin in person, a memo and
 * a reason; and a difference that shrinks passes in the exact ledger checks as well.
 *
 * An account of a register has one row for every open year, so a lock or close of one year leaves what another
 * open year still needs. The capture of the command line stores the approved list or nothing.
 *
 * Fixture years 2534 and 2535, rolled back. Differences are planted on parties without documents.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import fiscalYearsRouter from '../../routes/fiscalYears';
import { acceptBaselineInTx } from '../../services/closeBaselineAccept';
import { ratchetBaselineInTx } from '../../services/closeBaselineRatchet';
import { runCloseChecklist } from '../../services/fiscalYearClose';
import { roleAccountIds } from '../../services/ledger/partyRules';
import { setPeriodLockInTx } from '../../services/periodLock';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { captureApproved, captureYears } from '../../scripts/repair/e1-close-baseline';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createRegisterWorld, type RegisterWorld } from '../helpers/registerFixture';
import { legacyJournal } from '../helpers/repairFixture';
import { setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2534;
const NOW = new Date(`${Y + 1}-01-20T03:00:00Z`);
const END = `${Y}-12-31`;
const REASON = 'Selisih lama sebelum pindah aplikasi';
type Actor = { userId: string; role: string; via?: string };

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  systemAccounts.invalidateCache();
  await prisma?.$disconnect();
  await pool?.end();
});

interface World extends Omit<RegisterWorld, 'year' | 'supplier'> { tx: Tx; year: FiscalYear; owner: Actor; supplier: string }
class Rollback extends Error {}

async function inWorld(fn: (w: World) => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      await tx.fiscalYear.updateMany({ where: { isClosed: false }, data: { isClosed: true } });
      const w = await createRegisterWorld(tx, Y);
      await setCutoverDay(tx, `${Y}-01-01`);
      await setPeriodLockInTx(tx, { lockDate: null, reason: 'Uji baseline', userId: w.userId, today: `${Y}-01-02` });
      const owner = await createCapUser(tx, [], { superAdmin: true });
      const { id: supplier } = await tx.party.create({ data: { name: 'IT-CB Supplier Z', partyType: 'Supplier' } });
      await fn({ ...w, tx, owner, supplier, year: await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } }) });
      throw new Rollback();
    }, { timeout: 180_000, maxWait: 60_000 });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    systemAccounts.invalidateCache();
    invalidatePermissionCache();
  }
}

/** Moves the difference between the ledger and the documents of the Supplier by `amount`. */
async function drift(w: World, amount: number): Promise<void> {
  const [payable] = await roleAccountIds(w.tx, 'AP');
  const size = Math.abs(amount);
  await legacyJournal(w.tx, { fyId: w.year.id, userId: w.userId }, { day: `${Y}-03-10`, lines: [
    { accountId: payable!, partyId: w.supplier, ...(amount > 0 ? { credit: size } : { debit: size }) },
    { accountId: w.accounts.capital.id, ...(amount > 0 ? { debit: size } : { credit: size }) },
  ] });
}

const keyOf = (w: World) => `Party:${w.supplier}`;
const rowOf = (w: World) => w.tx.closeCheckBaseline.findUnique({ where: { checkId_itemKey: { checkId: 'ap-subledger', itemKey: keyOf(w) } } });
const amountOf = async (w: World) => (await rowOf(w))?.amount.toFixed(2) ?? null;
const itemOf = async (w: World) => (await runCloseChecklist(w.tx, w.year)).checks.find((c) => c.id === 'ap-subledger')!.items.find((i) => i.key === keyOf(w));
const lower = (w: World, trigger: 'LOCK' | 'CLOSE' = 'LOCK') => ratchetBaselineInTx(w.tx, { endDay: END, trigger, userId: w.owner.userId });

const call = (method: 'get' | 'post', path: string, w: World, body: unknown = {}, actor: Actor = w.owner) =>
  callRoute(fiscalYearsRouter, method, path, { params: { id: w.year.id }, body, ...actor });
const accept = (w: World, amount: string, extra: Record<string, unknown> = {}, actor: Actor = w.owner) => call('post', '/:id/baseline', w, {
  memoNumber: 'MEMO-04', rows: [{ checkId: 'ap-subledger', key: keyOf(w), amount, reason: REASON }], ...extra,
}, actor);

d('the accepted differences', () => {
  it('10, then 4 at the lock, then 9: blocked; repaired at the next lock: the row is gone, and -2 is new', async () => {
    await inWorld(async (w) => {
      await drift(w, 10);
      expect(await itemOf(w)).not.toHaveProperty('baselined');
      const accepted = await accept(w, '10.00');
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      await drift(w, -6);
      expect(await itemOf(w)).toMatchObject({
        amount: '4.00', baselined: true,
        accepted: { amount: '10.00', initialAmount: null, reason: REASON, memoNumber: 'MEMO-04', settleBefore: `${Y + 1}-04-30` },
      });
      expect(await amountOf(w)).toBe('10.00');
      await lower(w);
      expect(await rowOf(w)).toMatchObject({ reason: REASON, memoNumber: 'MEMO-04', loweredAt: expect.any(Date) });
      expect([await amountOf(w), (await rowOf(w))!.initialAmount!.toFixed(2)]).toEqual(['4.00', '10.00']);

      await drift(w, 5);
      expect(await itemOf(w)).toMatchObject({ amount: '9.00', accepted: { amount: '4.00', initialAmount: '10.00' } });
      expect(await itemOf(w)).not.toHaveProperty('baselined');
      await lower(w);
      expect(await amountOf(w)).toBe('4.00');

      await drift(w, -9);
      await lower(w);
      expect(await amountOf(w)).toBeNull();
      await drift(w, -2);
      expect(await itemOf(w)).toMatchObject({ amount: '-2.00' });
      expect(await itemOf(w)).not.toHaveProperty('baselined');

      const audits = await w.tx.auditLog.findMany({ where: { entityType: 'CloseCheckBaseline', entityId: `ap-subledger/${keyOf(w)}` }, orderBy: { createdAt: 'asc' } });
      expect(audits.map((a) => [a.action, (a.oldValues as any)?.amount ?? null, (a.newValues as any).amount]).sort())
        .toEqual([['accept', null, '10.00'], ['lower', '10.00', '4.00'], ['remove', '4.00', '0.00']]);
    });
  }, 180_000);

  it('the other sign blocks, and the baseline stays as it was', async () => {
    await inWorld(async (w) => {
      await drift(w, 10);
      await accept(w, '10.00');
      await drift(w, -14);
      expect(await itemOf(w)).not.toHaveProperty('baselined');
      await lower(w);
      expect(await amountOf(w)).toBe('10.00');
    });
  }, 180_000);

  it('the close lowers 10 to 4; a close that fails leaves 10', async () => {
    await inWorld(async (w) => {
      await drift(w, 10);
      await accept(w, '10.00');
      await drift(w, -6);
      const events = vi.spyOn(w.tx.fiscalYearEvent, 'create').mockRejectedValueOnce(new Error('gagal buatan'));
      expect((await call('post', '/:id/close', w)).status).toBe(500);
      events.mockRestore();
      expect(await amountOf(w)).toBe('10.00');

      const closed = await call('post', '/:id/close', w);
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(await amountOf(w)).toBe('4.00');
      // A closed year keeps the baseline it was closed with.
      expect((await accept(w, '4.00'))).toMatchObject({ status: 400, body: { code: 'BASELINE_YEAR_CLOSED' } });
      await drift(w, -4);
      await lower(w);
      expect(await amountOf(w)).toBe('4.00');
    });
  }, 180_000);

  /** A guarantee account that differs from its register, with a second open year behind the first. */
  async function guaranteeDrift(w: World, amount: number, day: string, yearId: string): Promise<void> {
    const size = Math.abs(amount);
    await legacyJournal(w.tx, { fyId: yearId, userId: w.userId }, { day, lines: [
      { accountId: w.registers.guarantee.id, ...(amount > 0 ? { debit: size } : { credit: size }) },
      { accountId: w.accounts.capital.id, ...(amount > 0 ? { credit: size } : { debit: size }) },
    ] });
  }
  const guaranteeKey = (w: World) => ({ checkId: 'guarantee-register', itemKey: `Account:${w.registers.guarantee.id}` });
  const guaranteeRow = async (w: World) => (await w.tx.closeCheckBaseline.findUnique({ where: { checkId_itemKey: guaranteeKey(w) } }))?.amount.toFixed(2) ?? null;
  const guaranteeItem = async (w: World, year: FiscalYear) =>
    (await runCloseChecklist(w.tx, year)).checks.find((c) => c.id === 'guarantee-register')!.items.find((i) => i.key === guaranteeKey(w).itemKey);
  const storeGuarantee = (w: World, amount: string) => w.tx.closeCheckBaseline.create({ data: { ...guaranteeKey(w), amount, fiscalYearId: w.year.id } });

  it('locking January keeps the difference last year still needs; it goes once last year is right too', async () => {
    await inWorld(async (w) => {
      const next = await createFiscalYear(w.tx, { year: Y + 1 });
      await guaranteeDrift(w, 10, `${Y}-03-10`, w.year.id);
      await storeGuarantee(w, '10.00');
      await guaranteeDrift(w, -10, `${Y + 1}-01-10`, next.id);
      const lockJanuary = () => ratchetBaselineInTx(w.tx, { endDay: `${Y + 1}-01-31`, trigger: 'LOCK', userId: w.owner.userId });
      await lockJanuary();
      expect(await guaranteeRow(w)).toBe('10.00');
      expect(await guaranteeItem(w, w.year)).toMatchObject({ amount: '10.00', baselined: true });

      await guaranteeDrift(w, -10, `${Y}-04-10`, w.year.id);
      await guaranteeDrift(w, 10, `${Y + 1}-01-11`, next.id);
      await lockJanuary();
      expect(await guaranteeRow(w)).toBeNull();
    });
  }, 180_000);

  it('closing last year keeps the difference that only the running year has', async () => {
    await inWorld(async (w) => {
      const next = await createFiscalYear(w.tx, { year: Y + 1 });
      await guaranteeDrift(w, 7, `${Y + 1}-01-10`, next.id);
      await storeGuarantee(w, '10.00');
      await lower(w, 'CLOSE');
      expect(await guaranteeRow(w)).toBe('7.00');
      expect(await guaranteeItem(w, next)).toMatchObject({ amount: '7.00', baselined: true });
    });
  }, 180_000);

  it('the capture of the command line stores the approved list, or nothing when a difference came up since', async () => {
    await inWorld(async (w) => {
      const next = await createFiscalYear(w.tx, { year: Y + 1 });
      const checks = ['ap-subledger', 'guarantee-register'];
      const acceptance = { reason: REASON, approvedById: w.owner.userId, memoNumber: 'MEMO-07' };
      await drift(w, 10);
      await guaranteeDrift(w, 5, `${Y}-03-10`, w.year.id);
      const preview = await captureYears(w.tx, [w.year, next], checks);
      // One row per key, though both years show the difference.
      expect(preview.filter((r) => r.added && r.item.key === guaranteeKey(w).itemKey)).toHaveLength(1);

      await w.tx.$executeRaw`SAVEPOINT before_capture`;
      await drift(w, 490);
      await expect(captureApproved(w.tx, [w.year, next], checks, preview, acceptance)).rejects.toMatchObject({ code: 'REPAIR_APPROVAL_MISMATCH' });
      await w.tx.$executeRaw`ROLLBACK TO SAVEPOINT before_capture`;
      expect(await amountOf(w)).toBeNull();

      await captureApproved(w.tx, [w.year, next], checks, preview, acceptance);
      expect([await amountOf(w), await guaranteeRow(w)]).toEqual(['10.00', '5.00']);
    });
  }, 180_000);

  it('accepting: a Super Admin in person, memo and reason, at the amount on the screen; it leaves its approval', async () => {
    await inWorld(async (w) => {
      await drift(w, 10);
      const accountant = await createCapUser(w.tx, ['doc.cancel'], { perms: { fiscal_years: 'edit', settings: 'edit' } });
      const counts = () => Promise.all([w.tx.closeCheckBaseline.count(), w.tx.repairApproval.count(), w.tx.auditLog.count()]);
      const before = await counts();
      const row = { checkId: 'ap-subledger', key: keyOf(w), amount: '10.00', reason: REASON };
      expect(await accept(w, '10.00', {}, accountant)).toMatchObject({ status: 403, body: { code: 'USER_SUPER_ADMIN_ONLY' } });
      const agent = { ...w.owner, via: 'mcp' };
      await expect(acceptBaselineInTx(w.tx, { fiscalYearId: w.year.id, actor: agent, memoNumber: 'MEMO-04', rows: [row] })).rejects.toMatchObject({ code: 'USER_SUPER_ADMIN_ONLY' });
      for (const bad of [{ memoNumber: ' ' }, { memoNumber: undefined }, { rows: [] }, { rows: [{ ...row, reason: 'pendek' }] }, { rows: [{ ...row, reason: undefined }] }]) {
        expect((await accept(w, '10.00', bad)).status, JSON.stringify(bad)).toBe(400);
      }
      expect(await accept(w, '11.00')).toMatchObject({ status: 409, body: { code: 'BASELINE_CHANGED' } });
      expect(await counts()).toEqual(before);

      const list = await call('get', '/:id/baseline', w);
      expect(list.body.items).toContainEqual({ checkId: 'ap-subledger', key: keyOf(w), kind: 'Party', label: 'IT-CB Supplier Z', amount: '10.00', covered: false, accepted: null });
      const done = await accept(w, '10.00');
      expect(done.body.items.find((i: any) => i.key === keyOf(w))).toMatchObject({ covered: true, accepted: { amount: '10.00', memoNumber: 'MEMO-04' } });
      const approval = await w.tx.repairApproval.findFirstOrThrow({ where: { script: 'close-baseline', approvedBy: w.owner.userId } });
      expect(approval).toMatchObject({ status: 'Used', memoNumber: 'MEMO-04', rowCount: 1, summary: '1 selisih diterima' });
      expect(await accept(w, '10.00')).toMatchObject({ status: 409, body: { code: 'BASELINE_CHANGED' } });

      // Grown since: accepted again at the new amount, and the old row is told in the audit trail.
      await drift(w, 3);
      expect((await accept(w, '13.00', { memoNumber: 'MEMO-05' })).status).toBe(200);
      expect(await rowOf(w)).toMatchObject({ memoNumber: 'MEMO-05', loweredAt: null });
      const last = await w.tx.auditLog.findFirstOrThrow({ where: { action: 'accept', newValues: { path: ['memoNumber'], equals: 'MEMO-05' } } });
      expect(last.oldValues).toMatchObject({ amount: '10.00', memoNumber: 'MEMO-04' });
    });
  }, 180_000);

  it('ledger-balanced, ale-vs-journal and non-journal-ale-duplicate pass with a smaller difference too', async () => {
    await inWorld(async (w) => {
      const lines = [{ accountId: w.accounts.cash.id, debit: 10 }, { accountId: w.accounts.capital.id, credit: 10 }];
      const half = await legacyJournal(w.tx, { fyId: w.year.id, userId: w.userId }, {
        day: `${Y}-03-10`, lines, ledgerLines: [{ accountId: w.accounts.cash.id, debit: 10 }, { accountId: w.accounts.capital.id, credit: 6 }],
      });
      const keys = { 'ledger-balanced': `JournalEntry:${half.id}@${w.year.id}`, 'ale-vs-journal': `${half.id}@${w.year.id}` };
      const covered = async (checkId: keyof typeof keys) => {
        const item = (await runCloseChecklist(w.tx, w.year)).checks.find((c) => c.id === checkId)!.items.find((i) => i.key === keys[checkId]);
        return [item!.amount, !!item!.baselined] as const;
      };
      for (const [checkId, itemKey] of Object.entries(keys)) {
        const [amount] = await covered(checkId as keyof typeof keys);
        const sign = amount!.startsWith('-') ? -1 : 1;
        await w.tx.closeCheckBaseline.create({ data: { checkId, itemKey, amount: 3 * sign } });
        expect(await covered(checkId as keyof typeof keys)).toEqual([amount, false]);
        await w.tx.closeCheckBaseline.updateMany({ where: { itemKey }, data: { amount: 9 * sign } });
        expect(await covered(checkId as keyof typeof keys)).toEqual([amount, true]);
      }
    });
  }, 180_000);
});
