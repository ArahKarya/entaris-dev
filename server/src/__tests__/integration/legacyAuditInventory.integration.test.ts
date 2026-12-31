/**
 * Integration test: the read-only audit of old inventory data (scripts/repair/e11-legacy-inventory-audit.ts,
 * core in services/audit/legacyInventoryAudit.ts) and the corrected registers audit of step 10 (plan step 11,
 * PR-11.0b). Fixture year 2521, in rolled-back transactions.
 *
 * - Every section finds its fixture state; the gap of an account splits at the valuation baseline into what
 *   was there before it and what arose after it; the components carry their origin year.
 * - The audit runs after SET TRANSACTION READ ONLY, so a write by a section fails the test.
 * - An asset with an opening position, a guarantee without a journal and an opening balance per employee, all
 *   in the ledger, are not reported by the registers audit; a difference it reports equals the finder's, and a
 *   wrong schedule after an opening still shows.
 *
 * Old states today's services refuse (a billed note with a line left out, counts that revalued without a
 * movement, runs costed at the batch) are written as rows. Assertions are limited to the fixture rows.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import fixedAssetsRouter from '../../routes/fixedAssets';
import { findFixedAssetRegisterDiffs } from '../../services/assets/fixedAssetRegisterCheck';
import { runLegacyInventoryAudit } from '../../services/audit/legacyInventoryAudit';
import type { LegacyInventoryAuditSectionId, LegacyInventoryRow } from '../../services/audit/legacyInventoryAuditTypes';
import { runRegistersAudit } from '../../services/audit/registersAudit';
import { findEmployeeAdvanceDiffs } from '../../services/employeeAdvanceCheck';
import { registerAdvanceOpeningInTx } from '../../services/employeeAdvanceOpening';
import { registerExistingGuaranteeInTx } from '../../services/guarantees/guaranteeOpening';
import { findGuaranteeRegisterDiffs } from '../../services/guarantees/guaranteeRegisterCheck';
import { postOutbound, postRevaluation } from '../../services/inventory/inventoryLedger';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { invalidatePermissionCache } from '../../services/permissionService';
import { findBatchCostRuns } from '../../services/production/productionAudit';
import { systemAccounts } from '../../services/systemAccounts';
import { createTemporaryNoteInTx, linkTemporaryNotesToDoInTx } from '../../services/temporaryDeliveryNote';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createCapUser } from '../helpers/rbacFixture';
import { createRegisterWorld } from '../helpers/registerFixture';
import { postReportJournal, setCutoverDay } from '../helpers/reportFixture';
import { addItem, createSalesFlowWorld, legacyDirectSaleWithNote, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { v425Invoice, v425Note } from '../helpers/v425SalesFixture';

const Y = 2521;
const JT = 1_000_000;
const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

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
afterEach(() => { vi.useRealTimers(); });

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  const reset = () => { invalidatePermissionCache(); systemAccounts.invalidateCache(); };
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      reset();
      await fn(tx);
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    reset();
  }
}

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const at = (day: string) => new Date(`${Y}-${day}T03:00:00.000Z`);

type Line = [accountId: string, debit: number, credit: number, description?: string];

/** A submitted, balanced journal with its ledger rows. */
async function journal(tx: Tx, w: SalesFlowWorld, day: string, lines: Line[], over: Partial<Prisma.JournalEntryUncheckedCreateInput> = {}) {
  const items = lines.map(([accountId, debit, credit, description]) => ({ accountId, debit, credit, description }));
  const je = await tx.journalEntry.create({ data: {
    entryNumber: `IT-LI-${tag()}`, date: at(day), narration: 'IT-LI', status: 'Submitted', fiscalYearId: w.fyId, createdBy: w.userId, items: { create: items }, ...over,
  } });
  await tx.accountingLedgerEntry.createMany({
    data: items.map((l) => ({ ...l, date: at(day), referenceType: 'JournalEntry', referenceId: je.id, fiscalYearId: w.fyId })),
  });
  return je;
}

