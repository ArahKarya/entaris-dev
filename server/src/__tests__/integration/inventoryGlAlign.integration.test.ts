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
import { deliveryCostTransitionScript } from '../../scripts/repair/e12-delivery-cost-transition';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { inventoryCloseCheckItems } from '../../services/inventory/inventoryCloseCheck';
import { findInventoryGlAuditRows } from '../../services/inventory/inventoryGlAudit';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { REPAIR_CASH_ACCOUNT, REPAIR_INVENTORY_ACCOUNT } from '../../services/repair/repairJournal';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import {
  activeRevisionOfCancelledInvoice, closeFixtureYear, insertRow, legacyCogsQueue, legacyJournal, legacyLedger, type LegacyBook,
} from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertReportsAgree } from '../helpers/reportFixture';
import { addItem, createSalesFlowWorld, glBalance, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { partlyBilledNote, v425Invoice, v425Note, type V425Accounts } from '../helpers/v425SalesFixture';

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

const salesAccounts = async (tx: Tx, w: World): Promise<V425Accounts> => ({
  receivable: (await mappedAccount(tx, 'AR')).id, revenue: (await mappedAccount(tx, 'SALES')).id, cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id,
});

/** `qty` of the world's item, bought at Rp 10.000, delivered and not billed. */
const oldDelivery = (tx: Tx, w: World, day: string, qty: number) => v425Note(tx, bookOf(w, day), {
  partyId: w.customer.id, day, lines: [{ itemId: w.item.id, warehouseId: w.warehouseA.id, qty, unitCost: 10_000 }],
});
const oldBill = async (tx: Tx, w: World, day: string, deliveryOrderId: string, rate: number) =>
  v425Invoice(tx, bookOf(w, day), { partyId: w.customer.id, day, deliveryOrderId, rate, accounts: await salesAccounts(tx, w) });

/** 10 kg billed and 5 kg (Rp 50.000) of the same item left out of the invoice. */
async function oldNote(tx: Tx, w: World, day = NEW) {
  return partlyBilledNote(tx, bookOf(w, day), {
    partyId: w.customer.id, day, itemId: w.item.id, warehouseId: w.warehouseA.id, billedQty: 10, unbilledQty: 5, unitCost: 10_000, rate: 15_000,
    accounts: await salesAccounts(tx, w),
  });
}

/** Ledger rows of a document that has no journal. */
const typedRows = (tx: Tx, w: World, day: string, amount: number) => legacyLedger(tx, bookOf(w, day), {
  day, referenceType: 'OpeningStock', referenceId: `uji-${w.item.id}`,
  lines: [{ accountId: w.accounts.inventory.id, debit: Math.max(amount, 0), credit: Math.max(-amount, 0) }, { accountId: w.accounts.receiptOffset.id, debit: Math.max(-amount, 0), credit: Math.max(amount, 0) }],
});

/** The INVENTORY role on the account of the fixture, which the purchase audit starts from. */
async function mapInventory(tx: Tx, w: World): Promise<void> {
  await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY' } });
  await tx.systemAccountMapping.create({ data: { role: 'INVENTORY', accountId: w.accounts.inventory.id } });
  systemAccounts.invalidateCache();
}

/** A purchase invoice of one line on the inventory account, a service unless it has an item. */
async function oldPurchaseInvoice(tx: Tx, w: World, day: string, amount: number, itemId: string | null = null): Promise<{ id: string; number: string }> {
  const number = `PI-LAMA-${w.item.id.slice(0, 8)}`;
  const id = await insertRow(tx, 'purchase_invoices', {
    status: 'Submitted', updated_at: 'now', invoice_number: number, date: day, party_id: w.supplier.id, grand_total: 0, outstanding: 0, fiscal_year_id: bookOf(w, day).fyId, created_by: w.userId,
  });
  await insertRow(tx, 'purchase_invoice_items', {
    purchase_invoice_id: id, item_name: 'Baris lama', item_type: itemId ? 'product' : 'service', inventory_item_id: itemId, quantity: 1, unit: 'ls', rate: amount, amount, account_id: w.accounts.inventory.id,
  });
  return { id, number };
}

// ---- runs ----

const align = (w: World) => inventoryGlAlignScript({ accountIds: [w.accounts.inventory.id] });
const transition = (w: World) => deliveryCostTransitionScript({ accountIds: [w.accounts.inventory.id], accrual: false });
const queue = (w: World) => cogsQueueLegacyScript({ itemIds: [w.item.id] });
const split = (note: { deliveryOrderId: string }) => deliveryOrderSplitScript({ deliveryOrderIds: [note.deliveryOrderId] });
const dryRun = (tx: Tx, w: World, decisions: Decisions = {}, now = NOW) => runRepairInTx(align(w), { mode: 'dry-run', now, decisions }, tx);
async function run(tx: Tx, script: RepairScript, decisions: Decisions = {}, batchSize?: number) {
  const approved = await runRepairInTx(script, { mode: 'dry-run', now: NOW, decisions }, tx);
  return { approved, ...(await runRepairInTx(script, { mode: 'apply', now: NOW, approved, batchSize }, tx)) };
}
/** The script with something that happens after its plan was read, just before each batch takes its locks. */
function racing(w: World, before: (tx: Tx) => Promise<unknown>): RepairScript {
  const plain = align(w);
  return { ...plain, step: { ...plain.step, lock: async (tx, items) => { await before(tx); await plain.step.lock(tx, items); } } };
}

const key = (w: World, component: string) => `${w.accounts.inventory.id}-${component}`;
/** component -> 'class choices amount', without the account and the fiscal year in the keys. */
const rowsOf = ({ plan }: Awaited<ReturnType<typeof dryRun>>, w: World) => Object.fromEntries(plan.rows.map((r) => [
  r.key.slice(w.accounts.inventory.id.length + 1).replace(/-(before|after)-.*$/, '-$1'), `${r.cls} ${(r.choices ?? []).join('|')} ${r.amount?.toFixed(0)}`.replace('  ', ' '),
]));
const plannedRows = async (tx: Tx, w: World) => rowsOf(await dryRun(tx, w), w);
const gl = async (tx: Tx, accountId: string) => (await glBalance(tx, accountId)).toNumber();
/** The lines old Invoices left out wait for the transition, not for the alignment. */
const gap = async (tx: Tx, w: World) => {
  const { total } = await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] });
  return total.difference.minus(total.doLeftOut).toNumber();
};
/** Balance sheet value less the value book less what is delivered and not invoiced. */
const balanceSheetGap = async (tx: Tx, w: World) => {
  const { total } = await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] });
  return (await gl(tx, w.accounts.inventory.id)) - total.bookValue.toNumber() - total.doUninvoiced.toNumber() - total.doLeftOut.toNumber();
};
const alignments = async (tx: Tx) => (await tx.journalEntry.findMany({ where: { sourceKey: { startsWith: 'REPAIR:e11-inventory-gl-align:' }, status: 'Submitted' }, include: { items: true }, orderBy: { sourceKey: 'asc' } }))
  .map((j) => Object.fromEntries(j.items.map((i) => [i.accountId, i.debit.minus(i.credit).toNumber()])));

