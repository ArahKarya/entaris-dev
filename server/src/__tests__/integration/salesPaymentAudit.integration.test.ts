/**
 * Integration test: the read-only sales, payment and deposit audit (scripts/repair/e8-sales-payment-audit.ts,
 * core in services/audit/salesPaymentAudit.ts; plan step 8, PR-8.0a).
 *
 * Fixture year 2301, created inside one rollback transaction. The delivery, invoice and Receive flows
 * run through the real services (stock in through seedStock, the ledger invariant is asserted);
 * the legacy states older code left behind (a direct sale and its from-invoice note, returns, Sales Orders, refunds, deposits, applications,
 * purchase invoices, refund and application journals) are written as rows directly, without ledger
 * entries; the reversed party balances are one balanced journal with its ledger pairs. The audit then
 * runs after SET TRANSACTION READ ONLY, so any write by a section would fail the test. Assertions are
 * limited to the fixture rows (keys): each section reports its fixture row(s) with the expected
 * cause. A second run renames a column no probe covers and checks that only its section fails.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createSalesFlowWorld, deliver, invoiceDelivery } from '../helpers/salesFlowFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { systemAccounts } from '../../services/systemAccounts';
import { createManualMovementInTx } from '../../services/inventory/manualMovement';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { runSalesPaymentAudit, type SalesPaymentAuditRow, type SalesPaymentAuditSectionResult } from '../../services/audit/salesPaymentAudit';
import { WITHHELD_TAX_NUMBER } from '../../services/audit/salesPaymentAuditPaymentSql';

const Y = 2301;
const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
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

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const at = (day: string) => new Date(`${Y}-${day}T00:00:00.000Z`);

async function mappedAccountId(tx: Tx, role: string): Promise<string> {
  const m = await tx.systemAccountMapping.findFirst({ where: { role }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
  if (!m) throw new Error(`No ${role} mapping (run the seed).`);
  return m.accountId;
}

/** Every state the audit looks for, one per cause, all under the fixture tag. */
async function buildWorld(tx: Tx) {
  const w = await createSalesFlowWorld(tx, Y);
  const base = { fiscalYearId: w.fyId, createdBy: w.userId };
  const cashId = await mappedAccountId(tx, 'CASH');
  const arId = await mappedAccountId(tx, 'AR');
  const expense = await tx.account.create({ data: { name: `Beban uji ${tag}`, accountNumber: `IT-SPA-${tag}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
  const otherCustomer = await tx.party.create({ data: { name: `IT-SPA Customer B ${tag}`, partyType: 'Customer' } });
  await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 100, avg: 5000, date: `${Y}-01-10`, fiscalYearId: w.fyId, userId: w.userId });

  // delivery-billing: a two-line note billed on one line only, at 8 of 10 kg.
  const note = await deliver(tx, w, `${Y}-02-01`, [{ qty: 10 }, { qty: 5 }]);
  const noteLines = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: note.id }, orderBy: { quantity: 'desc' } });
  // A note is billed whole since PR-8.S1, so the older partial billing is written over a whole one:
  // line 2's invoice line is removed and line 1 is cut to 8 kg, as older code left the lines.
  const whole = await invoiceDelivery(tx, w, `${Y}-02-05`, { items: noteLines }, { rate: 10000 });
  // Billed the way of before step 12: the Invoice took the whole note and posted its cost.
  await tx.deliveryOrder.update({ where: { id: note.id }, data: { costPostedBy: 'INVOICE' } });
  await tx.salesInvoiceItem.deleteMany({ where: { salesInvoiceId: whole.id, deliveryOrderItemId: noteLines[1]!.id } });
  const billedLine = await tx.salesInvoiceItem.update({
    where: { salesInvoiceId_deliveryOrderItemId: { salesInvoiceId: whole.id, deliveryOrderItemId: noteLines[0]!.id } }, data: { quantity: 8, amount: 80000 },
  });
  // The header and journal keep the whole note's Rp 150.000: the GL checks below read the posted amounts.
  const billed = whole;
  // A legacy direct sale (now refused) whose note was made afterwards (/from-invoice, its line on the
  // invoice's stock-out), released again when the invoice was cancelled. The stock-out goes through
  // the manual movement service and is then labelled as the invoice's, as the direct sale left it.
  const direct = await tx.salesInvoice.create({ data: {
    ...base, invoiceNumber: `SI-${tag}-D`, date: at('02-10'), partyId: w.customer.id, status: 'Cancelled', grandTotal: 40000, outstanding: 0,
  } });
  const out = await createManualMovementInTx(tx, {
    itemId: w.item.id, warehouseId: w.warehouseA.id, movementType: 'Out', quantity: 4, date: `${Y}-02-10`, offsetAccountId: expense.id,
  }, w.userId);
  await tx.stockMovement.update({ where: { id: out.id }, data: { referenceType: 'SalesInvoice', referenceId: direct.id } });
  const fromInvoice = await tx.deliveryOrder.create({ data: {
    ...base, doNumber: `DO-${tag}-FI`, date: at('02-11'), partyId: w.customer.id,
    items: { create: [{ itemName: w.item.name, inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, quantity: 4, unit: 'kg', stockMovementId: out.id }] },
  } });

  // Overpaid Receive (Rp 1.000 above both invoices) and a later refund without a source.
  const open = await tx.salesInvoice.aggregate({ where: { partyId: w.customer.id, status: { not: 'Cancelled' } }, _sum: { outstanding: true } });
  // A Receive above its invoices is refused since PR-8.P3b, so the older state is written over an exact
  // one: the Payment and its journal (cash debit, AR credit) are raised by Rp 1.000.
  const { payment: exact } = await submitPaymentInTx(tx, {
    date: `${Y}-03-01`, partyId: w.customer.id, paymentType: 'Receive', accountId: cashId, amount: Number(open._sum.outstanding),
  }, w.userId);
  const receive = await tx.payment.update({ where: { id: exact.id }, data: { amount: Number(open._sum.outstanding) + 1000 } });
  const receiveJournal = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${exact.paymentNumber}` } });
  for (const [accountId, side] of [[cashId, 'debit'], [arId, 'credit']] as const) {
    const item = await tx.journalItem.findFirstOrThrow({ where: { journalEntryId: receiveJournal.id, accountId, [side]: { gt: 0 } } });
    await tx.journalItem.update({ where: { id: item.id }, data: { [side]: { increment: 1000 } } });
    const entry = await tx.accountingLedgerEntry.findFirstOrThrow({
      where: { referenceType: 'JournalEntry', referenceId: receiveJournal.id, accountId, [side]: { gt: 0 } },
    });
    await tx.accountingLedgerEntry.update({ where: { id: entry.id }, data: { [side]: { increment: 1000 } } });
  }
  const payment = (n: string, data: { paymentType: 'Receive' | 'CustomerRefund' | 'CustomerDeposit'; amount: number; accountId?: string; status?: 'Submitted' | 'Cancelled'; refundedAmount?: number; date?: string; partyId?: string }) =>
    tx.payment.create({ data: {
      ...base, paymentNumber: `PAY-${tag}-${n}`, partyId: data.partyId ?? w.customer.id, date: at(data.date ?? '03-10'), paymentType: data.paymentType,
      accountId: data.accountId ?? cashId, amount: data.amount, status: data.status ?? 'Submitted', refundedAmount: data.refundedAmount ?? 0,
    } });
  const refund = await payment('RF', { paymentType: 'CustomerRefund', amount: 1000 });

  // A legacy negative invoice (outstanding 0, still Submitted) with a line on an expense account and a return credit on it.
  // PR-8.V2's CHECK (grand_total >= 0 unless Cancelled) is NOT VALID, so such rows predate it; the
  // fixture drops it inside its rollback transaction to write one.
  await tx.$executeRawUnsafe('ALTER TABLE "sales_invoices" DROP CONSTRAINT IF EXISTS "sales_invoices_grand_total_nonneg_check"');
  const legacy = await tx.salesInvoice.create({ data: {
    ...base, invoiceNumber: `SI-${tag}-L`, date: at('03-15'), partyId: otherCustomer.id, status: 'Submitted', grandTotal: -100, outstanding: 0,
    items: { create: [{ itemName: `Jasa ${tag}`, quantity: 1, unit: 'Ls', rate: 100, amount: 100, accountId: expense.id }] },
  }, include: { items: true } });
  const salesReturn = await tx.salesReturn.create({ data: {
    ...base, returnNumber: `RN-${tag}`, date: at('03-16'), partyId: otherCustomer.id, salesInvoiceId: legacy.id,
    subtotal: 500, totalReturn: 500, creditCreatedAmount: 500,
  } });
  const service = await tx.serviceItem.create({ data: { code: `SV-${tag}`, name: `Jasa ${tag}`, accountId: expense.id } });

  // A Sales Order: line 1 stored 9.999 for 10 x 1.000, two lines of the same item, PPN 11% after the discount (old rule).
  const so = await tx.salesOrder.create({ data: {
    ...base, soNumber: `SO-${tag}`, date: at('01-20'), partyId: w.customer.id, status: 'Submitted', taxPct: 11, potongan: 1000,
    subtotal: 11999, grandTotal: 12208.89,
    items: { create: [
      { itemName: w.item.name, inventoryItemId: w.item.id, quantity: 10, unit: 'kg', rate: 1000, amount: 9999 },
      { itemName: w.item.name, inventoryItemId: w.item.id, quantity: 2, unit: 'kg', rate: 1000, amount: 2000 },
    ] },
  }, include: { items: { orderBy: { quantity: 'desc' } } } });
  // A correct order with PPh per line: 1.299.967,50 (100 x 13.333 less 2,5%) and 750.000, PPN 11%, PPh 0,25% and 2%.
  const pphOrder = await tx.salesOrder.create({ data: {
    ...base, soNumber: `SO-${tag}-PPH`, date: at('01-21'), partyId: w.customer.id, status: 'Submitted', taxPct: 11, potongan: 50000, biayaLain: 20000,
    subtotal: 2049967.5, grandTotal: 2227214.01,
    items: { create: [
      { itemName: w.item.name, inventoryItemId: w.item.id, quantity: 100, unit: 'kg', rate: 13333, discount: 2.5, amount: 1299967.5, pphPct: 0.25 },
      { itemName: `Ongkos kirim ${tag}`, quantity: 3, unit: 'rit', rate: 250000, amount: 750000, pphPct: 2 },
    ] },
  } });
  // A correct order with PPN per line: 100.000 at 11% and 100.000 exempt; its own rate is 0.
  const mixedOrder = await tx.salesOrder.create({ data: {
    ...base, soNumber: `SO-${tag}-MIX`, date: at('01-22'), partyId: w.customer.id, status: 'Submitted', taxPct: 0, subtotal: 200000, grandTotal: 211000,
    items: { create: [
      { itemName: w.item.name, inventoryItemId: w.item.id, quantity: 10, unit: 'kg', rate: 10000, amount: 100000, taxPct: 11 },
      { itemName: `Beras ${tag}`, quantity: 10, unit: 'kg', rate: 10000, amount: 100000, taxPct: 0 },
    ] },
  } });
  // A pending legacy note of another Customer on that order, its itemless line on the first order line.
  const legacyNote = await tx.deliveryOrder.create({ data: {
    ...base, doNumber: `DO-${tag}-L`, date: at('01-25'), partyId: otherCustomer.id, salesOrderId: so.id,
    items: { create: [{ itemName: `Beras curah ${tag}`, quantity: 3, unit: 'kg', salesOrderItemId: so.items[0]!.id }] },
  }, include: { items: true } });

  // Payments: a split on the AR account, one on an expense account, a cancelled Receive.
  const split = await payment('SP', { paymentType: 'Receive', amount: 700, partyId: otherCustomer.id });
  await tx.paymentSplit.create({ data: { paymentId: split.id, accountId: arId, amount: 700 } });
  const notCash = await payment('NC', { paymentType: 'Receive', amount: 300, accountId: expense.id, partyId: otherCustomer.id });
  const cancelled = await payment('CX', { paymentType: 'Receive', amount: 200, status: 'Cancelled', partyId: otherCustomer.id });
  // A Receive on an unmapped child of the CASH account (today's prefix match lets it through) and a split on the withheld tax account.
  const cash = await tx.account.findUniqueOrThrow({ where: { id: cashId } });
  const cashChild = await tx.account.create({ data: {
    name: `Kas cabang uji ${tag}`, accountNumber: `${cash.accountNumber}.IT${tag}`, accountType: cash.accountType, rootType: 'ASSET',
  } });
  const byPrefix = await payment('PX', { paymentType: 'Receive', amount: 150, accountId: cashChild.id, partyId: otherCustomer.id });
  const withheldPayment = await payment('WH', { paymentType: 'Receive', amount: 100, partyId: otherCustomer.id });
  const withheldSplit = await tx.paymentSplit.create({ data: {
    paymentId: withheldPayment.id, accountId: (await tx.account.findFirstOrThrow({ where: { accountNumber: WITHHELD_TAX_NUMBER } })).id, amount: 100,
  } });

  // Deposits: cancelled yet refunded; live without a journal, applied before the invoice and above its amount; a refund journal.
  const refunded = await payment('D1', { paymentType: 'CustomerDeposit', amount: 400, status: 'Cancelled', refundedAmount: 100 });
  const deposit = await payment('D2', { paymentType: 'CustomerDeposit', amount: 300, date: '01-05' });
  const application = await tx.customerDepositApplication.create({ data: {
    depositPaymentId: deposit.id, salesInvoiceId: billed.id, appliedAmount: 350, appliedAt: at('02-01'), createdBy: w.userId,
  } });
  const refundJournal = await tx.journalEntry.create({ data: {
    ...base, entryNumber: `JV-${tag}-RF`, date: at('03-20'), status: 'Submitted', narration: `Refund UM Pelanggan: ${deposit.paymentNumber} - uji`,
    items: { create: [{ accountId: expense.id, debit: 50, credit: 0 }, { accountId: cashId, debit: 0, credit: 50 }] },
  } });
  // An application dated the day before its journal, and a return credit (a deposit made by a return) without a journal.
  const depositAccountId = await mappedAccountId(tx, 'CUSTOMER_DEPOSIT');
  const laterDeposit = await payment('D3', { paymentType: 'CustomerDeposit', amount: 500, date: '01-06' });
  const applicationJournal = await tx.journalEntry.create({ data: {
    ...base, entryNumber: `JV-${tag}-AP`, date: at('03-06'), status: 'Submitted', narration: `Aplikasi UM uji ${tag}`,
    items: { create: [{ accountId: depositAccountId, debit: 100, credit: 0 }, { accountId: arId, debit: 0, credit: 100 }] },
  } });
  const lateApplication = await tx.customerDepositApplication.create({ data: {
    depositPaymentId: laterDeposit.id, salesInvoiceId: billed.id, appliedAmount: 100, appliedAt: at('03-05'), journalEntryId: applicationJournal.id,
    createdBy: w.userId,
  } });
  const returnCredit = await payment('RC', { paymentType: 'CustomerDeposit', amount: 80, date: '03-17' });
  await tx.salesReturn.create({ data: {
    ...base, returnNumber: `RN-${tag}-C`, date: at('03-17'), partyId: w.customer.id, salesInvoiceId: billed.id,
    subtotal: 80, totalReturn: 80, creditCreatedAmount: 80, customerDepositId: returnCredit.id,
  } });

  // Party balances on the wrong side, as balanced ledger pairs: Customer B's deposit in debit, Supplier B's AP in debit.
  const apId = await mappedAccountId(tx, 'AP');
  const otherSupplier = await tx.party.create({ data: { name: `IT-SPA Supplier B ${tag}`, partyType: 'Supplier' } });
  const balanceJournal = await tx.journalEntry.create({ data: {
    ...base, entryNumber: `JV-${tag}-BR`, date: at('03-25'), status: 'Submitted', narration: `Saldo terbalik uji ${tag}`,
    items: { create: [
      { accountId: depositAccountId, debit: 250, credit: 0 }, { accountId: cashId, debit: 0, credit: 250 },
      { accountId: apId, debit: 150, credit: 0 }, { accountId: cashId, debit: 0, credit: 150 },
    ] },
  } });
  const ledgerLine = (accountId: string, partyId: string | null, debit: number, credit: number) => ({
    date: at('03-25'), accountId, partyId, debit, credit, referenceType: 'JournalEntry', referenceId: balanceJournal.id, fiscalYearId: w.fyId,
  });
  await tx.accountingLedgerEntry.createMany({ data: [
    ledgerLine(depositAccountId, otherCustomer.id, 250, 0), ledgerLine(cashId, null, 0, 250),
    ledgerLine(apId, otherSupplier.id, 150, 0), ledgerLine(cashId, null, 0, 150),
  ] });

  // Purchase invoices: a small remainder still Submitted, and one outstanding above its total.
  const pi = (n: string, grandTotal: number, outstanding: number) => tx.purchaseInvoice.create({ data: {
    ...base, invoiceNumber: `PI-${tag}-${n}`, date: at('03-01'), partyId: w.supplier.id, status: 'Submitted', grandTotal, outstanding,
  } });
  const piSmall = await pi('S', 100000, 5000);
  const piOver = await pi('O', 1000, 1500);

  return {
    w, note, noteLines, billed, billedLine, direct, fromInvoice, receive, refund, legacy, salesReturn, service, so, pphOrder, mixedOrder, legacyNote, split, notCash,
    cancelled, refunded, deposit, application, refundJournal, piSmall, piOver, otherCustomer, byPrefix, withheldSplit, lateApplication,
    returnCredit, otherSupplier,
  };
}