interface InventoryWorld extends SalesFlowWorld {
  /** Item accounts next to the world's own, under one group; the INVENTORY role is on the world's. */
  others: { production: string; purchase: string; loose: string };
  offset: string;
}

async function inventoryWorld(tx: Tx): Promise<InventoryWorld> {
  const w = await createSalesFlowWorld(tx, Y);
  const t = tag();
  const account = (label: string, over: Partial<Prisma.AccountUncheckedCreateInput> = {}) =>
    tx.account.create({ data: { name: `IT-LI ${label}`, accountNumber: `IT-LI-${label}-${t}`, accountType: 'ASSET', rootType: 'ASSET', ...over } });
  const group = await account('GRUP', { isGroup: true });
  await tx.account.update({ where: { id: w.accounts.inventory.id }, data: { parentId: group.id } });
  await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY' } });
  await tx.systemAccountMapping.create({ data: { role: 'INVENTORY', accountId: w.accounts.inventory.id } });
  systemAccounts.invalidateCache();
  const child = async (label: string) => (await account(label, { parentId: group.id })).id;
  return { ...w, others: { production: await child('PROD'), purchase: await child('BELI'), loose: await child('LAIN') }, offset: w.accounts.receiptOffset.id };
}

/** A movement as old code left it: no stock or average is changed. */
const movement = (tx: Tx, w: SalesFlowWorld, input: Partial<Prisma.StockMovementUncheckedCreateInput> & { itemId: string; day: string; createdAt: Date }) => {
  const { day, ...rest } = input;
  return tx.stockMovement.create({ data: {
    movementNumber: `IT-LI-${tag()}`, date: at(day), warehouseId: w.warehouseA.id, movementType: 'In', quantity: 0, fiscalYearId: w.fyId, createdById: w.userId, ...rest,
  } });
};

/** A billed note of 100 kg with a second line of 50 kg bekatul (100.000) no invoice line picked up. */
async function partiallyBilledNote(tx: Tx, w: InventoryWorld) {
  await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 1_000, avg: 10_000, day: `${Y}-01-05` });
  const bran = await addItem(tx, 'BEKATUL', w.accounts.inventory.id);
  const stt = await seedStock(tx, { itemId: bran.id, warehouseId: w.warehouseA.id, qty: 100, avg: 2_000, date: `${Y}-01-05`, fiscalYearId: w.fyId, userId: w.userId });
  const je = await journal(tx, w, '01-05', [[w.accounts.inventory.id, 200_000, 0], [w.offset, 0, 200_000]]);
  await tx.stockMovement.update({ where: { id: stt.movementId }, data: { journalEntryId: je.id } });
  const book = { fyId: w.fyId, userId: w.userId };
  const old = await v425Note(tx, book, { partyId: w.customer.id, day: `${Y}-02-10`, lines: [
    { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 100, unitCost: 10_000 }, { itemId: bran.id, warehouseId: w.warehouseA.id, qty: 50, unitCost: 2_000 },
  ] });
  const [billed, line] = old.lines;
  const accounts = {
    receivable: (await systemAccounts.getAccount('AR')).id, revenue: (await systemAccounts.getAccount('SALES')).id,
    cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id,
  };
  const invoice = await v425Invoice(tx, book, { partyId: w.customer.id, day: `${Y}-02-11`, deliveryOrderId: old.id, rate: 15_000, accounts, lineIds: [billed.id] });
  const note = { id: old.id, doNumber: old.number };
  return { bran, note, invoice, line };
}

/**
 * On the production account: an input that left at its batch cost before the baseline, two that left at the
 * book average of the value ledger, and a run cancelled after half its output was sold.
 */
