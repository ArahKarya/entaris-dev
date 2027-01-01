/**
 * Purchase Invoices the v5 upgrade held (purchase_upgrade_holds) and scripts/repair/e12-purchase-upgrade-holds.ts,
 * fixture year 2697. The held state is written as the migrations leave it (their own tests prove the marking):
 * - an Invoice with a landed-cost line whose price was revised: landed_share empty on its item lines;
 * - an Invoice billed short of its STT whose 2.2.3 debit fits no basis: accrual_reversed empty on its lines.
 * Until decided: no revise, cancel or return, the year close has a blocking item, a lock over the day is refused.
 * The dry run has no default; the apply fills the columns only (journals, stock and balances stay), the
 * decided Invoice drops out of the check and the lock goes through, and an undo brings the hold back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import '../../services/closeCheckPlugins';
import { purchaseUpgradeHoldsScript } from '../../scripts/repair/e12-purchase-upgrade-holds';
import { runCloseChecklist } from '../../services/fiscalYearClose';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { setPeriodLockInTx } from '../../services/periodLock';
import { revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { submitPurchaseReturnInTx } from '../../services/purchaseReturnSubmit';
import { PI_UPGRADE_HOLD, PI_UPGRADE_UNDECIDED } from '../../services/purchaseUpgradeHold';
import { systemAccounts } from '../../services/systemAccounts';
import { assertDryRunWritesNothing, assertUndoRestores, runRepairInTx } from '../helpers/repairRun';
import {
  createPurchaseFlowWorld, createPurchaseLineAccount, invoicePayload, invoiceReceipt, piServiceLine, receiveGoods, type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2697;
const DAY = `${Y}-09-18`;
const NOW = new Date(`${Y}-12-20T03:00:00Z`);

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

interface HeldWorld {
  w: PurchaseFlowWorld;
  landed: { id: string; invoiceNumber: string };
  accrual: { id: string; invoiceNumber: string };
  sttId: string;
  sttLineIds: string[];
}

/** Two Invoices as the upgrade leaves them when it holds them. */
async function heldWorld(tx: Tx): Promise<HeldWorld> {
  const w = await createPurchaseFlowWorld(tx, Y);
  const expense = await createPurchaseLineAccount(tx);
  // Landed: 2 STT lines 60.000 / 40.000 and angkut 10.000, the first line's price revised later.
  const a = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 600 }, { qty: 100, lockedUnitCost: 400 }] });
  const base = invoicePayload(w, { day: DAY, lines: a.lines.map((l, i) => ({ goodsReceiptItemId: l.id, qty: 100, rate: i === 0 ? 600 : 400 })) });
  const landed = await submitPurchaseInvoiceInTx(tx, { ...base, items: [...base.items, piServiceLine(expense.id, { itemName: 'Angkut', rate: 10_000, isLandedCost: true })] }, w.userId);
  await tx.purchaseInvoiceItem.updateMany({ where: { purchaseInvoiceId: landed.id }, data: { landedShare: null, isLandedCost: false } });
  // Accrual: billed 20 and 15 kg short of the STT.
  const b = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 1020, lockedUnitCost: 1000 }, { qty: 415, lockedUnitCost: 1000 }] });
  const accrual = await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: b.lines[0]!.id, qty: 1000, rate: 1000 }, { goodsReceiptItemId: b.lines[1]!.id, qty: 400, rate: 1000 }] });
  await tx.purchaseInvoiceItem.updateMany({ where: { purchaseInvoiceId: accrual.id }, data: { accrualReversed: null } });
  await tx.purchaseUpgradeHold.createMany({
    data: [
      { purchaseInvoiceId: landed.id, source: 'purchase_line_accounts', reason: 'price-revised-landed-cost', facts: { pool: 10_000, item_total: 100_000, item_lines: 2 } },
      { purchaseInvoiceId: accrual.id, source: 'purchase_partial_billing', reason: 'accrual-debit-matches-no-basis', facts: { posted: 1_200_000, by_stt: 1_435_000, by_invoice: 1_400_000 } },
    ],
  });
  return { w, landed, accrual, sttId: b.id, sttLineIds: b.lines.map((l) => l.id) };
}

