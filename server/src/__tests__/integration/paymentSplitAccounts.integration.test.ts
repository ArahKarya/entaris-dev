/**
 * Integration test: the split accounts of a Receive/Pay (E5-R4 and the split part of E4-R11, PR-8.P1,
 * plan step 8 §2.9, owner decision #11).
 *
 * Fixture year 2305 (unique to this file). Everything runs in a rollback transaction built by
 * __tests__/helpers/paymentFlowFixture.ts; a refused submit runs in a savepoint that is rolled back.
 * - Pay: Bank 8 jt + Hutang Usaha 2 jt is refused (a control account, never expense/revenue); a split to the cash group
 *   (1.1) or to an inactive account is refused; Bank 9,99 jt + Beban Admin 10 rb is accepted with
 *   a balanced journal and the purchase invoice paid.
 * - Receive: a split to the cash group or to Piutang Usaha is refused; a debit split to the withheld
 *   tax account 1.5.4 (PPh 23 the Customer withholds) is accepted. A Pay split to 1.5.4 is refused.
 * - The cash account is matched by id (CASH role), not by number prefix: an account 1.1.10 next to
 *   the CASH account 1.1.1 is refused as a split and as the payment account.
 * - At least one split must be a cash account (PAYMENT_SPLIT_NO_CASH), and the payment account must be
 *   one of the cash splits (PAYMENT_ACCOUNT_NOT_SPLIT): Petty Cash as the payment account with
 *   splits BCA + Beban Admin is refused. A CASH-mapped account that is inactive is refused as the
 *   payment account of a deposit too.
 * - The shared test helper mappedCashAccountId picks an active CASH-mapped leaf: other suites pay with it,
 *   so they do not depend on every 1.1.x leaf being mapped to CASH and active.
 * - POST /api/payments answers 400 with the guard's code.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type RootType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import {
  assertArApClean, createPaymentFlowWorld, purchaseInvoice, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { mappedCashAccountId } from '../helpers/systemAccountNumbers';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import {
  PAYMENT_ACCOUNT_NOT_CASH, PAYMENT_ACCOUNT_NOT_SPLIT, PAYMENT_SPLIT_NO_CASH, submitPaymentInTx, type PaymentSplit,
} from '../../services/paymentSubmit';
import {
  ACCOUNT_GROUP, ACCOUNT_INACTIVE, ACCOUNT_ROOT_TYPE, WITHHELD_TAX_ACCOUNT_NUMBER,
} from '../../services/ledger/accountGuard';
import { BusinessError } from '../../utils/errors';
import paymentsRouter from '../../routes/payments';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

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

const Y = 2305;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;

async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      try {
        await fn(tx, await createPaymentFlowWorld(tx, Y));
      } finally {
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

let savepointSeq = 0;
/** Runs `fn` in a savepoint that is always rolled back; returns the BusinessError it threw, if any. */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<{ code: string | undefined; message: string } | null> {
  const sp = `pay_split_it_${++savepointSeq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
  try {
    await fn();
    return null;
  } catch (e) {
    if (!(e instanceof BusinessError)) throw e;
    return { code: e.code, message: e.message };
  } finally {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
  }
}

let seq = 0;
async function account(tx: Tx, rootType: RootType, opts: { number?: string; isActive?: boolean; parentId?: string } = {}) {
  return tx.account.create({
    data: {
      name: `IT-${Y} ${rootType} ${++seq}`,
      accountNumber: opts.number ?? `IT${Y}-${rootType}-${Date.now()}-${seq}`,
      accountType: rootType,
      rootType,
      isActive: opts.isActive ?? true,
      parentId: opts.parentId ?? null,
    },
  });
}

/** A new cash account of its own, mapped to CASH inside the rollback transaction. */
async function mappedCashAccount(tx: Tx, opts: { isActive?: boolean } = {}) {
  const created = await account(tx, 'ASSET', opts);
  await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId: created.id, sortOrder: 900 } });
  systemAccounts.invalidateCache();
  return created;
}

const mappedAccountId = async (tx: Tx, role: string) =>
  (await tx.systemAccountMapping.findFirstOrThrow({ where: { role }, orderBy: { sortOrder: 'asc' } })).accountId;

/** The parent group of the fixture's cash account (1.1 Kas & Bank on the seed chart). */
async function cashGroupId(tx: Tx, w: PaymentFlowWorld): Promise<string> {
  const cash = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cash.id } });
  if (!cash.parentId) throw new Error('The CASH account has no parent group.');
  const group = await tx.account.findUniqueOrThrow({ where: { id: cash.parentId } });
  expect(group.isGroup).toBe(true);
  return group.id;
}

async function withheldTaxAccountId(tx: Tx): Promise<string> {
  const found = await tx.account.findUnique({ where: { accountNumber: WITHHELD_TAX_ACCOUNT_NUMBER } });
  return found?.id ?? (await account(tx, 'ASSET', { number: WITHHELD_TAX_ACCOUNT_NUMBER })).id;
}

function submit(tx: Tx, w: PaymentFlowWorld, type: 'Receive' | 'Pay', amount: number, splits: PaymentSplit[], accountId?: string) {
  return submitPaymentInTx(tx, {
    date: day('03-01'),
    partyId: type === 'Receive' ? w.customerA.id : w.supplierA.id,
    paymentType: type,
    accountId: accountId ?? w.accounts.cash.id,
    amount,
    splits,
  }, w.userId);
}

async function journalLines(tx: Tx, paymentId: string) {
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
  const lines = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: payment.journalEntryId! },
  });
  return lines.map((l) => ({ accountId: l.accountId, debit: l.debit.toNumber(), credit: l.credit.toNumber() }));
}

const totals = (lines: Array<{ debit: number; credit: number }>) => ({
  debit: lines.reduce((s, l) => s + l.debit, 0),
  credit: lines.reduce((s, l) => s + l.credit, 0),
});

d('payment split accounts (PR-8.P1)', () => {
  it('Pay: Bank 8 jt + Hutang Usaha 2 jt is refused', async () => {
    await inRollback(async (tx, w) => {
      await purchaseInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const ap = await mappedAccountId(tx, 'AP');
      const err = await refusal(tx, () => submit(tx, w, 'Pay', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 8 * JT },
        { accountId: ap, amount: 2 * JT },
      ]));
      // A control account is never an expense/revenue account, so the root type check refuses it first.
      expect(err?.code).toBe(ACCOUNT_ROOT_TYPE);
      expect(err?.message).toMatch(/^Akun split pembayaran: akun .* bertipe LIABILITY, seharusnya EXPENSE\/REVENUE atau akun yang dipetakan sebagai Kas & Bank di Akun Sistem\.$/);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('Pay: a split to the cash group (1.1) or to an inactive account is refused', async () => {
    await inRollback(async (tx, w) => {
      await purchaseInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const group = await cashGroupId(tx, w);
      const inactive = await account(tx, 'EXPENSE', { isActive: false });
      const grouped = await refusal(tx, () => submit(tx, w, 'Pay', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 8 * JT },
        { accountId: group, amount: 2 * JT },
      ]));
      expect(grouped?.code).toBe(ACCOUNT_GROUP);
      const off = await refusal(tx, () => submit(tx, w, 'Pay', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 8 * JT },
        { accountId: inactive.id, amount: 2 * JT },
      ]));
      expect(off?.code).toBe(ACCOUNT_INACTIVE);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('Pay: Bank 9,99 jt + Beban Admin 10 rb is accepted with a balanced journal', async () => {
    await inRollback(async (tx, w) => {
      const pi = await purchaseInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const adminFee = await account(tx, 'EXPENSE');
      const { payment } = await submit(tx, w, 'Pay', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 9_990_000 },
        { accountId: adminFee.id, amount: 10_000, notes: 'Beban Admin' },
      ]);
      const ap = await mappedAccountId(tx, 'AP');
      const lines = await journalLines(tx, payment.id);
      expect(totals(lines)).toEqual({ debit: 10 * JT, credit: 10 * JT });
      expect(lines.find((l) => l.accountId === ap)).toMatchObject({ debit: 10 * JT, credit: 0 });
      expect(lines.find((l) => l.accountId === w.accounts.cash.id)).toMatchObject({ debit: 0, credit: 9_990_000 });
      expect(lines.find((l) => l.accountId === adminFee.id)).toMatchObject({ debit: 0, credit: 10_000 });
      const splits = await tx.paymentSplit.findMany({ where: { paymentId: payment.id } });
      expect(splits.map((s) => s.amount.toNumber()).sort((a, b) => a - b)).toEqual([10_000, 9_990_000]);
      const after = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect(after.outstanding.toNumber()).toBe(0);
      expect(after.status).toBe('Paid');
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('Receive: a split to the cash group or to Piutang Usaha is refused (E4-R11)', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const group = await cashGroupId(tx, w);
      const ar = await mappedAccountId(tx, 'AR');
      const grouped = await refusal(tx, () => submit(tx, w, 'Receive', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 9 * JT },
        { accountId: group, amount: 1 * JT },
      ]));
      expect(grouped?.code).toBe(ACCOUNT_GROUP);
      const control = await refusal(tx, () => submit(tx, w, 'Receive', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 9 * JT },
        { accountId: ar, amount: 1 * JT },
      ]));
      expect(control?.code).toBe(ACCOUNT_ROOT_TYPE);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('Receive: a debit split to the withheld tax account 1.5.4 (PPh 23) is accepted; a Pay split to it is refused', async () => {
    await inRollback(async (tx, w) => {
      const si = await salesInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const pph = await withheldTaxAccountId(tx);
      const { payment } = await submit(tx, w, 'Receive', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 9_800_000 },
        { accountId: pph, amount: 200_000, notes: 'PPh 23' },
      ]);
      const ar = await mappedAccountId(tx, 'AR');
      const lines = await journalLines(tx, payment.id);
      expect(totals(lines)).toEqual({ debit: 10 * JT, credit: 10 * JT });
      expect(lines.find((l) => l.accountId === pph)).toMatchObject({ debit: 200_000, credit: 0 });
      expect(lines.find((l) => l.accountId === ar)).toMatchObject({ debit: 0, credit: 10 * JT });
      const after = await tx.salesInvoice.findUniqueOrThrow({ where: { id: si.id } });
      expect(after.status).toBe('Paid');

      await purchaseInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const paid = await refusal(tx, () => submit(tx, w, 'Pay', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 9_800_000 },
        { accountId: pph, amount: 200_000 },
      ]));
      expect(paid?.code).toBe(ACCOUNT_ROOT_TYPE);
      await assertArApClean(tx, [w.customerA.id, w.supplierA.id]);
    });
  });

  it('an account that only shares the CASH account number prefix (1.1.10) is refused as a split and as the payment account', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const cash = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cash.id } });
      const lookalikeNumber = `${cash.accountNumber}0`;
      const lookalike = (await tx.account.findUnique({ where: { accountNumber: lookalikeNumber } }))
        ?? (await account(tx, 'ASSET', { number: lookalikeNumber, parentId: cash.parentId ?? undefined }));
      expect(await tx.systemAccountMapping.count({ where: { role: 'CASH', accountId: lookalike.id } })).toBe(0);
      // The old prefix match accepted it; the one cash definition (E2-R19) does not.
      expect(await systemAccounts.isCashAccountId(lookalike.id, tx)).toBe(false);

      const asSplit = await refusal(tx, () => submit(tx, w, 'Receive', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 9 * JT },
        { accountId: lookalike.id, amount: 1 * JT },
      ]));
      expect(asSplit?.code).toBe(ACCOUNT_ROOT_TYPE);
      const asAccount = await refusal(tx, () => submit(tx, w, 'Receive', 10 * JT, [], lookalike.id));
      expect(asAccount).toEqual({ code: PAYMENT_ACCOUNT_NOT_CASH, message: 'Akun yang dipilih bukan akun kas/bank.' });
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('at least one split must be a cash account', async () => {
    await inRollback(async (tx, w) => {
      await purchaseInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const expense = await account(tx, 'EXPENSE');
      const err = await refusal(tx, () => submit(tx, w, 'Pay', 10 * JT, [{ accountId: expense.id, amount: 10 * JT }]));
      expect(err).toEqual({ code: PAYMENT_SPLIT_NO_CASH, message: 'Minimal satu split pembayaran harus akun Kas & Bank.' });
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('the payment account must be one of the cash splits', async () => {
    await inRollback(async (tx, w) => {
      await purchaseInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const pettyCash = await mappedCashAccount(tx);
      const adminFee = await account(tx, 'EXPENSE');
      // Petty Cash would be stored as Payment.accountId while the journal credits only BCA and Beban Admin.
      const err = await refusal(tx, () => submit(tx, w, 'Pay', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 9_990_000 },
        { accountId: adminFee.id, amount: 10_000 },
      ], pettyCash.id));
      expect(err).toEqual({ code: PAYMENT_ACCOUNT_NOT_SPLIT, message: 'Akun pembayaran harus salah satu split akun Kas & Bank.' });
      // Naming an expense split as the payment account is refused as not cash.
      const asExpense = await refusal(tx, () => submit(tx, w, 'Pay', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 9_990_000 },
        { accountId: adminFee.id, amount: 10_000 },
      ], adminFee.id));
      expect(asExpense?.code).toBe(PAYMENT_ACCOUNT_NOT_CASH);
      expect(await tx.payment.count({ where: { partyId: w.supplierA.id } })).toBe(0);

      // Either cash split may be the payment account.
      const { payment } = await submit(tx, w, 'Pay', 10 * JT, [
        { accountId: adminFee.id, amount: 10_000 },
        { accountId: pettyCash.id, amount: 9_990_000 },
      ], pettyCash.id);
      expect(payment.accountId).toBe(pettyCash.id);
      expect(totals(await journalLines(tx, payment.id))).toEqual({ debit: 10 * JT, credit: 10 * JT });
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('an inactive CASH-mapped account is refused as the payment account of every type', async () => {
    await inRollback(async (tx, w) => {
      const closedBank = await mappedCashAccount(tx, { isActive: false });
      const deposit = await refusal(tx, () => submitPaymentInTx(tx, {
        date: day('03-01'), partyId: w.customerA.id, paymentType: 'CustomerDeposit', accountId: closedBank.id, amount: 1 * JT,
      }, w.userId));
      expect(deposit?.code).toBe(ACCOUNT_INACTIVE);
      await salesInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const receive = await refusal(tx, () => submit(tx, w, 'Receive', 10 * JT, [], closedBank.id));
      expect(receive?.code).toBe(ACCOUNT_INACTIVE);
      expect(await tx.payment.count({ where: { accountId: closedBank.id } })).toBe(0);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('the shared test cash account is an active CASH-mapped leaf, never a prefix lookalike or an inactive mapping', async () => {
    await inRollback(async (tx, w) => {
      const cash = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cash.id } });
      const lookalikeNumber = `${cash.accountNumber}0`;
      if (!(await tx.account.findUnique({ where: { accountNumber: lookalikeNumber } }))) {
        await account(tx, 'ASSET', { number: lookalikeNumber, parentId: cash.parentId ?? undefined });
      }
      // Sorted first, but inactive: the helper skips it.
      const closedBank = await account(tx, 'ASSET', { isActive: false });
      await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId: closedBank.id, sortOrder: -1 } });
      systemAccounts.invalidateCache();

      const picked = await mappedCashAccountId(tx);
      expect(picked).not.toBe(closedBank.id);
      const mapped = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'CASH', accountId: picked }, include: { account: true } });
      expect(mapped.account).toMatchObject({ isActive: true, isGroup: false });

      await salesInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const { payment } = await submit(tx, w, 'Receive', 10 * JT, [], picked);
      expect(payment.accountId).toBe(picked);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('POST /api/payments answers 400 with the guard code', async () => {
    await inRollback(async (tx, w) => {
      await purchaseInvoice(tx, w, { day: day('02-01'), amount: 10 * JT });
      const ap = await mappedAccountId(tx, 'AP');
      const sp = `pay_split_route_${++savepointSeq}`;
      await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
      const res = await callRoute(paymentsRouter, 'post', '/', {
        userId: w.userId,
        role: 'Admin',
        body: {
          date: day('03-01'), partyId: w.supplierA.id, paymentType: 'Pay', accountId: w.accounts.cash.id, amount: 10 * JT,
          splits: [{ accountId: w.accounts.cash.id, amount: 8 * JT }, { accountId: ap, amount: 2 * JT }],
        },
      });
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect((res.body as { code?: string }).code).toBe(ACCOUNT_ROOT_TYPE);
      expect(await tx.payment.count({ where: { partyId: w.supplierA.id } })).toBe(0);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });
});
