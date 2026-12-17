/**
 * Integration test: the Supplier credit of a purchase return (E5-R15, PR-7.12a1,
 * services/vendorCredit.ts) and the purchase return tables and RB series it comes with.
 * - A credit is a Submitted VendorDeposit Payment on the VENDOR_DEPOSIT account, without a journal
 *   of its own; it raises the Supplier's deposit balance and shows in the deposit balance the
 *   invoice's "Gunakan Uang Muka" reads (GET /vendor-deposits/balance/:partyId), and can be applied
 *   to an invoice through the existing deposit route.
 * - Releasing it cancels the Payment (who and why recorded) and lowers the counter again; a second
 *   release is refused. Releasing an applied or refunded credit is refused and changes nothing;
 *   once the application is cancelled the release goes through. A cash deposit, or a legacy one
 *   without a journal link and no purchase return owning it, is not a credit.
 * - The amount must be positive with 2 dp; a Customer has no payable side.
 * - RB-YYYYMM-NNNN continues after the highest purchase return number; a return must have exactly
 *   one source (invoice or STT); the movement reference audit reads the new table.
 * Route handlers run through the route harness; everything runs in a rollback transaction on a
 * fixture made here (helpers/purchaseFlowFixture.ts), fiscal year 2215.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createPurchaseFlowWorld, invoiceReceipt, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import { systemAccounts, mappedAccount } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { PARTY_TYPE_MISMATCH } from '../../services/ledger/partyRules';
import { findMovementReferenceIssues } from '../../services/inventory/movementReferenceAudit';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { cancelTrail } from '../../utils/cancelClaim';
import {
  VENDOR_CREDIT_AMOUNT, VENDOR_CREDIT_APPLIED, VENDOR_CREDIT_NOT_CREDIT, VENDOR_CREDIT_REFUNDED, VENDOR_CREDIT_RELEASED,
  createVendorCreditInTx, releaseVendorCreditInTx,
} from '../../services/vendorCredit';
import vendorDepositsRouter from '../../routes/vendorDeposits';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2215;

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

interface World extends PurchaseFlowWorld {
  /** Acting user with doc.cancel (application cancel route). */
  actor: { userId: string; role: string };
  /** A 5 jt purchase invoice of Supplier A billing a 1.000 kg STT @5.000. */
  invoice: { id: string; invoiceNumber: string };
  cashAccountId: string;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      try {
        const base = await createPurchaseFlowWorld(tx, YEAR);
        // A cash refund of the credit needs the payment module and deposit.refund (PR-8.D3a).
        const actor = await createCapUser(tx, ['doc.cancel', 'deposit.refund'], { perms: { payment: 'edit' } });
        const cash = await tx.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
        if (!cash) throw new Error('No cash account (1.1.x) configured.');
        const stt = await receiveGoods(tx, base, { day: day('03-02'), lines: [{ qty: 1000, lockedUnitCost: 5000 }] });
        const pi = await invoiceReceipt(tx, base, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 1000, rate: 5000 }] });
        const w: World = { ...base, actor, invoice: { id: pi.id, invoiceNumber: pi.invoiceNumber }, cashAccountId: cash.id };
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
      } finally {
        state.tx = null;
        vi.useRealTimers();
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);

/** Only the Date clock moves; timers stay real so the transaction timeout keeps working. */
function clockAt(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

/** Runs fn in a savepoint, so a refusal leaves the test transaction usable. */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
  await tx.$executeRawUnsafe('SAVEPOINT vendor_credit_refusal');
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT vendor_credit_refusal');
    return { code: (e as { code?: string }).code, message: (e as Error).message };
  }
  throw new Error('expected a refusal');
}

/** A credit owned by an invoice-source purchase return RB-…-0001, as the return submit (PR-7.12a2) makes it. */
async function credit(tx: Tx, w: World, amount: Decimal.Value = 1_250_000, partyId = w.supplierA.id) {
  const date = new Date(day('03-10'));
  const returnNumber = `RB-${YEAR}03-0001`;
  const c = await createVendorCreditInTx(tx, {
    partyId, amount, date, fiscalYearId: w.fyId,
    referenceNo: returnNumber, notes: `Kredit dari Retur Pembelian ${returnNumber}`, userId: w.userId,
  });
  await tx.purchaseReturn.create({
    data: {
      returnNumber, date, partyId, purchaseInvoiceId: w.invoice.id, fiscalYearId: w.fyId, createdBy: w.userId,
      creditCreatedAmount: money(amount), vendorDepositId: c.id,
    },
  });
  return c;
}

async function depositBalance(tx: Tx, partyId: string): Promise<string> {
  return money((await tx.party.findUniqueOrThrow({ where: { id: partyId } })).depositBalance.toString());
}

async function accountBalance(tx: Tx, accountId: string): Promise<string> {
  return money((await tx.account.findUniqueOrThrow({ where: { id: accountId } })).balance.toString());
}

