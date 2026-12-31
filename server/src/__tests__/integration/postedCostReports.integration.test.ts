/**
 * Integration test: COGS and margin per SKU from posted values (E3-R14, plan step 9 PR-9.H1, owner
 * default #7).
 *
 * Rollback transaction (fixtures of helpers/salesFlowFixture.ts, fiscal year 2419, unique to this
 * file). Every report is read through the route for a range inside 2419 only:
 * - January sells 1,000 kg whose note took 10 jt out of the book, billed 100 jt with a 5 jt header
 *   discount. In March the average moves to 12,000. January still reports COGS 10 jt (= the COGS
 *   account's January movement, difference 0) and revenue 95 jt (DPP neto); the profitability report
 *   keeps "material at today's average" (12 jt) only as the comparator.
 * - A February return of 200 kg of that January sale takes 2 jt COGS and 19 jt revenue off
 *   February, not January.
 * - A legacy direct sale counts its own Out movements, once, also after a note was made from it and
 *   when a note line found no movement; an invoice from before per-line PPN
 *   reports its DPP and lists its header PPN, and a return of it takes back DPP only.
 * - A cancelled return's value true-up and a production run's journal show as their own GL origins,
 *   not as a sales difference or 'Other'.
 * - Volume: 1,000 noted sales, 500 legacy direct sales and 1,500 other COGS postings (5,000 ledger
 *   rows) in one month.
 * Every stock scenario ends with assertLedgerInvariant.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, today: null as string | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});

import operationalRouter from '../../routes/reports/operational';
import { systemAccounts } from '../../services/systemAccounts';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { cancelSalesReturnInTx } from '../../services/salesReturnCancel';
import { createDeliveryOrderFromInvoiceInTx } from '../../services/deliveryOrderFromInvoice';
import { postJournal } from '../../services/ledger/postJournal';
import { ensureNoteCostInTx } from '../../services/deliveryCost';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { productionJournalBase } from '../../services/production/productionPosting';
import { postOutbound } from '../../services/inventory/inventoryLedger';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { v425Note } from '../helpers/v425SalesFixture';
import { seedStock } from '../helpers/inventoryFixture';
import {
  createSalesFlowWorld, deliver, invoiceDelivery, legacyDirectSaleWithNote, receiveStock, type SalesFlowWorld,
} from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 9 §6.3). */
const Y = 2419;
const day = (md: string) => `${Y}-${md}`;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inWorld(fn: (tx: Tx, w: SalesFlowWorld) => Promise<void>, today: string | null = null) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = today;
      systemAccounts.invalidateCache();
      try {
        const w = await createSalesFlowWorld(tx, Y);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id]);
      } finally {
        state.tx = null;
        state.today = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 180000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

async function report(path: '/hpp' | '/profitability-per-sku', start: string, end: string) {
  const res = await callRoute(operationalRouter, 'get', path, { query: { startDate: day(start), endDate: day(end) } });
  expect(res.status).toBe(200);
  return res.body;
}

const rowOf = (body: { items: Array<{ itemId: string }> }, itemId: string): any => body.items.find((i) => i.itemId === itemId);

/** 2,000 kg at 10,000 in January; 1,000 kg noted on 10 Jan and invoiced on 15 Jan at 100,000 less 5 jt. */
async function januarySale(tx: Tx, w: SalesFlowWorld) {
  await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 2_000, avg: 10_000, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });
  const note = await deliver(tx, w, day('01-10'), [{ qty: 1_000 }]);
  const invoice = await invoiceDelivery(tx, w, day('01-15'), note, { rate: 100_000, potongan: 5_000_000 });
  return { invoice, lineId: invoice.items[0]!.id };
}

interface LegacyLine { qty: number; rate: number; warehouseId: string }

