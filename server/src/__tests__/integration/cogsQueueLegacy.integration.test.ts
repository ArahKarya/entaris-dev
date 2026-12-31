/**
 * Integration test of scripts/repair/e11-cogs-queue-legacy.ts (E3-R17, PR-11.I1): the old deferred-COGS
 * queue of cancelled and open invoices, fixture year 2509 and the year before it, which is closed; both
 * exist only inside the rolled-back transaction. The item has its own inventory account, so the
 * difference between ledger and value book is the fixture's alone, and the plan is limited to that item.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Prisma, PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import cogsBackfillRouter from '../../routes/cogsBackfill';
import { checkLegacyCogsQueue } from '../../routes/health/inventoryChecks';
import { cancelledPiRevisionsScript } from '../../scripts/repair/e11-cancelled-pi-revisions';
import { cogsQueueLegacyScript } from '../../scripts/repair/e11-cogs-queue-legacy';
import { closeCogsBackfillForSalesInvoice } from '../../services/cogsBackfillReverse';
import { settleCogsBackfillForItem } from '../../services/cogsBackfillService';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { REVERSAL_NEEDS_TRUE_UP, postInbound, postOutbound } from '../../services/inventory/inventoryLedger';
import { NEGATIVE_STOCK_SETTLE_REFERENCE } from '../../services/inventory/inventoryValueMath';
import { COGS_QUEUE_SCRIPT } from '../../services/inventory/legacyCogsQueue';
import { hasOpenLegacyCogsQueue } from '../../services/inventory/negativeStockSettle';
import { loadRepairDecisions } from '../../services/repair/repairDecisions';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createFiscalYear } from '../helpers/periodFixture';
import { activeRevisionOfCancelledInvoice, closeFixtureYear, legacyCogsQueue, legacyJournal, legacyLedger } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { assertReportsAgree } from '../helpers/reportFixture';
import { addItem, createSalesFlowWorld, glBalance, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { v425Note } from '../helpers/v425SalesFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2509;
const LAST = Y - 1;
const NOW = new Date(`${Y}-06-15T03:00:00Z`);
const JT = 1_000_000;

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

interface World extends SalesFlowWorld {
  last: FiscalYear;
  sales: string;
  retained: string;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const last = await createFiscalYear(tx, { year: LAST });
      const base = await createSalesFlowWorld(tx, Y);
      const w = { ...base, last, sales: (await mappedAccount(tx, 'SALES')).id, retained: (await mappedAccount(tx, 'RETAINED_EARNINGS')).id };
      await fn(tx, w);
      await assertLedgerInvariant(tx, [w.item.id]);
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01` });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

// ---- fixture ----

const bookOf = (w: World, day: string) => ({ fyId: day.startsWith(String(LAST)) ? w.last.id : w.fyId, userId: w.userId });

/** Stock in the value book and, on the item's account, in the ledger; `gl` where the ledger holds another amount. */
async function stock(tx: Tx, w: World, qty: number, avg: number, gl = qty * avg): Promise<void> {
  const day = `${LAST}-01-10`;
  await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty, avg, date: day, userId: w.userId });
  await legacyJournal(tx, bookOf(w, day), { day, lines: [{ accountId: w.accounts.inventory.id, debit: gl }, { accountId: w.accounts.receiptOffset.id, credit: gl }] });
}

const queue = (tx: Tx, w: World, day: string, over: Partial<Parameters<typeof legacyCogsQueue>[2]> = {}) => legacyCogsQueue(tx, bookOf(w, day), {
  partyId: w.customer.id, day, itemId: w.item.id, revenueAccountId: w.sales, qty: 100, costAtSale: 10_000, ...over,
});

const cancelInvoice = (tx: Tx, id: string) => tx.$executeRaw`UPDATE sales_invoices SET status = 'Cancelled' WHERE id = ${id}`;

/** An invoice whose queue the old application settled at 20.000 a unit with a value row; then cancelled without its queue. */
async function backedSettlement(tx: Tx, w: World, day: string, costAtSale = 10_000): Promise<{ journalId: string; queueId: string; invoiceId: string }> {
  const { queueId, invoiceId } = await queue(tx, w, day, { costAtSale });
  const settled = await settleCogsBackfillForItem(tx, {
    itemId: w.item.id, qtyAvailable: 100, unitCostNow: 20_000, userId: w.userId, settleDate: new Date(`${day}T00:00:00Z`), source: { type: 'PurchaseInvoice', refId: `PI-${queueId}` },
  });
  await cancelInvoice(tx, invoiceId);
  return { journalId: settled!.journalEntryId!, queueId, invoiceId };
}

/** The same from before the value book: a journal of `amount` (DR COGS / CR inventory) without a value row. */
async function plainSettlement(tx: Tx, w: World, day: string, amount = JT): Promise<{ journalId: string; queueId: string }> {
  const { id: journalId } = await legacyJournal(tx, bookOf(w, day), { day, lines: [{ accountId: w.accounts.cogs.id, debit: amount }, { accountId: w.accounts.inventory.id, credit: amount }] });
  const { queueId } = await queue(tx, w, day, { invoiceStatus: 'Cancelled', settled: { journalId, costAtSettle: 10_000 + amount / 100 } });
  return { journalId, queueId };
}

/** One journal of 1.000.000 without a value row that settled two invoices, 600.000 and 400.000. */
async function sharedSettlement(tx: Tx, w: World, day: string) {
  const { id: journalId } = await legacyJournal(tx, bookOf(w, day), { day, lines: [{ accountId: w.accounts.cogs.id, debit: JT }, { accountId: w.accounts.inventory.id, credit: JT }] });
  const settled = (costAtSettle: number) => queue(tx, w, day, { settled: { journalId, costAtSettle } });
  return { journalId, first: await settled(16_000), second: await settled(14_000) };
}

const goodsOut = (tx: Tx, w: World, quantity: number, day: string) => postOutbound(tx, {
  itemId: w.item.id, warehouseId: w.warehouseA.id, movementType: 'AdjustmentOut', quantity, date: new Date(`${day}T00:00:00Z`), fiscalYearId: bookOf(w, day).fyId,
  createdById: w.userId, referenceType: 'Uji',
});
/** Goods out at the average with their journal: value book and ledger alike. */
async function sellAtAverage(tx: Tx, w: World, quantity: number, referenceType = 'SalesInvoice'): Promise<void> {
  const day = `${Y}-06-15`;
  const { movement } = await postOutbound(tx, {
    itemId: w.item.id, warehouseId: w.warehouseA.id, movementType: 'Out', quantity, date: new Date(`${day}T00:00:00Z`), fiscalYearId: w.fyId, createdById: w.userId, referenceType,
    referenceId: 'keluar-uji', offsetAccountId: w.accounts.cogs.id,
  });
  const value = Number(movement.totalValue);
  const { id } = await legacyJournal(tx, bookOf(w, day), { day, lines: [{ accountId: w.accounts.cogs.id, debit: value }, { accountId: w.accounts.inventory.id, credit: value }] });
  await tx.$executeRaw`UPDATE stock_movements SET journal_entry_id = ${id} WHERE id = ${movement.id}`;
}
const valueOf = async (tx: Tx, w: World) => Number((await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } })).stockValue);

