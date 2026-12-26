/**
 * Integration test: a sales return posts the net invoice values (E4-R5) into the warehouse its
 * delivery note shipped from (E4-R6), PR-8.R2:
 * - E4-R5 acceptance: an invoice of 10 jt with PPN 1,1 jt and a potongan of 1 jt, returned whole:
 *   DR Retur 9 jt, DR PPN 1,1 jt, CR AR 10,1 jt, no credit; with PPh 0,2 jt instead of the potongan:
 *   DR Retur 10 jt, DR PPN 1,1 jt, CR AR 10,9 jt, CR 1.5.4 0,2 jt, no credit. The preview route and
 *   the amount of a return queued for approval give the same values;
 * - E4-R6 acceptance: delivery note from warehouse A, invoice line on warehouse B: the return goes
 *   back to A; a line without a delivery note and without a warehouse, restocked: 400;
 * - returning a two-line invoice with rounded PPN, potongan and biaya lain in two steps closes it at
 *   exactly 0 and takes back exactly its revenue and PPN;
 * - a whole return of an invoice settled by an Uang Muka application: credit = the money received,
 *   not refused; a value past the outstanding plus the money received is refused, and a cancelled
 *   Receive (its allocation kept with is_cancelled) is not money received;
 * - an invoice from before per-line PPN (header tax_pct, lines at 0, the PPN booked as revenue)
 *   returned whole: DR Retur 11,1 jt, CR AR 11,1 jt, closed at 0; an invoice whose grand total does
 *   not match its lines is refused.
 * Every case ends with assertLedgerInvariant (stock from seedStock) and assertArApClean.
 * Fiscal year 2317.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { createSalesFlowWorld, deliver, invoiceDelivery, type InvoiceDeliveryOptions, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { salesReturnAccount } from '../../services/ledger/systemRoleAccounts';
import { submitSalesReturnInTx, type SubmitSalesReturnInput } from '../../services/salesReturnSubmit';
import {
  SALES_RETURN_EXCEEDS_RECEIVED, SALES_RETURN_INVOICE_TOTAL_MISMATCH, SALES_RETURN_WAREHOUSE_REQUIRED,
} from '../../services/salesReturnPlan';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { BusinessError } from '../../utils/errors';
import { businessDayOf } from '../../utils/businessDate';
import salesReturnsRouter from '../../routes/salesReturns';
import salesRouter from '../../routes/sales';
import customerDepositsRouter from '../../routes/customerDeposits';
import paymentsRouter from '../../routes/payments';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
/** Unique fixture year of this file (plan step 8 §6.3). */
const YEAR = 2317;
const DAY = `${YEAR}-05-10`;
const JT = 1_000_000;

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

interface World extends SalesFlowWorld {
  cashId: string;
  customerDepositId: string;
  /** Holds approval.bypass: posts directly. */
  poster: { userId: string; role: string };
}

/** The sales flow world, 1.000 kg in warehouse A (seedStock), a cash account and a leaf Uang Muka Customer account. */
async function world(tx: Tx): Promise<World> {
  const w = await createSalesFlowWorld(tx, YEAR);
  await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 1_000, avg: 1_000, date: `${YEAR}-05-01` });
  const cash = await tx.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
  if (!cash) throw new Error('No cash account (1.1.x) configured.');
  const deposit = await tx.account.create({
    data: { name: 'IT-SRN Uang Muka Customer', accountNumber: `IT-SRN-CDEP-${Date.now()}`, accountType: 'LIABILITY', rootType: 'LIABILITY' },
  });
  await tx.systemAccountMapping.deleteMany({ where: { role: 'CUSTOMER_DEPOSIT' } });
  await tx.systemAccountMapping.create({ data: { role: 'CUSTOMER_DEPOSIT', accountId: deposit.id } });
  systemAccounts.invalidateCache();
  const poster = await createCapUser(tx, ['approval.bypass']);
  return { ...w, cashId: cash.id, customerDepositId: deposit.id, poster };
}