const sectionOf = (results: readonly SalesPaymentAuditSectionResult[], section: string) => results.find((s) => s.id === section)!;
const causesOf = (results: readonly SalesPaymentAuditSectionResult[], section: string, key: string): string[] =>
  sectionOf(results, section).rows.filter((r) => r.key === key).map((r) => r.cause).sort();
const rowOf = (results: readonly SalesPaymentAuditSectionResult[], section: string, key: string, cause: string): SalesPaymentAuditRow | undefined =>
  sectionOf(results, section).rows.find((r) => r.key === key && r.cause === cause);

d('sales, payment and deposit audit (read-only)', () => {
  it('reports every fixture state in its section and writes nothing', async () => {
    await inRollback(async (tx) => {
      const f = await buildWorld(tx);
      await assertLedgerInvariant(tx, [f.w.item.id]);

      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const results = await runSalesPaymentAudit(tx);
      expect(results.map((s) => [s.id, s.unavailable, s.failed])).toEqual(results.map((s) => [s.id, null, null]));

      // delivery-billing: line 2 of the note never billed, line 1 billed at 8 of 10; the from-invoice note pending again; the itemless legacy line.
      expect(causesOf(results, 'delivery-billing', f.noteLines[1]!.id)).toEqual(['invoiced-line-unbilled']);
      expect(causesOf(results, 'delivery-billing', f.billedLine.id)).toEqual(['qty-differs']);
      expect(rowOf(results, 'delivery-billing', f.fromInvoice.id, 'from-invoice-note-released')?.detail).toContain(f.direct.invoiceNumber);
      expect(causesOf(results, 'delivery-billing', f.legacyNote.items[0]!.id)).toEqual(['pending-line-no-item']);

      // return-credit: Rp 500 credit on an invoice that received nothing.
      expect(rowOf(results, 'return-credit', f.legacy.id, 'credit-above-received')?.amount).toBe('500.00');
      expect(causesOf(results, 'return-credit', f.billed.id)).toEqual([]);

      // sales-accounts: the legacy line and the service item sit on an expense account.
      expect(causesOf(results, 'sales-accounts', f.legacy.items[0]!.id)).toEqual(['line-account-not-revenue']);
      expect(causesOf(results, 'sales-accounts', f.service.id)).toEqual(['service-account-not-revenue']);
      expect(causesOf(results, 'sales-accounts', f.billedLine.id)).toEqual([]);

      // sales-totals: the negative invoice; SO line 1 is 1 short; the SO is 10.000 + 2.000 + 11% - 1.000 = 12.320 by the shared formula.
      expect(causesOf(results, 'sales-totals', f.legacy.id)).toEqual(['negative-total']);
      expect(rowOf(results, 'sales-totals', f.so.items[0]!.id, 'so-line-amount-differs')?.amount).toBe('1.00');
      expect(rowOf(results, 'sales-totals', f.so.id, 'total-changes-shared-formula')?.amount).toBe('111.11');
      expect(causesOf(results, 'sales-totals', f.pphOrder.id)).toEqual([]);
      expect(causesOf(results, 'sales-totals', f.mixedOrder.id)).toEqual([]);

      // payment-splits: a split on AR; a payment on an expense account.
      expect(causesOf(results, 'payment-splits', (await tx.paymentSplit.findFirstOrThrow({ where: { paymentId: f.split.id } })).id)).toEqual(['split-control-account']);
      expect(causesOf(results, 'payment-splits', f.notCash.id)).toEqual(['payment-account-not-cash']);
      expect(causesOf(results, 'payment-splits', f.receive.id)).toEqual([]);
      // A child of the CASH account passes today only by its number prefix; the withheld tax split on a Receive is listed apart.
      expect(causesOf(results, 'payment-splits', f.byPrefix.id)).toEqual(['cash-by-prefix-only']);
      expect(causesOf(results, 'payment-splits', f.withheldSplit.id)).toEqual(['split-withheld-tax-receive']);

      // allocation-history: the cancelled Receive has no allocation rows.
      expect(causesOf(results, 'allocation-history', f.cancelled.id)).toEqual(['cancelled-without-allocation-rows']);
      expect(causesOf(results, 'allocation-history', f.receive.id)).toEqual([]);

      // overpayment: Rp 1.000 left on the Receive, and the Customer's AR is Rp 1.000 in credit.
      expect(rowOf(results, 'overpayment', f.receive.id, 'unallocated-remainder')?.amount).toBe('1000.00');
      expect(rowOf(results, 'overpayment', f.w.customer.id, 'ar-credit-balance')?.amount).toBe('-1000.00');
      expect(rowOf(results, 'overpayment', f.otherSupplier.id, 'ap-debit-balance')?.amount).toBe('-150.00');

      // refund-unsourced: the refund has no source, and the Receive's remainder may be a refund in place.
      expect(causesOf(results, 'refund-unsourced', f.refund.id)).toEqual(['refund-without-source']);
      expect(rowOf(results, 'refund-unsourced', f.receive.id, 'refund-in-place-candidate')?.detail).toContain(f.refund.paymentNumber);

      // deposits.
      expect(causesOf(results, 'deposits', f.refunded.id)).toEqual(['cancelled-deposit-refunded']);
      expect(causesOf(results, 'deposits', f.deposit.id)).toEqual(['deposit-balance-negative', 'deposit-without-journal']);
      expect(rowOf(results, 'deposits', f.deposit.id, 'deposit-balance-negative')?.amount).toBe('-50.00');
      expect(causesOf(results, 'deposits', f.application.id)).toEqual(['applied-before-invoice']);
      expect(rowOf(results, 'deposits', f.refundJournal.id, 'refund-as-journal')?.detail).toContain(f.deposit.paymentNumber);
      expect(causesOf(results, 'deposits', f.lateApplication.id)).toEqual(['applied-at-not-journal-date']);
      expect(causesOf(results, 'deposits', f.returnCredit.id)).toEqual(['return-credit-without-journal']);
      expect(rowOf(results, 'deposits', f.otherCustomer.id, 'party-deposit-balance-reversed')?.amount).toBe('-250.00');

      // small-remainders and invoice-status.
      expect(rowOf(results, 'small-remainders', f.piSmall.id, 'small-remainder')?.amount).toBe('5000.00');
      expect(causesOf(results, 'invoice-status', f.piSmall.id)).toEqual(['pi-status-mismatch']);
      expect(causesOf(results, 'invoice-status', f.piOver.id)).toEqual(['pi-outstanding-out-of-range']);
      expect(causesOf(results, 'invoice-status', f.legacy.id)).toContain('status-mismatch');

      // so-links: the legacy note's line sits on an order with two lines of the item, and the note's Customer differs.
      expect(causesOf(results, 'so-links', f.legacyNote.items[0]!.id)).toEqual(['so-line-ambiguous-item']);
      expect(causesOf(results, 'so-links', f.legacyNote.id)).toEqual(['note-customer-differs-from-so']);

      // The audit really ran read-only: the same transaction refuses a write (and is then rolled back).
      await expect(tx.$executeRaw`UPDATE parties SET name = name WHERE id = ${f.w.customer.id}`).rejects.toThrow(/read-only/);
    });
  });

  it('sales-totals still runs on data from before the PPh of Sales Order lines', async () => {
    await inRollback(async (tx) => {
      const f = await buildWorld(tx);
      await assertLedgerInvariant(tx, [f.w.item.id]);
      await tx.$executeRaw`ALTER TABLE sales_order_items DROP COLUMN pph_pct`;

      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const [totals] = await runSalesPaymentAudit(tx, { only: ['sales-totals'] });
      expect([totals!.unavailable, totals!.failed]).toEqual([null, null]);
      expect(rowOf([totals!], 'sales-totals', f.so.id, 'total-changes-shared-formula')?.amount).toBe('111.11');
      expect(causesOf([totals!], 'sales-totals', f.legacy.id)).toEqual(['negative-total']);
    });
  });

  it('a query failing on a column the probe does not cover fails its section only; the next section still runs', async () => {
    await inRollback(async (tx) => {
      const f = await buildWorld(tx);
      await assertLedgerInvariant(tx, [f.w.item.id]);
      // An older schema without a column sales-totals reads but does not probe (rolled back with the fixture).
      await tx.$executeRaw`ALTER TABLE sales_order_items RENAME COLUMN amount TO amount_before_rename`;

      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const results = await runSalesPaymentAudit(tx, { only: ['sales-totals', 'so-links'] });
      expect(results.map((s) => [s.id, s.unavailable])).toEqual([['sales-totals', null], ['so-links', null]]);
      expect(results[0]!.failed).toMatch(/amount/);
      expect(results[0]!.rows).toEqual([]);
      expect(results[1]!.failed).toBeNull();
      expect(causesOf(results, 'so-links', f.legacyNote.id)).toEqual(['note-customer-differs-from-so']);
    });
  });
});
