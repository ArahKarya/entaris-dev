/**
 * Integration test: data part of the partial billing migration (E5-R12, PR-7.9a). The SQL is read
 * from prisma/migrations/20261130500000_purchase_partial_billing/migration.sql (its
 * purchase-partial-billing-data markers) and run inside a rollback transaction on STTs billed here
 * by the live submit, which does not write the new columns yet:
 * - an invoice line on an STT line covers the STT quantity (refaksi included), is final and
 *   reversed round(qty x locked cost, 2), equal to the 2.2.3 debit of its journal;
 * - qty_invoiced per STT line and billing_status per STT (Unbilled / Partial / Billed), the same
 *   as receiptBillingStatus in services/purchaseBilling.ts;
 * - a cancelled invoice whose line still holds the link is not counted;
 * - run twice: the same values;
 * - two active invoice lines on one STT line: RAISE naming the STT; invoiced past the quantity: RAISE.
 * Also findValueBaselineNotes gives one row per STT movement when two invoices bill its line.
 * Fiscal year 2204.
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
import {
  assertApClean, createPurchaseFlowWorld, invoiceReceipt, journalLinesByRole, receiveGoods, type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { receiptBillingStatus } from '../../services/purchaseBilling';
import { findValueBaselineNotes } from '../../services/inventory/valueBaselineSql';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2204;
const DAY = `${YEAR}-03-10`;

const MIGRATION = join(__dirname, '../../../prisma/migrations/20261130500000_purchase_partial_billing/migration.sql');
const BEGIN = '-- purchase-partial-billing-data:begin';
const END = '-- purchase-partial-billing-data:end';

/** The DO block between the markers: the one source of the backfill SQL. */
function dataSql(): string {
  const text = readFileSync(MIGRATION, 'utf8');
  const sql = text.slice(text.indexOf(BEGIN) + BEGIN.length, text.indexOf(END)).trim();
  if (!sql.startsWith('DO ')) throw new Error('purchase-partial-billing data part is not a single DO block');
  return sql;
}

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

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
      } finally {
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Runs `fn` in a transaction that must fail; returns the error (the ledger is checked before `fn` raises). */
async function failing(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>): Promise<Error> {
  let caught: unknown;
  try {
    await prisma.$transaction(async (tx) => {
      const w = await createPurchaseFlowWorld(tx, YEAR);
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

const str = (v: { toString(): string } | null) => (v === null ? null : v.toString());

/** The billing columns of the invoice lines on the given STT lines, keyed by STT line id. */
async function invoiceLines(tx: Tx, griIds: string[]) {
  const rows = await tx.purchaseInvoiceItem.findMany({
    where: { goodsReceiptItemId: { in: griIds } },
    select: { goodsReceiptItemId: true, purchaseInvoiceId: true, isFinalBilling: true, receiptQtyCovered: true, accrualReversed: true },
    orderBy: { purchaseInvoiceId: 'asc' },
  });
  return rows.map((r) => ({ ...r, receiptQtyCovered: str(r.receiptQtyCovered), accrualReversed: str(r.accrualReversed) }));
}

/** billing_status of each STT and qty_invoiced of its lines, with the status receiptBillingStatus gives. */
async function receipts(tx: Tx, ids: string[]) {
  const rows = await tx.goodsReceipt.findMany({
    where: { id: { in: ids } },
    select: { id: true, billingStatus: true, items: { select: { id: true, quantity: true, qtyInvoiced: true, qtyReturnedUnbilled: true }, orderBy: { id: 'asc' } } },
  });
  return new Map(rows.map((r) => [r.id, {
    billingStatus: r.billingStatus,
    rule: receiptBillingStatus(r.items.map((i) => ({
      quantity: new Decimal(i.quantity.toString()), qtyInvoiced: new Decimal(i.qtyInvoiced.toString()),
      qtyReturnedUnbilled: new Decimal(i.qtyReturnedUnbilled.toString()),
    }))),
    qtyInvoiced: Object.fromEntries(r.items.map((i) => [i.id, i.qtyInvoiced.toString()])),
  }]));
}

d('purchase partial billing migration data (E5-R12)', () => {
  it('backfills covered quantity, reversed accrual, qty_invoiced and billing_status; a second run changes nothing', async () => {
    await inWorld(async (tx, w) => {
      // A: two lines, only the first billed -> Partial.
      const a = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 1000, lockedUnitCost: 5000 }, { qty: 500, lockedUnitCost: 2000 }] });
      const [a1, a2] = a.lines;
      const piA = await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: a1!.id, qty: 1000, rate: 5100 }] });
      // B: refaksi (290 of 300 kg billed) at an odd locked cost -> covers 300, Billed.
      const b = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 300, lockedUnitCost: 1333.333333 }] });
      const piB = await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: b.lines[0]!.id, qty: 290, rate: 1400 }] });
      // C: billed then cancelled; its line keeps the link as an older cancel left it -> Unbilled.
      const c = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 200, lockedUnitCost: 1000 }] });
      const piC = await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: c.lines[0]!.id, qty: 200, rate: 1000 }] });
      await cancelPurchaseInvoiceInTx(tx, piC.id);
      await tx.purchaseInvoiceItem.updateMany({ where: { purchaseInvoiceId: piC.id }, data: { goodsReceiptItemId: c.lines[0]!.id } });
      // D: never billed.
      const dd = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 50, lockedUnitCost: 1000 }] });

      const griIds = [a1!.id, a2!.id, b.lines[0]!.id, c.lines[0]!.id, dd.lines[0]!.id];
      const sttIds = [a.id, b.id, c.id, dd.id];
      // The 7.9a submit does not write the new columns.
      expect((await invoiceLines(tx, griIds)).every((l) => !l.isFinalBilling && l.receiptQtyCovered === null && l.accrualReversed === null)).toBe(true);

      await tx.$executeRawUnsafe(dataSql());

      const lines = await invoiceLines(tx, griIds);
      expect(lines.map(({ purchaseInvoiceId, ...l }) => ({ pi: purchaseInvoiceId, ...l }))).toEqual(expect.arrayContaining([
        { pi: piA.id, goodsReceiptItemId: a1!.id, isFinalBilling: true, receiptQtyCovered: '1000', accrualReversed: '5000000' },
        { pi: piB.id, goodsReceiptItemId: b.lines[0]!.id, isFinalBilling: true, receiptQtyCovered: '300', accrualReversed: '400000' },
        { pi: piC.id, goodsReceiptItemId: c.lines[0]!.id, isFinalBilling: false, receiptQtyCovered: null, accrualReversed: null },
      ]));
      expect(lines).toHaveLength(3);
      // What the line reversed is what its journal debited on 2.2.3.
      for (const pi of [piA, piB]) {
        const reversed = lines.filter((l) => l.purchaseInvoiceId === pi.id).reduce((s, l) => s.plus(l.accrualReversed!), new Decimal(0));
        expect(reversed.toFixed(2)).toBe((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'ACCRUED_PAYABLE')).debit.toFixed(2));
      }

      const stts = await receipts(tx, sttIds);
      expect(stts.get(a.id)).toMatchObject({ billingStatus: 'Partial', qtyInvoiced: { [a1!.id]: '1000', [a2!.id]: '0' } });
      expect(stts.get(b.id)).toMatchObject({ billingStatus: 'Billed', qtyInvoiced: { [b.lines[0]!.id]: '300' } });
      expect(stts.get(c.id)).toMatchObject({ billingStatus: 'Unbilled', qtyInvoiced: { [c.lines[0]!.id]: '0' } });
      expect(stts.get(dd.id)).toMatchObject({ billingStatus: 'Unbilled', qtyInvoiced: { [dd.lines[0]!.id]: '0' } });
      for (const s of stts.values()) expect(s.billingStatus).toBe(s.rule);

      // A second run changes nothing.
      await tx.$executeRawUnsafe(dataSql());
      expect(await invoiceLines(tx, griIds)).toEqual(lines);
      expect(await receipts(tx, sttIds)).toEqual(stts);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('raises when an STT line is on two active invoices, naming the STT', async () => {
    let sttNumber = '';
    const error = await failing(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 1000 }] });
      const other = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 1000 }] });
      await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: stt.lines[0]!.id, qty: 100, rate: 1000 }] });
      const second = await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: other.lines[0]!.id, qty: 100, rate: 1000 }] });
      // As the unique constraint used to forbid: the second invoice's line moved onto the first STT line.
      await tx.purchaseInvoiceItem.updateMany({ where: { purchaseInvoiceId: second.id }, data: { goodsReceiptItemId: stt.lines[0]!.id } });
      sttNumber = stt.sttNumber;
      await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
      await tx.$executeRawUnsafe(dataSql());
    });
    expect(error.message).toMatch(/STT line\(s\) on more than one active purchase invoice/);
    expect(error.message).toContain(sttNumber);
  });

  it('raises when an STT line ends up invoiced past its quantity', async () => {
    let sttNumber = '';
    const error = await failing(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 1000 }] });
      await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: stt.lines[0]!.id, qty: 100, rate: 1000 }] });
      await tx.goodsReceiptItem.update({ where: { id: stt.lines[0]!.id }, data: { qtyReturnedUnbilled: 1 } });
      sttNumber = stt.sttNumber;
      await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
      await tx.$executeRawUnsafe(dataSql());
    });
    expect(error.message).toMatch(/STT line\(s\) invoiced past their quantity/);
    expect(error.message).toContain(sttNumber);
  });
});