async function oldProductionRuns(tx: Tx, w: InventoryWorld) {
  const [paddy, rice] = [await addItem(tx, 'GKP', w.others.production), await addItem(tx, 'HASIL', w.others.production)];
  const runOf = (isCancelled: boolean) => tx.productionRun.create({ data: { runNumber: `PR-LI-${tag()}`, date: at('03-02'), isCancelled, fiscalYearId: w.fyId, createdById: w.userId } });
  const [batchRun, cancelledRun] = [await runOf(false), await runOf(true)];
  const of = (run: { id: string; runNumber: string }) => ({ referenceType: 'ProductionRun', referenceId: run.id, referenceNumber: run.runNumber });
  const batch = await movement(tx, w, { itemId: paddy.id, day: '03-01', createdAt: at('03-01'), quantity: 100, unitCost: 6_000, totalValue: 600_000, valueDelta: 600_000 });
  await movement(tx, w, { itemId: paddy.id, day: '03-02', createdAt: at('03-02'), movementType: 'Out', quantity: 50, unitCost: 7_000, totalValue: 350_000, valueDelta: -350_000,
    sourceMovementId: batch.id, ...of(batchRun) });
  // The baseline takes the 50.000 in. A price revision raises the average to 6.500, and the next run picks the same batch at it.
  await movement(tx, w, { itemId: paddy.id, day: '06-01', createdAt: at('06-01'), warehouseId: null, movementType: 'Revaluation', totalValue: 50_000, valueDelta: 50_000,
    referenceType: 'ValuationBaseline' });
  await movement(tx, w, { itemId: paddy.id, day: '07-01', createdAt: at('07-01'), warehouseId: null, movementType: 'Revaluation', totalValue: 25_000, valueDelta: 25_000,
    referenceType: 'PurchaseRevision', referenceId: `IT-LI-${tag()}` });
  const revisedRun = await runOf(false);
  await movement(tx, w, { itemId: paddy.id, day: '07-02', createdAt: at('07-02'), movementType: 'Out', quantity: 10, unitCost: 6_500, totalValue: 65_000, valueDelta: -65_000,
    sourceMovementId: batch.id, ...of(revisedRun) });
  await tx.inventoryItem.update({ where: { id: paddy.id }, data: { currentStock: 40, stockValue: 260_000, averageCost: 6_500 } });
  // The same on an item first stocked on the value ledger: no baseline, posted by the ledger itself.
  const fresh = await addItem(tx, 'GKPBARU', w.others.production);
  const freshRun = await runOf(false);
  const [on, by] = [{ date: at('07-03'), fiscalYearId: w.fyId, createdById: w.userId }, { itemId: fresh.id, warehouseId: w.warehouseA.id }];
  const picked = await seedStock(tx, { ...by, qty: 100, avg: 10_000, date: `${Y}-07-03`, fiscalYearId: w.fyId, userId: w.userId });
  await postRevaluation(tx, { ...on, itemId: fresh.id, delta: 50_000, referenceType: 'PurchaseRevision', referenceId: `IT-LI-${tag()}` });
  await postOutbound(tx, { ...on, ...by, movementType: 'Out', quantity: 50, sourceMovementId: picked.movementId, offsetAccountId: w.offset, ...of(freshRun) });
  // Beras 1.000 kg @10.000, output 1.000 kg @12.000, 500 kg sold at 11.000, then the run is cancelled (E6-R10).
  await movement(tx, w, { itemId: rice.id, day: '03-01', createdAt: at('03-01'), quantity: 1_000, unitCost: 10_000, totalValue: 10 * JT, valueDelta: 10 * JT });
  await movement(tx, w, { itemId: rice.id, day: '03-02', createdAt: at('03-02'), updatedAt: at('03-04'), isCancelled: true, quantity: 1_000, unitCost: 12_000,
    totalValue: 12 * JT, valueDelta: 12 * JT, ...of(cancelledRun) });
  await movement(tx, w, { itemId: rice.id, day: '03-03', createdAt: at('03-03'), movementType: 'Out', quantity: 500, unitCost: 11_000, totalValue: 5.5 * JT, valueDelta: -5.5 * JT });
  await tx.inventoryItem.update({ where: { id: rice.id }, data: { currentStock: 500 } });
  return { batchRun, cancelledRun, ledgerRuns: [revisedRun, freshRun] };
}