const APPLY = 'repair apply|skip|counter:';
const NAMED = 'review skip|counter:';
const ASK = 'review skip|apply|counter:';

d('e11-inventory-gl-align', () => {
  it('(b)(c)(g)(i) a surplus from before the baseline goes to retained earnings (E3-R15), goods delivered and not invoiced are left out', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    // All stock is delivered and not invoiced: Rp 4.000.000 the ledger rightly holds.
    await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 300, avg: 10_000, day: `${Y}-08-01` });
    const { id: noteId } = await oldDelivery(tx, w, NEW, 400);
    await run(tx, transition(w), { [`DO-${noteId}`]: 'skip' });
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

  it('a gap that arose after the baseline without a known cause is only written against an account the accountant names', () => inWorld(async (tx, w) => {
    const { entryNumber } = await ledgerOnly(tx, w, NEW, 300_000);
    const { approved, outcomes } = await run(tx, align(w));
    expect([rowsOf(approved, w), outcomes]).toEqual([{ 'unexplained-after': `${NAMED} 300000` }, []]);
    expect(approved.plan.rows[0].detail.document).toBe(`journal-without-movement ${entryNumber} 300000.00`);
    expect(await gap(tx, w)).toBe(300_000);
    await run(tx, align(w), { [key(w, 'unexplained-after')]: 'counter:3.2' });
    expect([await alignments(tx), await gap(tx, w), await plannedRows(tx, w)]).toEqual([[{ [w.accounts.inventory.id]: -300_000, [w.retained]: 300_000 }], 0, {}]);
  }), 180_000);

  it('(i) gaps on both sides of the baseline that go opposite ways wait for the accountant, who cannot write a part that takes the account further off', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    await ledgerOnly(tx, w, NEW, -400_000);
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': `${ASK} 1000000`, 'unexplained-after': `${NAMED} -400000` });
    expect((await run(tx, align(w))).outcomes).toEqual([]);
    await ledgerOnly(tx, w, NEW, -200_000);
    // 400.000 now, -600.000 with the old part alone.
    await expect(dryRun(tx, w, { [key(w, 'unexplained-before')]: 'apply' })).rejects.toThrow('400000.00 -> -600000.00');
    await run(tx, align(w), { [key(w, 'unexplained-before')]: 'apply', [key(w, 'unexplained-after')]: 'counter:3.2' });
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
  }), 180_000);

  it('(d) a part approved against an opposite one is not written once it would take the account further off', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    await ledgerOnly(tx, w, NEW, -400_000);
    // 600.000 off at the dry run, 100.000 when the batch starts: the old part alone would make it -900.000.
    const { outcomes } = await run(tx, racing(w, (t) => ledgerOnly(t, w, NEW, -500_000)), { [key(w, 'unexplained-before')]: 'apply' });
    expect([outcomes.map((o) => o.status), await alignments(tx)]).toEqual([['changed-since-plan'], []]);
  }), 180_000);

  it('(i) opposite parts, each larger than the gap: both together close it, one alone is refused, and no batch separates them', () => inWorld(async (tx, w) => {
    await oldSettlement(tx, w, NEW, 50_000);
    await run(tx, queue(w));
    await ledgerOnly(tx, w, OLD, 60_000);
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': `${ASK} 60000`, 'cogs-journal-after': `${ASK} -50000` });
    const [old, accepted] = [key(w, 'unexplained-before'), key(w, `cogs-journal-after-${w.fyId}`)];
    await expect(dryRun(tx, w, { [old]: 'apply' })).rejects.toThrow('further from its value book');
    await expect(dryRun(tx, w, { [old]: 'skip', [accepted]: 'apply' })).rejects.toThrow('further from its value book');

    let batches = 0;
    const { approved, outcomes } = await run(tx, racing(w, async () => { batches += 1; }), { [old]: 'apply', [accepted]: 'apply' }, 1);
    expect([batches, outcomes.map((o) => o.status)]).toEqual([1, ['applied', 'applied']]);
    expect(approved.effective.map((e) => e.impact?.map((i) => i.after.toNumber()))).toEqual([[60_000], [0]]);
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
  }), 180_000);

  it.each([
    ['its year is closed', (tx: Tx, w: World) => closeFixtureYear(tx, w.oldBook.fyId)],
    ['the COGS role moves', async (tx: Tx) => {
      const { id } = await tx.account.create({ data: { name: 'HPP uji', accountNumber: `UJI-HPP-${Date.now()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
      await tx.systemAccountMapping.updateMany({ where: { role: 'COGS' }, data: { accountId: id } });
      systemAccounts.invalidateCache();
    }],
  ])('(d) when one of two opposite parts changes after the approval (%s), the other is not written alone', (_what, change) => inWorld(async (tx, w) => {
    await oldSettlement(tx, w, OLD, 50_000);
    await run(tx, queue(w));
    await ledgerOnly(tx, w, NEW, 60_000);
    const approved = await dryRun(tx, w, { [key(w, 'unexplained-after')]: 'counter:3.2', [key(w, `cogs-journal-before-${w.oldBook.fyId}`)]: 'apply' });
    expect(approved.effective).toHaveLength(2);
    await change(tx, w);
    const { matches, outcomes } = await runRepairInTx(align(w), { mode: 'apply', now: NOW, approved }, tx);
    expect([matches.map((m) => m.status), outcomes, await alignments(tx)]).toEqual([['changed-since-plan', 'changed-since-plan'], [], []]);
  }), 180_000);

  it('a batch does not ask 11.I1 again about an account the run has written', () => inWorld(async (tx, w) => {
    // 75.000 over: 150.000 of an unknown journal less an old settlement journal, which 11.I1 leaves because the gap goes the other way.
    await oldSettlement(tx, w, OLD, 75_000);
    await ledgerOnly(tx, w, NEW, 150_000);
    await closeFixtureYear(tx, w.oldBook.fyId);
    await run(tx, queue(w));
    // Sorts after the fixture's account, so its batch is the second one.
    const other = await tx.account.create({ data: { id: `zz-${w.item.id}`, name: 'Persediaan lain', accountNumber: `UJI-SED-${w.item.id.slice(0, 8)}`, accountType: 'ASSET', rootType: 'ASSET' } });
    await addItem(tx, 'GKG', other.id);
    await legacyJournal(tx, w.oldBook, { day: OLD, lines: [{ accountId: other.id, debit: 30_000 }, { accountId: w.accounts.receiptOffset.id, credit: 30_000 }] });
    const both = inventoryGlAlignScript({ accountIds: [w.accounts.inventory.id, other.id] });
    const { outcomes } = await run(tx, both, { [key(w, 'unexplained-after')]: 'counter:3.2' }, 1);
    expect(outcomes.map((o) => [o.key, o.status])).toEqual([[key(w, 'unexplained-after'), 'applied'], [`${other.id}-unexplained-before`, 'applied']]);
    expect([await gap(tx, w), await gl(tx, other.id)]).toEqual([-75_000, 0]);
    // The next run waits for 11.I1: the journal now explains the whole gap.
    expect((await dryRun(tx, w)).blockers).toEqual([expect.stringContaining('run e11-cogs-queue-legacy first')]);
  }), 180_000);

  it('a run in the next year while this year is open dates both journals on its last day (rule 23), so the ledger equals the value book at that day', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, 60_000);
    await oldSettlement(tx, w, NEW, 30_000);
    await run(tx, queue(w));
    await createFiscalYear(tx, { year: Y + 1 });
    const later = new Date(`${Y + 1}-01-20T03:00:00Z`);
    const [before, settled] = [key(w, 'unexplained-before'), key(w, `cogs-journal-after-${w.fyId}`)];
    const approved = await runRepairInTx(align(w), { mode: 'dry-run', now: later, decisions: { [before]: 'apply', [settled]: 'apply' } }, tx);
    const { name } = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } });
    expect(Object.fromEntries(approved.plan.rows.map((r) => [r.key, `${r.fiscalYear} ${r.detail.posting_day}`]))).toEqual({ [before]: `${name} ${Y}-12-31`, [settled]: `${name} ${Y}-12-31` });
    await runRepairInTx(align(w), { mode: 'apply', now: later, approved }, tx);

    const journals = await tx.journalEntry.findMany({ where: { sourceKey: { startsWith: 'REPAIR:e11-inventory-gl-align:' } }, include: { items: true } });
    expect(journals.map((j) => j.date.toISOString().slice(0, 10))).toEqual([`${Y}-12-31`, `${Y}-12-31`]);
    expect(await alignments(tx)).toEqual(expect.arrayContaining([{ [w.accounts.inventory.id]: -60_000, [w.retained]: 60_000 }, { [w.accounts.inventory.id]: 30_000, [w.accounts.cogs.id]: -30_000 }]));
    const { total } = await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id], asOf: new Date(`${Y + 1}-01-01T00:00:00Z`) });
    expect(total.difference.minus(total.doLeftOut).toNumber()).toBe(0);
  }), 180_000);

  it('(i) the later of two opposite parts alone is refused when it takes the account further off', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, 60_000);
    await oldSettlement(tx, w, NEW, 30_000);
    await run(tx, queue(w));
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': `${ASK} 60000`, 'cogs-journal-after': `${ASK} -30000` });
    const settled = key(w, `cogs-journal-after-${w.fyId}`);
    await expect(dryRun(tx, w, { [settled]: 'apply' })).rejects.toThrow('30000.00 -> 60000.00');
    expect((await dryRun(tx, w, { [settled]: 'apply', [key(w, 'unexplained-before')]: 'apply' })).effective).toHaveLength(2);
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

  it('ledger rows without a journal that go against the rest of the account are decided together with it', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    await typedRows(tx, w, OLD, -250_000);
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': `${ASK} 1000000`, 'document-rows': `${NAMED} -250000` });
    await expect(dryRun(tx, w, { [key(w, 'document-rows')]: 'counter:3.2' })).rejects.toThrow('750000.00 -> 1000000.00');
    await run(tx, align(w), { [key(w, 'document-rows')]: 'counter:3.2', [key(w, 'unexplained-before')]: 'apply' });
    expect([await balanceSheetGap(tx, w), await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, 0, {}]);
  }), 180_000);

  it('counter: on ledger rows without a journal leaves Inventory vs GL and the year close as they were; the undo too', () => inWorld(async (tx, w) => {
    await typedRows(tx, w, OLD, 250_000);
    const checks = async () => {
      const { block } = await inventoryCloseCheckItems(tx, { id: w.fyId, lt: new Date(`${Y + 1}-01-01T00:00:00+07:00`), endDay: `${Y}-12-31` } as Parameters<typeof inventoryCloseCheckItems>[1]);
      return [(await checkInventoryVsGl()).status, block.filter((i) => i.key.endsWith(w.accounts.inventory.id)), await gap(tx, w)];
    };
    const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.inventory.id } });
    const audited = async () => (await findInventoryGlAuditRows(tx)).filter((r) => r.kind === 'non-journal-row' && r.accountNumber === accountNumber).map((r) => r.amount.toNumber());
    expect([await checks(), await audited()]).toEqual([['warning', [], 0], [250_000]]);
    const { runId } = await run(tx, align(w), { [key(w, 'document-rows')]: 'counter:3.2' });
    expect([await checks(), await balanceSheetGap(tx, w), await plannedRows(tx, w)]).toEqual([['ok', [], 0], 0, {}]);
    expect((await audited()).sort()).toEqual([-250_000, 250_000]);
    await runRepairInTx(align(w), { mode: 'undo', now: NOW, runId }, tx);
    expect([await checks(), await plannedRows(tx, w)]).toEqual([['warning', [], 0], { 'document-rows': 'review skip|counter: 250000' }]);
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

  it('an accepted settlement journal of after the baseline never takes an unknown difference by default; without a gap nothing is posted', () => inWorld(async (tx, w) => {
    await oldSettlement(tx, w, NEW, 500_000);
    await ledgerOnly(tx, w, NEW, 500_000);
    await run(tx, queue(w));
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
    await ledgerOnly(tx, w, NEW, -200_000);
    const { approved: { plan }, outcomes } = await run(tx, align(w));
    // The books agree on at least 300.000 of it; whether the rest is this journal is for the accountant.
    expect(plan.rows.map((r) => [r.cause, r.cls, r.choices?.[0], r.amount?.toNumber(), r.detail.also_in_value_book])).toEqual([['cogs-journal-after', 'review', 'skip', -200_000, '-300000.00']]);
    expect([outcomes, await gap(tx, w)]).toEqual([[], -200_000]);
    const cogs = await gl(tx, w.accounts.cogs.id);
    await run(tx, align(w), { [plan.rows[0].key]: 'apply' });
    expect([await gl(tx, w.accounts.cogs.id) - cogs, await gap(tx, w)]).toEqual([-200_000, 0]);
  }), 180_000);

  it('an accepted settlement journal from before the baseline goes to COGS as far as the gap goes', () => inWorld(async (tx, w) => {
    await oldSettlement(tx, w, OLD, 500_000);
    await ledgerOnly(tx, w, OLD, 300_000);
    await run(tx, queue(w));
    const { plan } = await dryRun(tx, w);
    expect(plan.rows.map((r) => [r.cause, r.cls, r.amount?.toNumber(), r.detail.also_in_value_book])).toEqual([['cogs-journal-before', 'repair', -200_000, '-300000.00']]);
  }), 180_000);

  it('the cost of an accepted Surat Jalan is posted by the transition; a difference beside it is left for the alignment', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    await ledgerOnly(tx, w, NEW, -20_000);
    await run(tx, split(note), { [`DO-${note.deliveryOrderId}`]: 'accept' });
    const cogs = await gl(tx, w.accounts.cogs.id);
    await run(tx, transition(w));
    expect([await gl(tx, w.accounts.cogs.id) - cogs, await plannedRows(tx, w)]).toEqual([50_000, { 'unexplained-after': `${NAMED} -20000` }]);
  }), 180_000);

  it('a Surat Jalan linked to an Invoice that names none of its lines: skipped, its cost stays with the split script; accepted, the transition posts it', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    await tx.salesInvoiceItem.updateMany({ where: { salesInvoiceId: note.invoiceId }, data: { deliveryOrderItemId: null, inventoryItemId: null, itemName: 'Lain-lain' } });
    // The Invoice posted 100.000 of the 150.000 that left the stock.
    const skipped = await run(tx, split(note), { [`DO-${note.deliveryOrderId}`]: 'skip' });
    expect([skipped.approved.plan.rows[0].cause, await gap(tx, w), (await plannedRows(tx, w))['partly-billed-note-after']]).toEqual(['no-line-billed', 50_000, 'handled-elsewhere 150000']);
    await legacyJournal(tx, w.book, { day: NEW, lines: [{ accountId: w.accounts.inventory.id, debit: 100_000 }, { accountId: w.accounts.cogs.id, credit: 100_000 }] });
    await run(tx, split(note), { [`DO-${note.deliveryOrderId}`]: 'accept' });
    await run(tx, transition(w));
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
  }), 180_000);

  it('an alignment from before the transition that posted an accepted Surat Jalan is named, and the transition waits until it is undone', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w, OLD);
    await run(tx, split(note), { [`DO-${note.deliveryOrderId}`]: 'accept' });
    const { id, entryNumber } = await legacyJournal(tx, w.book, { day: NEW, lines: [{ accountId: w.accounts.cogs.id, debit: 50_000 }, { accountId: w.accounts.inventory.id, credit: 50_000 }] });
    await tx.journalEntry.update({ where: { id }, data: { sourceKey: `REPAIR:e11-inventory-gl-align:inv-align:${key(w, `accepted-note-before-${w.oldBook.fyId}`)}` } });
    const { blockers } = await runRepairInTx(transition(w), { mode: 'dry-run', now: NOW }, tx);
    expect(blockers).toEqual([expect.stringMatching(new RegExp(`undo that run first: ${entryNumber}$`))]);
    const again = await dryRun(tx, w);
    expect(rowsOf(again, w)).toEqual({ 'accepted-note-before': `${NAMED} -50000` });
    const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cogs.id } });
    expect(again.plan.rows[0].detail.document).toBe(`${entryNumber} against ${accountNumber}`);
  }), 180_000);

  it('an apply is refused while a Surat Jalan has no decision, also after the run that accepted it was undone', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    const waiting = 'partly billed Surat Jalan without a decision, run e11-delivery-order-split first';
    const undecided = await dryRun(tx, w);
    expect([undecided.blockers, rowsOf(undecided, w)]).toEqual([[expect.stringContaining(waiting)], {}]);
    await expect(run(tx, align(w))).rejects.toThrow(waiting);
    const accepted = await run(tx, split(note), { [`DO-${note.deliveryOrderId}`]: 'accept' });
    expect((await dryRun(tx, w)).blockers).toEqual([expect.stringContaining('run e12-delivery-cost-transition first')]);
    await ledgerOnly(tx, w, OLD, 200_000);
    const approved = await dryRun(tx, w);
    await runRepairInTx(split(note), { mode: 'undo', now: NOW, runId: accepted.runId }, tx);
    await expect(runRepairInTx(align(w), { mode: 'apply', now: NOW, approved }, tx)).rejects.toThrow(waiting);
    // Skipped is decided, but its cost stays out of every component.
    await run(tx, split(note), { [`DO-${note.deliveryOrderId}`]: 'skip' });
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': `${APPLY} 200000` });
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
    await expect(run(tx, racing(w, (t) => oldNote(t, w)))).rejects.toThrow('cannot be aligned yet');
    expect(await alignments(tx)).toEqual([]);
  }), 180_000);

  it.each([[OLD, false], [NEW, false], [`${Y}-07-20`, true]])('a price revision of %s voided by 11.S4 moves value book and ledger alike: 0 rows (in the baseline of 1 July: %s)', (day, inBaseline) => inWorld(async (tx, w) => {
    const { journalId } = await revision(tx, w, day);
    if (inBaseline) {
      await tx.$executeRaw`UPDATE stock_movements SET date = ${new Date(BASELINE)}, created_at = created_at + interval '1 millisecond' WHERE item_id = ${w.item.id} AND reference_type = 'ValuationBaseline'`;
    }
    await deliverAndBill(tx, w, 50);
    expect(await gap(tx, w)).toBe(0);
    await run(tx, cancelledPiRevisionsScript({ journalIds: [journalId] }), { [`JV-${journalId}`]: 'void-split' });
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
    // With a gap beside it, the split at the baseline shows that gap alone.
    await ledgerOnly(tx, w, OLD, 70_000);
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': `${APPLY} 70000` });
  }), 180_000);

  it.each([[OLD, 'before'], [NEW, 'after']])('a price revision of %s skipped in 11.S4, which no average holds, is not swept: voided later, it leaves no gap', (day, side) => inWorld(async (tx, w) => {
    const { journalId } = await activeRevisionOfCancelledInvoice(tx, bookOf(w, day), {
      partyId: w.supplier.id, day, total: JT, delta: 500_000, inventoryAccountId: w.accounts.inventory.id, payableAccountId: (await mappedAccount(tx, 'AP')).id,
    });
    await ledgerOnly(tx, w, OLD, 70_000);
    const revisions = cancelledPiRevisionsScript({ journalIds: [journalId] });
    await run(tx, revisions, { [`JV-${journalId}`]: 'skip' });
    const { approved } = await run(tx, align(w));
    expect(rowsOf(approved, w)).toEqual({ 'unexplained-before': `${APPLY} 70000`, [`skipped-revision-${side}`]: 'handled-elsewhere 500000' });
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([500_000, { [`skipped-revision-${side}`]: 'handled-elsewhere 500000' }]);
    await run(tx, revisions, { [`JV-${journalId}`]: 'void-only' });
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
  }), 180_000);

  it('a skipped price revision that the average holds explains no gap', () => inWorld(async (tx, w) => {
    const { journalId } = await revision(tx, w, OLD);
    await run(tx, cancelledPiRevisionsScript({ journalIds: [journalId] }), { [`JV-${journalId}`]: 'skip' });
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
    await ledgerOnly(tx, w, OLD, -70_000);
    expect(await plannedRows(tx, w)).toMatchObject({ 'unexplained-before': `${APPLY} -70000` });
  }), 180_000);

  it.each([[80_000], [100_000], [60_000]])('a service line posted to stock in an open year needs an account from the accountant; revised to %d since, the ledger still holds 80.000', (stored) => inWorld(async (tx, w) => {
    await mapInventory(tx, w);
    const { number } = await oldPurchaseInvoice(tx, w, NEW, stored);
    await ledgerOnly(tx, w, NEW, 80_000, { entryNumber: `JV-${number}` });
    expect(await plannedRows(tx, w)).toEqual({ 'service-line-after': `${NAMED} 80000` });
  }), 180_000);

  it('a service line of an invoice without a journal is in the document-typed rows only', () => inWorld(async (tx, w) => {
    await mapInventory(tx, w);
    const { id } = await oldPurchaseInvoice(tx, w, OLD, 80_000);
    await legacyLedger(tx, w.oldBook, { day: OLD, referenceType: 'PurchaseInvoice', referenceId: id, lines: [{ accountId: w.accounts.inventory.id, debit: 80_000 }, { accountId: w.accounts.receiptOffset.id, credit: 80_000 }] });
    await ledgerOnly(tx, w, OLD, JT);
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': 'review 1000000', 'document-rows': `${NAMED} 80000` });
  }), 180_000);

  it('landed cost of a purchase invoice is in the value of the goods as well, so it is no part of the gap', () => inWorld(async (tx, w) => {
    await mapInventory(tx, w);
    await ledgerOnly(tx, w, OLD, JT);
    const { goodsReceiptId } = await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 10_000, day: `${Y}-08-01` });
    const line = await tx.goodsReceiptItem.findFirstOrThrow({ where: { goodsReceiptId } });
    const { id } = await submitPurchaseInvoiceInTx(tx, {
      date: NEW, partyId: w.supplier.id,
      items: [
        { itemName: w.item.name, inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, quantity: 100, unit: 'kg', rate: 10_000, discount: 0, taxPct: 0, pphPct: 0, goodsReceiptItemId: line.id },
        { itemName: 'Ongkos angkut', itemType: 'service', quantity: 1, rate: 500_000, isLandedCost: true },
      ],
    }, w.userId);
    expect(await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: id, isLandedCost: true } })).toMatchObject({ accountId: w.accounts.inventory.id });
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([JT, { 'unexplained-before': `${APPLY} 1000000` }]);
  }), 180_000);

  // The value ledger was deployed on 1 August: it took the revision into the baseline of 1 July, or gave it a row of its own.
  it.each([[JT, false], [300_000, false], [JT, true]])('a surplus of %d beside a price revision between the baseline and its row (a value row of its own: %s) is one row', (surplus, ownRow) => inWorld(async (tx, w) => {
    const day = `${Y}-07-20`;
    await ledgerOnly(tx, w, OLD, surplus);
    const { id, number } = await oldPurchaseInvoice(tx, w, day, JT, w.item.id);
    const revision = await ledgerOnly(tx, w, day, 400_000, { narration: `Revisi harga ${number} (uji): harga lama` });
    await tx.journalEntry.update({ where: { id: revision.id }, data: { createdAt: new Date(`${day}T03:00:00Z`) } });
    const valueRow = (n: number, delta: number, values: Parameters<typeof insertRow>[2]) => insertRow(tx, 'stock_movements', {
      movement_number: `SM-UJI-${n}-${w.item.id.slice(0, 8)}`, item_id: w.item.id, movement_type: 'Revaluation', quantity: 0, total_value: delta, value_delta: delta, fiscal_year_id: w.fyId,
      created_by_id: w.userId, created_at: `${Y}-08-01`, updated_at: 'now', ...values,
    });
    await valueRow(1, ownRow ? 0 : 400_000, { date: BASELINE, reference_type: 'ValuationBaseline' });
    if (ownRow) await valueRow(2, 400_000, { date: day, reference_type: 'PurchaseInvoice', reference_id: id });
    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { stockValue: 1_400_000, averageCost: 14_000 } });
    const approved = await dryRun(tx, w);
    expect(rowsOf(approved, w)).toEqual({ 'unexplained-before': `${APPLY} ${surplus}` });
    expect(approved.plan.rows[0].detail).toMatchObject({ revisions_in_baseline: ownRow ? '0.00' : '400000.00', gap_after_baseline: '0.00' });
    await run(tx, align(w));
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);
  }), 180_000);

  it.each([[true, NAMED], [false, APPLY]])('an account that only shares the group of stock, cash in the group: %s', (withCash, expected) => inWorld(async (tx, w) => {
    const account = (label: string, over: { isGroup?: boolean; parentId?: string }) => tx.account.create({
      data: { name: label, accountNumber: `UJI-${label}-${w.item.id.slice(0, 8)}`, accountType: 'ASSET', rootType: 'ASSET', ...over },
    });
    const { id: parentId } = await account('Aset', { isGroup: true });
    const vat = await account('PPN', { parentId });
    await tx.account.updateMany({ where: { id: { in: [w.accounts.inventory.id, ...(withCash ? [(await systemAccounts.getCashAccountIds(tx))[0]] : [])] } }, data: { parentId } });
    await legacyJournal(tx, w.oldBook, { day: OLD, lines: [{ accountId: vat.id, debit: 25 * JT }, { accountId: w.accounts.receiptOffset.id, credit: 25 * JT }] });
    const { plan } = await runRepairInTx(inventoryGlAlignScript({ accountIds: [vat.id] }), { mode: 'dry-run', now: NOW }, tx);
    expect(plan.rows.map((r) => [r.cause, `${r.cls} ${r.choices?.join('|')}`, r.amount?.toNumber()])).toEqual([['unexplained-before', expected, 25 * JT]]);
  }), 180_000);

  it.each([[false, 'PRODUCTION_CONVERSION'], [true, 'RETAINED_EARNINGS']] as const)('a run costed at its batch before the value ledger (E6-R3), year closed: %s: against %s', (closed, role) => inWorld(async (tx, w) => {
    await batchCostedRun(tx, w);
    if (closed) await closeFixtureYear(tx, w.oldBook.fyId);
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([-50_000, { 'batch-cost-run-before': `${APPLY} -50000` }]);
    await run(tx, align(w));
    expect([await alignments(tx), await gap(tx, w)]).toEqual([[{ [w.accounts.inventory.id]: 50_000, [(await mappedAccount(tx, role)).id]: -50_000 }], 0]);
  }), 180_000);

  // The baseline is dated 1 July, the value ledger was deployed on 1 August: what happened between them is in the baseline.
  it.each([['batch-cost-run', -50_000, batchCostedRun], ['run-cancelled', -500_000, cancelledRun]] as const)(
    'a %s dated after the baseline but posted before its row was written is in the gap of before it, and against its own year', (cause, amount, oldRun) => inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-07-20`, `${Y}-08-01`);
      expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([amount, { [`${cause}-before`]: `${APPLY} ${amount}` }]);
      await run(tx, align(w));
      expect([await alignments(tx), await gap(tx, w), await plannedRows(tx, w)])
        .toEqual([[{ [w.accounts.inventory.id]: -amount, [(await mappedAccount(tx, 'PRODUCTION_CONVERSION')).id]: amount }], 0, {}]);
    }), 180_000);

  it('(d) an account that changed after the dry run is skipped, also when it changes just before its lock', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    const approved = await dryRun(tx, w);
    expect((await runRepairInTx(racing(w, (t) => ledgerOnly(t, w, OLD, 5_000)), { mode: 'apply', now: NOW, approved }, tx)).outcomes).toEqual([{ key: key(w, 'unexplained-before'), status: 'changed-since-plan' }]);
    const again = await dryRun(tx, w);
    await ledgerOnly(tx, w, OLD, 5_000);
    const { matches, outcomes } = await runRepairInTx(align(w), { mode: 'apply', now: NOW, approved: again }, tx);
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
    // The first half-year is over and still open: the journal is on its last day (rule 23).
    const [journal] = await tx.journalEntry.findMany({ where: { sourceKey: { startsWith: 'REPAIR:e11-inventory-gl-align:' } } });
    expect([journal.date.toISOString().slice(0, 10), journal.fiscalYearId]).toEqual([`${Y}-06-30`, w.oldBook.fyId]);
    await closeFixtureYear(tx, w.oldBook.fyId);
    await expect(runRepairInTx(align(w), { mode: 'undo', now: NOW, runId }, tx)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    expect(await alignments(tx)).toHaveLength(1);
  }), 180_000);

  it('(h) a decision changed after the second dry run is refused', () => inWorld(async (tx, w) => {
    await ledgerOnly(tx, w, OLD, JT);
    const approved = await dryRun(tx, w, { [key(w, 'unexplained-before')]: 'apply' });
    await expect(runRepairInTx(align(w), { mode: 'apply', now: NOW, approved, decisions: { [key(w, 'unexplained-before')]: 'counter:3.2' } }, tx)).rejects.toThrow('the decisions differ');
    expect(await alignments(tx)).toEqual([]);
  }), 180_000);

  it('the whole stage with its own scripts: settle, void, split, transition, align, then bill the new note: the books agree and COGS is posted once', () => inWorld(async (tx, w) => {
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
    const cogs = await gl(tx, w.accounts.cogs.id);
    await run(tx, transition(w));
    expect(await plannedRows(tx, w)).toEqual({ 'unexplained-before': `${APPLY} -600000` });
    await run(tx, align(w));
    expect([await gap(tx, w), await plannedRows(tx, w)]).toEqual([0, {}]);

    await submitSalesInvoiceInTx(tx, {
      date: `${Y}-09-15`, partyId: w.customer.id,
      items: [{ itemName: w.item.name, itemType: 'product', inventoryItemId: w.item.id, deliveryOrderItemId: note.unbilledLineId, quantity: 5, unit: 'kg', rate: 15_000 }],
    }, w.userId);
    expect([await gl(tx, w.accounts.cogs.id) - cogs, await gap(tx, w), await balanceSheetGap(tx, w), await plannedRows(tx, w)]).toEqual([50_000, 0, 0, {}]);
  }), 180_000);
});

