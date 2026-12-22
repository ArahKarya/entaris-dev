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
 * - A legacy direct sale counts its own Out movement, once, also after a note was made from it.
 * - Volume: 1,000 noted sales and 1,500 other COGS postings (5,000 ledger rows) in one month.
 * Every stock scenario ends with assertLedgerInvariant.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import operationalRouter from '../../routes/reports/operational';
import { systemAccounts } from '../../services/systemAccounts';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { postOutbound } from '../../services/inventory/inventoryLedger';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import {
  createSalesFlowWorld, deliver, invoiceDelivery, legacyDirectSaleWithNote, type SalesFlowWorld,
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

async function inWorld(fn: (tx: Tx, w: SalesFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        const w = await createSalesFlowWorld(tx, Y);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id]);
      } finally {
        state.tx = null;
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
        sources: [{ source: 'SalesInvoice', amount: 10_000_000 }],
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

  it('rejects an invalid date with 400', async () => {
    const res = await callRoute(operationalRouter, 'get', '/hpp', { query: { startDate: 'not-a-day' } });
    expect(res.status).toBe(400);
  });

  it('volume: 1,000 noted sales and 1,500 other COGS postings (5,000 ledger rows) in one month', async () => {
    await inWorld(async (tx, w) => {
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 1_000, avg: 600, date: day('05-02'), fiscalYearId: w.fyId, userId: w.userId });
      const t = tag();
      const date = new Date(day('05-15'));
      const sales = await systemAccounts.getAccount('SALES');
      const n = (s: string) => `${t}-${s}-`;
      await tx.$executeRaw`
        INSERT INTO sales_invoices (id, invoice_number, date, party_id, status, grand_total, outstanding, fiscal_year_id, created_by, updated_at)
        SELECT gen_random_uuid()::text, ${n('SI')}::text || g, ${date}, ${w.customer.id}, 'Submitted'::"InvoiceStatus", 1000, 1000, ${w.fyId}, ${w.userId}, now()
          FROM generate_series(1, 1000) g`;
      await tx.$executeRaw`
        INSERT INTO delivery_orders (id, do_number, date, party_id, status, fiscal_year_id, created_by, updated_at, invoice_id)
        SELECT gen_random_uuid()::text, ${n('DO')}::text || g, ${date}, ${w.customer.id}, 'Submitted'::"DocumentStatus", ${w.fyId}, ${w.userId}, now(), s.id
          FROM generate_series(1, 1000) g JOIN sales_invoices s ON s.invoice_number = ${n('SI')}::text || g`;
      // 1,000 Outs of 1 kg at 600 each, the way the note submit posts them through the value ledger.
      await tx.$executeRaw`
        INSERT INTO stock_movements (id, movement_number, date, item_id, warehouse_id, movement_type, quantity, unit_cost, total_value, value_delta,
                                     reference_type, reference_id, fiscal_year_id, created_by_id, updated_at)
        SELECT gen_random_uuid()::text, ${n('SM')}::text || g, ${date}, ${w.item.id}, ${w.warehouseA.id}, 'Out'::"StockMovementType", 1, 600, 600, -600,
               'DeliveryOrder', dn.id, ${w.fyId}, ${w.userId}, now()
          FROM generate_series(1, 1000) g JOIN delivery_orders dn ON dn.do_number = ${n('DO')}::text || g`;
      await tx.$executeRaw`UPDATE inventory_items SET current_stock = current_stock - 1000, stock_value = stock_value - 600000 WHERE id = ${w.item.id}`;
      await tx.$executeRaw`UPDATE inventory_stocks SET current_stock = current_stock - 1000 WHERE item_id = ${w.item.id} AND warehouse_id = ${w.warehouseA.id}`;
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
      expect(rowOf(may, w.item.id)).toMatchObject({ totalQty: 1_000, totalRevenue: 1_000_000, totalCogs: 600_000 });
      expect(may.glCheck).toEqual({
        glCogs: 615_000, salesGlCogs: 600_000, reportCogs: 600_000, difference: 15_000, salesDifference: 0,
        sources: [{ source: 'Other', amount: 15_000 }, { source: 'SalesInvoice', amount: 600_000 }],
      });
    });
  });
});
