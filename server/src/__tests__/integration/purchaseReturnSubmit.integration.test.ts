/**
 * Integration test: purchase return submit (Retur Pembelian, E5-R15, PR-7.12a2,
 * services/purchaseReturnSubmit.ts), through the real services on fixtures made here inside a
 * rollback transaction (helpers/purchaseFlowFixture.ts), fiscal year 2207:
 * - PRD acceptance at the average: STT 10.000 kg @5.000, PI 50 jt paid 30 jt, return 500 kg ->
 *   stock −500, CR Persediaan 2,5 jt, DR Hutang 2,5 jt, outstanding 17,5 jt; the invoice paid in
 *   full, another 500 kg -> DR Uang Muka Pembelian 2,5 jt, a Supplier credit Payment of 2,5 jt and
 *   the deposit balance +2,5 jt;
 * - average 5.200 against the invoice price 5.000 -> CR Persediaan 2,6 jt, DR Hutang 2,5 jt, DR 5.11
 *   0,1 jt;
 * - a return from an STT not billed -> DR Hutang Belum Ditagih, and the next invoice reverses only
 *   the accrual left;
 * - partial 600 kg, 100 kg returned from that invoice, the closing 400 kg billing is accepted and
 *   Hutang Belum Ditagih of the line ends at 0;
 * - an STT billed in full, 500 kg returned from its invoice -> nothing left to bill, still Billed;
 * - partial 600 then final 380 with 20 kg refaksi, 50 kg back from each -> DR Hutang = 50 x the
 *   value per physical kg of that line;
 * - a return dated before its invoice or STT -> 400 PURCHASE_RETURN_BEFORE_SOURCE;
 * - refusals: quantity over what is left per source, a line twice, two sources, customer-owned goods,
 *   a service line, too little stock in the warehouse, a closed period;
 * - lock order against a Pay to the same Supplier: the Pay locks the Supplier's open invoices before
 *   its PAY number and the AP account row, the order a return takes them in (the race with committed
 *   fixtures is PR-7.12b's).
 * Every scenario ends with assertLedgerInvariant, a clean AP subledger and clean Hutang Belum
 * Ditagih / Uang Muka Pembelian checks (PR-7.9e) for the Supplier.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { bookOf, glBalance } from '../helpers/salesFlowFixture';
import {
  assertApClean, createPurchaseFlowWorld, createPurchaseLineAccount, invoicePayload, invoiceReceipt, journalLinesByRole,
  payPurchaseInvoices, piServiceLine, receiveGoods, type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { systemAccounts, mappedAccount } from '../../services/systemAccounts';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { postOutbound } from '../../services/inventory/inventoryLedger';
import { findInventoryGlDiffs, isInventoryGlBreak } from '../../services/inventory/inventoryGlCheck';
import {
  findAccruedPayableDiffs, findVendorDepositCounterDiffs, findVendorDepositDiffs,
} from '../../services/purchasing/purchaseSubledgerCheck';
import { STOCK_INSUFFICIENT } from '../../services/inventory/stockLocks';
import { PERIOD_CLOSED } from '../../utils/periodGuard';
import {
  PURCHASE_RETURN_BEFORE_SOURCE, PURCHASE_RETURN_CUSTOMER_OWNED, PURCHASE_RETURN_DUPLICATE_LINE, PURCHASE_RETURN_OVER_INVOICE,
  PURCHASE_RETURN_OVER_UNBILLED, PURCHASE_RETURN_SERVICE_LINE, PURCHASE_RETURN_SOURCE,
  submitPurchaseReturnInTx, type SubmitPurchaseReturnInput,
} from '../../services/purchaseReturnSubmit';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 7 §6.3). */
const YEAR = 2207;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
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