/** Ledger minus value book of the item's account. */
const gap = async (tx: Tx, w: World) => (await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] })).total.difference.toNumber();
const health = async (w: World) => {
  const { status, details } = await checkLegacyCogsQueue({ itemIds: [w.item.id] });
  return [status, ...(details as { problem: string }[]).map((f) => f.problem).sort()];
};
const queueOf = async (tx: Tx, id: string) => {
  const q = await tx.cogsBackfillQueue.findUniqueOrThrow({ where: { id } });
  return `${q.status} ${Number(q.qtyPending)}`;
};
const statusOf = async (tx: Tx, id: string) => (await tx.journalEntry.findUniqueOrThrow({ where: { id } })).status;
const correctionOf = (tx: Tx, journalId: string) => tx.journalEntry.findFirst({
  where: { sourceKey: `REPAIR:${COGS_QUEUE_SCRIPT}:cogs-closed:${journalId}`, status: 'Submitted' }, include: { items: true },
});
const linesOf = (journal: { items: { accountId: string; debit: unknown; credit: unknown }[] } | null) =>
  Object.fromEntries((journal?.items ?? []).map((i) => [i.accountId, Number(i.debit) - Number(i.credit)]));

const scriptOf = (w: World) => cogsQueueLegacyScript({ itemIds: [w.item.id] });
const dryRun = (tx: Tx, w: World, decisions: Decisions = {}) => assertDryRunWritesNothing(scriptOf(w), { now: NOW, decisions }, tx);
const causes = (r: Awaited<ReturnType<typeof dryRun>>) => Object.fromEntries(r.plan.rows.map((row) => [row.key, `${row.cls} ${row.cause}`]));
async function repair(tx: Tx, w: World, decisions: Decisions = {}) {
  const approved = await dryRun(tx, w, decisions);
  return { approved, run: await runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved }, tx) };
}