/** On the purchase account: a service line of 5 jt, and a price revision of 2 jt left active on a cancelled invoice. */
async function oldPurchaseInvoices(tx: Tx, w: InventoryWorld) {
  const invoice = (status: 'Submitted' | 'Cancelled', items: Prisma.PurchaseInvoiceItemUncheckedCreateWithoutPurchaseInvoiceInput[] = []) => tx.purchaseInvoice.create({ data: {
    invoiceNumber: `PI-LI-${tag()}`, date: at('04-01'), partyId: w.supplier.id, status, grandTotal: 5 * JT, outstanding: 5 * JT, fiscalYearId: w.fyId, createdBy: w.userId,
    items: { create: items },
  } });
  const service = await invoice('Submitted', [
    { itemName: 'Servis mesin', itemType: 'service', quantity: 1, unit: 'ls', rate: 5 * JT, amount: 5 * JT, accountId: w.others.purchase },
  ]);
  await journal(tx, w, '04-01', [[w.others.purchase, 5 * JT, 0], [w.offset, 0, 5 * JT]], { entryNumber: `JV-${service.invoiceNumber}` });
  const cancelled = await invoice('Cancelled');
  const revision = await journal(tx, w, '04-05', [[w.others.purchase, 2 * JT, 0], [w.offset, 0, 2 * JT]], { narration: `Revisi harga ${cancelled.invoiceNumber} (uji)` });
  return { service, revision };
}

/** The rows of one section, run read-only over the whole database. */
async function audit(tx: Tx, only: LegacyInventoryAuditSectionId[] = []) {
  const results = await runLegacyInventoryAudit(tx, { only });
  expect(results.map((s) => [s.id, s.unavailable, s.failed])).toEqual(results.map((s) => [s.id, null, null]));
  return (section: LegacyInventoryAuditSectionId): LegacyInventoryRow[] => results.find((s) => s.id === section)!.rows;
}