/** A legacy direct sale as the pre-note submit wrote it: the invoice and one Out per line it owns. */
async function legacyInvoice(tx: Tx, w: SalesFlowWorld, day: string, lines: LegacyLine[], headerTaxPct = 0) {
  const sales = await systemAccounts.getAccount('SALES');
  const subtotal = lines.reduce((s, l) => s + l.qty * l.rate, 0);
  const grandTotal = subtotal + (subtotal * headerTaxPct) / 100;
  const invoice = await tx.salesInvoice.create({
    data: {
      invoiceNumber: `SI-IT-PCR-${tag()}`, date: new Date(day), partyId: w.customer.id, grandTotal, outstanding: grandTotal,
      taxPct: headerTaxPct, status: 'Submitted', fiscalYearId: w.fyId, createdBy: w.userId, submittedAt: new Date(day),
      items: {
        create: lines.map((l) => ({
          itemName: w.item.name, itemType: 'product', inventoryItemId: w.item.id, warehouseId: l.warehouseId,
          quantity: l.qty, unit: 'kg', rate: l.rate, amount: l.qty * l.rate, accountId: sales.id,
        })),
      },
    },
    include: { items: { orderBy: { id: 'asc' } } },
  });
  for (const l of lines) {
    await postOutbound(tx, {
      itemId: w.item.id, warehouseId: l.warehouseId, movementType: 'Out', quantity: l.qty, date: new Date(day), fiscalYearId: w.fyId,
      createdById: w.userId, referenceType: 'SalesInvoice', referenceId: invoice.id, referenceNumber: invoice.invoiceNumber,
    });
  }
  return invoice;
}

/** A journal on the COGS account (DR) against the item's inventory account. */
function cogsJournal(tx: Tx, w: SalesFlowWorld, day: string, amount: number, entryNumber?: string) {
  const lines = [
    { accountId: w.accounts.cogs.id, debit: String(amount), credit: 0, description: 'IT-PCR' },
    { accountId: w.accounts.inventory.id, debit: 0, credit: String(amount), description: 'IT-PCR' },
  ];
  return postJournal(tx, {
    date: new Date(day), narration: 'IT-PCR', lines, entryNumber, sourceType: entryNumber ? 'SYSTEM_DOC' : 'MANUAL',
    createdBy: w.userId, accountRule: DOCUMENT_RULE, partyRule: 'off',
  });
}