type OldRun = Awaited<ReturnType<typeof oldRunOn>>;
/** A run of `day` on a new item with 100 or 1.000 kg from before the baseline, and movements as the old code left them. */
async function oldRunOn(tx: Tx, w: World, day: string, isCancelled: boolean) {
  const item = await addItem(tx, 'GKP', w.accounts.inventory.id);
  const { fyId } = bookOf(w, day);
  const { id, runNumber } = await tx.productionRun.create({ data: { runNumber: `PR-LAMA-${item.id.slice(0, 8)}`, date: new Date(day), isCancelled, fiscalYearId: fyId, createdById: w.userId } });
  const movement = (n: number, on: string, values: Parameters<typeof insertRow>[2]) => insertRow(tx, 'stock_movements', {
    movement_number: `SM-LAMA-${n}-${item.id.slice(0, 8)}`, date: on, created_at: `${on}T0${n}:00:00Z`, item_id: item.id, warehouse_id: w.warehouseA.id, fiscal_year_id: bookOf(w, on).fyId,
    created_by_id: w.userId, updated_at: 'now', ...values,
  });
  return { item, movement, ofRun: { reference_type: 'ProductionRun', reference_id: id, reference_number: runNumber } };
}

/** The baseline row, dated BASELINE and written at `writtenAt`, and the stock that is left. */
async function valuedBy(tx: Tx, w: World, { item, movement }: OldRun, writtenAt: string, delta: number, stock: { qty: number; avg: number }): Promise<void> {
  await movement(9, BASELINE, { movement_type: 'Revaluation', quantity: 0, warehouse_id: null, value_delta: delta, total_value: delta, reference_type: 'ValuationBaseline', created_at: writtenAt });
  await tx.inventoryItem.update({ where: { id: item.id }, data: { currentStock: stock.qty, stockValue: stock.qty * stock.avg, averageCost: stock.avg } });
  await tx.inventoryStock.create({ data: { itemId: item.id, warehouseId: w.warehouseA.id, currentStock: stock.qty } });
}