/** The purchase-side checks of PR-7.9e and the AP subledger, for the world's Supplier A. */
async function assertPurchaseChecksClean(tx: Tx, w: PurchaseFlowWorld): Promise<void> {
  await assertApClean(tx, [w.supplierA.id]);
  const scope = { partyIds: [w.supplierA.id] };
  expect(await findAccruedPayableDiffs(tx, scope)).toEqual([]);
  expect(await findVendorDepositDiffs(tx, scope)).toEqual([]);
  expect(await findVendorDepositCounterDiffs(tx, scope)).toEqual([]);
}

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
        await assertPurchaseChecksClean(tx, w);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Runs fn in a savepoint, so a refusal leaves the test transaction usable. */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<{ code?: string; status?: number; message: string }> {
  await tx.$executeRawUnsafe('SAVEPOINT purchase_return_refusal');
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT purchase_return_refusal');
    const err = e as { code?: string; status?: number; message: string };
    return { code: err.code, status: err.status, message: err.message };
  }
  throw new Error('expected a refusal');
}

type ReturnLineRef = { id: string; qty: number };

function fromInvoice(tx: Tx, w: PurchaseFlowWorld, input: { day: string; invoiceId: string; lines: ReturnLineRef[] }) {
  return submitPurchaseReturnInTx(tx, {
    date: input.day, purchaseInvoiceId: input.invoiceId,
    items: input.lines.map((l) => ({ purchaseInvoiceItemId: l.id, quantity: l.qty })), reason: 'Barang rusak',
  }, w.userId);
}

function fromReceipt(tx: Tx, w: PurchaseFlowWorld, input: { day: string; receiptId: string; lines: ReturnLineRef[] }) {
  return submitPurchaseReturnInTx(tx, {
    date: input.day, goodsReceiptId: input.receiptId,
    items: input.lines.map((l) => ({ goodsReceiptItemId: l.id, quantity: l.qty })), reason: 'Barang rusak',
  }, w.userId);
}

/** Σ debit / credit of JV-<RB> on the role's account(s), as 2-dp strings. */
async function rbLine(tx: Tx, returnNumber: string, role: string) {
  const s = await journalLinesByRole(tx, `JV-${returnNumber}`, role);
  return { debit: money(s.debit), credit: money(s.credit) };
}

/** Σ debit / credit of JV-<RB> on one account. */
async function rbAccount(tx: Tx, returnNumber: string, accountId: string) {
  const s = await tx.journalItem.aggregate({ where: { journalEntry: { entryNumber: `JV-${returnNumber}` }, accountId }, _sum: { debit: true, credit: true } });
  return { debit: money(s._sum.debit?.toString() ?? 0), credit: money(s._sum.credit?.toString() ?? 0) };
}

/** Ledger credit − debit of the Supplier on the ACCRUED_PAYABLE account. */
async function accruedOf(tx: Tx, partyId: string): Promise<string> {
  const account = await mappedAccount(tx, 'ACCRUED_PAYABLE');
  const s = await tx.accountingLedgerEntry.aggregate({ where: { accountId: account.id, partyId, isCancelled: false }, _sum: { debit: true, credit: true } });
  return money(new Decimal(s._sum.credit?.toString() ?? 0).minus(s._sum.debit?.toString() ?? 0));
}

async function invoiceState(tx: Tx, id: string) {
  const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id }, include: { items: true } });
  return { outstanding: money(pi.outstanding.toString()), status: pi.status, items: pi.items };
}

/** Book value of the item against the GL of its own inventory account, less stock seeded without a journal. */
async function expectBookIsGl(tx: Tx, w: PurchaseFlowWorld, seededValue = 0) {
  const book = await bookOf(tx, w.item.id);
  expect(money(await glBalance(tx, w.accounts.inventory.id))).toBe(money(new Decimal(book.value).minus(seededValue)));
  return book;
}

/** STT of `qty` kg @5.000 and its line id. */
async function receive(tx: Tx, w: PurchaseFlowWorld, qty: number, cost = 5_000, md = '03-02') {
  const stt = await receiveGoods(tx, w, { day: day(md), lines: [{ qty, lockedUnitCost: cost }] });
  return { ...stt, lineId: stt.lines[0].id };
}