/** Runs fn in a rollback transaction (route handlers see it), then checks the stock book and the Customer's subledgers. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>, opts: { invariants?: boolean } = {}) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await world(tx);
        await fn(tx, w);
        if (opts.invariants !== false) {
          await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
          await assertArApClean(tx, [w.customer.id]);
        }
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Delivers `qtys` from warehouse A (one line each) and bills them with `opts`; the invoice lines in delivery order. */
async function billed(tx: Tx, w: World, qtys: number[], opts: InvoiceDeliveryOptions) {
  const doc = await deliver(tx, w, DAY, qtys.map((qty) => ({ qty })));
  const invoice = await invoiceDelivery(tx, w, DAY, doc, opts);
  const rows = await tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice.id } });
  const lines = doc.items.map((l) => rows.find((r) => r.deliveryOrderItemId === l.id)!);
  return { invoice, lines };
}

function returnBody(invoiceId: string, lines: { id: string }[], qtys: number[], extra: Partial<SubmitSalesReturnInput['items'][number]> = {}): SubmitSalesReturnInput {
  return {
    salesInvoiceId: invoiceId, date: DAY,
    items: lines.map((l, i) => ({ salesInvoiceItemId: l.id, quantity: qtys[i]!, restock: true, ...extra })),
  };
}

/** Σ debit and Σ credit of the journal's lines per account id, as fixed strings. */
async function journalByAccount(tx: Tx, entryNumber: string): Promise<Map<string, { debit: string; credit: string }>> {
  const je = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber }, include: { items: true } });
  const sums = new Map<string, { debit: Decimal; credit: Decimal }>();
  for (const i of je.items) {
    const s = sums.get(i.accountId) ?? { debit: new Decimal(0), credit: new Decimal(0) };
    sums.set(i.accountId, { debit: s.debit.plus(i.debit.toString()), credit: s.credit.plus(i.credit.toString()) });
  }
  return new Map([...sums].map(([k, v]) => [k, { debit: v.debit.toFixed(2), credit: v.credit.toFixed(2) }]));
}

async function accounts(tx: Tx) {
  const [retur, taxOutput, ar, pph] = await Promise.all([
    salesReturnAccount(tx), systemAccounts.getAccount('TAX_OUTPUT'), systemAccounts.getAccount('AR'),
    tx.account.findFirstOrThrow({ where: { accountNumber: '1.5.4' } }),
  ]);
  return { retur: retur.id, taxOutput: taxOutput.id, ar: ar.id, pph: pph.id };
}

async function invoiceState(tx: Tx, id: string) {
  const row = await tx.salesInvoice.findUniqueOrThrow({ where: { id } });
  return { status: row.status, outstanding: row.outstanding.toFixed(2) };
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof BusinessError) return e.code;
    throw e;
  }
  throw new Error('expected a BusinessError');
}

const money = (n: number) => n.toFixed(2);

async function ensureOpenToday(tx: Tx) {
  const today = new Date();
  const open = await tx.fiscalYear.findFirst({ where: { startDate: { lte: today }, endDate: { gte: today }, isClosed: false } });
  if (!open) await createFiscalYear(tx, { year: Number(businessDayOf(today).slice(0, 4)) });
}

