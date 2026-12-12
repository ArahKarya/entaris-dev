/**
 * Integration test: net values per sales return line (E4-R5, PR-8.R1). The data SQL is read from
 * prisma/migrations/20261201930000_sales_return_net_values/migration.sql (its
 * sales-return-net-values-data markers) and run inside a rollback transaction on returns posted
 * here by the live submit, with the new columns cleared first (asPostedBeforeMigration):
 * - backfill = the old return journal: Σ net_amount = DR Retur Penjualan, Σ tax_amount = DR PPN
 *   Keluaran, pph and adjustment 0; the same values the submit now writes; run twice: unchanged;
 * - two lines of PPN 0,005 each (header 0,01): the lines add up to the header (0,01 + 0), no RAISE;
 * - an active return whose journal is cancelled is reported (NOTICE), not RAISEd;
 * - lines that cannot add up to the header: RAISE naming the return.
 * Also allocateInvoiceAdjustments gives the header the invoice submit posts (potongan, biaya lain,
 * PPN, PPh), and the columns exist (on a fresh database through the _loose.sql pair).
 * Fiscal year 2316.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import type { Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { createSalesFlowWorld, deliver, invoiceDelivery, type InvoiceDeliveryOptions, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { salesReturnAccount } from '../../services/ledger/systemRoleAccounts';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { allocateInvoiceAdjustments, allocateLargestRemainder } from '../../services/salesInvoiceMath';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
/** Unique fixture year of this file (plan step 8 §6.3). */
const YEAR = 2316;
const DAY = `${YEAR}-04-10`;

const MIGRATION = join(__dirname, '../../../prisma/migrations/20261201930000_sales_return_net_values/migration.sql');
const BEGIN = '-- sales-return-net-values-data:begin';
const END = '-- sales-return-net-values-data:end';

/** The DO block between the markers: the one source of the backfill SQL. */
function dataSql(): string {
  const text = readFileSync(MIGRATION, 'utf8');
  const sql = text.slice(text.indexOf(BEGIN) + BEGIN.length, text.indexOf(END)).trim();
  if (!sql.startsWith('DO ')) throw new Error('sales-return-net-values data part is not a single DO block');
  return sql;
}

let prisma: PrismaClient;
let pool: Pool;
/** NOTICE messages of every connection of the pool (the data SQL reports with RAISE NOTICE). */
const notices: string[] = [];

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  pool.on('connect', (client) => { client.on('notice', (msg) => notices.push(msg.message ?? '')); });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

/** A sales flow world with 1.000 kg in warehouse A (seedStock, no journal). */
async function world(tx: Tx): Promise<SalesFlowWorld> {
  const w = await createSalesFlowWorld(tx, YEAR);
  await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 1_000, avg: 1_000, date: `${YEAR}-04-01` });
  return w;
}

/** Runs fn in a rollback transaction, then checks the stock book and the Customer's subledgers. */
async function inWorld(fn: (tx: Tx, w: SalesFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      try {
        const w = await world(tx);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
        await assertArApClean(tx, [w.customer.id]);
      } finally {
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Runs `fn` in a transaction that must fail; returns the error. */
async function failing(fn: (tx: Tx, w: SalesFlowWorld) => Promise<void>): Promise<Error> {
  let caught: unknown;
  try {
    await prisma.$transaction(async (tx) => {
      const w = await world(tx);
      await fn(tx, w);
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    caught = e;
  } finally {
    systemAccounts.invalidateCache();
  }
  expect(caught).not.toBeInstanceOf(RollbackSentinel);
  return caught as Error;
}

/** Delivers `qtys` (one line each), bills them with `opts` and returns `returned` of each line. */
async function postReturn(tx: Tx, w: SalesFlowWorld, qtys: number[], opts: InvoiceDeliveryOptions, returned: number[]) {
  const doc = await deliver(tx, w, DAY, qtys.map((qty) => ({ qty })));
  const invoice = await invoiceDelivery(tx, w, DAY, doc, opts);
  const lines = await tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice.id } });
  const byDoLine = new Map(lines.map((l) => [l.deliveryOrderItemId, l]));
  const ret = await submitSalesReturnInTx(tx, {
    salesInvoiceId: invoice.id, date: DAY,
    items: doc.items.map((line, i) => ({
      salesInvoiceItemId: byDoLine.get(line.id)!.id, quantity: returned[i]!, restock: true, warehouseId: w.warehouseA.id,
    })),
  }, w.userId);
  return { invoice, ret: ret! };
}

/** What the migration finds: returns posted before it have 0 in the new columns. */
async function asPostedBeforeMigration(tx: Tx, returnId: string) {
  await tx.salesReturnItem.updateMany({
    where: { salesReturnId: returnId }, data: { adjustmentShare: 0, netAmount: 0, taxAmount: 0, pphAmount: 0 },
  });
}

/** The new columns of the return's lines in id order, as fixed strings. */
async function netColumns(tx: Tx, returnId: string) {
  const rows = await tx.salesReturnItem.findMany({ where: { salesReturnId: returnId }, orderBy: { id: 'asc' } });
  return rows.map((r) => ({
    id: r.id, amount: r.amount.toFixed(2), taxPct: r.taxPct.toString(), adjustmentShare: r.adjustmentShare.toFixed(2),
    netAmount: r.netAmount.toFixed(2), taxAmount: r.taxAmount.toFixed(2), pphAmount: r.pphAmount.toFixed(2),
  }));
}

/** Σ debit of the journal's live lines on one account. */
async function journalDebit(tx: Tx, entryNumber: string, accountId: string): Promise<string> {
  const je = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber }, include: { items: true } });
  return je.items.filter((i) => i.accountId === accountId).reduce((s, i) => s.plus(i.debit.toString()), new Decimal(0)).toFixed(2);
}