/**
 * The tx with every raw statement and account row update recorded in call order: 'pi-lock' (the
 * purchase_invoices FOR UPDATE), 'advisory' (a document number lock) and 'ap-update'.
 */
function recordLocks(tx: Tx, apAccountId: string): { tx: Tx; events: string[] } {
  const events: string[] = [];
  const raw = (sql: unknown) => {
    const text = Array.isArray(sql) ? sql.join('?') : String(sql);
    if (/FROM purchase_invoices[\s\S]*FOR UPDATE/.test(text)) events.push('pi-lock');
    else if (text.includes('pg_advisory_xact_lock')) events.push('advisory');
  };
  const account = new Proxy(tx.account, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key !== 'update') return typeof value === 'function' ? value.bind(target) : value;
      return (args: { where: { id?: string } }) => {
        if (args.where.id === apAccountId) events.push('ap-update');
        return target.update(args as never);
      };
    },
  });
  const proxy = new Proxy(tx, {
    get(target, key, receiver) {
      if (key === 'account') return account;
      const value = Reflect.get(target, key, receiver);
      if ((key === '$queryRaw' || key === '$executeRaw') && typeof value === 'function') {
        return (sql: unknown, ...rest: unknown[]) => { raw(sql); return value.call(target, sql, ...rest); };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { tx: proxy, events };
}

d('purchase return submit', () => {
  it('PRD acceptance at the average: AP first, then a Supplier credit once the invoice is paid', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, 10_000);
      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 10_000, rate: 5_000 }] });
      await payPurchaseInvoices(tx, w, { day: day('03-06'), amount: 30 * JT });
      const piLine = (await invoiceState(tx, pi.id)).items[0];

      const rb = await fromInvoice(tx, w, { day: day('03-10'), invoiceId: pi.id, lines: [{ id: piLine.id, qty: 500 }] });
      expect(rb.returnNumber).toMatch(new RegExp(`^RB-${YEAR}03-\\d{4}$`));
      expect((await bookOf(tx, w.item.id)).stock).toBe('9500.000');
      expect(await rbAccount(tx, rb.returnNumber, w.accounts.inventory.id)).toEqual({ debit: '0.00', credit: '2500000.00' });
      expect(await rbLine(tx, rb.returnNumber, 'AP')).toEqual({ debit: '2500000.00', credit: '0.00' });
      expect(await rbAccount(tx, rb.returnNumber, w.accounts.ppv.id)).toEqual({ debit: '0.00', credit: '0.00' });
      expect(await invoiceState(tx, pi.id)).toMatchObject({ outstanding: '17500000.00', status: 'PartiallyPaid' });
      expect([money(rb.apReducedAmount.toString()), money(rb.creditCreatedAmount.toString()), money(rb.inventoryCredit.toString()), money(rb.varianceAmount.toString())])
        .toEqual(['2500000.00', '0.00', '2500000.00', '0.00']);
      const out = await tx.stockMovement.findUniqueOrThrow({ where: { id: rb.items[0].stockMovementId! } });
      expect([out.movementType, out.referenceType, out.referenceNumber, out.sourceMovementId]).toEqual(['Out', 'PurchaseReturn', rb.returnNumber, stt.lines[0].stockMovementId]);
      expect([money(rb.items[0].apUnitValue.toString()), money(rb.items[0].outValue.toString())]).toEqual(['5000.00', '2500000.00']);
      const journal = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${rb.returnNumber}` } });
      expect(journal.sourceType).toBe('SYSTEM_DOC');

      // The rest paid: the next 500 kg cannot lower the outstanding and becomes a Supplier credit.
      await payPurchaseInvoices(tx, w, { day: day('03-11'), amount: 17.5 * JT });
      const rb2 = await fromInvoice(tx, w, { day: day('03-12'), invoiceId: pi.id, lines: [{ id: piLine.id, qty: 500 }] });
      expect(await rbLine(tx, rb2.returnNumber, 'VENDOR_DEPOSIT')).toEqual({ debit: '2500000.00', credit: '0.00' });
      expect(await rbLine(tx, rb2.returnNumber, 'AP')).toEqual({ debit: '0.00', credit: '0.00' });
      const depositLine = await tx.journalItem.findFirstOrThrow({
        where: { journalEntry: { entryNumber: `JV-${rb2.returnNumber}` }, accountId: (await mappedAccount(tx, 'VENDOR_DEPOSIT')).id },
      });
      expect(depositLine.partyId).toBe(w.supplierA.id);
      const credit = await tx.payment.findUniqueOrThrow({ where: { id: rb2.vendorDepositId! } });
      expect([credit.paymentType, money(credit.amount.toString()), credit.referenceNo, credit.journalEntryId]).toEqual(['VendorDeposit', '2500000.00', rb2.returnNumber, null]);
      expect(money((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).depositBalance.toString())).toBe('2500000.00');
      expect(await invoiceState(tx, pi.id)).toMatchObject({ outstanding: '0.00', status: 'Paid' });

      await expectBookIsGl(tx, w);
      const gl = await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] });
      expect(gl.accounts.filter(isInventoryGlBreak)).toEqual([]);
    });
  });

  it('average 5.200 against the invoice price 5.000: the difference goes to 5.11', async () => {
    await inWorld(async (tx, w) => {
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 10_000, avg: 5_400, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });
      const stt = await receive(tx, w, 10_000);
      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 10_000, rate: 5_000 }] });
      expect((await bookOf(tx, w.item.id)).average).toBe('5200.000000');
      const piLine = (await invoiceState(tx, pi.id)).items[0];

      const rb = await fromInvoice(tx, w, { day: day('03-10'), invoiceId: pi.id, lines: [{ id: piLine.id, qty: 500 }] });
      expect(await rbAccount(tx, rb.returnNumber, w.accounts.inventory.id)).toEqual({ debit: '0.00', credit: '2600000.00' });
      expect(await rbLine(tx, rb.returnNumber, 'AP')).toEqual({ debit: '2500000.00', credit: '0.00' });
      expect(await rbAccount(tx, rb.returnNumber, w.accounts.ppv.id)).toEqual({ debit: '100000.00', credit: '0.00' });
      expect(money(rb.varianceAmount.toString())).toBe('100000.00');
      expect((await invoiceState(tx, pi.id)).outstanding).toBe('47500000.00');
      await expectBookIsGl(tx, w, 54 * JT);
    });
  });

  it('a return from an STT not billed takes back Hutang Belum Ditagih; the next invoice reverses only what is left', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, 1_000);
      const rb = await fromReceipt(tx, w, { day: day('03-04'), receiptId: stt.id, lines: [{ id: stt.lineId, qty: 100 }] });
      expect(await rbLine(tx, rb.returnNumber, 'ACCRUED_PAYABLE')).toEqual({ debit: '500000.00', credit: '0.00' });
      expect(await rbAccount(tx, rb.returnNumber, w.accounts.inventory.id)).toEqual({ debit: '0.00', credit: '500000.00' });
      expect(money(rb.accrualReducedAmount.toString())).toBe('500000.00');
      const line = await tx.goodsReceiptItem.findUniqueOrThrow({ where: { id: stt.lineId }, include: { goodsReceipt: true } });
      expect([line.qtyReturnedUnbilled.toFixed(3), money(line.accrualReturned.toString()), line.goodsReceipt.billingStatus]).toEqual(['100.000', '500000.00', 'Unbilled']);
      expect(await accruedOf(tx, w.supplierA.id)).toBe('4500000.00');

      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 900, rate: 5_000 }] });
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'ACCRUED_PAYABLE')).debit)).toBe('4500000.00');
      expect(await accruedOf(tx, w.supplierA.id)).toBe('0.00');
      expect((await tx.goodsReceipt.findUniqueOrThrow({ where: { id: stt.id } })).billingStatus).toBe('Billed');

      const over = await refusal(tx, () => fromReceipt(tx, w, { day: day('03-06'), receiptId: stt.id, lines: [{ id: stt.lineId, qty: 1 }] }));
      expect(over.code).toBe(PURCHASE_RETURN_OVER_UNBILLED);
      await expectBookIsGl(tx, w);
    });
  });

  it('partial 600, 100 back from that invoice, the closing 400 is accepted and Hutang Belum Ditagih ends at 0', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, 1_000);
      const pi1 = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 600, rate: 5_000, billingMode: 'partial' }] });
      const rb = await fromInvoice(tx, w, { day: day('03-06'), invoiceId: pi1.id, lines: [{ id: (await invoiceState(tx, pi1.id)).items[0].id, qty: 100 }] });
      expect(await rbLine(tx, rb.returnNumber, 'AP')).toEqual({ debit: '500000.00', credit: '0.00' });
      expect((await invoiceState(tx, pi1.id)).outstanding).toBe('2500000.00');
      // A return from an invoice leaves the STT columns alone: 400 kg is still to bill.
      expect((await tx.goodsReceiptItem.findUniqueOrThrow({ where: { id: stt.lineId } })).qtyReturnedUnbilled.toFixed(3)).toBe('0.000');

      const pi2 = await invoiceReceipt(tx, w, { day: day('03-07'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 400, rate: 5_000, billingMode: 'final' }] });
      expect(money((await journalLinesByRole(tx, `JV-${pi2.invoiceNumber}`, 'ACCRUED_PAYABLE')).debit)).toBe('2000000.00');
      expect(await accruedOf(tx, w.supplierA.id)).toBe('0.00');
      expect((await tx.goodsReceipt.findUniqueOrThrow({ where: { id: stt.id } })).billingStatus).toBe('Billed');
      await expectBookIsGl(tx, w);
    });
  });

  it('an STT billed in full, 500 kg back from its invoice: nothing left to bill, still Billed', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, 1_000);
      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 1_000, rate: 5_000 }] });
      await fromInvoice(tx, w, { day: day('03-06'), invoiceId: pi.id, lines: [{ id: (await invoiceState(tx, pi.id)).items[0].id, qty: 500 }] });
      const line = await tx.goodsReceiptItem.findUniqueOrThrow({ where: { id: stt.lineId }, include: { goodsReceipt: true } });
      expect([line.qtyInvoiced.toFixed(3), line.qtyReturnedUnbilled.toFixed(3), line.goodsReceipt.billingStatus]).toEqual(['1000.000', '0.000', 'Billed']);
      const fromStt = await refusal(tx, () => fromReceipt(tx, w, { day: day('03-06'), receiptId: stt.id, lines: [{ id: stt.lineId, qty: 1 }] }));
      expect(fromStt.code).toBe(PURCHASE_RETURN_OVER_UNBILLED);
      await expectBookIsGl(tx, w);
    });
  });

  it('partial 600 then final 380 with refaksi, 50 kg back from each: valued per physical kg of the line', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, 1_000);
      const pi1 = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 600, rate: 5_000, billingMode: 'partial' }] });
      const pi2 = await invoiceReceipt(tx, w, { day: day('03-06'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 380, rate: 5_000, billingMode: 'final', refaksi: 20 }] });
      const [l1, l2] = [(await invoiceState(tx, pi1.id)).items[0], (await invoiceState(tx, pi2.id)).items[0]];
      expect(l2.receiptQtyCovered?.toFixed(3)).toBe('400.000');

      const rb1 = await fromInvoice(tx, w, { day: day('03-10'), invoiceId: pi1.id, lines: [{ id: l1.id, qty: 50 }] });
      const rb2 = await fromInvoice(tx, w, { day: day('03-10'), invoiceId: pi2.id, lines: [{ id: l2.id, qty: 50 }] });
      expect((await rbLine(tx, rb1.returnNumber, 'AP')).debit).toBe('250000.00');
      expect((await rbLine(tx, rb2.returnNumber, 'AP')).debit).toBe('237500.00');
      expect(money(rb2.items[0].apUnitValue.toString())).toBe('4750.00');

      const over = await refusal(tx, () => fromInvoice(tx, w, { day: day('03-11'), invoiceId: pi2.id, lines: [{ id: l2.id, qty: 351 }] }));
      expect(over.code).toBe(PURCHASE_RETURN_OVER_INVOICE);
      // Up to what is left takes the rest of the line amount: 1.900.000 − 237.500.
      const rest = await fromInvoice(tx, w, { day: day('03-11'), invoiceId: pi2.id, lines: [{ id: l2.id, qty: 350 }] });
      expect((await rbLine(tx, rest.returnNumber, 'AP')).debit).toBe('1662500.00');
      await expectBookIsGl(tx, w);
    });
  });

  it('a return dated before its invoice or STT is refused', async () => {
    await inWorld(async (tx, w) => {
      const billed = await receive(tx, w, 1_000);
      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: billed.lineId, qty: 600, rate: 5_000, billingMode: 'partial' }] });
      const piLine = (await invoiceState(tx, pi.id)).items[0];
      const beforePi = await refusal(tx, () => fromInvoice(tx, w, { day: day('03-04'), invoiceId: pi.id, lines: [{ id: piLine.id, qty: 10 }] }));
      expect([beforePi.status, beforePi.code]).toEqual([400, PURCHASE_RETURN_BEFORE_SOURCE]);
      expect(beforePi.message).toContain(pi.invoiceNumber);
      const beforeStt = await refusal(tx, () => fromReceipt(tx, w, { day: day('03-01'), receiptId: billed.id, lines: [{ id: billed.lineId, qty: 10 }] }));
      expect([beforeStt.status, beforeStt.code]).toEqual([400, PURCHASE_RETURN_BEFORE_SOURCE]);
      expect(beforeStt.message).toContain(billed.sttNumber);
      expect(await tx.purchaseReturn.count({ where: { partyId: w.supplierA.id } })).toBe(0);
    });
  });

  it('refuses a line twice, two sources, customer-owned goods, a service line, too little stock and a closed period', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, 1_000);
      const expense = await createPurchaseLineAccount(tx);
      const payload = invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 600, rate: 5_000, billingMode: 'partial' }] });
      const pi = await submitPurchaseInvoiceInTx(tx, {
        ...payload, items: [...payload.items, piServiceLine(expense.id, { itemName: 'Ongkos bongkar', rate: 100_000 })],
      }, w.userId);
      const lines = (await invoiceState(tx, pi.id)).items;
      const goodsLine = lines.find((l) => l.goodsReceiptItemId)!;
      const serviceLine = lines.find((l) => !l.goodsReceiptItemId)!;

      const twice = await refusal(tx, () => fromInvoice(tx, w, { day: day('03-10'), invoiceId: pi.id, lines: [{ id: goodsLine.id, qty: 10 }, { id: goodsLine.id, qty: 10 }] }));
      expect(twice.code).toBe(PURCHASE_RETURN_DUPLICATE_LINE);
      const both: SubmitPurchaseReturnInput = { date: day('03-10'), purchaseInvoiceId: pi.id, goodsReceiptId: stt.id, items: [{ purchaseInvoiceItemId: goodsLine.id, quantity: 10 }] };
      expect((await refusal(tx, () => submitPurchaseReturnInTx(tx, both, w.userId))).code).toBe(PURCHASE_RETURN_SOURCE);
      const service = await refusal(tx, () => fromInvoice(tx, w, { day: day('03-10'), invoiceId: pi.id, lines: [{ id: serviceLine.id, qty: 1 }] }));
      expect(service.code).toBe(PURCHASE_RETURN_SERVICE_LINE);
      const overPi = await refusal(tx, () => fromInvoice(tx, w, { day: day('03-10'), invoiceId: pi.id, lines: [{ id: goodsLine.id, qty: 601 }] }));
      expect(overPi.code).toBe(PURCHASE_RETURN_OVER_INVOICE);
      const overStt = await refusal(tx, () => fromReceipt(tx, w, { day: day('03-10'), receiptId: stt.id, lines: [{ id: stt.lineId, qty: 401 }] }));
      expect(overStt.code).toBe(PURCHASE_RETURN_OVER_UNBILLED);

      // Customer-owned goods live on an item of their own (goodsReceiptSubmit refuses them on stock the company owns).
      const ownedItem = await tx.inventoryItem.create({
        data: { code: `PR-T-${Date.now()}`, name: 'Gabah titipan', unit: 'Kg', isActive: true, accountId: w.accounts.inventory.id },
      });
      const titipan = await submitGoodsReceiptInTx(tx, {
        date: day('03-03'), partyId: w.supplierA.id, isCustomerOwned: true,
        items: [{ inventoryItemId: ownedItem.id, warehouseId: w.warehouse.id, itemName: ownedItem.name, quantity: 50, unit: 'Kg', lockedUnitCost: 0 }],
      }, w.userId);
      const titipanLine = await tx.goodsReceiptItem.findFirstOrThrow({ where: { goodsReceiptId: titipan.id } });
      const owned = await refusal(tx, () => fromReceipt(tx, w, { day: day('03-10'), receiptId: titipan.id, lines: [{ id: titipanLine.id, qty: 10 }] }));
      expect(owned.code).toBe(PURCHASE_RETURN_CUSTOMER_OWNED);

      // 1.000 kg in, 960 kg taken out elsewhere: the warehouse holds 40 kg.
      await postOutbound(tx, {
        movementType: 'AdjustmentOut', itemId: w.item.id, warehouseId: w.warehouse.id, quantity: 960,
        date: new Date(day('03-08')), fiscalYearId: w.fyId, createdById: w.userId,
      });
      const short = await refusal(tx, () => fromReceipt(tx, w, { day: day('03-10'), receiptId: stt.id, lines: [{ id: stt.lineId, qty: 100 }] }));
      expect(short.code).toBe(STOCK_INSUFFICIENT);

      await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: true } });
      const closed = await refusal(tx, () => fromReceipt(tx, w, { day: day('03-10'), receiptId: stt.id, lines: [{ id: stt.lineId, qty: 10 }] }));
      expect(closed.code).toBe(PERIOD_CLOSED);
      await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: false } });
      expect(await tx.purchaseReturn.count({ where: { partyId: w.supplierA.id } })).toBe(0);
    });
  });
  it('a Pay locks the Supplier\'s open invoices before its PAY number and the AP account, as a return does', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, 1_000);
      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 1_000, rate: 5_000 }] });
      const ap = await mappedAccount(tx, 'AP');
      const cash = await tx.account.findFirstOrThrow({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
      const rec = recordLocks(tx, ap.id);
      await submitPaymentInTx(rec.tx, {
        date: day('03-06'), partyId: w.supplierA.id, paymentType: 'Pay', accountId: cash.id, amount: 1 * JT,
      }, w.userId);
      const first = (e: string) => rec.events.indexOf(e);
      // The PAY number is the first advisory lock of a Pay.
      expect(first('pi-lock')).toBeGreaterThanOrEqual(0);
      expect(first('pi-lock')).toBeLessThan(first('advisory'));
      expect(first('advisory')).toBeLessThan(first('ap-update'));
      expect(await invoiceState(tx, pi.id)).toMatchObject({ outstanding: money(4 * JT), status: 'PartiallyPaid' });

      // The return then takes the invoice, the RB number and later AP in the same order.
      const piLine = (await invoiceState(tx, pi.id)).items[0];
      const ret = recordLocks(tx, ap.id);
      await fromInvoice(ret.tx, w, { day: day('03-10'), invoiceId: pi.id, lines: [{ id: piLine.id, qty: 100 }] });
      expect(ret.events.indexOf('pi-lock')).toBe(0);
      expect(await invoiceState(tx, pi.id)).toMatchObject({ outstanding: money(3.5 * JT), status: 'PartiallyPaid' });
    });
  });
});