async function inWorld(fn: (tx: Tx, h: HeldWorld) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await fn(tx, await heldWorld(tx));
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

const script = (h: HeldWorld) => purchaseUpgradeHoldsScript({ invoiceIds: [h.landed.id, h.accrual.id] });
const landedKey = (h: HeldWorld) => `PI-${h.landed.id}-LANDED`;
const accrualKey = (h: HeldWorld) => `PI-${h.accrual.id}-ACCRUAL`;

const columns = async (tx: Tx, invoiceId: string) => (await tx.purchaseInvoiceItem.findMany({
  where: { purchaseInvoiceId: invoiceId }, orderBy: { amount: 'desc' }, select: { landedShare: true, isLandedCost: true, accrualReversed: true },
})).map((l) => [l.landedShare?.toFixed(2) ?? null, l.isLandedCost, l.accrualReversed?.toFixed(2) ?? null]);

const books = async (tx: Tx) => ({
  journals: await tx.journalItem.count(),
  ledger: await tx.accountingLedgerEntry.aggregate({ _sum: { debit: true, credit: true }, _count: true }),
  stock: await tx.stockMovement.count(),
});

const holdCheck = async (tx: Tx, h: HeldWorld) => {
  const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: h.w.fyId } });
  return (await runCloseChecklist(tx, fy)).checks.find((c) => c.id === 'purchase-upgrade-hold');
};