d('sales return net values (E4-R5/E4-R6)', () => {
  it('the invoice detail lists its returns with the part that settled it (UI audit finding 6)', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [100], { rate: 10_000 });
      await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [40]), w.poster.userId);
      const { body } = await callRoute(salesRouter, 'get', '/:id', { params: { id: invoice.id } });
      expect(body.salesReturns).toHaveLength(1);
      expect(body.salesReturns[0]).toMatchObject({ status: 'Submitted', returnNumber: expect.any(String) });
      expect(Number(body.salesReturns[0].arReducedAmount)).toBe(Number(body.grandTotal) - Number(body.outstanding));
      const list = await callRoute(salesRouter, 'get', '/', { query: { search: invoice.invoiceNumber } });
      expect(list.body.data).toHaveLength(1);
      expect(list.body.data[0]).toMatchObject({ returnedAmount: Number(body.salesReturns[0].arReducedAmount).toFixed(2), adjustedAmount: '0.00' });
    });
  });

  it('E4-R5: potongan 1 jt, returned whole: DR Retur 9 jt, DR PPN 1,1 jt, CR AR 10,1 jt, no credit; preview and approval amount agree', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [100], { rate: 100_000, taxPct: 11, potongan: 1 * JT });
      expect(invoice.grandTotal.toFixed(2)).toBe(money(10.1 * JT));
      const body = returnBody(invoice.id, lines, [100]);

      const preview = await callRoute(salesReturnsRouter, 'post', '/preview', { body, ...w.poster });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body).toMatchObject({
        grossAmount: money(10 * JT), adjustment: money(-1 * JT), subtotal: money(9 * JT), taxAmount: money(1.1 * JT),
        pphAmount: '0.00', totalReturn: money(10.1 * JT), arReduce: money(10.1 * JT), credit: '0.00', residual: '0.00',
      });
      expect(preview.body.lines).toEqual([expect.objectContaining({
        salesInvoiceItemId: lines[0]!.id, amount: money(10 * JT), adjustmentShare: money(-1 * JT), netAmount: money(9 * JT),
        taxAmount: money(1.1 * JT), pphAmount: '0.00', total: money(10.1 * JT), warehouseId: w.warehouseA.id,
      })]);

      // A role without approval.bypass queues it at the preview's total.
      const requester = await createCapUser(tx, []);
      const queued = await callRoute(salesReturnsRouter, 'post', '/', { body, ...requester });
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
      expect(Number(queued.body.request.amount)).toBe(10.1 * JT);

      const ret = (await submitSalesReturnInTx(tx, body, w.poster.userId))!;
      expect(ret.totalReturn.toFixed(2)).toBe(money(10.1 * JT));
      expect(ret.creditCreatedAmount.toFixed(2)).toBe('0.00');
      expect(ret.customerDepositId).toBeNull();
      const a = await accounts(tx);
      expect(Object.fromEntries(await journalByAccount(tx, `JV-${ret.returnNumber}`))).toEqual({
        [a.retur]: { debit: money(9 * JT), credit: '0.00' },
        [a.taxOutput]: { debit: money(1.1 * JT), credit: '0.00' },
        [a.ar]: { debit: '0.00', credit: money(10.1 * JT) },
      });
      expect(await invoiceState(tx, invoice.id)).toEqual({ status: 'Paid', outstanding: '0.00' });
      const item = ret.items[0]!;
      expect([item.amount, item.adjustmentShare, item.netAmount, item.taxAmount, item.pphAmount].map((v) => v.toFixed(2)))
        .toEqual([money(10 * JT), money(-1 * JT), money(9 * JT), money(1.1 * JT), '0.00']);
    });
  });

  it('E4-R5: PPh 0,2 jt, returned whole: DR Retur 10 jt, DR PPN 1,1 jt, CR AR 10,9 jt, CR 1.5.4 0,2 jt, no credit', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [100], { rate: 100_000, taxPct: 11, pphPct: 2 });
      expect(invoice.grandTotal.toFixed(2)).toBe(money(10.9 * JT));
      const ret = (await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [100]), w.poster.userId))!;
      const a = await accounts(tx);
      expect(Object.fromEntries(await journalByAccount(tx, `JV-${ret.returnNumber}`))).toEqual({
        [a.retur]: { debit: money(10 * JT), credit: '0.00' },
        [a.taxOutput]: { debit: money(1.1 * JT), credit: '0.00' },
        [a.ar]: { debit: '0.00', credit: money(10.9 * JT) },
        [a.pph]: { debit: '0.00', credit: money(0.2 * JT) },
      });
      expect([ret.pphAmount, ret.totalReturn, ret.creditCreatedAmount].map((v) => v.toFixed(2))).toEqual([money(0.2 * JT), money(10.9 * JT), '0.00']);
      expect(await invoiceState(tx, invoice.id)).toEqual({ status: 'Paid', outstanding: '0.00' });
    });
  });

  it('E4-R6: the return goes back to the delivery note warehouse (A), not the invoice line warehouse (B)', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [10], { rate: 5_000 });
      // Invoice line on another warehouse than its delivery note: legacy data.
      await tx.salesInvoiceItem.update({ where: { id: lines[0]!.id }, data: { warehouseId: w.warehouseB.id } });
      const ret = (await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [4]), w.poster.userId))!;
      expect(ret.items[0]!.warehouseId).toBe(w.warehouseA.id);
      const movement = await tx.stockMovement.findUniqueOrThrow({ where: { id: ret.items[0]!.stockMovementId! } });
      expect(movement.warehouseId).toBe(w.warehouseA.id);
      const stock = await tx.inventoryStock.findMany({ where: { itemId: w.item.id }, orderBy: { warehouseId: 'asc' } });
      expect(stock.find((s) => s.warehouseId === w.warehouseB.id)?.currentStock.toNumber() ?? 0).toBe(0);
      expect(stock.find((s) => s.warehouseId === w.warehouseA.id)!.currentStock.toNumber()).toBe(1_000 - 10 + 4);

      // An override still wins.
      const second = (await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [1], { warehouseId: w.warehouseB.id }), w.poster.userId))!;
      expect(second.items[0]!.warehouseId).toBe(w.warehouseB.id);
    });
  });

  it('E4-R6: a restocked line without delivery note and without warehouse is refused with 400', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [10], { rate: 5_000 });
      // Legacy direct sale: no delivery note line, no warehouse.
      await tx.salesInvoiceItem.update({ where: { id: lines[0]!.id }, data: { deliveryOrderItemId: null, warehouseId: null } });
      const body = returnBody(invoice.id, lines, [4]);
      const preview = await callRoute(salesReturnsRouter, 'post', '/preview', { body, ...w.poster });
      expect(preview.status).toBe(400);
      expect(preview.body.code).toBe(SALES_RETURN_WAREHOUSE_REQUIRED);
      const posted = await callRoute(salesReturnsRouter, 'post', '/', { body, ...w.poster });
      expect(posted.status).toBe(400);
      expect(posted.body.code).toBe(SALES_RETURN_WAREHOUSE_REQUIRED);
      expect(await codeOf(submitSalesReturnInTx(tx, body, w.poster.userId))).toBe(SALES_RETURN_WAREHOUSE_REQUIRED);
      expect(await tx.salesReturn.count({ where: { salesInvoiceId: invoice.id } })).toBe(0);
      // The line is returnable once the user names a warehouse.
      const ret = await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [4], { warehouseId: w.warehouseB.id }), w.poster.userId);
      expect(ret!.items[0]!.warehouseId).toBe(w.warehouseB.id);
    });
  });

  it('two returns of a two-line invoice with rounded PPN, potongan and biaya lain close it at exactly 0', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [3, 7], { rate: 0, rates: [3_333.33, 1_428.57], taxPct: 11, potongan: 1_000.01, biayaLain: 250 });
      const invoiceJe = await journalByAccount(tx, `JV-${invoice.invoiceNumber}`);
      const a = await accounts(tx);
      const invoicePpn = invoiceJe.get(a.taxOutput)!.credit;
      const revenue = [...invoiceJe].filter(([id]) => id !== a.taxOutput).reduce((s, [, v]) => s.plus(v.credit), new Decimal(0));

      const first = (await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [1, 2]), w.poster.userId))!;
      expect((await invoiceState(tx, invoice.id)).status).toBe('PartiallyPaid');
      const second = (await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [2, 5]), w.poster.userId))!;
      expect(await invoiceState(tx, invoice.id)).toEqual({ status: 'Paid', outstanding: '0.00' });

      const both = [first, second];
      const sum = (f: (r: typeof first) => Decimal.Value) => both.reduce((s, r) => s.plus(f(r)), new Decimal(0)).toFixed(2);
      expect(sum((r) => r.totalReturn.toString())).toBe(invoice.grandTotal.toFixed(2));
      expect(sum((r) => r.taxAmount.toString())).toBe(invoicePpn);
      expect(sum((r) => r.subtotal.toString())).toBe(revenue.toFixed(2));
      expect(sum((r) => r.creditCreatedAmount.toString())).toBe('0.00');
      for (const r of both) {
        const je = await journalByAccount(tx, `JV-${r.returnNumber}`);
        expect(je.get(a.retur)!.debit).toBe(r.subtotal.toFixed(2));
        expect(je.get(a.taxOutput)!.debit).toBe(r.taxAmount.toFixed(2));
        expect(je.get(a.ar)!.credit).toBe(r.totalReturn.toFixed(2));
      }
      // Each invoice line's returns add up to its amount, its adjustment share and its PPN share.
      const items = await tx.salesReturnItem.findMany({ where: { salesReturnId: { in: both.map((r) => r.id) } } });
      for (const line of lines) {
        const own = items.filter((i) => i.salesInvoiceItemId === line.id);
        expect(own.reduce((s, i) => s.plus(i.amount.toString()), new Decimal(0)).toFixed(2)).toBe(line.amount.toFixed(2));
      }
      expect(items.reduce((s, i) => s.plus(i.adjustmentShare.toString()), new Decimal(0)).toFixed(2)).toBe('-750.01');
    });
  });

  it('a whole return of an invoice settled by an Uang Muka application gives a credit of the money received', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [100], { rate: 100_000 });
      const { payment: deposit } = await submitPaymentInTx(tx, {
        date: DAY, partyId: w.customer.id, paymentType: 'CustomerDeposit', accountId: w.cashId, amount: 10 * JT,
      }, w.poster.userId);
      // The apply is dated (PR-8.D1b) and may not be after today: apply on DAY with the clock there.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${DAY}T12:00:00+07:00`));
      const applied = await callRoute(customerDepositsRouter, 'post', '/apply', {
        body: { depositPaymentId: deposit.id, salesInvoiceId: invoice.id, amount: 10 * JT, date: DAY }, ...w.poster,
      }).finally(() => vi.useRealTimers());
      expect(applied.status, JSON.stringify(applied.body)).toBeLessThan(300);
      expect(await invoiceState(tx, invoice.id)).toEqual({ status: 'Paid', outstanding: '0.00' });

      const body = returnBody(invoice.id, lines, [100]);
      const preview = await callRoute(salesReturnsRouter, 'post', '/preview', { body, ...w.poster });
      expect(preview.body).toMatchObject({ totalReturn: money(10 * JT), arReduce: '0.00', credit: money(10 * JT), received: money(10 * JT) });
      const ret = (await submitSalesReturnInTx(tx, body, w.poster.userId))!;
      expect([ret.arReducedAmount, ret.creditCreatedAmount].map((v) => v.toFixed(2))).toEqual(['0.00', money(10 * JT)]);
      const credit = await tx.payment.findUniqueOrThrow({ where: { id: ret.customerDepositId! } });
      expect([credit.paymentType, credit.amount.toFixed(2)]).toEqual(['CustomerDeposit', money(10 * JT)]);
      const je = await journalByAccount(tx, `JV-${ret.returnNumber}`);
      expect(je.get(w.customerDepositId)).toEqual({ debit: '0.00', credit: money(10 * JT) });
    });
  });

  it('a partly paid invoice returned whole: AR down to 0, credit = the money received', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [100], { rate: 100_000 });
      await submitPaymentInTx(tx, { date: DAY, partyId: w.customer.id, paymentType: 'Receive', accountId: w.cashId, amount: 4 * JT }, w.poster.userId);
      const first = (await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [70]), w.poster.userId))!;
      expect([first.arReducedAmount, first.creditCreatedAmount].map((v) => v.toFixed(2))).toEqual([money(6 * JT), money(1 * JT)]);
      const second = (await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [30]), w.poster.userId))!;
      expect([second.arReducedAmount, second.creditCreatedAmount].map((v) => v.toFixed(2))).toEqual(['0.00', money(3 * JT)]);
    });
  });

  it('refuses a return value past the outstanding plus the money received (legacy outstanding)', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [100], { rate: 100_000 });
      await submitPaymentInTx(tx, { date: DAY, partyId: w.customer.id, paymentType: 'Receive', accountId: w.cashId, amount: 4 * JT }, w.poster.userId);
      // Legacy drift: the outstanding is 2 jt below what the payments left (6 jt).
      await tx.salesInvoice.update({ where: { id: invoice.id }, data: { outstanding: 4 * JT } });
      const body = returnBody(invoice.id, lines, [100]);
      expect(await codeOf(submitSalesReturnInTx(tx, body, w.poster.userId))).toBe(SALES_RETURN_EXCEEDS_RECEIVED);
      const preview = await callRoute(salesReturnsRouter, 'post', '/preview', { body, ...w.poster });
      expect(preview.status).toBe(400);
      expect(preview.body.code).toBe(SALES_RETURN_EXCEEDS_RECEIVED);
      expect(preview.body.error).toContain(invoice.invoiceNumber);
      // 8 of 10 jt fit: 4 jt AR, 4 jt credit.
      const ret = (await submitSalesReturnInTx(tx, returnBody(invoice.id, lines, [80]), w.poster.userId))!;
      expect([ret.arReducedAmount, ret.creditCreatedAmount].map((v) => v.toFixed(2))).toEqual([money(4 * JT), money(4 * JT)]);
    }, { invariants: false });
    // No invariants: the outstanding written by hand above breaks the AR subledger on purpose.
  });

  it('a cancelled Receive is not money received: its kept allocation does not raise the credit cap', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [100], { rate: 100_000 });
      const { payment } = await submitPaymentInTx(tx, {
        date: DAY, partyId: w.customer.id, paymentType: 'Receive', accountId: w.cashId, amount: 10 * JT,
      }, w.poster.userId);
      await ensureOpenToday(tx);
      const canceller = await createCapUser(tx, ['doc.cancel']);
      const cancelled = await callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: payment.id }, body: { reason: 'IT2317' }, ...canceller });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBeLessThan(300);
      expect(await tx.paymentAllocation.count({ where: { paymentId: payment.id, isCancelled: true } })).toBe(1);
      expect(await invoiceState(tx, invoice.id)).toEqual({ status: 'Submitted', outstanding: money(10 * JT) });
      // Legacy drift: the outstanding is 0 although nothing is received any more.
      await tx.salesInvoice.update({ where: { id: invoice.id }, data: { outstanding: 0 } });
      const body = returnBody(invoice.id, lines, [100]);
      const preview = await callRoute(salesReturnsRouter, 'post', '/preview', { body, ...w.poster });
      expect(preview.status).toBe(400);
      expect(preview.body.code).toBe(SALES_RETURN_EXCEEDS_RECEIVED);
      expect(await codeOf(submitSalesReturnInTx(tx, body, w.poster.userId))).toBe(SALES_RETURN_EXCEEDS_RECEIVED);
    }, { invariants: false });
    // No invariants: the outstanding written by hand above breaks the AR subledger on purpose.
  });

  it('an invoice from before per-line PPN returned whole takes its header PPN back from revenue and closes at 0', async () => {
    await inWorld(async (tx, w) => {
      // The legacy journal: AR 11,1 jt / revenue 11,1 jt (header PPN on the largest revenue account),
      // posted here as biaya lain, then the header rewritten to the legacy shape.
      const { invoice, lines } = await billed(tx, w, [100], { rate: 100_000, biayaLain: 1.1 * JT });
      await tx.salesInvoice.update({ where: { id: invoice.id }, data: { taxPct: 11, biayaLain: 0 } });
      expect(invoice.grandTotal.toFixed(2)).toBe(money(11.1 * JT));
      const body = returnBody(invoice.id, lines, [100]);

      const preview = await callRoute(salesReturnsRouter, 'post', '/preview', { body, ...w.poster });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body).toMatchObject({
        grossAmount: money(10 * JT), adjustment: money(1.1 * JT), subtotal: money(11.1 * JT), taxAmount: '0.00',
        totalReturn: money(11.1 * JT), arReduce: money(11.1 * JT), credit: '0.00',
      });
      const ret = (await submitSalesReturnInTx(tx, body, w.poster.userId))!;
      const a = await accounts(tx);
      expect(Object.fromEntries(await journalByAccount(tx, `JV-${ret.returnNumber}`))).toEqual({
        [a.retur]: { debit: money(11.1 * JT), credit: '0.00' },
        [a.ar]: { debit: '0.00', credit: money(11.1 * JT) },
      });
      expect(await invoiceState(tx, invoice.id)).toEqual({ status: 'Paid', outstanding: '0.00' });
    });
  });

  it('refuses a return on an invoice whose grand total does not match its lines', async () => {
    await inWorld(async (tx, w) => {
      const { invoice, lines } = await billed(tx, w, [100], { rate: 100_000, taxPct: 11 });
      // Corrupt header: no legacy tax_pct, yet the grand total is 1 jt above the lines.
      await tx.salesInvoice.update({ where: { id: invoice.id }, data: { grandTotal: 12.1 * JT, outstanding: 12.1 * JT } });
      const body = returnBody(invoice.id, lines, [10]);
      const preview = await callRoute(salesReturnsRouter, 'post', '/preview', { body, ...w.poster });
      expect(preview.status).toBe(400);
      expect(preview.body.code).toBe(SALES_RETURN_INVOICE_TOTAL_MISMATCH);
      expect(await codeOf(submitSalesReturnInTx(tx, body, w.poster.userId))).toBe(SALES_RETURN_INVOICE_TOTAL_MISMATCH);
      expect(await tx.salesReturn.count({ where: { salesInvoiceId: invoice.id } })).toBe(0);
    }, { invariants: false });
    // No invariants: the grand total written by hand above breaks the AR subledger on purpose.
  });
});