d('findValueBaselineNotes with an STT line on two invoices', () => {
  it('names one revised invoice per STT movement, not one per invoice line', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 1000 }] });
      const other = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 1000 }] });
      // At the locked cost: no Revaluation adjusts the movement.
      const first = await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: stt.lines[0]!.id, qty: 100, rate: 1000 }] });
      const second = await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: other.lines[0]!.id, qty: 100, rate: 1000 }] });
      await tx.purchaseInvoiceItem.updateMany({ where: { purchaseInvoiceId: second.id }, data: { goodsReceiptItemId: stt.lines[0]!.id } });
      // An old revision overwrote the STT movement's total and wrote its journal by narration only.
      await tx.stockMovement.update({ where: { id: stt.lines[0]!.stockMovementId! }, data: { totalValue: 110_000 } });
      for (const [i, pi] of [first, second].entries()) {
        await tx.journalEntry.create({
          data: {
            entryNumber: `IT-PBM-JV-${pi.invoiceNumber}-${i}`, date: new Date(`${DAY}T00:00:00.000Z`), status: 'Submitted', fiscalYearId: w.fyId,
            createdBy: w.userId, narration: `Revisi harga ${pi.invoiceNumber} (${w.supplierA.name}): harga dikoreksi Supplier`,
          },
        });
      }

      const rows = (await findValueBaselineNotes(tx)).revisedInvoices.filter((r) => r.movementNumber === stt.lines[0]!.stockMovement!.movementNumber);
      const expected = [first.invoiceNumber, second.invoiceNumber].sort()[0];
      expect(rows.map((r) => [r.invoiceNumber, r.delta.toFixed(2)])).toEqual([[expected, '10000.00']]);

      // Put the movement back before the ledger invariant is checked.
      await tx.stockMovement.update({ where: { id: stt.lines[0]!.stockMovementId! }, data: { totalValue: 100_000 } });
    });
  });
});