/** 100 kg at Rp 6.000, 50 kg used by a run at Rp 7.000; the baseline took the Rp 50.000 between them into the value. */
async function batchCostedRun(tx: Tx, w: World, day = OLD, writtenAt = BASELINE): Promise<void> {
  const old = await oldRunOn(tx, w, day, false);
  const batch = await old.movement(1, OLD, { movement_type: 'In', quantity: 100, unit_cost: 6_000, total_value: 600_000, value_delta: 600_000 });
  await old.movement(2, day, { movement_type: 'Out', quantity: 50, unit_cost: 7_000, total_value: 350_000, value_delta: -350_000, source_movement_id: batch, ...old.ofRun });
  await valuedBy(tx, w, old, writtenAt, 50_000, { qty: 50, avg: 6_000 });
  await ledgerOnly(tx, w, OLD, 600_000);
  await ledgerOnly(tx, w, day, -350_000);
}

/** 1.000 kg at Rp 10.000; 500 kg sold at Rp 11.000 while a run had 1.000 kg at Rp 12.000 in stock, taken back since (E6-R10). */
async function cancelledRun(tx: Tx, w: World, day: string, writtenAt: string): Promise<void> {
  const old = await oldRunOn(tx, w, day, true);
  await old.movement(1, OLD, { movement_type: 'In', quantity: 1_000, unit_cost: 10_000, total_value: 10 * JT, value_delta: 10 * JT });
  await old.movement(2, day, { movement_type: 'In', quantity: 1_000, unit_cost: 12_000, total_value: 12 * JT, value_delta: 12 * JT, is_cancelled: true, updated_at: `${day}T08:00:00Z`, ...old.ofRun });
  await old.movement(3, day, { movement_type: 'Out', quantity: 500, unit_cost: 11_000, total_value: 5.5 * JT, value_delta: -5.5 * JT });
  await valuedBy(tx, w, old, writtenAt, 500_000, { qty: 500, avg: 10_000 });
  await ledgerOnly(tx, w, OLD, 10 * JT);
  await ledgerOnly(tx, w, day, -5.5 * JT);
}

/** Rp 500.000 more on the receipt, on an invoice cancelled since; the average holds it. */
async function revision(tx: Tx, w: World, day: string) {
  return activeRevisionOfCancelledInvoice(tx, bookOf(w, day), {
    partyId: w.supplier.id, day, total: JT, delta: 500_000, inventoryAccountId: w.accounts.inventory.id, payableAccountId: (await mappedAccount(tx, 'AP')).id,
    items: [{ itemId: w.item.id, receiptMovementId: w.receiptMovementId, delta: 500_000 }],
  });
}

async function deliverAndBill(tx: Tx, w: World, qty: number): Promise<void> {
  const note = await oldDelivery(tx, w, `${Y}-08-15`, qty);
  await oldBill(tx, w, `${Y}-08-15`, note.id, 20_000);
}
