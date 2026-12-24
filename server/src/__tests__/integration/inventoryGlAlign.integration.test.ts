/**
 * The inventory ledger aligned with the value book (plan step 11, PR-11.I2), fixture year 2511: its first half
 * is a fiscal year of its own that the tests close, and the valuation baseline is on 1 July. The old rows are
 * written with raw SQL inside a rollback transaction; the script is limited to the inventory account of the
 * fixture, while 11.I1, 11.S3 and 11.S4 are the real scripts. Letters are those of plan §1 rule 9. (g) runs
 * after every test; the script refuses register accounts, so assertRegistersMatchGl has nothing to compare.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { checkInventoryVsGl } from '../../routes/health/inventoryChecks';
import { cancelledPiRevisionsScript } from '../../scripts/repair/e11-cancelled-pi-revisions';
import { cogsQueueLegacyScript } from '../../scripts/repair/e11-cogs-queue-legacy';
import { deliveryOrderSplitScript } from '../../scripts/repair/e11-delivery-order-split';
import { inventoryGlAlignScript } from '../../scripts/repair/e11-inventory-gl-align';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { REPAIR_CASH_ACCOUNT, REPAIR_INVENTORY_ACCOUNT } from '../../services/repair/repairJournal';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import {
  activeRevisionOfCancelledInvoice, closeFixtureYear, insertRow, legacyCogsQueue, legacyJournal, legacyLedger, partlyBilledNote, type LegacyBook,
} from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { assertReportsAgree } from '../helpers/reportFixture';
import { addItem, billLinesOf, createSalesFlowWorld, deliver, glBalance, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2511;
const NOW = new Date(`${Y}-09-15T03:00:00Z`);
const BASELINE = `${Y}-07-01`;
const OLD = `${Y}-03-10`;
const NEW = `${Y}-08-10`;
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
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
  /** July to December, the year of NOW, and January to June. */
  book: LegacyBook;
  oldBook: LegacyBook;
  retained: string;
  /** Receipt of 100 kg at Rp 10.000 with its journal, on the item before the baseline. */
  receiptMovementId: string;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createSalesFlowWorld(tx, Y);
      const { userId, fyId } = base;
      await tx.fiscalYear.update({ where: { id: fyId }, data: { startDate: new Date(`${Y}-07-01`) } });
      const old = await tx.fiscalYear.create({ data: { name: `${Y} semester 1`, startDate: new Date(`${Y}-01-01`), endDate: new Date(`${Y}-06-30`) } });
      const { movementId } = await receiveStock(tx, base, { warehouseId: base.warehouseA.id, qty: 100, avg: 10_000, day: `${Y}-01-05` });
      await insertRow(tx, 'stock_movements', {
        movement_number: `SM-VB-${base.item.id.slice(0, 8)}`, date: BASELINE, item_id: base.item.id, movement_type: 'Revaluation', quantity: 0, reference_type: 'ValuationBaseline',
        fiscal_year_id: fyId, created_by_id: userId, updated_at: 'now',
      });
      const w = { ...base, book: { fyId, userId }, oldBook: { fyId: old.id, userId }, retained: (await mappedAccount(tx, 'RETAINED_EARNINGS')).id, receiptMovementId: movementId };
      await fn(tx, w);
      await assertLedgerInvariant(tx, [w.item.id]);
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-07-01` });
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

const bookOf = (w: World, day: string) => (day < `${Y}-07` ? w.oldBook : w.book);

/** A journal that moves the inventory ledger by `amount` and no stock. */
const ledgerOnly = (tx: Tx, w: World, day: string, amount: number, over: Partial<Parameters<typeof legacyJournal>[2]> = {}) => legacyJournal(tx, bookOf(w, day), {
  day, lines: [{ accountId: w.accounts.inventory.id, debit: Math.max(amount, 0), credit: Math.max(-amount, 0) }, { accountId: w.accounts.receiptOffset.id, debit: Math.max(-amount, 0), credit: Math.max(amount, 0) }], ...over,
});

/** An old settlement journal of a cancelled invoice without a value row: DR COGS / CR inventory. */
async function oldSettlement(tx: Tx, w: World, day: string, amount: number): Promise<string> {
  const { id } = await legacyJournal(tx, bookOf(w, day), { day, lines: [{ accountId: w.accounts.cogs.id, debit: amount }, { accountId: w.accounts.inventory.id, credit: amount }] });
  await legacyCogsQueue(tx, bookOf(w, day), {
    partyId: w.customer.id, day, itemId: w.item.id, revenueAccountId: (await mappedAccount(tx, 'SALES')).id, qty: 100, costAtSale: 10_000, invoiceStatus: 'Cancelled',
    settled: { journalId: id, costAtSettle: 10_000 + amount / 100 },
  });
  return id;
}

/** 10 kg billed and 5 kg (Rp 50.000) of the same item left out of the invoice. */
async function oldNote(tx: Tx, w: World, day = NEW) {
  return partlyBilledNote(tx, bookOf(w, day), {
    partyId: w.customer.id, day, itemId: w.item.id, warehouseId: w.warehouseA.id, billedQty: 10, unbilledQty: 5, unitCost: 10_000, rate: 15_000,
    accounts: { receivable: (await mappedAccount(tx, 'AR')).id, revenue: (await mappedAccount(tx, 'SALES')).id, cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id },
  });
}

/** Ledger rows of a document that has no journal. */
const typedRows = (tx: Tx, w: World, day: string, amount: number) => legacyLedger(tx, bookOf(w, day), {
  day, referenceType: 'OpeningStock', referenceId: `uji-${w.item.id}`, lines: [{ accountId: w.accounts.inventory.id, debit: amount }, { accountId: w.accounts.receiptOffset.id, credit: amount }],
});

// ---- runs ----

const align = (w: World) => inventoryGlAlignScript({ accountIds: [w.accounts.inventory.id] });
const queue = (w: World) => cogsQueueLegacyScript({ itemIds: [w.item.id] });
const split = (note: { deliveryOrderId: string }) => deliveryOrderSplitScript({ deliveryOrderIds: [note.deliveryOrderId] });
const dryRun = (tx: Tx, w: World, decisions: Decisions = {}, now = NOW) => runRepairInTx(align(w), { mode: 'dry-run', now, decisions }, tx);
async function run(tx: Tx, script: RepairScript, decisions: Decisions = {}) {
  const approved = await runRepairInTx(script, { mode: 'dry-run', now: NOW, decisions }, tx);
  return { approved, ...(await runRepairInTx(script, { mode: 'apply', now: NOW, approved }, tx)) };
}

const key = (w: World, component: string) => `${w.accounts.inventory.id}-${component}`;
/** component -> 'class choices amount', without the account and the fiscal year in the keys. */
const rowsOf = ({ plan }: Awaited<ReturnType<typeof dryRun>>, w: World) => Object.fromEntries(plan.rows.map((r) => [
  r.key.slice(w.accounts.inventory.id.length + 1).replace(/-(before|after)-.*$/, '-$1'), `${r.cls} ${(r.choices ?? []).join('|')} ${r.amount?.toFixed(0)}`.replace('  ', ' '),
]));
const plannedRows = async (tx: Tx, w: World) => rowsOf(await dryRun(tx, w), w);
const gl = async (tx: Tx, accountId: string) => (await glBalance(tx, accountId)).toNumber();
const gap = async (tx: Tx, w: World) => (await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] })).total.difference.toNumber();
/** Balance sheet value less the value book less what is delivered and not invoiced. */
const balanceSheetGap = async (tx: Tx, w: World) => {
  const { total } = await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] });
  return (await gl(tx, w.accounts.inventory.id)) - total.bookValue.toNumber() - total.doUninvoiced.toNumber();
};
const alignments = async (tx: Tx) => (await tx.journalEntry.findMany({ where: { sourceKey: { startsWith: 'REPAIR:e11-inventory-gl-align:' }, status: 'Submitted' }, include: { items: true }, orderBy: { sourceKey: 'asc' } }))
  .map((j) => Object.fromEntries(j.items.map((i) => [i.accountId, i.debit.minus(i.credit).toNumber()])));

const APPLY = 'repair apply|skip|counter:';

d('e11-inventory-gl-align', () => {
  it('(b)(c)(g)(i) a surplus from before the baseline goes to retained earnings (E3-R15), goods delivered and not invoiced are left out', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    // All stock is delivered and not invoiced: Rp 4.000.000 the ledger rightly holds.
    await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 300, avg: 10_000, day: `${Y}-08-01` });
    await deliver(tx, w, NEW, [{ qty: 400 }]);
    await closeFixtureYear(tx, w.oldBook.fyId);
    expect([await gap(tx, w), (await checkInventoryVsGl()).status]).toEqual([JT, 'error']);
    const stock = await tx.stockMovement.count();
    const retained = await gl(tx, w.retained);

    const { approved } = await assertImpactNotWorse(tx, { partyIds: [w.customer.id, w.supplier.id] }, () => run(tx, align(w)));

    expect(rowsOf(approved, w)).toEqual({ 'unexplained-before': `${APPLY} 1000000` });
    expect(approved.plan.rows[0].detail).toMatchObject({ value_book: '0.00', delivered_not_invoiced: '4000000.00', gap_before_baseline: '1000000.00', gap_after_baseline: '0.00', baseline: BASELINE });
    expect(approved.effective[0].impact?.map((i) => [i.before.toFixed(0), i.after.toFixed(0)])).toEqual([['1000000', '0']]);
    expect(await alignments(tx)).toEqual([{ [w.accounts.inventory.id]: -JT, [w.retained]: JT }]);
    expect([await gap(tx, w), await balanceSheetGap(tx, w), (await checkInventoryVsGl()).status]).toEqual([0, 0, 'warning']);
    expect([await gl(tx, w.retained) - retained, await tx.stockMovement.count()]).toEqual([JT, stock]);
    expect(await plannedRows(tx, w)).toEqual({});
    await assertRepairIdempotent(align(w), { now: NOW, decisions: {} }, tx);
  }), 180_000);

  it('counter:<account number> takes another counter account, never cash or stock', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    const variance = await tx.account.upsert({ where: { accountNumber: '6.38' }, update: {}, create: { accountNumber: '6.38', name: 'Selisih Persediaan', accountType: 'EXPENSE', rootType: 'EXPENSE' } });
    const cash = await tx.account.findUniqueOrThrow({ where: { id: (await systemAccounts.getCashAccountIds(tx))[0] } });
    const decide = (account: string) => dryRun(tx, w, { [key(w, 'unexplained-before')]: `counter:${account}` });
    await expect(decide(cash.accountNumber)).rejects.toThrow(REPAIR_CASH_ACCOUNT);
    await expect(decide((await mappedAccount(tx, 'INVENTORY')).accountNumber)).rejects.toMatchObject({ code: REPAIR_INVENTORY_ACCOUNT });
    await expect(decide('tidak-ada')).rejects.toThrow('names no account of the chart');
    await run(tx, align(w), { [key(w, 'unexplained-before')]: 'counter:6.38' });
    expect(await alignments(tx)).toEqual([{ [w.accounts.inventory.id]: -JT, [variance.id]: JT }]);
    expect(await gap(tx, w)).toBe(0);
  }), 180_000);

  it('(a) neither dry run writes a row', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    await oldNote(tx, w);
    const first = await assertDryRunWritesNothing(align(w), { now: NOW }, tx);
    expect(first.manifest.approvalHash).toBeNull();
    expect((await assertDryRunWritesNothing(align(w), { now: NOW, decisions: { [key(w, 'unexplained-before')]: 'counter:3.2' } }, tx)).effective).toHaveLength(1);
  }), 180_000);

  it('a gap that arose after the baseline without a known cause is reported, not written', () => inWorld(async (tx, w) => {
    const { entryNumber } = await ledgerOnly(tx, w, NEW, 300_000);
    const { approved, outcomes } = await run(tx, align(w));
    expect([rowsOf(approved, w), outcomes]).toEqual([{ 'unexplained-after': 'review 300000' }, []]);
    expect(approved.plan.rows[0].detail.document).toBe(`journal-without-movement ${entryNumber} 300000.00`);
    expect(await gap(tx, w)).toBe(300_000);
  }), 180_000);

  it('(i) gaps on both sides of the baseline that go opposite ways wait for the accountant, or for the later one when the account would end further off', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    await ledgerOnly(tx, w, NEW, -400_000);
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': 'review skip|apply|counter: 1000000', 'unexplained-after': 'review -400000' });
    expect((await run(tx, align(w))).outcomes).toEqual([]);
    await ledgerOnly(tx, w, NEW, -200_000);
    // 400.000 now, -600.000 with the old part alone.
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': 'review 1000000', 'unexplained-after': 'review -600000' });
  }), 180_000);

  it('ledger rows without a journal: the whole account waits, and counter: takes them off the balance sheet first', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    await typedRows(tx, w, OLD, 250_000);
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': 'review 1000000', 'document-rows': 'review skip|counter: 250000' });
    await run(tx, align(w), { [key(w, 'document-rows')]: 'counter:3.2' });
    expect([await balanceSheetGap(tx, w), await plannedRows(tx, w)]).toEqual([JT, { 'unexplained-before': `${APPLY} 1000000` }]);
    await run(tx, align(w));
    expect([await balanceSheetGap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
  }), 180_000);

  it.each([[JT, {}], [600_000, { 'unexplained-before': `${APPLY} -400000` }]])(
    'a gap of -1.000.000 of which 11.I1 corrected %d today: only the rest is left', (corrected, left) => inWorld(async (tx, w) => {
      await ledgerOnly(tx, w, OLD, corrected - JT);
      await oldSettlement(tx, w, OLD, corrected);
      await closeFixtureYear(tx, w.oldBook.fyId);
      expect(await gap(tx, w)).toBe(-JT);
      await run(tx, queue(w));
      expect(await gap(tx, w)).toBe(corrected - JT);
      expect(await plannedRows(tx, w)).toEqual(left);
      await run(tx, align(w));
      expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
    }), 180_000);

  it('an accepted settlement journal goes to COGS as far as the gap goes; without a gap nothing is posted', () => inWorld(async (tx, w) => {
    await oldSettlement(tx, w, NEW, 500_000);
    await ledgerOnly(tx, w, NEW, 500_000);
    await run(tx, queue(w));
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
    await ledgerOnly(tx, w, NEW, -200_000);
    const { plan } = await dryRun(tx, w);
    // The books agree on 300.000 of it.
    expect(plan.rows.map((r) => [r.cause, r.amount?.toNumber(), r.detail.also_in_value_book])).toEqual([['cogs-journal-after', -200_000, '-300000.00']]);
    const cogs = await gl(tx, w.accounts.cogs.id);
    await run(tx, align(w));
    expect([await gl(tx, w.accounts.cogs.id) - cogs, await gap(tx, w)]).toEqual([-200_000, 0]);
  }), 180_000);

  it('the cost of an accepted Surat Jalan goes to COGS in an open year and to retained earnings in a closed one', () => inWorld(async (tx, w) => {
    const [open, closed] = [await oldNote(tx, w), await oldNote(tx, w, OLD)];
    await closeFixtureYear(tx, w.oldBook.fyId);
    await run(tx, split(open), { [`DO-${open.deliveryOrderId}`]: 'accept' });
    await run(tx, split(closed));
    expect(await plannedRows(tx, w)).toEqual({ 'accepted-note-before': `${APPLY} 50000`, 'accepted-note-after': `${APPLY} 50000` });
    const named = await dryRun(tx, w, { [key(w, `accepted-note-before-${w.oldBook.fyId}`)]: `counter:${(await mappedAccount(tx, 'COGS')).accountNumber}` });
    expect(named.effective.flatMap((e) => e.lines).filter((l) => l.rootType === 'EXPENSE')).toHaveLength(2);
    await assertClosedYearUntouched(tx, [w.oldBook.fyId], () => run(tx, align(w)));
    const posted = await alignments(tx);
    expect(posted).toHaveLength(2);
    expect(posted).toEqual(expect.arrayContaining([{ [w.accounts.inventory.id]: -50_000, [w.accounts.cogs.id]: 50_000 }, { [w.accounts.inventory.id]: -50_000, [w.retained]: 50_000 }]));
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);

    // Another note accepted later comes under the same component and gets a journal of its own.
    const later = await oldNote(tx, w, `${Y}-08-20`);
    await run(tx, split(later), { [`DO-${later.deliveryOrderId}`]: 'accept' });
    expect(await plannedRows(tx, w)).toEqual({ 'accepted-note-after': `${APPLY} 50000` });
    await run(tx, align(w));
    expect([(await alignments(tx)).length, await gap(tx, w)]).toEqual([3, 0]);
  }), 180_000);

  it('an apply is refused while a Surat Jalan has no decision, also after the run that accepted it was undone', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    const waiting = 'partly billed Surat Jalan without a decision, run e11-delivery-order-split first';
    const undecided = await dryRun(tx, w);
    expect([undecided.blockers.length, undecided.blockers[0]]).toEqual([1, expect.stringContaining(waiting)]);
    expect(rowsOf(undecided, w)).toEqual({ 'partly-billed-note-after': 'handled-elsewhere 50000' });
    await expect(run(tx, align(w))).rejects.toThrow(waiting);
    const accepted = await run(tx, split(note), { [`DO-${note.deliveryOrderId}`]: 'accept' });
    const approved = await dryRun(tx, w);
    expect([approved.blockers, rowsOf(approved, w)]).toEqual([[], { 'accepted-note-after': `${APPLY} 50000` }]);
    await runRepairInTx(split(note), { mode: 'undo', now: NOW, runId: accepted.runId }, tx);
    await expect(runRepairInTx(align(w), { mode: 'apply', now: NOW, approved }, tx)).rejects.toThrow(waiting);
    // Skipped is decided, but its cost stays out of every other component.
    await ledgerOnly(tx, w, OLD, 200_000);
    await run(tx, split(note), { [`DO-${note.deliveryOrderId}`]: 'skip' });
    expect(await plannedRows(tx, w)).toEqual({ 'partly-billed-note-after': 'handled-elsewhere 50000', 'unexplained-before': `${APPLY} 200000` });
  }), 180_000);

  it('an apply is refused while the COGS queue is open, a price revision has no decision, or stock is in no warehouse', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    const approved = await dryRun(tx, w);
    const apply = () => runRepairInTx(align(w), { mode: 'apply', now: NOW, approved }, tx);
    const refusedAfter = async (change: () => Promise<unknown>, reason: string) => {
      await tx.$executeRawUnsafe('SAVEPOINT penjaga');
      await change();
      await expect(apply()).rejects.toThrow(reason);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT penjaga');
    };
    const sales = (await mappedAccount(tx, 'SALES')).id;
    await refusedAfter(() => legacyCogsQueue(tx, w.book, { partyId: w.customer.id, day: NEW, itemId: w.item.id, revenueAccountId: sales, qty: 1, costAtSale: 1 }), 'run e11-cogs-queue-legacy first');
    await refusedAfter(() => revision(tx, w, NEW), 'run e11-cancelled-pi-revisions first');
    await refusedAfter(() => tx.inventoryStock.updateMany({ where: { itemId: w.item.id }, data: { currentStock: 99 } }), 'stock no warehouse holds, run e3-stock-drift first');
    expect((await apply()).outcomes).toHaveLength(1);
  }), 180_000);

  it('the blockers are asked again under the locks', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    const plain = align(w);
    const racing = { ...plain, step: { ...plain.step, lock: async (t: Tx, items: Parameters<typeof plain.step.lock>[1]) => { await oldNote(t, w); await plain.step.lock(t, items); } } };
    const approved = await runRepairInTx(racing, { mode: 'dry-run', now: NOW, decisions: {} }, tx);
    await expect(runRepairInTx(racing, { mode: 'apply', now: NOW, approved }, tx)).rejects.toThrow('cannot be aligned yet');
    expect(await alignments(tx)).toEqual([]);
  }), 180_000);

  it.each([[OLD], [NEW]])('a price revision of %s voided by 11.S4 moves value book and ledger alike: 0 rows', (day) => inWorld(async (tx, w) => {
    const { journalId } = await revision(tx, w, day);
    await deliverAndBill(tx, w, 50);
    expect(await gap(tx, w)).toBe(0);
    await run(tx, cancelledPiRevisionsScript({ journalIds: [journalId] }), { [`JV-${journalId}`]: 'void-split' });
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
    // With a gap beside it, the split at the baseline shows that gap alone.
    await ledgerOnly(tx, w, OLD, 70_000);
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': `${APPLY} 70000` });
  }), 180_000);

  it('a service line posted to stock in an open year needs an account from the accountant', () => inWorld(async (tx, w) => {
    const invoiceId = await insertRow(tx, 'purchase_invoices', {
      status: 'Submitted', updated_at: 'now', invoice_number: `PI-LAMA-${w.item.id.slice(0, 8)}`, date: NEW, party_id: w.supplier.id, grand_total: 0, outstanding: 0, fiscal_year_id: w.fyId, created_by: w.userId,
    });
    await insertRow(tx, 'purchase_invoice_items', { purchase_invoice_id: invoiceId, item_name: 'Servis mesin', item_type: 'service', quantity: 1, unit: 'ls', rate: 80_000, amount: 80_000, account_id: w.accounts.inventory.id });
    await tx.account.update({ where: { id: w.accounts.inventory.id }, data: { parentId: (await tx.account.findUniqueOrThrow({ where: { id: (await mappedAccount(tx, 'INVENTORY')).id } })).parentId } });
    await ledgerOnly(tx, w, NEW, 80_000);
    expect(await plannedRows(tx, w)).toEqual({ 'service-line-after': 'review skip|counter: 80000' });
  }), 180_000);

  it.each([[false, 'PRODUCTION_CONVERSION'], [true, 'RETAINED_EARNINGS']] as const)('a run costed at its batch before the value ledger (E6-R3), year closed: %s: against %s', (closed, role) => inWorld(async (tx, w) => {
    await batchCostedRun(tx, w);
    if (closed) await closeFixtureYear(tx, w.oldBook.fyId);
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([-50_000, { 'batch-cost-run-before': `${APPLY} -50000` }]);
    await run(tx, align(w));
    expect([await alignments(tx), await gap(tx, w)]).toEqual([[{ [w.accounts.inventory.id]: 50_000, [(await mappedAccount(tx, role)).id]: -50_000 }], 0]);
  }), 180_000);

  it('(d) an account that changed after the dry run is skipped, also when it changes just before its lock', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    const approved = await dryRun(tx, w);
    const plain = align(w);
    const racing = { ...plain, step: { ...plain.step, lock: async (t: Tx, items: Parameters<typeof plain.step.lock>[1]) => { await ledgerOnly(t, w, OLD, 5_000); await plain.step.lock(t, items); } } };
    expect((await runRepairInTx(racing, { mode: 'apply', now: NOW, approved }, tx)).outcomes).toEqual([{ key: key(w, 'unexplained-before'), status: 'changed-since-plan' }]);
    const again = await dryRun(tx, w);
    await ledgerOnly(tx, w, OLD, 5_000);
    const { matches, outcomes } = await runRepairInTx(plain, { mode: 'apply', now: NOW, approved: again }, tx);
    expect([matches.map((m) => m.status), outcomes, await alignments(tx)]).toEqual([['changed-since-plan'], [], []]);
  }), 180_000);

  it('(e) nothing of a closed year is touched, and nothing is written while today is closed', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    // An open-year journal with one ledger row stamped with the closed year belongs to the snapshot.
    await legacyJournal(tx, w.book, { day: NEW, ledgerFyIds: [w.oldBook.fyId], lines: [{ accountId: w.accounts.inventory.id, debit: 100 }, { accountId: w.accounts.receiptOffset.id, credit: 100 }] });
    await closeFixtureYear(tx, w.oldBook.fyId);
    await tx.$executeRaw`UPDATE period_lock SET lock_date = ${new Date(`${Y}-09-30`)} WHERE id = 1`;
    expect((await plannedRows(tx, w))['unexplained-before']).toBe('period-locked 1000000');
    await tx.$executeRaw`UPDATE period_lock SET lock_date = NULL WHERE id = 1`;
    const { outcomes } = await assertClosedYearUntouched(tx, [w.oldBook.fyId], () => run(tx, align(w)));
    expect([outcomes.length, await gap(tx, w)]).toEqual([1, 100]);
  }), 180_000);

  it('(f) the undo restores the ledger, and 11.I1 beneath it can only be undone after it', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, -400_000);
    await oldSettlement(tx, w, OLD, 600_000);
    await closeFixtureYear(tx, w.oldBook.fyId);
    const earlier = await run(tx, queue(w));
    await assertUndoRestores(align(w), { now: NOW, decisions: {} }, tx, async () => [await gap(tx, w), await gl(tx, w.retained), await alignments(tx), await plannedRows(tx, w)]);
    const { runId } = await run(tx, align(w));
    const undoQueue = () => runRepairInTx(queue(w), { mode: 'undo', now: NOW, runId: earlier.runId }, tx);
    await expect(undoQueue()).rejects.toThrow('undo the later run of e11-inventory-gl-align first');
    await runRepairInTx(align(w), { mode: 'undo', now: NOW, runId }, tx);
    await undoQueue();
    expect(await gap(tx, w)).toBe(-JT);
  }), 180_000);

  it('(f) the undo is refused once its period is closed', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    const { runId } = await run(tx, align(w));
    await closeFixtureYear(tx, w.fyId);
    await expect(runRepairInTx(align(w), { mode: 'undo', now: NOW, runId }, tx)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    expect(await alignments(tx)).toHaveLength(1);
  }), 180_000);

  it('(h) a decision changed after the second dry run is refused', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    const approved = await dryRun(tx, w, { [key(w, 'unexplained-before')]: 'apply' });
    await expect(runRepairInTx(align(w), { mode: 'apply', now: NOW, approved, decisions: { [key(w, 'unexplained-before')]: 'counter:3.2' } }, tx)).rejects.toThrow('the decisions differ');
    expect(await alignments(tx)).toEqual([]);
  }), 180_000);

  it('the whole stage with its own scripts: settle, void, split, align, then bill the new note: the books agree and COGS is posted once', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, -600_000);
    await oldSettlement(tx, w, OLD, 400_000);
    const { journalId } = await revision(tx, w, OLD);
    const note = await oldNote(tx, w);
    await closeFixtureYear(tx, w.oldBook.fyId);
    // The revision is of the closed year: corrected today with its value row.
    await run(tx, queue(w));
    await run(tx, cancelledPiRevisionsScript({ journalIds: [journalId] }));
    // The old gap hides whether the ledger still holds the cost of the note, so 11.S3 asks.
    await run(tx, split(note), { [`DO-${note.deliveryOrderId}`]: 'split' });
    const newNote = await tx.deliveryOrder.findFirstOrThrow({ where: { items: { some: { id: note.unbilledLineId } } }, include: { items: true } });
    expect(newNote.id).not.toBe(note.deliveryOrderId);
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': `${APPLY} -600000` });
    await run(tx, align(w));
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);

    const cogs = await gl(tx, w.accounts.cogs.id);
    await submitSalesInvoiceInTx(tx, { date: `${Y}-09-16`, partyId: w.customer.id, items: billLinesOf(newNote, 15_000) }, w.userId);
    expect([await gl(tx, w.accounts.cogs.id) - cogs, await gap(tx, w), await balanceSheetGap(tx, w), await plannedRows(tx, w)]).toEqual([50_000, 0, 0, {}]);
  }), 180_000);
});

/** 100 kg at Rp 6.000, 50 kg used by a run at Rp 7.000; the baseline took the Rp 50.000 between them into the value. */
async function batchCostedRun(tx: Tx, w: World): Promise<void> {
  const item = await addItem(tx, 'GKP', w.accounts.inventory.id);
  const run = await tx.productionRun.create({ data: { runNumber: `PR-LAMA-${item.id.slice(0, 8)}`, date: new Date(OLD), fiscalYearId: w.oldBook.fyId, createdById: w.userId } });
  const movement = (n: number, values: Parameters<typeof insertRow>[2]) => insertRow(tx, 'stock_movements', {
    movement_number: `SM-LAMA-${n}-${item.id.slice(0, 8)}`, date: OLD, created_at: `${OLD}T0${n}:00:00Z`, item_id: item.id, warehouse_id: w.warehouseA.id, fiscal_year_id: w.oldBook.fyId,
    created_by_id: w.userId, updated_at: 'now', ...values,
  });
  const batch = await movement(1, { movement_type: 'In', quantity: 100, unit_cost: 6_000, total_value: 600_000, value_delta: 600_000 });
  await movement(2, {
    movement_type: 'Out', quantity: 50, unit_cost: 7_000, total_value: 350_000, value_delta: -350_000, source_movement_id: batch, reference_type: 'ProductionRun', reference_id: run.id, reference_number: run.runNumber,
  });
  await movement(3, { movement_type: 'Revaluation', quantity: 0, warehouse_id: null, value_delta: 50_000, total_value: 50_000, reference_type: 'ValuationBaseline', date: BASELINE, created_at: BASELINE, fiscal_year_id: w.fyId });
  await tx.inventoryItem.update({ where: { id: item.id }, data: { currentStock: 50, stockValue: 300_000, averageCost: 6_000 } });
  await tx.inventoryStock.create({ data: { itemId: item.id, warehouseId: w.warehouseA.id, currentStock: 50 } });
  await ledgerOnly(tx, w, OLD, 250_000);
}

/** Rp 500.000 more on the receipt, on an invoice cancelled since; the average holds it. */
async function revision(tx: Tx, w: World, day: string) {
  return activeRevisionOfCancelledInvoice(tx, bookOf(w, day), {
    partyId: w.supplier.id, day, total: JT, delta: 500_000, inventoryAccountId: w.accounts.inventory.id, payableAccountId: (await mappedAccount(tx, 'AP')).id,
    items: [{ itemId: w.item.id, receiptMovementId: w.receiptMovementId, delta: 500_000 }],
  });
}

async function deliverAndBill(tx: Tx, w: World, qty: number): Promise<void> {
  const note = await deliver(tx, w, `${Y}-08-15`, [{ qty }]);
  const { items } = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id }, include: { items: true } });
  await submitSalesInvoiceInTx(tx, { date: `${Y}-08-15`, partyId: w.customer.id, items: billLinesOf({ items }, 20_000) }, w.userId);
}