d('purchase Invoices held by the upgrade', () => {
  it('refuse revise, cancel and return, block the year close and a lock over their day, each naming the way out', async () => {
    await inWorld(async (tx, h) => {
      const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: h.landed.id, inventoryItemId: { not: null } } });
      await expect(revisePurchaseInvoiceInTx(tx, { invoiceId: h.landed.id, lines: [{ itemId: line.id, newRate: 900 }], reason: 'Harga final dari Supplier naik' }, h.w.userId))
        .rejects.toMatchObject({ code: PI_UPGRADE_HOLD, status: 409 });
      await expect(inSavepointOf(tx, () => cancelPurchaseInvoiceInTx(tx, h.accrual.id))).rejects.toMatchObject({ code: PI_UPGRADE_HOLD });
      await expect(inSavepointOf(tx, () => submitPurchaseReturnInTx(tx, { date: `${Y}-09-20`, goodsReceiptId: h.sttId, items: [{ goodsReceiptItemId: h.sttLineIds[0], quantity: 20 }], reason: 'Sisa STT rusak' }, h.w.userId)))
        .rejects.toMatchObject({ code: PI_UPGRADE_HOLD, message: expect.stringContaining('e12-purchase-upgrade-holds') });

      const check = await holdCheck(tx, h);
      expect(check).toMatchObject({ severity: 'block', count: 2 });
      expect(check?.items.map((i) => i.label).sort()).toEqual([`${h.accrual.invoiceNumber} (purchase_partial_billing)`, `${h.landed.invoiceNumber} (purchase_line_accounts)`].sort());

      const lock = (lockDate: string) => setPeriodLockInTx(tx, { lockDate, userId: h.w.userId, today: `${Y}-12-20` });
      await expect(inSavepointOf(tx, () => lock(`${Y}-09-30`))).rejects.toMatchObject({ code: PI_UPGRADE_UNDECIDED, message: expect.stringContaining(h.landed.invoiceNumber) });
    });
  });

  it('lists each hold without a default and writes nothing; the apply fills the columns only, lifts the hold and the lock goes through', async () => {
    await inWorld(async (tx, h) => {
      const first = await assertDryRunWritesNothing(script(h), { now: NOW }, tx);
      const rows = new Map(first.plan.rows.map((r) => [r.key, r]));
      expect(rows.get(landedKey(h))).toMatchObject({ cls: 'review', action: 'fill-landed-share', choices: ['', 'spread-current', 'zero', 'shares:'] });
      expect(rows.get(landedKey(h))?.detail).toMatchObject({ document: h.landed.invoiceNumber, pool: '10000.00', spread_current: '6000.00;4000.00', zero: '0.00;0.00' });
      expect(rows.get(accrualKey(h))).toMatchObject({ cls: 'review', action: 'fill-accrual-reversed', choices: ['', 'posted', 'stt', 'invoice'] });
      expect(rows.get(accrualKey(h))?.detail).toMatchObject({
        posted_2_2_3: '1200000.00', stt_accrual: '1435000.00', posted: '852961.67;347038.33', stt: '1020000.00;415000.00', invoice: '1000000.00;400000.00',
        left_on_accrual_posted: '235000.00', left_on_accrual_stt: '0.00', left_on_accrual_invoice: '35000.00',
      });
      // Blank = undecided: nothing to apply, the holds stay.
      expect(first.matches.filter((m) => m.status === 'apply')).toEqual([]);

      const before = await books(tx);
      const approved = await runRepairInTx(script(h), { mode: 'dry-run', now: NOW, decisions: { [landedKey(h)]: 'spread-current', [accrualKey(h)]: 'posted' } }, tx);
      const run = await runRepairInTx(script(h), { mode: 'apply', now: NOW, approved }, tx);
      expect(run.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
      expect(await books(tx)).toEqual(before);
      expect(await columns(tx, h.landed.id)).toEqual([['6000.00', false, '60000.00'], ['4000.00', false, '40000.00'], [null, true, null]]);
      expect(await columns(tx, h.accrual.id)).toEqual([['0.00', false, '852961.67'], ['0.00', false, '347038.33']]);
      expect(await tx.purchaseUpgradeHold.findMany({ where: { purchaseInvoiceId: { in: [h.landed.id, h.accrual.id] } }, select: { decision: true, runId: true } }))
        .toEqual(expect.arrayContaining([{ decision: 'spread-current', runId: run.runId }, { decision: 'posted', runId: run.runId }]));

      expect((await holdCheck(tx, h))?.count).toBe(0);
      await expect(setPeriodLockInTx(tx, { lockDate: `${Y}-09-30`, userId: h.w.userId, today: `${Y}-12-20` })).resolves.toMatchObject({ changed: true });
      expect((await runRepairInTx(script(h), { mode: 'dry-run', now: NOW }, tx)).plan.rows).toEqual([]);
    });
  });

  it('takes the accountant own shares, refuses a wrong count of them, and an undo brings the hold back', async () => {
    await inWorld(async (tx, h) => {
      const wrong = await runRepairInTx(script(h), { mode: 'dry-run', now: NOW, decisions: { [landedKey(h)]: 'shares:10000' } }, tx);
      await expect(inSavepointOf(tx, () => runRepairInTx(script(h), { mode: 'apply', now: NOW, approved: wrong }, tx))).rejects.toThrow('shares needs 2 amounts');

      await assertUndoRestores(script(h), { now: NOW, decisions: { [landedKey(h)]: 'shares:7000;3000', [accrualKey(h)]: 'stt' } }, tx, async () => ({
        landed: await columns(tx, h.landed.id), accrual: await columns(tx, h.accrual.id),
        holds: await tx.purchaseUpgradeHold.count({ where: { purchaseInvoiceId: { in: [h.landed.id, h.accrual.id] }, decidedAt: null } }),
      }));
    });
  });
});

/** Runs `fn` in a savepoint that is rolled back when it throws, so the test's transaction goes on. */
async function inSavepointOf<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  await tx.$executeRawUnsafe('SAVEPOINT held_case');
  try {
    const result = await fn();
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT held_case');
    return result;
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT held_case');
    throw e;
  }
}