d('legacy inventory audit (read-only)', () => {
  it('finds every old state, splits the gap at the baseline and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await inventoryWorld(tx);
      const year = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } });
      const { bran, note, invoice, line } = await partiallyBilledNote(tx, w);

      // The same opening stock imported twice, then 10 kg in another warehouse and 5 kg more in the first; and once for another item.
      const [twice, once] = [await addItem(tx, 'AWAL2', w.others.loose), await addItem(tx, 'AWAL1', w.others.loose)];
      const opening = (itemId: string, minute: number, over: { quantity?: number; warehouseId?: string } = {}) => movement(tx, w, {
        itemId, day: '01-01', createdAt: new Date(at('01-01').getTime() + minute * 60_000), quantity: 10, valueDelta: 120_000, totalValue: 120_000, referenceType: 'OpeningBalance', ...over,
      });
      const [first, repeated, single] = [await opening(twice.id, 1), await opening(twice.id, 2), await opening(once.id, 3)];
      const [elsewhere, more] = [await opening(twice.id, 4, { warehouseId: w.warehouseB.id }), await opening(twice.id, 5, { quantity: 5 })];

      // An old count that revalued stock in its journal only, and one without a revaluation.
      const variance = (await tx.account.create({ data: { name: 'IT-LI SELISIH', accountNumber: `IT-LI-SLS-${tag()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } })).id;
      const count = async (description: string) => {
        const opname = await tx.stockOpname.create({ data: { opnameNumber: `SO-LI-${tag()}`, date: at('02-20'), status: 'Submitted', fiscalYearId: w.fyId, createdById: w.userId } });
        await journal(tx, w, '02-20', [[w.others.loose, 500_000, 0, description], [variance, 0, 500_000, description]], { entryNumber: `JV-${opname.opnameNumber}` });
        return opname;
      };
      const [revalued, counted] = [await count('Revaluasi nilai beras'), await count('Surplus stok beras')];

      // 6 + 4 ton on two temporary notes linked to a note of 8 ton; and one that is delivered in full.
      const temporary = async (qty: number, doc: { id: string }) => {
        const created = await createTemporaryNoteInTx(tx, { date: `${Y}-02-25`, partyId: w.customer.id, items: [{ inventoryItemId: w.item.id, quantity: qty }] }, w.userId);
        await linkTemporaryNotesToDoInTx(tx, doc.id, w.customer.id, [created.id]);
        return created.number as string;
      };
      const waiting = async (qty: number) => {
        const { id, number } = await v425Note(tx, { fyId: w.fyId, userId: w.userId }, {
          partyId: w.customer.id, day: `${Y}-02-26`, lines: [{ itemId: w.item.id, warehouseId: w.warehouseA.id, qty, unitCost: 10_000 }],
        });
        return { id, doNumber: number };
      };
      const [short, full] = [await waiting(8), await waiting(5)];
      const linked = [await temporary(6, short), await temporary(4, short)];
      await temporary(5, full);

      const { batchRun, cancelledRun, ledgerRuns } = await oldProductionRuns(tx, w);
      // An average that is not value / stock: neither the ledger nor the value book is off by it.
      const averaged = await addItem(tx, 'RATA', w.others.production);
      await movement(tx, w, { itemId: averaged.id, day: '03-01', createdAt: at('03-01'), quantity: 10, unitCost: 100, totalValue: 1_000, valueDelta: 1_000 });
      await tx.inventoryItem.update({ where: { id: averaged.id }, data: { currentStock: 10, stockValue: 1_000, averageCost: 90 } });
      const { service, revision } = await oldPurchaseInvoices(tx, w);

      // The world's account: baseline of 300.000 on 1 June, 70.000 by journal in August, document-typed rows, stock no warehouse holds.
      await movement(tx, w, { itemId: w.item.id, day: '06-01', createdAt: at('06-01'), warehouseId: null, movementType: 'Revaluation', valueDelta: 300_000, totalValue: 300_000,
        referenceType: 'ValuationBaseline' });
      const beras = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } });
      const value = new Decimal(beras.stockValue.toString()).plus(300_000);
      await tx.inventoryItem.update({ where: { id: beras.id }, data: { stockValue: value.toFixed(2), averageCost: value.div(beras.currentStock.toString()).toFixed(6) } });
      const later = await journal(tx, w, '08-01', [[w.accounts.inventory.id, 70_000, 0], [w.offset, 0, 70_000]]);
      const typed = (referenceId: string, amount: number) => tx.accountingLedgerEntry.createMany({ data: ([[w.accounts.inventory.id, amount, 0], [w.offset, 0, amount]] as const)
        .map(([accountId, debit, credit]) => ({ accountId, debit, credit, date: at('02-11'), referenceType: 'SalesInvoice', referenceId, fiscalYearId: w.fyId })) });
      await typed(invoice.id, 11_000);
      await typed(`IT-LI-${tag()}`, 22_000);
      await assertLedgerInvariant(tx, [w.item.id, bran.id], { warehouses: true });
      await tx.inventoryStock.updateMany({ where: { itemId: bran.id }, data: { currentStock: 49 } });

      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const rows = await audit(tx);
      const numberOf = async (id: string) => (await tx.account.findUniqueOrThrow({ where: { id } })).accountNumber;
      const [inventory, production, purchase] = [await numberOf(w.accounts.inventory.id), await numberOf(w.others.production), await numberOf(w.others.purchase)];

      const openings = rows('opening-stock-dupes').filter((r) => [first, repeated, single, elsewhere, more].some((m) => m.id === r.key));
      expect(openings.map((r) => [r.cause, r.key, r.quantity, r.amount, r.fiscalYear, r.yearClosed])).toEqual([
        ['first-opening', first.id, '10', '120000.00', year.name, false], ['repeated-opening', repeated.id, '10', '120000.00', year.name, false],
        ['opening-other-warehouse', elsewhere.id, '10', '120000.00', year.name, false], ['opening-differs', more.id, '5', '120000.00', year.name, false],
      ]);

      expect(rows('opname-revaluation').filter((r) => [revalued.id, counted.id].includes(r.key)).map((r) => [r.cause, r.document, r.amount]))
        .toEqual([['revaluation-without-movement', revalued.opnameNumber, '500000.00']]);

      const sjs = rows('sjs-linked-short').filter((r) => r.key.startsWith(short.id) || r.key.startsWith(full.id));
      expect(sjs.map((r) => [r.cause, r.document, r.quantity])).toEqual([['linked-short', linked.sort().join(', '), '2']]);
      expect(sjs[0].detail).toBe(`sent 10.000 kg, ${short.doNumber} (Submitted) delivers 8.000 kg`);

      const unbilled = rows('do-partial-billed').filter((r) => r.document === note.doNumber);
      expect(unbilled.map((r) => [r.cause, r.key, r.account, r.amount, r.fiscalYear, r.yearClosed]))
        .toEqual([['line-unbilled', line.id, inventory, '100000.00', year.name, false]]);

      // Before the baseline: + the line never billed, - the baseline row itself. After it: the August journal.
      const components = rows('inventory-components');
      const accountRows = components.filter((r) => r.key === w.accounts.inventory.id).map((r) => [r.cause, r.amount]);
      expect(accountRows).toEqual([
        ['gap-today', '-130000.00'], ['gap-at-baseline', '-200000.00'], ['gap-after-baseline', '70000.00'],
        ['non-journal-other', '22000.00'], ['doc-typed-duplicate', '11000.00'], ['phantom-qty-value', '2000.00'],
      ]);
      expect(components.find((r) => r.key === w.accounts.inventory.id && r.cause === 'gap-at-baseline')?.date).toBe(`${Y}-06-01`);

      const partsOf = (account: string) => components.filter((r) => r.account === account && /^(class|cause)-/.test(r.cause));
      const part = (account: string, cause: string) => partsOf(account).filter((r) => r.cause === cause).map((r) => [r.amount, r.fiscalYear, r.key.split(':').at(-1)]);
      const [before, after] = [[year.name, 'before-baseline'], [year.name, 'after-baseline']];
      expect(part(inventory, 'class-b-document-amount-differs')).toEqual([['100000.00', ...before]]);
      expect(part(inventory, 'class-c-valuation-baseline')).toEqual([['-300000.00', ...before]]);
      expect(part(inventory, 'class-b-journal-without-movement')).toEqual([['70000.00', ...after]]);
      expect(partsOf(inventory).find((r) => r.cause === 'class-b-journal-without-movement')?.detail).toContain(later.entryNumber);
      expect(part(inventory, 'class-a-doc-typed-duplicate')).toEqual([['11000.00', ...before]]);
      expect(part(inventory, 'class-r-do-uninvoiced')).toEqual([['130000.00', ...before]]);
      // Classes B and C add up to the gap; the causes below are inside them.
      const additive = (account: string) => partsOf(account).filter((r) => /^class-[bc]-/.test(r.cause)).reduce((s, r) => s.plus(r.amount ?? 0), new Decimal(0)).toFixed(2);
      expect(additive(inventory)).toBe('-130000.00');
      expect(additive(production)).toBe(components.find((r) => r.key === w.others.production && r.cause === 'gap-today')?.amount);

      // The replay shows a difference on the runs of the value ledger too, but they went out at the book average.
      const replayed = (await findBatchCostRuns(tx)).filter((r) => ledgerRuns.some((run) => run.id === r.runId)).map((r) => r.difference);
      expect(replayed.sort()).toEqual(['25000.00', '5000.00']);
      expect(part(production, 'cause-batch-cost-run')).toEqual([['-50000.00', ...before]]);
      expect(part(production, 'cause-run-cancelled-or-edited')).toEqual([['-500000.00', ...before]]);
      expect(part(purchase, 'cause-pi-service-line')).toEqual([['5000000.00', ...before]]);
      expect(part(purchase, 'cause-cancelled-pi-revision')).toEqual([['2000000.00', ...before]]);
      const named = (account: string, cause: string) => partsOf(account).find((r) => r.cause === cause)?.detail;
      expect(named(production, 'cause-batch-cost-run')).toContain(batchRun.runNumber);
      expect(named(production, 'cause-run-cancelled-or-edited')).toContain(cancelledRun.runNumber);
      expect(named(purchase, 'cause-pi-service-line')).toContain(service.invoiceNumber);
      expect(named(purchase, 'cause-cancelled-pi-revision')).toContain(revision.entryNumber);

      // The audit really ran read-only: the same transaction refuses a write (it aborts, then is rolled back).
      await expect(tx.$executeRaw`UPDATE accounts SET name = name WHERE id = ${w.offset}`).rejects.toThrow(/read-only/);
    });
  }, 180_000);

  it('names a closed year of origin, and lists a note made from an invoice apart', async () => {
    await inRollback(async (tx) => {
      const w = await inventoryWorld(tx);
      const { note } = await partiallyBilledNote(tx, w);
      const sale = await legacyDirectSaleWithNote(tx, w, { day: `${Y}-03-01`, qty: 10, rate: 15_000 });
      const made = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: sale.deliveryOrderId } });
      // A note made before the invoice lines were linked to it.
      await tx.salesInvoiceItem.updateMany({ where: { salesInvoiceId: sale.invoiceId }, data: { deliveryOrderItemId: null } });
      await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: true, closedAt: new Date() } });
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const rows = await audit(tx, ['do-partial-billed', 'inventory-components']);
      const lines = rows('do-partial-billed').filter((r) => [note.doNumber, made.doNumber].includes(r.document));
      expect(lines.map((r) => [r.document, r.cause, r.yearClosed])).toEqual([[note.doNumber, 'line-unbilled', true], [made.doNumber, 'from-invoice-note', true]]);
      const part = rows('inventory-components').find((r) => r.key.startsWith(`${w.accounts.inventory.id}:class-b-document-amount-differs:`));
      expect(part).toMatchObject({ amount: '100000.00', yearClosed: true });
    });
  }, 180_000);
});

d('registers audit after the step 10 registers (PR-11.0b)', () => {
  it('does not report correct openings, and finds the same differences as the three finders', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date(`${Y}-03-15T03:00:00Z`);
    vi.setSystemTime(now);
    await inRollback(async (tx) => {
      const w = await createRegisterWorld(tx, Y);
      const { fixedAsset, accumulated, guarantee, employeeAdvance } = w.registers;
      await setCutoverDay(tx, `${Y}-01-01`);
      const post = (day: string, debitId: string, creditId: string, amount: number) => postReportJournal(tx, w, {
        at: `${Y}-${day}`, lines: [{ accountId: debitId, debit: amount }, { accountId: creditId, credit: amount }], accountRule: DOCUMENT_RULE,
      });
      const capital = w.accounts.capital.id;
      await post('01-01', fixedAsset.id, capital, 130 * JT);
      await post('01-01', capital, accumulated.id, 40 * JT);
      await post('01-01', guarantee.id, capital, 200 * JT);
      await post('01-01', employeeAdvance.id, capital, 7 * JT);

      // A machine of 100 jt with 40 jt accumulated and 36 months left, one of them posted; land; a guarantee; an advance.
      const actor = await createCapUser(tx, ['doc.cancel', 'journal.control'], { perms: { fixed_assets: 'edit', journal: 'edit' } });
      const opening = async (body: Record<string, unknown>) => {
        const created = await callRoute(fixedAssetsRouter, 'post', '/', { ...actor, body: {
          name: `IT-LI aset ${tag()}`, category: 'IT-LI', acquisitionDate: `${Y - 2}-01-10`, salvageValue: 0, assetAccountId: fixedAsset.id,
          acquisitionSource: 'OPENING', alreadyInGl: true, ...body,
        } });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        return created.body.id as string;
      };
      const machine = await opening({
        acquisitionCost: 100 * JT, usefulLifeMonths: 60, openingAccumulated: 40 * JT, remainingMonths: 36,
        depreciationAccountId: w.registers.depreciationExpense.id, accumulatedDepAccountId: accumulated.id,
      });
      const land = await opening({ acquisitionCost: 30 * JT, depreciationMethod: 'none' });
      const january = await tx.depreciationEntry.findFirstOrThrow({ where: { fixedAssetId: machine, periodDate: new Date(`${Y}-01-01`) } });
      expect((await callRoute(fixedAssetsRouter, 'post', '/:id/depreciate', { ...actor, params: { id: machine }, body: { entryId: january.id } })).status).toBeLessThan(300);
      const deposited = await registerExistingGuaranteeInTx(tx, {
        date: `${Y - 1}-06-01`, partyId: w.customer.id, guaranteeType: 'Pelaksanaan', projectName: 'IT-LI', amount: 200 * JT,
      }, w.userId, now);
      await registerAdvanceOpeningInTx(tx, { employeeId: actor.userId, amount: 7 * JT }, w.userId, now);

      const accounts = [fixedAsset.id, accumulated.id, guarantee.id, employeeAdvance.id];
      const auditOf = async (day: string) => {
        const results = await runRegistersAudit(tx, { only: ['asset-schedule', 'asset-gl', 'guarantees', 'advances'], now: new Date(`${day}T03:00:00Z`) });
        expect(results.map((s) => s.failed)).toEqual([null, null, null, null]);
        return results.flatMap((s) => s.rows).filter((r) => [...accounts, machine, land, deposited.id].includes(r.key));
      };
      // Correct openings: nothing to report, on the day before they count neither.
      expect(await auditOf(`${Y}-03-15`)).toEqual([]);
      expect(await auditOf(`${Y - 1}-12-31`)).toEqual([]);

      // A posting past each register: the audit shows what the finders show.
      await post('02-01', fixedAsset.id, capital, 5 * JT);
      await post('02-01', capital, accumulated.id, 3 * JT);
      await post('02-01', guarantee.id, capital, 2 * JT);
      await post('02-01', employeeAdvance.id, capital, JT);
      const asOf = { asOf: `${Y}-03-15` };
      const found = [...await findFixedAssetRegisterDiffs(tx, asOf), ...await findGuaranteeRegisterDiffs(tx, asOf), ...await findEmployeeAdvanceDiffs(tx, asOf)];
      // The audit states accumulated depreciation as a credit balance, the finder signed like the ledger.
      const expected = accounts.map((id): [string, string] => {
        const total = found.filter((r) => r.accountId === id).reduce((s, r) => s.plus(r.difference.toString()), new Decimal(0));
        return [id, (id === accumulated.id ? total.negated() : total).toFixed(2)];
      });
      expect(expected.map(([, amount]) => amount)).toEqual(['5000000.00', '3000000.00', '2000000.00', '1000000.00']);
      const reported = await auditOf(`${Y}-03-15`);
      expect(new Map(reported.map((r) => [r.key, r.amount]))).toEqual(new Map(expected));
      expect(reported).toHaveLength(4);

      // A schedule that is wrong after its opening is still reported: May is missing, July sits before the opening day.
      const month = (m: string) => ({ fixedAssetId: machine, periodDate: new Date(`${m}-01`) });
      await tx.depreciationEntry.deleteMany({ where: month(`${Y}-05`) });
      await tx.depreciationEntry.updateMany({ where: month(`${Y}-07`), data: { periodDate: new Date(`${Y - 1}-11-01`) } });
      const wrong = (await auditOf(`${Y}-03-15`)).filter((r) => r.key === machine && r.section === 'asset-schedule');
      expect(new Map(wrong.map((r) => [r.cause, r.detail]))).toEqual(new Map([
        ['missing-month', `Active: 2 month(s) without an entry: ${Y}-05, ${Y}-07`],
        ['month-out-of-range', `Active: 1 month(s) outside the useful life: ${Y - 1}-11`],
        ['total-differs', expect.stringContaining('cost less salvage and opening accumulated depreciation is 60000000.00')],
        ['unposted-without-year', expect.stringContaining(`${Y - 1}-11`)],
      ]));
    });
  }, 180_000);
});