d('settlement journals of cancelled invoices', () => {
  it('open year: voids the journal with its value row and cancels the queue (E3-R17); the void cannot be undone', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId, queueId } = await backedSettlement(tx, w, `${Y}-02-10`);
      expect(await health(w)).toEqual(['error', 'journal-active']);
      const undecided = await dryRun(tx, w);
      expect(causes(undecided)).toEqual({ [`Q-${queueId}`]: 'repair cancelled-settled', [`JV-${journalId}`]: 'irreversible cancelled-jv-backed' });
      expect(undecided.matches.find((m) => m.key === `JV-${journalId}`)?.status).toBe('skipped-by-decision');
      expect(undecided.plan.rows.find((r) => r.key === `JV-${journalId}`)?.amount?.toNumber()).toBe(JT);

      const decisions = { [`JV-${journalId}`]: 'apply' };
      const approved = await dryRun(tx, w, decisions);
      const apply = { mode: 'apply' as const, now: NOW, approved };
      await expect(runRepairInTx(scriptOf(w), { ...apply, decisions: { [`JV-${journalId}`]: 'skip' } }, tx)).rejects.toThrow('the decisions differ');
      const run = await assertImpactNotWorse(tx, { partyIds: [w.customer.id, w.supplier.id] }, () => runRepairInTx(scriptOf(w), apply, tx));

      expect([await statusOf(tx, journalId), await queueOf(tx, queueId)]).toEqual(['Cancelled', 'Cancelled 0']);
      const { cancelledById, cancelReason } = await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId } });
      expect([cancelledById, cancelReason]).toEqual([expect.any(String), expect.stringContaining('MEMO-UJI-1')]);
      expect(await valueOf(tx, w)).toBe(4 * JT);
      expect([await gap(tx, w), await health(w)]).toEqual([0, ['ok']]);
      await assertRepairIdempotent(scriptOf(w), { now: NOW, decisions: {} }, tx);

      const { left } = await runRepairInTx(scriptOf(w), { mode: 'undo', now: NOW, runId: run.runId }, tx);
      expect([left, await statusOf(tx, journalId), await queueOf(tx, queueId)]).toEqual([[`JV-${journalId}`], 'Cancelled', 'Settled 0']);
      await expect(runRepairInTx(scriptOf(w), apply, tx)).rejects.toThrow('already used by run');
    });
  });

  it('open year: goods went out since, or the period is locked: reported, not written', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId } = await backedSettlement(tx, w, `${Y}-02-10`);
      await tx.$executeRaw`UPDATE period_lock SET lock_date = ${new Date(`${Y}-02-28`)} WHERE id = 1`;
      expect(causes(await dryRun(tx, w))[`JV-${journalId}`]).toBe('period-locked cancelled-jv-backed');
      await tx.$executeRaw`UPDATE period_lock SET lock_date = NULL WHERE id = 1`;
      const approved = await dryRun(tx, w, { [`JV-${journalId}`]: 'apply' });
      await goodsOut(tx, w, 10, `${Y}-03-01`);
      expect(causes(await dryRun(tx, w))[`JV-${journalId}`]).toBe('review cancelled-jv-used');
      expect(await health(w)).toEqual(['warning', 'journal-kept']);
      const { matches } = await runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved }, tx);
      expect(matches.find((m) => m.key === `JV-${journalId}`)?.status).toBe('changed-since-plan');
      expect(await statusOf(tx, journalId)).toBe('Submitted');
    });
  });

  it('closed year, ledger below the value book: a journal of today against retained earnings closes the gap; undo reopens it', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId, queueId } = await plainSettlement(tx, w, `${LAST}-02-10`);
      await closeFixtureYear(tx, w.last.id);
      expect([await gap(tx, w), await health(w)]).toEqual([-JT, ['warning', 'journal-without-value']]);
      const snapshot = async () => [await gap(tx, w), await queueOf(tx, queueId), linesOf(await correctionOf(tx, journalId)), await health(w)];
      await assertUndoRestores(scriptOf(w), { now: NOW, decisions: {} }, tx, snapshot);

      const { approved } = await assertClosedYearUntouched(tx, [w.last.id], () => repair(tx, w));
      expect(causes(approved)).toEqual({ [`Q-${queueId}`]: 'repair cancelled-settled', [`JV-${journalId}`]: 'repair closed-year-correct' });
      expect(approved.effective.flatMap((e) => e.lines).map((l) => l.debit.minus(l.credit).toNumber())).toEqual([JT, -JT]);
      const correction = await correctionOf(tx, journalId);
      expect(linesOf(correction)).toEqual({ [w.accounts.inventory.id]: JT, [w.retained]: -JT });
      expect([correction?.sourceType, correction?.date.toISOString().slice(0, 10), correction?.fiscalYearId]).toEqual(['SYSTEM_DOC', `${Y}-06-15`, w.fyId]);
      expect([await gap(tx, w), await statusOf(tx, journalId), await queueOf(tx, queueId), await health(w)]).toEqual([0, 'Submitted', 'Cancelled 0', ['ok']]);
      await assertRepairIdempotent(scriptOf(w), { now: NOW, decisions: {} }, tx);
    });
  });

  it('closed year, book and ledger agree because the average already fell: no journal, the gap stays 0', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 15_000, 4 * JT);
      const { journalId, queueId } = await plainSettlement(tx, w, `${LAST}-02-10`);
      await closeFixtureYear(tx, w.last.id);
      expect(await gap(tx, w)).toBe(0);
      const { approved } = await repair(tx, w);
      expect(causes(approved)[`JV-${journalId}`]).toBe('review closed-jv-in-book');
      expect([await gap(tx, w), await correctionOf(tx, journalId), await queueOf(tx, queueId)]).toEqual([0, null, 'Cancelled 0']);
      expect(await health(w)).toEqual(['warning', 'journal-without-value']);
    });
  });

  it('closed year, two journals of 600.000 on a gap of 1.000.000: only the older one is corrected', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000, 4_200_000);
      const younger = await plainSettlement(tx, w, `${LAST}-03-10`, 600_000);
      const older = await plainSettlement(tx, w, `${LAST}-02-10`, 600_000);
      await closeFixtureYear(tx, w.last.id);
      expect(await gap(tx, w)).toBe(-JT);
      await repair(tx, w);
      expect(linesOf(await correctionOf(tx, older.journalId))[w.accounts.inventory.id]).toBe(600_000);
      expect([await correctionOf(tx, younger.journalId), await gap(tx, w)]).toEqual([null, -400_000]);
      expect(causes(await dryRun(tx, w))[`JV-${younger.journalId}`]).toBe('review closed-jv-in-book');
    });
  });

  it('closed year without a value row, document-typed ledger rows on the account: they may fill the gap already, so review', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId } = await plainSettlement(tx, w, `${LAST}-02-10`);
      await legacyLedger(tx, bookOf(w, `${LAST}-03-10`), {
        day: `${LAST}-03-10`, referenceType: 'OpeningStock', referenceId: `uji-${journalId}`,
        lines: [{ accountId: w.accounts.inventory.id, debit: JT }, { accountId: w.accounts.receiptOffset.id, credit: JT }],
      });
      await closeFixtureYear(tx, w.last.id);
      expect(await gap(tx, w)).toBe(-JT);
      const { approved } = await repair(tx, w);
      expect(causes(approved)[`JV-${journalId}`]).toBe('review closed-jv-other-ledger');
      expect(approved.plan.rows.find((r) => r.key === `JV-${journalId}`)?.detail.ledger_outside_journals).toBe('1000000.00');
      expect(await correctionOf(tx, journalId)).toBeNull();
    });
  });

  it('closed year with a value row: stock and ledger are corrected together; undo, unless goods went out since', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId } = await backedSettlement(tx, w, `${LAST}-02-10`);
      await closeFixtureYear(tx, w.last.id);
      expect([await valueOf(tx, w), await health(w)]).toEqual([3 * JT, ['error', 'journal-active']]);
      const { approved, run } = await assertClosedYearUntouched(tx, [w.last.id], () => repair(tx, w));
      expect(causes(approved)[`JV-${journalId}`]).toBe('repair closed-year-correct');
      expect(approved.plan.rows.find((r) => r.key === `JV-${journalId}`)?.detail).toMatchObject({ stock: '200', average_cost: '15000', stock_value: '3000000', stock_value_after: '4000000.00' });
      expect(linesOf(await correctionOf(tx, journalId))).toEqual({ [w.accounts.inventory.id]: JT, [w.retained]: -JT });
      expect([await valueOf(tx, w), await gap(tx, w), await health(w)]).toEqual([4 * JT, 0, ['ok']]);

      const undo = { mode: 'undo' as const, now: NOW, runId: run.runId };
      await tx.$executeRawUnsafe('SAVEPOINT keluar');
      await goodsOut(tx, w, 10, `${Y}-06-15`);
      await expect(runRepairInTx(scriptOf(w), undo, tx)).rejects.toMatchObject({ code: REVERSAL_NEEDS_TRUE_UP });
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT keluar');
      await runRepairInTx(scriptOf(w), undo, tx);
      expect([await valueOf(tx, w), await gap(tx, w), await correctionOf(tx, journalId), await health(w)]).toEqual([3 * JT, 0, null, ['error', 'journal-active']]);
    });
  });

  it('closed year with a value row, goods went out since: the sold part took its share along, so review, also when they left after the dry run', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 100, 20_000);
      const { journalId } = await backedSettlement(tx, w, `${LAST}-02-10`);
      await closeFixtureYear(tx, w.last.id);
      const approved = await dryRun(tx, w, { [`JV-${journalId}`]: 'apply' });
      expect(causes(approved)[`JV-${journalId}`]).toBe('repair closed-year-correct');
      await goodsOut(tx, w, 90, `${Y}-03-01`);
      const { matches } = await runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved }, tx);
      expect(matches.find((m) => m.key === `JV-${journalId}`)?.status).toBe('changed-since-plan');
      expect(causes((await repair(tx, w)).approved)[`JV-${journalId}`]).toBe('review closed-jv-used');
      expect([await correctionOf(tx, journalId), await valueOf(tx, w), await health(w)]).toEqual([null, 100_000, ['warning', 'journal-kept']]);
    });
  });

  it('closed year, two journals that raised the stock value by more than is left: only the older one is offered, posted in full', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 100, 1);
      const older = await backedSettlement(tx, w, `${LAST}-02-10`, 30_000);
      const younger = await backedSettlement(tx, w, `${LAST}-03-10`, 30_000);
      await tx.$executeRaw`UPDATE stock_movements SET value_delta = value_delta - 500000 WHERE item_id = ${w.item.id} AND movement_type = 'In'`;
      await tx.$executeRaw`UPDATE inventory_items SET stock_value = stock_value - 500000, average_cost = (stock_value - 500000) / current_stock WHERE id = ${w.item.id}`;
      await closeFixtureYear(tx, w.last.id);
      expect(await valueOf(tx, w)).toBe(1_500_100);
      const { approved } = await repair(tx, w);
      expect(causes(approved)).toMatchObject({ [`JV-${older.journalId}`]: 'repair closed-year-correct', [`JV-${younger.journalId}`]: 'review closed-jv-no-stock' });
      expect(approved.effective.flatMap((e) => e.lines).map((l) => l.debit.minus(l.credit).toNumber())).toEqual([-JT, JT]);
      expect([linesOf(await correctionOf(tx, older.journalId)), await valueOf(tx, w)]).toEqual([{ [w.accounts.inventory.id]: -JT, [w.retained]: JT }, 500_100]);
    });
  });

  it('one ledger row of an open-year journal stamped with a closed year: nothing is written, the proposal credits COGS of the open year', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId } = await backedSettlement(tx, w, `${Y}-02-10`);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET fiscal_year_id = ${w.last.id} WHERE reference_id = ${journalId} AND account_id = ${w.accounts.inventory.id}`;
      await closeFixtureYear(tx, w.last.id);
      const { approved } = await assertClosedYearUntouched(tx, [w.last.id], () => repair(tx, w));
      const row = approved.plan.rows.find((r) => r.key === `JV-${journalId}`);
      expect(row).toMatchObject({ cls: 'closed-year', yearClosed: true, originFiscalYear: (await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } })).name, originClosed: false });
      const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cogs.id } });
      expect(approved.corrections.map((l) => [l.accountNumber === accountNumber, l.debit.minus(l.credit).toNumber(), l.status])).toEqual(
        expect.arrayContaining([[true, -JT, 'review'], [false, JT, 'review']]));
      expect([await correctionOf(tx, journalId), await statusOf(tx, journalId), await valueOf(tx, w), await health(w)]).toEqual([null, 'Submitted', 3 * JT, ['warning', 'journal-kept']]);
    });
  });

  it('without a value row in an open year, or shared with a valid invoice: left active, the decision is kept for the ledger alignment', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const plain = await plainSettlement(tx, w, `${Y}-02-10`);
      const shared = await sharedSettlement(tx, w, `${Y}-03-10`);
      await cancelInvoice(tx, shared.first.invoiceId);
      const { approved } = await repair(tx, w);
      expect(causes(approved)).toMatchObject({
        [`JV-${plain.journalId}`]: 'review cancelled-jv-unbacked', [`JV-${shared.journalId}`]: 'review cancelled-jv-shared',
      });
      const kept = await loadRepairDecisions(tx, COGS_QUEUE_SCRIPT);
      const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.inventory.id } });
      expect(kept.get(`JV-${plain.journalId}`)).toMatchObject({ decision: 'accept', detail: { inventory_account: accountNumber, value_row: 'no', originClosed: false } });
      expect([plain, shared].map((s) => kept.get(`JV-${s.journalId}`)?.amount?.toNumber())).toEqual([JT, 600_000]);
      expect([await statusOf(tx, plain.journalId), await statusOf(tx, shared.journalId)]).toEqual(['Submitted', 'Submitted']);
      expect([await queueOf(tx, plain.queueId), await queueOf(tx, shared.first.queueId), await queueOf(tx, shared.second.queueId)]).toEqual(['Cancelled 0', 'Cancelled 0', 'Settled 0']);
      expect(await health(w)).toEqual(['warning', 'journal-shared', 'journal-without-value']);
      await assertRepairIdempotent(scriptOf(w), { now: NOW, decisions: {} }, tx);
    });
  });

  it('shared, and the application itself cancelled one of the invoices and deleted its settlement: its part is still reported', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId, first } = await sharedSettlement(tx, w, `${Y}-03-10`);
      expect([await dryRun(tx, w).then(causes), await health(w)]).toEqual([{}, ['ok']]);
      await cancelInvoice(tx, first.invoiceId);
      await closeCogsBackfillForSalesInvoice(tx, first.invoiceId);
      expect(await tx.cogsBackfillSettlement.count({ where: { journalEntryId: journalId } })).toBe(1);
      const { approved } = await repair(tx, w);
      expect(causes(approved)).toEqual({ [`JV-${journalId}`]: 'review cancelled-jv-shared' });
      expect((await loadRepairDecisions(tx, COGS_QUEUE_SCRIPT)).get(`JV-${journalId}`)).toMatchObject({ decision: 'accept', amount: new Prisma.Decimal(600_000), detail: { value_row: 'no' } });
      expect(await health(w)).toEqual(['warning', 'journal-shared']);
    });
  });
});

d('open queue rows', () => {
  it('a cancelled invoice leaves the list and the summary at once, and the repair cancels its row', async () => {
    await inWorld(async (tx, w) => {
      const { queueId } = await queue(tx, w, `${Y}-02-10`, { invoiceStatus: 'Cancelled' });
      const list = async (query: Record<string, string>) =>
        (await callRoute(cogsBackfillRouter, 'get', '/', { query: { itemId: w.item.id, ...query } })).body.data.map((q: { id: string }) => q.id);
      const summary = async () => (await callRoute(cogsBackfillRouter, 'get', '/summary')).body.breakdown.filter((b: { itemId: string }) => b.itemId === w.item.id);
      expect([await list({}), await list({ status: 'Pending' }), await summary(), await health(w)]).toEqual([[], [], [], ['error', 'cancelled-open']]);
      const valid = await queue(tx, w, `${Y}-02-11`);
      expect([await list({}), await summary()]).toMatchObject([[valid.queueId], [{ qtyPending: 100 }]]);
      const [journals, movements, value] = [await tx.journalEntry.count(), await tx.stockMovement.count(), await valueOf(tx, w)];
      const { approved } = await repair(tx, w, { [`ITEM-${w.item.id}`]: 'skip' });
      expect(causes(approved)[`Q-${queueId}`]).toBe('repair cancelled-open');
      expect([await queueOf(tx, queueId), await queueOf(tx, valid.queueId), await list({ status: 'Cancelled' })]).toEqual(['Cancelled 100', 'Pending 100', [queueId]]);
      // Row 13: the cancelled one is closed without a journal, a movement or a change of value.
      expect([await tx.journalEntry.count() - journals, await tx.stockMovement.count() - movements, await valueOf(tx, w)]).toEqual([0, 0, value]);
      expect(await health(w)).toEqual(['warning', 'open']);
    });
  });

  it('sold before the value baseline: closed without a journal, the ledger difference does not move', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000, 3 * JT);
      const { queueId } = await queue(tx, w, `${LAST}-12-10`, { baselineDay: `${Y}-01-01` });
      const journals = await tx.journalEntry.count();
      await assertUndoRestores(scriptOf(w), { now: NOW, decisions: {} }, tx, () => queueOf(tx, queueId));
      const { approved } = await repair(tx, w);
      expect(causes(approved)).toEqual({ [`Q-${queueId}`]: 'repair open-pre-baseline' });
      expect([await queueOf(tx, queueId), await gap(tx, w), await tx.journalEntry.count() - journals]).toEqual(['Settled 0', -JT, 0]);
      expect([await hasOpenLegacyCogsQueue(tx, w.item.id), await health(w)]).toEqual([false, ['ok']]);
    });
  });

  it('sold since the baseline: settled at today\'s average with a repair journal, older rows of the item only closed; undo reopens all', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const old = await queue(tx, w, `${LAST}-12-10`, { baselineDay: `${Y}-01-01`, qty: 70 });
      const since = await queue(tx, w, `${Y}-02-10`, { qty: 50 });
      const stale = await dryRun(tx, w);
      expect(causes(stale)).toEqual({ [`ITEM-${w.item.id}`]: 'repair open-post-baseline' });
      const snapshot = async () => [
        await queueOf(tx, old.queueId), await queueOf(tx, since.queueId), await gap(tx, w), await tx.cogsBackfillSettlement.count({ where: { queueId: since.queueId } }),
        await valueOf(tx, w),
      ];
      expect(await snapshot()).toEqual(['Pending 70', 'Pending 50', 0, 0, 4 * JT]);
      await assertUndoRestores(scriptOf(w), { now: NOW, decisions: {} }, tx, snapshot);

      const { approved, run } = await repair(tx, w);
      expect(await snapshot()).toEqual(['Settled 0', 'Settled 0', 0, 1, 3_500_000]);
      const journal = await tx.journalEntry.findFirstOrThrow({
        where: { sourceKey: `REPAIR:${COGS_QUEUE_SCRIPT}:settle:${run.runId}-${w.item.id}` }, include: { items: true, stockMovement: true },
      });
      expect([journal.sourceType, linesOf(journal), Number(journal.stockMovement?.valueDelta)])
        .toEqual(['SYSTEM_DOC', { [w.accounts.cogs.id]: 500_000, [w.accounts.inventory.id]: -500_000 }, -500_000]);
      expect(approved.effective.flatMap((e) => e.lines).map((l) => l.debit.minus(l.credit).toNumber())).toEqual([500_000, -500_000]);
      expect([await hasOpenLegacyCogsQueue(tx, w.item.id), await health(w)]).toEqual([false, ['ok']]);
      await assertRepairIdempotent(scriptOf(w), { now: NOW, decisions: {} }, tx);
    });
  });

  it('an item that changed after the dry run is not settled', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { queueId } = await queue(tx, w, `${Y}-02-10`);
      const approved = await dryRun(tx, w);
      await stock(tx, w, 100, 30_000);
      const { matches } = await runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved }, tx);
      expect([matches.map((m) => m.status), await queueOf(tx, queueId)]).toEqual([['changed-since-plan'], 'Pending 100']);
    });
  });

  it('too little stock, or a closed year that can still be reopened: review, closed only when the accountant says so', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 40, 20_000);
      const { queueId } = await queue(tx, w, `${LAST}-12-10`);
      const key = `ITEM-${w.item.id}`;
      const inApril = new Date(`${Y}-04-30T03:00:00Z`);
      const refusal = async () => {
        const { plan } = await assertDryRunWritesNothing(scriptOf(w), { now: inApril, decisions: {} }, tx);
        return [plan.rows[0].cls, plan.rows[0].choices, plan.rows[0].detail.settle_refused];
      };
      expect(await refusal()).toEqual(['review', ['skip', 'close'], 'stock below the quantity to settle']);
      await stock(tx, w, 160, 20_000);
      await closeFixtureYear(tx, w.last.id);
      expect(await refusal()).toEqual(['review', ['skip', 'close'], expect.stringMatching(/^CORRECTION_REOPEN_FIRST: /)]);
      const approved = await assertDryRunWritesNothing(scriptOf(w), { now: inApril, decisions: { [key]: 'close' } }, tx);
      await runRepairInTx(scriptOf(w), { mode: 'apply', now: inApril, approved }, tx);
      expect([await queueOf(tx, queueId), await gap(tx, w)]).toEqual(['Settled 0', 0]);
    });
  });

  it('rows of two years: each settled in the year of its goods, one past its deadline against retained earnings; undo takes both back', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const last = await queue(tx, w, `${LAST}-12-10`, { qty: 30 });
      const now = await queue(tx, w, `${Y}-02-10`, { qty: 50 });
      await closeFixtureYear(tx, w.last.id);
      const journals = async () => (await tx.journalEntry.findMany({
        where: { sourceKey: { startsWith: `REPAIR:${COGS_QUEUE_SCRIPT}:settle:` }, status: 'Submitted' }, include: { items: true, stockMovement: true }, orderBy: { date: 'asc' },
      })).map((j) => [j.date.toISOString().slice(0, 10), linesOf(j), j.stockMovement?.date.toISOString().slice(0, 10), Number(j.stockMovement?.valueDelta)]);
      const snapshot = async () => [await queueOf(tx, last.queueId), await queueOf(tx, now.queueId), await journals(), await valueOf(tx, w), await gap(tx, w)];
      await assertUndoRestores(scriptOf(w), { now: NOW, decisions: {} }, tx, snapshot);
      const { approved } = await assertClosedYearUntouched(tx, [w.last.id], () => repair(tx, w));
      expect(await snapshot()).toEqual(['Settled 0', 'Settled 0', [
        [`${Y}-02-10`, { [w.accounts.cogs.id]: 500_000, [w.accounts.inventory.id]: -500_000 }, `${Y}-02-10`, -500_000],
        [`${Y}-06-15`, { [w.retained]: 300_000, [w.accounts.inventory.id]: -300_000 }, `${Y}-06-15`, -300_000],
      ], 3_200_000, 0]);
      expect(approved.plan.rows[0].detail.posted_on).toBe(`${Y}-06-15 retained earnings 300000.00; ${Y}-02-10 COGS 500000.00`);
      await assertRepairIdempotent(scriptOf(w), { now: NOW, decisions: {} }, tx);
    });
  });

  it('goods delivered last year and billed this year belong to last year while it is open', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { queueId, invoiceId } = await queue(tx, w, `${Y}-01-05`, { qty: 50 });
      const note = await v425Note(tx, bookOf(w, `${LAST}-12-20`), { partyId: w.customer.id, day: `${LAST}-12-20`, lines: [{ itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 1, unitCost: 20_000 }] });
      await tx.salesInvoiceItem.updateMany({ where: { salesInvoiceId: invoiceId }, data: { deliveryOrderItemId: note.lines[0].id } });
      const inJanuary = new Date(`${Y}-01-20T03:00:00Z`);
      const approved = await runRepairInTx(scriptOf(w), { mode: 'dry-run', now: inJanuary, decisions: {} }, tx);
      await runRepairInTx(scriptOf(w), { mode: 'apply', now: inJanuary, approved }, tx);
      const journal = await tx.journalEntry.findFirstOrThrow({ where: { sourceKey: { startsWith: `REPAIR:${COGS_QUEUE_SCRIPT}:settle:` } }, include: { items: true } });
      expect([journal.date.toISOString().slice(0, 10), journal.fiscalYearId, linesOf(journal), await queueOf(tx, queueId)])
        .toEqual([`${LAST}-12-20`, w.last.id, { [w.accounts.cogs.id]: 500_000, [w.accounts.inventory.id]: -500_000 }, 'Settled 0']);
    });
  });

  it('a settlement journal of the item is corrected first: then the row is settled at the corrected average', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId } = await backedSettlement(tx, w, `${LAST}-02-10`);
      await closeFixtureYear(tx, w.last.id);
      const { queueId } = await queue(tx, w, `${Y}-02-10`);
      const key = `ITEM-${w.item.id}`;
      const { approved } = await repair(tx, w);
      expect(causes(approved)).toMatchObject({ [key]: 'review open-post-baseline', [`JV-${journalId}`]: 'repair closed-year-correct' });
      expect(approved.plan.rows.find((r) => r.key === key)?.detail.settle_refused).toBe('a settlement journal of the item is corrected first');
      expect([await valueOf(tx, w), await queueOf(tx, queueId)]).toEqual([4 * JT, 'Pending 100']);
      expect(causes((await repair(tx, w)).approved)).toEqual({ [key]: 'repair open-post-baseline' });
      expect([await valueOf(tx, w), await gap(tx, w), await queueOf(tx, queueId), await health(w)]).toEqual([3 * JT, 0, 'Settled 0', ['ok']]);
    });
  });

  it.each([
    // 100 kg at 10.000 and 1.000.000 of a revision on top; the 20 kg owed cost 10.000 each when they were sold.
    ['voided', 'void-split', 0, JT], ['skipped', 'skip', 200_000, 1_800_000],
  ])('a price revision of a cancelled invoice in the average is decided first (%s): it does not go to COGS with the settlement', async (_what, decision, settled, value) => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 100, 10_000);
      const { id: receiptMovementId } = await tx.stockMovement.findFirstOrThrow({ where: { itemId: w.item.id } });
      const { journalId } = await activeRevisionOfCancelledInvoice(tx, bookOf(w, `${Y}-01-15`), {
        partyId: w.supplier.id, day: `${Y}-01-15`, total: JT, delta: JT, inventoryAccountId: w.accounts.inventory.id, payableAccountId: (await mappedAccount(tx, 'AP')).id,
        items: [{ itemId: w.item.id, receiptMovementId, delta: JT }],
      });
      const { queueId } = await queue(tx, w, `${Y}-02-10`, { qty: 20 });
      const held = await repair(tx, w);
      expect(held.approved.plan.rows.map((r) => [r.key, r.cls, r.choices])).toEqual([[`ITEM-${w.item.id}`, 'review', ['skip', 'close']]]);
      expect(held.approved.plan.rows[0].detail.settle_refused).toContain('e11-cancelled-pi-revisions first');
      expect([await valueOf(tx, w), await queueOf(tx, queueId)]).toEqual([2 * JT, 'Pending 20']);

      const revisions = cancelledPiRevisionsScript({ journalIds: [journalId] });
      const approved = await runRepairInTx(revisions, { mode: 'dry-run', now: NOW, decisions: { [`JV-${journalId}`]: decision } }, tx);
      await runRepairInTx(revisions, { mode: 'apply', now: NOW, approved }, tx);
      const { approved: last } = await repair(tx, w);
      expect(last.plan.rows.map((r) => [r.cls, r.choices, r.amount?.toNumber()])).toEqual([['repair', ['settle', 'close'], settled]]);
      expect([await valueOf(tx, w), await gap(tx, w), await queueOf(tx, queueId)]).toEqual([value, 0, 'Settled 0']);
    });
  });

  /** 100 kg at 10.000 with 1.000.000 of a revision of a cancelled invoice on top, and 20 kg owed that cost 10.000 each when they were sold. */
  async function revisedStock(tx: Tx, w: World, day = `${Y}-01-15`) {
    await stock(tx, w, 100, 10_000);
    const { id: receiptMovementId } = await tx.stockMovement.findFirstOrThrow({ where: { itemId: w.item.id } });
    const { journalId } = await activeRevisionOfCancelledInvoice(tx, bookOf(w, day), {
      partyId: w.supplier.id, day, total: JT, delta: JT, inventoryAccountId: w.accounts.inventory.id, payableAccountId: (await mappedAccount(tx, 'AP')).id,
      items: [{ itemId: w.item.id, receiptMovementId, delta: JT }],
    });
    const { queueId } = await queue(tx, w, `${Y}-02-10`, { qty: 20 });
    const script = cancelledPiRevisionsScript({ journalIds: [journalId] });
    const plan = (decisions: Decisions = {}) => runRepairInTx(script, { mode: 'dry-run', now: NOW, decisions }, tx);
    const decide = async (decision: string) => runRepairInTx(script, { mode: 'apply', now: NOW, approved: await plan({ [`JV-${journalId}`]: decision }) }, tx);
    return { queueId, key: `JV-${journalId}`, plan, decide };
  }
  const cogsOf = async (tx: Tx, w: World) => (await glBalance(tx, w.accounts.cogs.id)).toNumber();
  const undoOf = (tx: Tx, w: World, runId: string) => runRepairInTx(scriptOf(w), { mode: 'undo', now: NOW, runId }, tx);

  it.each([
    ['an open', `${Y}-01-15`, 'void-split', 'irreversible queue-settled void-only', 'irreversible active-revision void-split|void-only'],
    ['a closed', `${LAST}-01-15`, 'correct-today', 'closed-year queue-settled |skip', 'closed-year active-revision correct-today'],
  ])('a skipped price revision of %s year is not taken off the stock once the queue was settled; undo that run, decide, settle again gives the right books', async (_year, day, decision, refused, offered) => {
    await inWorld(async (tx, w) => {
      const { queueId, key, plan, decide } = await revisedStock(tx, w, day);
      if (day.startsWith(String(LAST))) await closeFixtureYear(tx, w.last.id);
      const cogs = await cogsOf(tx, w);
      const verdict = async () => (await plan()).plan.rows.map((r) => `${r.cls} ${r.cause} ${r.choices?.join('|')}`);
      await decide('skip');
      const stale = await plan({ [key]: decision });
      const { run } = await repair(tx, w);
      expect([await valueOf(tx, w), await cogsOf(tx, w) - cogs]).toEqual([1_800_000, 200_000]);

      expect(await verdict()).toEqual([refused]);
      expect((await plan()).plan.rows[0].detail).toMatchObject({
        settled_by: run.runId, note: expect.stringMatching(/undo that run.*When the undo of that run is refused/), items: expect.stringContaining('in stock 800000.00, settled to COGS 200000.00, sold 0.00'),
      });
      await expect(plan({ [key]: decision })).rejects.toThrow(`does not take the decision "${decision}"`);
      const script = cancelledPiRevisionsScript({ journalIds: [key.slice('JV-'.length)] });
      expect((await runRepairInTx(script, { mode: 'apply', now: NOW, approved: stale }, tx)).matches.map((m) => m.status)).toEqual(['changed-since-plan']);
      expect([await valueOf(tx, w), await gap(tx, w)]).toEqual([1_800_000, 0]);

      await undoOf(tx, w, run.runId);
      expect([await valueOf(tx, w), await cogsOf(tx, w) - cogs, await queueOf(tx, queueId), await verdict()]).toEqual([2 * JT, 0, 'Pending 20', [offered]]);
      await decide(decision);
      const { approved: last } = await repair(tx, w);
      expect(last.plan.rows.map((r) => [r.cls, r.amount?.toNumber()])).toEqual([['repair', 0]]);
      expect([await valueOf(tx, w), await cogsOf(tx, w) - cogs, await gap(tx, w), await queueOf(tx, queueId)]).toEqual([JT, 0, 0, 'Settled 0']);
      expect((await plan()).plan.rows).toEqual([]);
    });
  });

  it('a price revision skipped because an opposite error hides it still holds the settlement back, unless the accountant settles', async () => {
    await inWorld(async (tx, w) => {
      const { key, plan, decide } = await revisedStock(tx, w);
      await legacyJournal(tx, bookOf(w, `${Y}-01-16`), {
        day: `${Y}-01-16`, lines: [{ accountId: (await mappedAccount(tx, 'AP')).id, debit: JT, partyId: w.supplier.id }, { accountId: w.accounts.receiptOffset.id, credit: JT }],
      });
      expect((await plan()).plan.rows.map((r) => [r.key, r.cause])).toEqual([[key, 'party-worse']]);
      await decide('skip');
      const { approved, run } = await repair(tx, w);
      expect(approved.plan.rows.map((r) => [r.cls, r.choices])).toEqual([['review', ['skip', 'settle', 'close']]]);
      expect(approved.plan.rows[0].detail.settle_refused).toContain('an opposite error hides it');
      expect([run.outcomes, await valueOf(tx, w)]).toEqual([[], 2 * JT]);
      await decide('void-split');
      expect((await repair(tx, w)).approved.plan.rows.map((r) => [r.cls, r.amount?.toNumber()])).toEqual([['repair', 0]]);
    });
  });

  it('goods all sold after that settlement: the whole amount is in COGS, so void-split is still offered and right', async () => {
    await inWorld(async (tx, w) => {
      const { decide } = await revisedStock(tx, w);
      await decide('skip');
      await repair(tx, w);
      await sellAtAverage(tx, w, 100);
      const cogs = await cogsOf(tx, w);
      await decide('void-split');
      expect([await valueOf(tx, w), await gap(tx, w), await cogsOf(tx, w) - cogs]).toEqual([0, 0, -JT]);
    });
  });

  it.each([['sold', 'SalesInvoice'], ['used without a sale', 'ProductionRun']])('a part %s after that settlement: void-split stays refused', async (_what, referenceType) => {
    await inWorld(async (tx, w) => {
      const { plan, decide } = await revisedStock(tx, w);
      await decide('skip');
      await repair(tx, w);
      await sellAtAverage(tx, w, referenceType === 'ProductionRun' ? 100 : 50, referenceType);
      expect((await plan()).plan.rows.map((r) => [r.cause, r.choices])).toEqual([['queue-settled', ['void-only']]]);
    });
  });

  it('goods all used before the settlement: the average held nothing of the revision any more, so void-split stays offered', async () => {
    await inWorld(async (tx, w) => {
      const { plan } = await revisedStock(tx, w);
      await sellAtAverage(tx, w, 100, 'ProductionRun');
      await stock(tx, w, 50, 10_000);
      await repair(tx, w);
      expect(await valueOf(tx, w)).toBe(500_000);
      expect((await plan()).plan.rows.map((r) => [r.cause, r.choices])).toEqual([['used-elsewhere', ['void-split:', 'void-only']]]);
    });
  });

  it.each([['an open', Y], ['a closed', LAST]])('a skipped settlement journal of %s year is not taken back once the queue was settled at the average it left; undo both runs and the books come out right', async (_year, year) => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId } = await backedSettlement(tx, w, `${year}-02-10`);
      if (year === LAST) await closeFixtureYear(tx, w.last.id);
      const { queueId } = await queue(tx, w, `${Y}-02-11`);
      const [key, jv] = [`ITEM-${w.item.id}`, `JV-${journalId}`];
      const skip = (await repair(tx, w, { [jv]: 'skip', [key]: 'skip' })).run;
      const settle = (await repair(tx, w)).run;
      // Without that journal the 100 kg owed cost 10.000 more each, not 5.000.
      expect([await valueOf(tx, w), await queueOf(tx, queueId)]).toEqual([2_500_000, 'Settled 0']);

      await undoOf(tx, w, skip.runId);
      const row = (await dryRun(tx, w)).plan.rows.find((r) => r.key === jv);
      expect([row?.cls, row?.cause, row?.choices, String(row?.detail.reason).includes(settle.runId)]).toEqual(['review', 'item-settled-since', ['', 'skip'], true]);
      expect(await health(w)).toEqual(['warning', 'journal-kept']);

      await undoOf(tx, w, settle.runId);
      await repair(tx, w, { [jv]: 'apply' });
      await repair(tx, w);
      expect([await valueOf(tx, w), await gap(tx, w), await queueOf(tx, queueId), await health(w)]).toEqual([3 * JT, 0, 'Settled 0', ['ok']]);
    });
  });

  it('that settlement cannot be undone because another item of its run was sold: the row says what to correct instead, can be skipped, and holds later rows of the item until then', async () => {
    await inWorld(async (tx, w) => {
      const other = await addItem(tx, 'Lain', w.accounts.inventory.id);
      const both = cogsQueueLegacyScript({ itemIds: [w.item.id, other.id] });
      const run = async (decisions: Decisions = {}) =>
        runRepairInTx(both, { mode: 'apply', now: NOW, approved: await runRepairInTx(both, { mode: 'dry-run', now: NOW, decisions }, tx) }, tx);
      const undo = (runId: string) => runRepairInTx(both, { mode: 'undo', now: NOW, runId }, tx);
      const rowOf = async (key: string) => (await runRepairInTx(both, { mode: 'dry-run', now: NOW }, tx)).plan.rows.find((r) => r.key === key);
      await stock(tx, w, 200, 20_000);
      await stock(tx, { ...w, item: other }, 200, 20_000);
      const { journalId } = await backedSettlement(tx, w, `${Y}-02-10`);
      await queue(tx, w, `${Y}-02-11`);
      await queue(tx, w, `${Y}-02-11`, { itemId: other.id });
      const [item, jv] = [`ITEM-${w.item.id}`, `JV-${journalId}`];
      const skip = await run({ [jv]: 'skip', [item]: 'skip', [`ITEM-${other.id}`]: 'skip' });
      const settle = await run();
      await undo(skip.runId);
      await sellAtAverage(tx, { ...w, item: other }, 50);
      await expect(undo(settle.runId)).rejects.toMatchObject({ code: REVERSAL_NEEDS_TRUE_UP });

      // Without the journal the 100 kg would have been settled at 20.000, not 15.000: 500.000 of its 1.000.000 is not in stock.
      const row = await rowOf(jv);
      expect([row?.cause, row?.choices, row?.detail.reason]).toEqual(['item-settled-since', ['', 'skip'], expect.stringMatching(/When that undo is refused.* 500000\.00 .*e11-inventory-value-correction/)]);
      await queue(tx, w, `${Y}-02-12`, { qty: 10 });
      const held = await rowOf(item);
      expect([held?.cls, held?.choices, held?.detail.settle_refused]).toEqual(['review', ['skip', 'close'], 'a settlement journal of the item is corrected first']);
      await run({ [jv]: 'skip', [item]: 'skip' });
      expect([(await rowOf(jv))?.cause, (await rowOf(item))?.cls]).toEqual(['cancelled-jv-skipped', 'repair']);
    });
  });

  it('a settlement made while the correction of a journal was in force took nothing of it: undone, the correction is offered again', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId } = await backedSettlement(tx, w, `${LAST}-02-10`);
      await closeFixtureYear(tx, w.last.id);
      const correction = (await repair(tx, w)).run;
      await queue(tx, w, `${Y}-02-11`);
      await repair(tx, w);
      expect(await valueOf(tx, w)).toBe(3 * JT);
      await undoOf(tx, w, correction.runId);
      const { approved } = await repair(tx, w);
      expect(causes(approved)[`JV-${journalId}`]).toBe('repair closed-year-correct');
      expect([await valueOf(tx, w), await gap(tx, w)]).toEqual([3 * JT, 0]);
    });
  });

  it('the same for a price revision corrected today and undone after the settlement', async () => {
    await inWorld(async (tx, w) => {
      const { key, plan, decide } = await revisedStock(tx, w, `${LAST}-01-15`);
      await closeFixtureYear(tx, w.last.id);
      const { runId } = await decide('correct-today');
      await repair(tx, w);
      const script = cancelledPiRevisionsScript({ journalIds: [key.slice('JV-'.length)] });
      await runRepairInTx(script, { mode: 'undo', now: NOW, runId }, tx);
      const [row] = (await plan()).plan.rows;
      expect([row.cause, row.choices, row.detail.in_stock, row.detail.settled_by]).toEqual(['active-revision', ['correct-today'], '1000000.00', null]);
      await decide('correct-today');
      expect([await valueOf(tx, w), await gap(tx, w)]).toEqual([JT, 0]);
    });
  });

  it('that journal skipped by the accountant: a warning only, not offered again, and the row is settled at the average as it is', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 200, 20_000);
      const { journalId } = await backedSettlement(tx, w, `${Y}-02-10`);
      await queue(tx, w, `${Y}-02-11`);
      const [key, jv] = [`ITEM-${w.item.id}`, `JV-${journalId}`];
      const { run } = await repair(tx, w, { [jv]: 'skip' });
      expect(await health(w)).toEqual(['warning', 'journal-kept', 'open']);
      expect(causes(await dryRun(tx, w))).toEqual({ [key]: 'repair open-post-baseline', [jv]: 'review cancelled-jv-skipped' });
      await runRepairInTx(scriptOf(w), { mode: 'undo', now: NOW, runId: run.runId }, tx);
      expect(causes(await dryRun(tx, w))).toMatchObject({ [key]: 'review open-post-baseline', [jv]: 'irreversible cancelled-jv-backed' });
      expect(await health(w)).toEqual(['error', 'journal-active', 'open']);
    });
  });

  it('closed below zero stock, then a stock-in settled the shortage: the undo does not reopen the row', async () => {
    await inWorld(async (tx, w) => {
      await stock(tx, w, 10, 10_000);
      await goodsOut(tx, w, 60, `${Y}-02-10`);
      const { queueId } = await queue(tx, w, `${Y}-02-10`, { qty: 50 });
      const close = { [`ITEM-${w.item.id}`]: 'close' };
      const first = await repair(tx, w, close);
      await runRepairInTx(scriptOf(w), { mode: 'undo', now: NOW, runId: first.run.runId }, tx);
      expect(await queueOf(tx, queueId)).toBe('Pending 50');

      const { run } = await repair(tx, w, close);
      await postInbound(tx, {
        itemId: w.item.id, warehouseId: w.warehouseA.id, movementType: 'AdjustmentIn', quantity: 100, value: 2 * JT, date: new Date(`${Y}-06-15`), fiscalYearId: w.fyId,
        createdById: w.userId, referenceType: 'Uji',
      });
      expect(await tx.stockMovement.count({ where: { itemId: w.item.id, referenceType: NEGATIVE_STOCK_SETTLE_REFERENCE } })).toBe(1);
      await expect(runRepairInTx(scriptOf(w), { mode: 'undo', now: NOW, runId: run.runId }, tx)).rejects.toMatchObject({ code: REVERSAL_NEEDS_TRUE_UP });
      expect(await queueOf(tx, queueId)).toBe('Settled 0');
    });
  });

  it('the undo holds the invoice, then the item, before it reads the row, so no invoice cancel slips in between', async () => {
    await inWorld(async (tx, w) => {
      const { queueId } = await queue(tx, w, `${Y}-02-10`);
      const locked: (string | undefined)[] = [];
      const watched = new Proxy(tx, {
        get: (target, name) => (name !== '$queryRaw' ? Reflect.get(target, name) : (sql: TemplateStringsArray, ...values: unknown[]) => {
          if (/FOR (SHARE|NO KEY UPDATE)/.test(sql.join('?'))) locked.push(/FROM (\w+)/.exec(sql.join('?'))?.[1]);
          return target.$queryRaw(sql, ...values);
        }),
      });
      const change = { action: 'close-queue', entityType: 'CogsBackfillQueue', entityId: queueId, before: null, after: null, rowKey: null, undo: { kind: 'restore-columns' as const } };
      await scriptOf(w).undo?.['restore-columns']?.lock?.(watched, [change], [change]);
      expect(locked).toEqual(['sales_invoices', 'inventory_items']);
    });
  });
});