const total = (rows: { [k: string]: string }[], key: string) => rows.reduce((s, r) => s.plus(r[key]!), new Decimal(0)).toFixed(2);

d('sales return net values migration (E4-R5)', () => {
  it('fills the lines like the old journal: net = amount, PPN split from the header, as the submit writes them; twice the same', async () => {
    await inWorld(async (tx, w) => {
      const { ret } = await postReturn(tx, w, [30, 70], { rate: 0, rates: [12_345.67, 9_999.99], taxPct: 11 }, [20, 55]);
      const written = await netColumns(tx, ret.id);
      await asPostedBeforeMigration(tx, ret.id);
      await tx.$executeRawUnsafe(dataSql());
      const filled = await netColumns(tx, ret.id);
      expect(filled).toEqual(written);

      const header = await tx.salesReturn.findUniqueOrThrow({ where: { id: ret.id } });
      const retur = await salesReturnAccount(tx);
      const taxOutput = await systemAccounts.getAccount('TAX_OUTPUT');
      expect(total(filled, 'netAmount')).toBe(await journalDebit(tx, `JV-${ret.returnNumber}`, retur.id));
      expect(total(filled, 'taxAmount')).toBe(await journalDebit(tx, `JV-${ret.returnNumber}`, taxOutput.id));
      expect(total(filled, 'taxAmount')).toBe(header.taxAmount.toFixed(2));
      expect(filled.map((r) => r.netAmount)).toEqual(filled.map((r) => r.amount));
      expect(filled.every((r) => r.adjustmentShare === '0.00' && r.pphAmount === '0.00')).toBe(true);
      expect(header.pphAmount.toFixed(2)).toBe('0.00');
      expect(filled.map((r) => r.taxAmount)).toEqual(
        allocateLargestRemainder(header.taxAmount.toString(), filled.map((r) => new Decimal(r.amount).times(r.taxPct))).map((x) => x.toFixed(2)),
      );

      await tx.$executeRawUnsafe(dataSql());
      expect(await netColumns(tx, ret.id)).toEqual(filled);
    });
  });

  it('splits a header PPN of 0,01 from two lines of 0,005 as 0,01 + 0 without RAISE', async () => {
    await inWorld(async (tx, w) => {
      const { ret } = await postReturn(tx, w, [1, 1], { rate: 0.05, taxPct: 10 }, [1, 1]);
      const header = await tx.salesReturn.findUniqueOrThrow({ where: { id: ret.id } });
      expect(header.taxAmount.toFixed(2)).toBe('0.01');
      expect((await netColumns(tx, ret.id)).map((r) => r.taxAmount).sort()).toEqual(['0.00', '0.01']);

      await asPostedBeforeMigration(tx, ret.id);
      await tx.$executeRawUnsafe(dataSql());
      const filled = await netColumns(tx, ret.id);
      // Same remainder and weight: the lower line id takes the cent.
      expect(filled.map((r) => r.taxAmount)).toEqual(['0.01', '0.00']);
      expect(filled.map((r) => r.netAmount)).toEqual(['0.05', '0.05']);
    });
  });

  it('reports an active return whose journal is cancelled, and still fills it', async () => {
    await inWorld(async (tx, w) => {
      const { ret } = await postReturn(tx, w, [10], { rate: 5_000, taxPct: 11 }, [4]);
      const written = await netColumns(tx, ret.id);
      // Legacy shape: the return is active while its journal is marked cancelled (status only, so
      // the GL the closing checks read is left as posted).
      const je = await tx.journalEntry.update({ where: { entryNumber: `JV-${ret.returnNumber}` }, data: { status: 'Cancelled' } });
      await asPostedBeforeMigration(tx, ret.id);

      notices.length = 0;
      await tx.$executeRawUnsafe(dataSql());
      expect(notices.filter((n) => n.includes(ret.returnNumber))).toHaveLength(1);
      expect(notices.find((n) => n.includes(ret.returnNumber))).toMatch(/without an active journal/);
      expect(await netColumns(tx, ret.id)).toEqual(written);

      await tx.journalEntry.update({ where: { id: je.id }, data: { status: 'Submitted' } });
    });
  });

  it('stops with RAISE when the lines cannot add up to the header', async () => {
    let returnNumber = '';
    const error = await failing(async (tx, w) => {
      const { ret } = await postReturn(tx, w, [10], { rate: 5_000, taxPct: 0 }, [4]);
      returnNumber = ret.returnNumber;
      await asPostedBeforeMigration(tx, ret.id);
      // PPN on a return whose lines carry no PPN: nothing to split it by.
      await tx.salesReturn.update({ where: { id: ret.id }, data: { taxAmount: '0.01' } });
      await tx.$executeRawUnsafe(dataSql());
    });
    expect(error.message).toMatch(/sales_return_net_values: sales return lines do not add up to the header/);
    expect(error.message).toContain(returnNumber);
  });

  it('allocateInvoiceAdjustments gives the header the invoice posts (potongan, biaya lain, PPN, PPh)', async () => {
    await inWorld(async (tx, w) => {
      const doc = await deliver(tx, w, DAY, [{ qty: 30 }, { qty: 70 }, { qty: 11 }]);
      const invoice = await invoiceDelivery(tx, w, DAY, doc, {
        rate: 0, rates: [12_345.67, 9_999.99, 3_333.33], taxPct: 11, pphPct: 2, potongan: 1_000_000.01, biayaLain: 125_000,
      });
      const lines = await tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice.id }, orderBy: { id: 'asc' } });
      const inv = allocateInvoiceAdjustments({
        lines: lines.map((l) => ({ amount: l.amount.toString(), taxPct: l.taxPct.toString(), pphPct: l.pphPct.toString() })),
        potongan: invoice.potongan.toString(), biayaLain: invoice.biayaLain.toString(),
      });
      expect(inv.grandTotal.toFixed(2)).toBe(invoice.grandTotal.toFixed(2));
      const je = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${invoice.invoiceNumber}` }, include: { items: true } });
      const taxOutput = await systemAccounts.getAccount('TAX_OUTPUT');
      const pph = await tx.account.findFirstOrThrow({ where: { accountNumber: '1.5.4' } });
      const on = (accountId: string, side: 'debit' | 'credit') =>
        je.items.filter((i) => i.accountId === accountId).reduce((s, i) => s.plus(i[side].toString()), new Decimal(0)).toFixed(2);
      const sumOf = (k: 'taxAmount' | 'pphAmount' | 'adjustmentShare') => inv.lines.reduce((s, l) => s.plus(l[k]), new Decimal(0)).toFixed(2);
      expect(sumOf('taxAmount')).toBe(on(taxOutput.id, 'credit'));
      expect(sumOf('pphAmount')).toBe(on(pph.id, 'debit'));
      expect(sumOf('adjustmentShare')).toBe('-875000.01');
      // Revenue after the header adjustments = Σ net amount.
      const revenue = je.items.filter((i) => i.credit.gt(0) && i.accountId !== taxOutput.id)
        .reduce((s, i) => s.plus(i.credit.toString()), new Decimal(0));
      expect(inv.lines.reduce((s, l) => s.plus(l.netAmount), new Decimal(0)).toFixed(2)).toBe(revenue.toFixed(2));
    });
  });

  it('has the new columns', async () => {
    const rows = await prisma.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND ((table_name = 'sales_return_items' AND column_name IN ('adjustment_share', 'net_amount', 'tax_amount', 'pph_amount'))
           OR (table_name = 'sales_returns' AND column_name = 'pph_amount'))
       ORDER BY table_name, column_name`;
    expect(rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
      'sales_return_items.adjustment_share', 'sales_return_items.net_amount', 'sales_return_items.pph_amount',
      'sales_return_items.tax_amount', 'sales_returns.pph_amount',
    ]);
  });
});