/** What the invoice's "Gunakan Uang Muka" dialog lists for the Supplier. */
async function balanceRoute(w: World) {
  const r = await callRoute(vendorDepositsRouter, 'get', '/balance/:partyId', { params: { partyId: w.supplierA.id }, ...w.actor });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { data: { id: string; remaining: number; referenceNo: string | null }[]; totalBalance: number };
}

d('vendor credit (purchase return credit)', () => {
  it('is a VendorDeposit without a journal that raises the deposit balance and is offered on the invoice', async () => {
    await inWorld(async (tx, w) => {
      const depositAccount = await mappedAccount(tx, 'VENDOR_DEPOSIT');
      const journalsBefore = await tx.journalEntry.count();
      const accountBefore = await accountBalance(tx, depositAccount.id);

      const c = await credit(tx, w);

      const payment = await tx.payment.findUniqueOrThrow({ where: { id: c.id } });
      expect(payment).toMatchObject({
        paymentType: 'VendorDeposit', status: 'Submitted', partyId: w.supplierA.id, accountId: depositAccount.id,
        referenceNo: `RB-${YEAR}03-0001`, journalEntryId: null, fiscalYearId: w.fyId,
      });
      expect(payment.paymentNumber).toMatch(new RegExp(`^PAY-${YEAR}03-\\d{4}$`));
      expect(money(payment.amount.toString())).toBe('1250000.00');
      expect(await depositBalance(tx, w.supplierA.id)).toBe('1250000.00');
      // No journal and no account movement: the return journal debits VENDOR_DEPOSIT (PR-7.12a2).
      expect(await tx.journalEntry.count()).toBe(journalsBefore);
      expect(await accountBalance(tx, depositAccount.id)).toBe(accountBefore);

      const listed = await balanceRoute(w);
      expect(listed.data).toEqual([expect.objectContaining({ id: c.id, remaining: 1_250_000, referenceNo: `RB-${YEAR}03-0001` })]);
      expect(listed.totalBalance).toBe(1_250_000);

      clockAt(`${YEAR}-03-12T03:00:00.000Z`);
      const applied = await callRoute(vendorDepositsRouter, 'post', '/apply', {
        body: { depositPaymentId: c.id, purchaseInvoiceId: w.invoice.id, amount: 1_250_000 }, ...w.actor,
      });
      vi.useRealTimers();
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      expect(money((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: w.invoice.id } })).outstanding.toString())).toBe('3750000.00');
      expect(await depositBalance(tx, w.supplierA.id)).toBe('0.00');
    });
  });

  it('release cancels the credit and lowers the deposit balance; a second release is refused', async () => {
    await inWorld(async (tx, w) => {
      const c = await credit(tx, w);
      const released = await releaseVendorCreditInTx(tx, c.id, cancelTrail(w.actor.userId, 'Retur dibatalkan'));
      expect(money(released.amount)).toBe('1250000.00');

      const payment = await tx.payment.findUniqueOrThrow({ where: { id: c.id } });
      expect(payment).toMatchObject({ status: 'Cancelled', cancelledById: w.actor.userId, cancelReason: 'Retur dibatalkan' });
      expect(payment.cancelledAt).not.toBeNull();
      expect(await depositBalance(tx, w.supplierA.id)).toBe('0.00');
      expect((await balanceRoute(w)).data).toEqual([]);

      const again = await refusal(tx, () => releaseVendorCreditInTx(tx, c.id));
      expect(again.code).toBe(VENDOR_CREDIT_RELEASED);
      expect(await depositBalance(tx, w.supplierA.id)).toBe('0.00');
    });
  });

  it('refuses to release a credit applied to an invoice, until the application is cancelled', async () => {
    await inWorld(async (tx, w) => {
      const c = await credit(tx, w);
      clockAt(`${YEAR}-03-12T03:00:00.000Z`);
      const applied = await callRoute(vendorDepositsRouter, 'post', '/apply', {
        body: { depositPaymentId: c.id, purchaseInvoiceId: w.invoice.id, amount: 1_000_000 }, ...w.actor,
      });
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);

      const r = await refusal(tx, () => releaseVendorCreditInTx(tx, c.id));
      expect(r.code).toBe(VENDOR_CREDIT_APPLIED);
      expect(r.message).toContain('sudah dipakai di Invoice');
      expect((await tx.payment.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('Submitted');
      expect(await depositBalance(tx, w.supplierA.id)).toBe('250000.00');

      const cancelled = await callRoute(vendorDepositsRouter, 'post', '/apply/:id/cancel', {
        params: { id: applied.body.id }, body: { reason: 'Salah pilih' }, ...w.actor,
      });
      vi.useRealTimers();
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(await depositBalance(tx, w.supplierA.id)).toBe('1250000.00');

      await releaseVendorCreditInTx(tx, c.id);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('Cancelled');
      expect(await depositBalance(tx, w.supplierA.id)).toBe('0.00');
    });
  });

  it('refuses to release a refunded credit', async () => {
    await inWorld(async (tx, w) => {
      const c = await credit(tx, w);
      // A cash refund may not be after today (PR-8.D3a): the clock moves to the fixture year.
      clockAt(`${YEAR}-03-15T03:00:00.000Z`);
      const refund = await callRoute(vendorDepositsRouter, 'post', '/:id/refund', {
        params: { id: c.id }, body: { date: day('03-15'), cashAmount: 500_000, cashAccountId: w.cashAccountId }, ...w.actor,
      }).finally(() => vi.useRealTimers());
      expect(refund.status, JSON.stringify(refund.body)).toBe(200);
      expect(await depositBalance(tx, w.supplierA.id)).toBe('750000.00');

      const r = await refusal(tx, () => releaseVendorCreditInTx(tx, c.id));
      expect(r.code).toBe(VENDOR_CREDIT_REFUNDED);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('Submitted');
      expect(await depositBalance(tx, w.supplierA.id)).toBe('750000.00');
    });
  });

  it('refuses a cash deposit, a bad amount and a party without a payable side', async () => {
    await inWorld(async (tx, w) => {
      const { payment: cashDeposit } = await submitPaymentInTx(
        tx,
        { date: day('03-08'), partyId: w.supplierA.id, amount: 2_000_000, paymentType: 'VendorDeposit', accountId: w.cashAccountId } as any,
        w.userId,
      );
      expect((await refusal(tx, () => releaseVendorCreditInTx(tx, cashDeposit.id))).code).toBe(VENDOR_CREDIT_NOT_CREDIT);
      expect((await refusal(tx, () => releaseVendorCreditInTx(tx, w.invoice.id))).code).toBe(VENDOR_CREDIT_NOT_CREDIT);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: cashDeposit.id } })).status).toBe('Submitted');

      // A legacy cash deposit has no journalEntryId (its JV-<PAY> journal is unlinked) and no return.
      const depositAccount = await mappedAccount(tx, 'VENDOR_DEPOSIT');
      const legacy = await tx.payment.create({
        data: {
          paymentNumber: `PAY-${YEAR}03-9001`, date: new Date(day('03-09')), paymentType: 'VendorDeposit',
          partyId: w.supplierA.id, accountId: depositAccount.id, amount: '500000.00', status: 'Submitted',
          fiscalYearId: w.fyId, createdBy: w.userId, submittedAt: new Date(),
        },
      });
      await tx.party.update({ where: { id: w.supplierA.id }, data: { depositBalance: { increment: '500000.00' } } });
      expect((await refusal(tx, () => releaseVendorCreditInTx(tx, legacy.id))).code).toBe(VENDOR_CREDIT_NOT_CREDIT);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: legacy.id } })).status).toBe('Submitted');

      for (const amount of [0, -1, '1000.005']) {
        expect((await refusal(tx, () => credit(tx, w, amount))).code).toBe(VENDOR_CREDIT_AMOUNT);
      }
      const customer = await tx.party.create({ data: { name: `IT-VC Customer ${Date.now()}`, partyType: 'Customer', isActive: true } });
      expect((await refusal(tx, () => credit(tx, w, 1000, customer.id))).code).toBe(PARTY_TYPE_MISMATCH);
      expect(await depositBalance(tx, w.supplierA.id)).toBe('2500000.00');
    });
  });
});