d('posted COGS reports (E3-R14)', () => {
  it('keeps January at the posted 10 jt after the average moves, with revenue 95 jt and a return in February', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lineId } = await januarySale(tx, w);
      await submitSalesReturnInTx(tx, {
        salesInvoiceId: invoice.id, date: day('02-10'),
        items: [{ salesInvoiceItemId: lineId, quantity: 200, restock: true, warehouseId: w.warehouseA.id }],
      } as any, w.userId);
      // March receipt that moves the average to 12,000: (1,200 kg x 10,000 + 1,000 kg x 14,400) / 2,200.
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 1_000, avg: 14_400, date: day('03-01'), fiscalYearId: w.fyId, userId: w.userId });
      const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } });
      expect(item.averageCost.toFixed(2)).toBe('12000.00');

      const jan = await report('/hpp', '01-01', '01-31');
      expect(rowOf(jan, w.item.id)).toMatchObject({
        totalQty: 1_000, soldQty: 1_000, returnedQty: 0, totalRevenue: 95_000_000, totalCogs: 10_000_000,
        grossMargin: 85_000_000, marginPct: 89.5,
      });
      expect(jan.summary).toMatchObject({ totalRevenue: 95_000_000, totalCogs: 10_000_000, grossProfit: 85_000_000 });
      expect(jan.glCheck).toEqual({
        glCogs: 10_000_000, salesGlCogs: 10_000_000, reportCogs: 10_000_000, difference: 0, salesDifference: 0,
        sources: [{ source: 'DeliveryOrder', amount: 10_000_000 }],
      });

      const janSku = await report('/profitability-per-sku', '01-01', '01-31');
      expect(rowOf(janSku, w.item.id)).toMatchObject({
        totalRevenue: 95_000_000, loadedCogs: 10_000_000, postedCogs: 10_000_000, materialCogs: 12_000_000,
        loadedMargin: 85_000_000, materialMargin: 83_000_000, linesWithBatch: 1, totalLines: 1, coveragePct: 100,
      });

      const feb = await report('/hpp', '02-01', '02-28');
      expect(rowOf(feb, w.item.id)).toMatchObject({
        totalQty: -200, soldQty: 0, returnedQty: 200, totalRevenue: -19_000_000, returnRevenue: 19_000_000,
        totalCogs: -2_000_000, returnCogs: 2_000_000,
      });
      expect(feb.glCheck).toMatchObject({ glCogs: -2_000_000, difference: 0, sources: [{ source: 'SalesReturn', amount: -2_000_000 }] });

      const q1 = await report('/hpp', '01-01', '03-31');
      expect(q1.summary).toMatchObject({ totalRevenue: 76_000_000, totalCogs: 8_000_000, grossProfit: 68_000_000 });
      expect(q1.glCheck.difference).toBe(0);
    });
  });

  it('counts the cost of a note once in the month of its own journal, however many Invoices bill it', async () => {
    await inWorld(async (tx, w) => {
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 1_000, day: day('01-02') });
      const note = await deliver(tx, w, day('01-10'), [{ qty: 100 }]);
      await invoiceDelivery(tx, w, day('02-10'), { items: [{ id: note.items[0]!.id, quantity: 60 }] }, { rate: 2_000 });
      await invoiceDelivery(tx, w, day('03-10'), { items: [{ id: note.items[0]!.id, quantity: 40 }] }, { rate: 2_000 });

      const months = [await report('/hpp', '01-01', '01-31'), await report('/hpp', '02-01', '02-28'), await report('/hpp', '03-01', '03-31')];
      expect(months.map((m) => [m.summary.totalCogs, m.summary.totalRevenue, m.glCheck.salesDifference]))
        .toEqual([[100_000, 0, 0], [0, 120_000, 0], [0, 80_000, 0]]);
      const quarter = await report('/profitability-per-sku', '01-01', '03-31');
      expect(rowOf(quarter, w.item.id)).toMatchObject({ postedCogs: 100_000, totalQty: 100, linesWithBatch: 2, totalLines: 2, coveragePct: 100 });
    });
  });

  it('cost the transition posted to retained earnings is no COGS, neither is its return', async () => {
    await inWorld(async (tx, w) => {
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 10, avg: 1_000, day: day('01-02') });
      const equity = await tx.account.create({ data: { name: 'IT-PCR 3.2', accountNumber: `IT-PCR-RE-${tag()}`, accountType: 'EQUITY', rootType: 'EQUITY' } });
      const note = await v425Note(tx, { fyId: w.fyId, userId: w.userId }, {
        partyId: w.customer.id, day: day('01-10'), lines: [{ itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 10, unitCost: 1_000 }],
      });
      await ensureNoteCostInTx(tx, note.id, { by: 'TRANSITION', actorId: w.userId, contraAccountId: equity.id });
      const invoice = await invoiceDelivery(tx, w, day('01-15'), { items: [{ id: note.lines[0]!.id, quantity: 10 }] }, { rate: 2_000 });
      await submitSalesReturnInTx(tx, { salesInvoiceId: invoice.id, date: day('01-20'), items: [{ salesInvoiceItemId: invoice.items[0]!.id, quantity: 4 }] }, w.userId);

      const jan = await report('/hpp', '01-01', '01-31');
      expect(rowOf(jan, w.item.id)).toMatchObject({ soldQty: 10, returnedQty: 4, totalRevenue: 12_000, totalCogs: 0 });
      expect(jan.glCheck).toMatchObject({ glCogs: 0, reportCogs: 0, salesDifference: 0 });
    });
  });

  it('a remap of the COGS role leaves no difference for the sales posted before it', async () => {
    await inWorld(async (tx, w) => {
      await januarySale(tx, w);
      const moved = await tx.account.create({ data: { name: 'IT-PCR HPP baru', accountNumber: `IT-PCR-HPP-${tag()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
      // The role moves without a reclass (systemAccountRemap.ts); a hand-made journal on the old account is no sale.
      await cogsJournal(tx, w, day('01-20'), 7_000);
      await tx.systemAccountMapping.updateMany({ where: { role: 'COGS', accountId: w.accounts.cogs.id }, data: { accountId: moved.id } });
      systemAccounts.invalidateCache();
      const note = await deliver(tx, w, day('01-25'), [{ qty: 100 }]);
      await invoiceDelivery(tx, w, day('01-25'), note, { rate: 100_000 });

      const jan = await report('/hpp', '01-01', '01-31');
      expect(jan.glCheck).toEqual({
        glCogs: 11_000_000, salesGlCogs: 11_000_000, reportCogs: 11_000_000, difference: 0, salesDifference: 0,
        sources: [{ source: 'DeliveryOrder', amount: 11_000_000 }],
      });
    });
  });

  it('counts a legacy direct sale by its own movement, once, with or without a note made from it', async () => {
    await inWorld(async (tx, w) => {
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 500, avg: 8_000, date: day('04-01'), fiscalYearId: w.fyId, userId: w.userId });
      const noted = await legacyDirectSaleWithNote(tx, w, { day: day('04-05'), qty: 100, rate: 20_000 });
      const sales = await systemAccounts.getAccount('SALES');
      const bare = await tx.salesInvoice.create({
        data: {
          invoiceNumber: `SI-IT-PCR-${tag()}`, date: new Date(day('04-06')), partyId: w.customer.id, grandTotal: 1_000_000,
          outstanding: 1_000_000, status: 'Submitted', fiscalYearId: w.fyId, createdBy: w.userId,
          items: { create: [{ itemName: w.item.name, inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, quantity: 50, unit: 'kg', rate: 20_000, amount: 1_000_000, accountId: sales.id }] },
        },
      });
      await postOutbound(tx, {
        itemId: w.item.id, warehouseId: w.warehouseA.id, movementType: 'Out', quantity: 50, date: new Date(day('04-06')),
        fiscalYearId: w.fyId, createdById: w.userId, referenceType: 'SalesInvoice', referenceId: bare.id, referenceNumber: bare.invoiceNumber,
      });

      const apr = await report('/profitability-per-sku', '04-01', '04-30');
      expect(rowOf(apr, w.item.id)).toMatchObject({
        totalQty: 150, totalRevenue: 3_000_000, loadedCogs: 1_200_000, linesWithBatch: 2, totalLines: 2, coveragePct: 100,
      });
      // These legacy rows posted no COGS journal here: the whole report COGS is a sales difference.
      expect(apr.glCheck).toMatchObject({ glCogs: 0, reportCogs: 1_200_000, difference: -1_200_000, salesDifference: -1_200_000 });
      expect(noted.movementId).toBeTruthy();
    });
  });

  it('a note from a two-line legacy invoice, a note line with no movement, and header PPN', async () => {
    await inWorld(async (tx, w) => {
      for (const warehouseId of [w.warehouseA.id, w.warehouseB.id]) {
        await seedStock(tx, { itemId: w.item.id, warehouseId, qty: 300, avg: 8_000, date: day('06-01'), fiscalYearId: w.fyId, userId: w.userId });
      }
      // /from-invoice links each note line to the invoice's own Out (a movement links at most one line).
      const twoLines = await legacyInvoice(tx, w, day('06-05'), [
        { qty: 50, rate: 20_000, warehouseId: w.warehouseA.id }, { qty: 40, rate: 20_000, warehouseId: w.warehouseB.id },
      ]);
      const note = await createDeliveryOrderFromInvoiceInTx(tx, { invoiceId: twoLines.id, date: day('06-06') }, w.userId);
      const noteLines = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: note.id } });
      expect(new Set(noteLines.map((l) => l.stockMovementId)).size).toBe(2);
      // Billed 95 of the 100 kg moved: the note line finds no movement of that quantity.
      await legacyDirectSaleWithNote(tx, w, { day: day('06-07'), qty: 100, rate: 10_000, billedQty: 95 });
      // Before per-line PPN: 1 jt at 0%, header 11%, grand total 1.11 jt; 10 kg come back on 06-09.
      const taxed = await legacyInvoice(tx, w, day('06-08'), [{ qty: 100, rate: 10_000, warehouseId: w.warehouseA.id }], 11);
      await submitSalesReturnInTx(tx, {
        salesInvoiceId: taxed.id, date: day('06-09'),
        items: [{ salesInvoiceItemId: taxed.items[0]!.id, quantity: 10, restock: true, warehouseId: w.warehouseA.id }],
      } as any, w.userId);

      const jun = await report('/profitability-per-sku', '06-01', '06-30');
      // COGS 290 kg x 8,000 less the 10 kg back at 8,000; revenue DPP 1.8 jt + 0.95 jt + 1 jt less 0.1 jt.
      expect(rowOf(jun, w.item.id)).toMatchObject({
        totalQty: 275, totalRevenue: 3_650_000, loadedCogs: 2_240_000, linesWithBatch: 4, totalLines: 4, coveragePct: 100,
      });
      expect(jun.meta.headerTaxInRevenue).toEqual([{ invoiceNumber: taxed.invoiceNumber, amount: 110_000 }]);
      expect(jun.meta.invoiceTotalMismatch).toEqual([]);
    });
  });

  it('labels a cancelled return\'s value true-up and a production run\'s journal by origin, not as a sale', async () => {
    await inWorld(async (tx, w) => {
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 10_000, day: day('07-01') });
      const sold = await deliver(tx, w, day('07-02'), [{ qty: 50 }]);
      const invoice = await invoiceDelivery(tx, w, day('07-02'), sold, { rate: 15_000 });
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 50, avg: 16_000, day: day('07-03') });
      const line = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: invoice.id } });
      const ret = await submitSalesReturnInTx(tx, {
        salesInvoiceId: invoice.id, date: day('07-04'),
        items: [{ salesInvoiceItemId: line.id, quantity: 10, restock: true, warehouseId: w.warehouseA.id }],
      } as any, w.userId);
      const later = await deliver(tx, w, day('07-05'), [{ qty: 55 }]);
      await invoiceDelivery(tx, w, day('07-05'), later, { rate: 15_000 });
      // Cancelled on 07-20 after its goods were sold again: true-up DR COGS 15,000 (inventoryCancelValue).
      await cancelSalesReturnInTx(tx, ret!.id, { cancelledById: w.userId, cancelReason: null });
      const run = await tx.productionRun.create({
        data: { runNumber: `PRD-IT-PCR-${tag()}`, date: new Date(day('07-10')), fiscalYearId: w.fyId, createdById: w.userId },
      });
      await cogsJournal(tx, w, day('07-10'), 250_000, productionJournalBase(run.runNumber));
      await cogsJournal(tx, w, day('07-11'), 5_000, `${productionJournalBase(run.runNumber)}-R1`);
      await cogsJournal(tx, w, day('07-12'), 15_000);

      const jul = await report('/hpp', '07-01', '07-31');
      // 50 kg at 10,000 and 55 kg at 700,000; the cancelled return is not in the report.
      expect(jul.glCheck).toEqual({
        glCogs: 1_485_000, salesGlCogs: 1_200_000, reportCogs: 1_200_000, difference: 285_000, salesDifference: 0,
        sources: [
          { source: 'DeliveryOrder', amount: 1_200_000 },
          { source: 'InventoryTrueUp', amount: 15_000 },
          { source: 'Other', amount: 15_000 },
          { source: 'ProductionRun', amount: 255_000 },
        ],
      });
    }, day('07-20'));
  });

  it('rejects an invalid date with 400', async () => {
    const res = await callRoute(operationalRouter, 'get', '/hpp', { query: { startDate: 'not-a-day' } });
    expect(res.status).toBe(400);
  });

  it('volume: 1,000 noted sales, 500 legacy direct sales and 1,500 other COGS postings (5,000 ledger rows) in one month', async () => {
    await inWorld(async (tx, w) => {
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 1_500, avg: 600, date: day('05-02'), fiscalYearId: w.fyId, userId: w.userId });
      // Statistics of nearly empty tables, as on a new installation: the plan must hold without fresh ones.
      await tx.$executeRaw`ANALYZE sales_invoices, sales_invoice_items, delivery_orders, delivery_order_items, stock_movements, journal_entries, journal_entry_accounts, accounting_ledger_entries`;
      const t = tag();
      const date = new Date(day('05-15'));
      const sales = await systemAccounts.getAccount('SALES');
      const n = (s: string) => `${t}-${s}-`;
      await tx.$executeRaw`
        INSERT INTO sales_invoices (id, invoice_number, date, party_id, status, grand_total, outstanding, fiscal_year_id, created_by, updated_at)
        SELECT gen_random_uuid()::text, ${n('SI')}::text || g, ${date}, ${w.customer.id}, 'Submitted'::"InvoiceStatus", 1000, 1000, ${w.fyId}, ${w.userId}, now()
          FROM generate_series(1, 1000) g`;
      await tx.$executeRaw`
        INSERT INTO delivery_orders (id, do_number, date, party_id, status, fiscal_year_id, created_by, updated_at, invoice_id, cost_posted_by, billing_status)
        SELECT gen_random_uuid()::text, ${n('DO')}::text || g, ${date}, ${w.customer.id}, 'Submitted'::"DocumentStatus", ${w.fyId}, ${w.userId}, now(), s.id, 'INVOICE', 'Billed'
          FROM generate_series(1, 1000) g JOIN sales_invoices s ON s.invoice_number = ${n('SI')}::text || g`;
      // 1,000 Outs of 1 kg at 600 each, the way the note submit posts them through the value ledger.
      await tx.$executeRaw`
        INSERT INTO stock_movements (id, movement_number, date, item_id, warehouse_id, movement_type, quantity, unit_cost, total_value, value_delta,
                                     reference_type, reference_id, fiscal_year_id, created_by_id, updated_at)
        SELECT gen_random_uuid()::text, ${n('SM')}::text || g, ${date}, ${w.item.id}, ${w.warehouseA.id}, 'Out'::"StockMovementType", 1, 600, 600, -600,
               'DeliveryOrder', dn.id, ${w.fyId}, ${w.userId}, now()
          FROM generate_series(1, 1000) g JOIN delivery_orders dn ON dn.do_number = ${n('DO')}::text || g`;
      // 500 legacy direct sales of 1 kg, each owning its Out (no note, no COGS journal).
      await tx.$executeRaw`
        INSERT INTO sales_invoices (id, invoice_number, date, party_id, status, grand_total, outstanding, fiscal_year_id, created_by, updated_at)
        SELECT gen_random_uuid()::text, ${n('LG')}::text || g, ${date}, ${w.customer.id}, 'Submitted'::"InvoiceStatus", 1000, 1000, ${w.fyId}, ${w.userId}, now()
          FROM generate_series(1, 500) g`;
      await tx.$executeRaw`
        INSERT INTO sales_invoice_items (id, sales_invoice_id, item_name, quantity, unit, rate, amount, account_id, inventory_item_id, warehouse_id)
        SELECT gen_random_uuid()::text, s.id, 'IT-PCR', 1, 'kg', 1000, 1000, ${sales.id}, ${w.item.id}, ${w.warehouseA.id}
          FROM sales_invoices s WHERE s.invoice_number LIKE ${n('LG')}::text || '%'`;
      await tx.$executeRaw`
        INSERT INTO stock_movements (id, movement_number, date, item_id, warehouse_id, movement_type, quantity, unit_cost, total_value, value_delta,
                                     reference_type, reference_id, fiscal_year_id, created_by_id, updated_at)
        SELECT gen_random_uuid()::text, ${n('SML')}::text || s.invoice_number, ${date}, ${w.item.id}, ${w.warehouseA.id}, 'Out'::"StockMovementType", 1, 600, 600, -600,
               'SalesInvoice', s.id, ${w.fyId}, ${w.userId}, now()
          FROM sales_invoices s WHERE s.invoice_number LIKE ${n('LG')}::text || '%'`;
      await tx.$executeRaw`UPDATE inventory_items SET current_stock = current_stock - 1500, stock_value = stock_value - 900000 WHERE id = ${w.item.id}`;
      await tx.$executeRaw`UPDATE inventory_stocks SET current_stock = current_stock - 1500 WHERE item_id = ${w.item.id} AND warehouse_id = ${w.warehouseA.id}`;
      await tx.$executeRaw`
        INSERT INTO delivery_order_items (id, delivery_order_id, inventory_item_id, warehouse_id, item_name, quantity, unit, stock_movement_id)
        SELECT gen_random_uuid()::text, dn.id, ${w.item.id}, ${w.warehouseA.id}, 'IT-PCR', 1, 'kg', sm.id
          FROM generate_series(1, 1000) g
          JOIN delivery_orders dn ON dn.do_number = ${n('DO')}::text || g
          JOIN stock_movements sm ON sm.movement_number = ${n('SM')}::text || g`;
      await tx.$executeRaw`
        INSERT INTO sales_invoice_items (id, sales_invoice_id, item_name, quantity, unit, rate, amount, account_id, inventory_item_id, warehouse_id, delivery_order_item_id)
        SELECT gen_random_uuid()::text, dn.invoice_id, 'IT-PCR', 1, 'kg', 1000, 1000, ${sales.id}, ${w.item.id}, ${w.warehouseA.id}, doi.id
          FROM generate_series(1, 1000) g
          JOIN delivery_orders dn ON dn.do_number = ${n('DO')}::text || g
          JOIN delivery_order_items doi ON doi.delivery_order_id = dn.id`;
      // The sales' COGS journals (JV-COGS-<invoice>) and 1,500 other journals on the COGS account.
      await tx.$executeRaw`
        INSERT INTO journal_entries (id, entry_number, date, status, fiscal_year_id, created_by, updated_at)
        SELECT gen_random_uuid()::text, 'JV-COGS-' || ${n('SI')}::text || g, ${date}::timestamp, 'Submitted'::"DocumentStatus", ${w.fyId}, ${w.userId}, now() FROM generate_series(1, 1000) g
        UNION ALL
        SELECT gen_random_uuid()::text, ${n('OTH')}::text || g, ${date}::timestamp, 'Submitted'::"DocumentStatus", ${w.fyId}, ${w.userId}, now() FROM generate_series(1, 1500) g`;
      await tx.$executeRaw`
        INSERT INTO accounting_ledger_entries (id, date, account_id, debit, credit, reference_type, reference_id, fiscal_year_id)
        SELECT gen_random_uuid()::text, je.date, x.account_id, x.debit * v.amount, x.credit * v.amount, 'JournalEntry', je.id, ${w.fyId}
          FROM journal_entries je
          CROSS JOIN LATERAL (SELECT CASE WHEN je.entry_number LIKE 'JV-COGS-%' THEN 600 ELSE 10 END AS amount) v
          CROSS JOIN LATERAL (VALUES (${w.accounts.cogs.id}, 1, 0), (${w.accounts.inventory.id}, 0, 1)) AS x(account_id, debit, credit)
         WHERE je.entry_number LIKE 'JV-COGS-' || ${n('SI')}::text || '%' OR je.entry_number LIKE ${n('OTH')}::text || '%'`;
      const rows = await tx.accountingLedgerEntry.count({ where: { fiscalYearId: w.fyId, date } });
      expect(rows).toBe(5_000);

      const may = await report('/hpp', '05-01', '05-31');
      expect(rowOf(may, w.item.id)).toMatchObject({ totalQty: 1_500, totalRevenue: 1_500_000, totalCogs: 900_000 });
      // The legacy sales posted no COGS journal: they are the sales difference.
      expect(may.glCheck).toEqual({
        glCogs: 615_000, salesGlCogs: 600_000, reportCogs: 900_000, difference: -285_000, salesDifference: -300_000,
        sources: [{ source: 'Other', amount: 15_000 }, { source: 'SalesInvoice', amount: 600_000 }],
      });
      const maySku = await report('/profitability-per-sku', '05-01', '05-31');
      expect(rowOf(maySku, w.item.id)).toMatchObject({ loadedCogs: 900_000, linesWithBatch: 1_500, totalLines: 1_500, coveragePct: 100 });
    });
  });
});