d('purchase return tables and RB numbers', () => {
  it('numbers RB after the highest return, needs exactly one source, and is read by the movement audit', async () => {
    await inWorld(async (tx, w) => {
      const date = new Date(day('03-20'));
      expect(await generateDocumentNumber(tx, 'RB', date, w.fyId)).toBe(`RB-${YEAR}03-0001`);
      const stt = await tx.goodsReceipt.findFirstOrThrow({ where: { partyId: w.supplierA.id, fiscalYearId: w.fyId } });
      const base = { date, partyId: w.supplierA.id, fiscalYearId: w.fyId, createdBy: w.userId };
      await tx.purchaseReturn.create({ data: { ...base, returnNumber: `RB-${YEAR}03-0007`, goodsReceiptId: stt.id } });
      await tx.purchaseReturn.create({ data: { ...base, returnNumber: `RB-${YEAR}03-0008`, purchaseInvoiceId: w.invoice.id } });
      expect(await generateDocumentNumber(tx, 'RB', date, w.fyId)).toBe(`RB-${YEAR}03-0009`);

      const neither = await refusal(tx, () => tx.purchaseReturn.create({ data: { ...base, returnNumber: `RB-${YEAR}03-0010` } }));
      expect(neither.message).toContain('purchase_returns_one_source_check');
      const both = await refusal(tx, () => tx.purchaseReturn.create({
        data: { ...base, returnNumber: `RB-${YEAR}03-0011`, goodsReceiptId: stt.id, purchaseInvoiceId: w.invoice.id },
      }));
      expect(both.message).toContain('purchase_returns_one_source_check');

      const issues = await findMovementReferenceIssues(tx);
      expect(issues.filter((i) => i.referenceType === 'PurchaseReturn')).toEqual([]);
    });
  });
});
