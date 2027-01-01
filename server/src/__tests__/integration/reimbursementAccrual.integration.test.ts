/**
 * Integration test: a reimbursement is booked when it is approved (PR-10.P2, plan step 10 §2.7).
 *
 * Fixture years 2467-2468, `now` always passed in. Rollback tests end with assertReportsAgree in both
 * years and the reimbursement payable equal to the requests that own it (assertRegistersMatchGl):
 * - spent 25 September, paid 5 October: expense on 25 September, cash on 5 October, payable 0;
 * - one journal per receipt day, also over the year end; a closed and a locked December go to the approval
 *   day; a year that does not exist is refused;
 * - paid before the last receipt: refused; no payable role, no receipt date or no proof: no approval;
 * - approved without an accrual before that rule: expense on payment, also without the role;
 * - director step, accounts complete at the Finance step and fixed afterwards;
 * - payment cancelled and paid again; request cancelled (doc.cancel, open period);
 * - the role moved to another account between approval and payment, and what a void leaves behind then;
 * - two approvals, two payments, and an account change during an approval in parallel on the same
 *   accounts (committed, removed again).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
// Sent after the response, when the rollback transaction may be gone; the events are asserted instead.
vi.mock('../../services/paymentRequestNotify', () => ({ dispatchPaymentRequestEvents: vi.fn(async () => undefined) }));

import paymentRequestsRouter from '../../routes/paymentRequests';
import systemAccountsRouter from '../../routes/systemAccounts';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { postJournal } from '../../services/ledger/postJournal';
import { findExpenseCutoff } from '../../services/paymentRequest/expenseCutoff';
import { findReimbursePayableDiffs } from '../../services/paymentRequest/reimbursePayableCheck';
import { setPeriodLockInTx } from '../../services/periodLock';
import type { Actor } from '../../services/paymentRequestRules';
import {
  approvePaymentRequestInTx,
  cancelPaymentRequestInTx,
  cancelPaymentRequestPaymentInTx,
  createPaymentRequestInTx,
  payPaymentRequestInTx,
  verifyPaymentRequestAccountsInTx,
} from '../../services/paymentRequestService';
import { postSettlementInTx } from '../../services/paymentRequestSettlementService';
import { systemAccounts } from '../../services/systemAccounts';
import { startOfBusinessDay } from '../../utils/businessDate';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, leaf } from '../helpers/reportFixture';
import { attachReceipt, assertRegistersMatchGl, createRegisterWorld, mapRegisterRole, paidAdvance, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2467;
const NEXT = Y + 1;
const JT = 1_000_000;
const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);
/** 10:00 WIB on a day. */
const at = (day: string) => new Date(`${day}T03:00:00.000Z`);
const REGISTER = ['reimbursements'] as const;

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

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

/** The world over both years, without a lock or an approval rule; the clock stands on 2 October. */
async function inWorld(fn: (tx: Tx, w: RegisterWorld) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at(`${Y}-10-02`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const w = await createRegisterWorld(tx, Y);
      await createFiscalYear(tx, { year: NEXT });
      await setLock(tx, w, null);
      await tx.approvalRule.updateMany({ where: { documentType: 'PaymentRequest' }, data: { isActive: false } });
      const end = `${NEXT}-12-31`;
      const before = await registerDifferences(tx, end, REGISTER);
      await fn(tx, w);
      await assertRegistersMatchGl(tx, end, { registers: REGISTER, before });
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01` });
      await assertReportsAgree(tx, { day: end, fyStart: `${NEXT}-01-01` });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    systemAccounts.invalidateCache();
  }
}

const setLock = (tx: Tx, w: RegisterWorld, lockDate: string | null) =>
  setPeriodLockInTx(tx, { lockDate, reason: 'Uji akrual reimbursement', userId: w.userId, today: `${NEXT}-12-31` });

const actorOf = (user: { userId: string; role: string }, isFinance: boolean): Actor => ({ id: user.userId, role: user.role, isSuperAdmin: false, isFinance });

type Spent = ReadonlyArray<readonly [day: string | null, amount: number]>;

/** A reimbursement waiting for Finance; amounts in millions, every line on the world's expense leaf. */
async function pendingReimbursement(tx: Tx, w: RegisterWorld, spent: Spent, over: { account?: string | null; proof?: boolean } = {}) {
  const type = await tx.paymentRequestType.create({ data: { code: `ITRA-${Math.random().toString(36).slice(2, 10)}`, name: 'IT-RA Reimburse', kind: 'REIMBURSEMENT' } });
  const requester = actorOf(await createCapUser(tx, []), false);
  const finance = actorOf(await createCapUser(tx, [], { perms: { payment_request: 'edit' } }), true);
  const pr = await createPaymentRequestInTx(tx, requester, {
    typeId: type.id,
    payeeKind: 'EMPLOYEE',
    payeeName: 'IT-RA Karyawan',
    purpose: 'IT-RA belanja',
    lines: spent.map(([day, amount], i) => ({
      description: `Nota ${i + 1}`, amount: amount * JT, expenseAccountId: over.account === undefined ? w.accounts.expense.id : over.account, expenseDate: day,
    })),
  });
  if (over.proof !== false) await attachReceipt(tx, pr.id, requester.id);
  await tx.paymentRequest.update({ where: { id: pr.id }, data: { status: 'PENDING_FINANCE' } });
  return { id: pr.id, requester, finance };
}
type Pending = Awaited<ReturnType<typeof pendingReimbursement>>;

const approve = (tx: Tx, r: Pending, day: string, actor = r.finance) => approvePaymentRequestInTx(tx, r.id, actor, {}, { now: at(day) });
const pay = (tx: Tx, w: RegisterWorld, r: Pending, day: string) =>
  payPaymentRequestInTx(tx, r.id, r.finance, { cashAccountId: w.accounts.cash.id, paymentDate: day });

/** Debit minus credit in millions. */
async function gl(tx: Tx, accountId: string, asOf: string): Promise<number> {
  const row = (await accountBalancesAsOf(tx, asOf, { accountIds: [accountId] })).get(accountId);
  return row ? Number(row.debit.minus(row.credit)) / JT : 0;
}

const expectBalances = async (tx: Tx, w: RegisterWorld, day: string, expected: { expense: number; payable: number; cash: number }) => {
  expect({
    expense: await gl(tx, w.accounts.expense.id, day),
    payable: await gl(tx, w.registers.reimbursePayable.id, day),
    cash: await gl(tx, w.accounts.cash.id, day),
  }, day).toEqual(expected);
  await assertRegistersMatchGl(tx, day, { registers: REGISTER });
};

const accrualsOf = async (tx: Tx, paymentRequestId: string) => {
  const rows = await tx.paymentRequestJournal.findMany({
    where: { paymentRequestId, kind: 'ACCRUAL' }, include: { journalEntry: true }, orderBy: { originDay: 'asc' },
  });
  return rows.map((r) => ({ origin: r.originDay.toISOString().slice(0, 10), day: r.journalEntry.date.toISOString().slice(0, 10), status: r.journalEntry.status }));
};
const statusOf = async (tx: Tx, id: string) => (await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).status;
const detail = async (id: string, who: Actor) =>
  (await callRoute(paymentRequestsRouter, 'get', '/:id', { params: { id }, userId: who.id, role: who.role })).body;

d('reimbursement booked on approval (E8-R9)', () => {
  it('3 jt spent 25 September, approved 2 October, paid 5 October: expense on 25 September, cash on 5 October, payable 0', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-09-25`, 3]]);
      const { events } = await approve(tx, r, `${Y}-10-02`);
      expect(events.map((e) => e.kind)).toEqual(['approved']);
      expect(await accrualsOf(tx, r.id)).toEqual([{ origin: `${Y}-09-25`, day: `${Y}-09-25`, status: 'Submitted' }]);
      const seen = await detail(r.id, r.finance);
      expect(seen).toMatchObject({
        accrual: { payFrom: `${Y}-09-25`, account: { id: w.registers.reimbursePayable.id } },
        warnings: [],
        actions: { pay: true, verify: false, cancel: false },
        journals: [{ kind: 'ACCRUAL' }],
      });
      const { journal } = await pay(tx, w, r, `${Y}-10-05`);
      const items = await tx.journalItem.findMany({ where: { journalEntryId: journal.id }, orderBy: { debit: 'desc' } });
      expect(items.map((i) => [i.accountId, Number(i.debit), Number(i.credit)])).toEqual([
        [w.registers.reimbursePayable.id, 3 * JT, 0], [w.accounts.cash.id, 0, 3 * JT],
      ]);
      const [accrual] = await tx.journalEntry.findMany({ where: { paymentRequestJournal: { paymentRequestId: r.id } } });
      expect(accrual).toMatchObject({ sourceType: 'SYSTEM_DOC', sourceKey: `PAYMENT_REQUEST_ACCRUAL:${r.id}:${Y}-09-25` });
      await expectBalances(tx, w, `${Y}-09-24`, { expense: 0, payable: 0, cash: 0 });
      await expectBalances(tx, w, `${Y}-09-25`, { expense: 3, payable: -3, cash: 0 });
      await expectBalances(tx, w, `${Y}-10-04`, { expense: 3, payable: -3, cash: 0 });
      await expectBalances(tx, w, `${Y}-10-05`, { expense: 3, payable: 0, cash: -3 });
    });
  });

  it('three receipts on two days over the year end: one journal per day, on the day of the receipt', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${NEXT}-01-05`, 1], [`${Y}-12-28`, 1.5], [`${Y}-12-28`, 0.5]]);
      await approve(tx, r, `${NEXT}-01-10`);
      expect(await accrualsOf(tx, r.id)).toMatchObject([{ day: `${Y}-12-28` }, { day: `${NEXT}-01-05` }]);
      await expectBalances(tx, w, `${Y}-12-27`, { expense: 0, payable: 0, cash: 0 });
      await expectBalances(tx, w, `${Y}-12-31`, { expense: 2, payable: -2, cash: 0 });
      await pay(tx, w, r, `${NEXT}-01-10`);
      await expectBalances(tx, w, `${NEXT}-01-10`, { expense: 3, payable: 0, cash: -3 });
    });
  });

  it('a payment dated before the last receipt is refused and nothing changes; on that day it is accepted', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-10-01`, 1], [`${Y}-10-07`, 2]]);
      await approve(tx, r, `${Y}-10-10`);
      await expect(pay(tx, w, r, `${Y}-10-05`)).rejects.toMatchObject({ code: 'PAYMENT_BEFORE_ACCRUAL', message: expect.stringContaining(`${Y}-10-07`) });
      expect(await statusOf(tx, r.id)).toBe('APPROVED');
      await pay(tx, w, r, `${Y}-10-07`);
      await expectBalances(tx, w, `${Y}-10-07`, { expense: 3, payable: 0, cash: -3 });
    });
  });

  it('an expense date after today is refused at approval', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-10-03`, 3]]);
      await expect(approve(tx, r, `${Y}-10-02`)).rejects.toThrow(`Tanggal belanja baris 1 (${Y}-10-03) sesudah hari ini`);
      expect(await statusOf(tx, r.id)).toBe('PENDING_FINANCE');
    });
  });
});

d('what an approval needs (owner answer 45)', () => {
  it.each([
    ['the payable role mapped', 'ACCOUNT_MAPPING_MISSING', /belum dipetakan/],
    ['a receipt date on every line', 'PR_EXPENSE_DATE_REQUIRED', /tanpa tanggal belanja/],
    ['a proof attached', 'PR_ATTACHMENT_REQUIRED', /belum punya lampiran bukti/],
  ] as const)('%s: refused without it, Finance is told before, and nothing is booked', async (_need, code, warning) => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[code === 'PR_EXPENSE_DATE_REQUIRED' ? null : `${Y}-09-25`, 3]], { proof: code !== 'PR_ATTACHMENT_REQUIRED' });
      if (code === 'ACCOUNT_MAPPING_MISSING') await tx.systemAccountMapping.deleteMany({ where: { role: 'EMPLOYEE_REIMBURSE_PAYABLE' } });
      expect((await detail(r.id, r.finance)).warnings).toEqual([expect.stringMatching(warning)]);
      expect((await detail(r.id, r.requester)).warnings).toEqual([]);
      const refused = await callRoute(paymentRequestsRouter, 'post', '/:id/approve', { params: { id: r.id }, body: {}, userId: r.finance.id, role: r.finance.role });
      expect(refused).toMatchObject({ status: 400, body: { code } });
      expect(await statusOf(tx, r.id)).toBe('PENDING_FINANCE');
      expect(await accrualsOf(tx, r.id)).toEqual([]);
      await mapRegisterRole(tx, 'EMPLOYEE_REIMBURSE_PAYABLE', w.registers.reimbursePayable.id);
    });
  });

  it('submitting without a proof is refused although the switch of the type is off', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-09-25`, 3]], { proof: false });
      await tx.paymentRequest.update({ where: { id: r.id }, data: { status: 'DRAFT' } });
      const submit = () => callRoute(paymentRequestsRouter, 'post', '/:id/submit', { params: { id: r.id }, body: {}, userId: r.requester.id, role: r.requester.role });
      expect(await submit()).toMatchObject({ status: 400, body: { error: 'Reimbursement wajib melampirkan bukti (nota atau kuitansi).' } });
      await attachReceipt(tx, r.id, r.requester.id);
      expect((await submit()).status).toBe(200);
    });
  });

  it('approved without an accrual before that rule: paid without the payable, the expense on the payment day', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[null, 3]], { proof: false });
      await tx.paymentRequest.update({ where: { id: r.id }, data: { status: 'APPROVED', approvedAt: at(`${Y}-10-02`) } });
      await tx.systemAccountMapping.deleteMany({ where: { role: 'EMPLOYEE_REIMBURSE_PAYABLE' } });
      expect(await detail(r.id, r.finance)).toMatchObject({
        accrual: null, warnings: [expect.stringMatching(/disetujui tanpa jurnal/)], actions: { pay: true, verify: true },
      });
      await pay(tx, w, r, `${Y}-10-05`);
      await mapRegisterRole(tx, 'EMPLOYEE_REIMBURSE_PAYABLE', w.registers.reimbursePayable.id);
      await expectBalances(tx, w, `${Y}-10-04`, { expense: 0, payable: 0, cash: 0 });
      await expectBalances(tx, w, `${Y}-10-05`, { expense: 3, payable: 0, cash: -3 });
    });
  });
});

d('approval steps and accounts', () => {
  it('with a director step: Finance completes the accounts, the director books, the accounts are fixed afterwards', async () => {
    await inWorld(async (tx, w) => {
      const boss = await createCapUser(tx, []);
      await tx.approvalRule.create({ data: { documentType: 'PaymentRequest', minAmount: 1, requiredRole: boss.role, isActive: true } });
      const r = await pendingReimbursement(tx, w, [[`${Y}-09-25`, 3]], { account: null });
      const [line] = await tx.paymentRequestLine.findMany({ where: { paymentRequestId: r.id } });
      const set = (expenseAccountId: string | null) => [{ id: line!.id, expenseAccountId }];

      await expect(approve(tx, r, `${Y}-10-02`)).rejects.toThrow('Akun biaya baris 1 belum diisi');
      await approvePaymentRequestInTx(tx, r.id, r.finance, { lineAccounts: set(w.accounts.expense.id) }, { now: at(`${Y}-10-02`) });
      expect(await statusOf(tx, r.id)).toBe('PENDING_DIRECTOR');
      expect(await accrualsOf(tx, r.id)).toEqual([]);
      await expect(verifyPaymentRequestAccountsInTx(tx, r.id, r.finance, set(null))).rejects.toThrow('Akun biaya baris 1 belum diisi');
      await expect(verifyPaymentRequestAccountsInTx(tx, r.id, r.finance, set(w.registers.reimbursePayable.id))).rejects.toThrow('Hutang Reimburse Karyawan');

      await approve(tx, r, `${Y}-10-03`, actorOf(boss, false));
      expect(await statusOf(tx, r.id)).toBe('APPROVED');
      expect(await accrualsOf(tx, r.id)).toMatchObject([{ day: `${Y}-09-25` }]);
      await expect(verifyPaymentRequestAccountsInTx(tx, r.id, r.finance, set(w.accounts.cogs.id))).rejects.toMatchObject({ code: 'PR_ACCRUED' });
      await pay(tx, w, r, `${Y}-10-05`);
      await expectBalances(tx, w, `${Y}-10-05`, { expense: 3, payable: 0, cash: -3 });
    });
  });
});

d('cancelling', () => {
  it('the payment: the accrual stays, and the request is paid again', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-09-25`, 3]]);
      await approve(tx, r, `${Y}-10-02`);
      const { journal } = await pay(tx, w, r, `${Y}-10-05`);
      await cancelPaymentRequestPaymentInTx(tx, r.id, r.finance, 'Salah rekening');
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: journal.id } })).toMatchObject({ status: 'Cancelled', cancelledById: r.finance.id, cancelReason: 'Salah rekening' });
      expect(await accrualsOf(tx, r.id)).toMatchObject([{ status: 'Submitted' }]);
      await expectBalances(tx, w, `${Y}-10-05`, { expense: 3, payable: -3, cash: 0 });
      await pay(tx, w, r, `${Y}-10-08`);
      await expectBalances(tx, w, `${Y}-10-07`, { expense: 3, payable: -3, cash: 0 });
      await expectBalances(tx, w, `${Y}-10-08`, { expense: 3, payable: 0, cash: -3 });
    });
  });

  it('the request: needs doc.cancel, a reason and open periods; every accrual journal is voided or none', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-12-28`, 2], [`${NEXT}-01-05`, 1]]);
      await approve(tx, r, `${NEXT}-01-10`);
      const canceller = actorOf(await createCapUser(tx, ['doc.cancel'], { perms: { payment_request: 'edit' } }), true);
      const cancel = (who: Actor, reason: string | null = 'Nota ganda') =>
        callRoute(paymentRequestsRouter, 'post', '/:id/cancel', { params: { id: r.id }, body: { reason }, userId: who.id, role: who.role });

      for (const who of [r.requester, r.finance]) {
        expect((await detail(r.id, who)).actions.cancel).toBe(false);
        expect((await cancel(who)).body.error).toContain('doc.cancel');
      }
      expect((await detail(r.id, canceller)).actions.cancel).toBe(true);
      expect((await cancel(canceller, null)).status).toBe(400);
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      expect(await cancel(canceller)).toMatchObject({ status: 400, body: { code: 'PERIOD_CLOSED' } });
      expect(await accrualsOf(tx, r.id)).toMatchObject([{ status: 'Submitted' }, { status: 'Submitted' }]);
      expect(await statusOf(tx, r.id)).toBe('APPROVED');
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false } });

      const done = await cancel(canceller);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body.status).toBe('CANCELLED');
      const voided = await tx.journalEntry.findMany({ where: { paymentRequestJournal: { paymentRequestId: r.id } } });
      expect(voided.map((j) => [j.status, j.cancelledById, j.cancelReason])).toEqual([1, 2].map(() => ['Cancelled', canceller.id, 'Nota ganda']));
      await expectBalances(tx, w, `${NEXT}-01-10`, { expense: 0, payable: 0, cash: 0 });
    });
  });

  it('a request without an accrual is still cancelled by its requester alone', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-09-25`, 3]]);
      await expect(cancelPaymentRequestInTx(tx, r.id, r.finance, 'Nota ganda', { mayVoid: true })).rejects.toThrow('Hanya pengaju');
      await cancelPaymentRequestInTx(tx, r.id, r.requester);
      expect(await statusOf(tx, r.id)).toBe('CANCELLED');
    });
  });
});

d('locked, closed and missing periods', () => {
  it.each([
    ['closed', 'accrual_journals_moved'],
    ['locked', 'accrual_moved_to_next_year'],
  ])('December %s: booked on the approval day with the day of the receipt, and Finance is told', async (how, kind) => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-12-28`, 3]]);
      if (how === 'closed') await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      else await setLock(tx, w, `${Y}-12-31`);
      const { events } = await approve(tx, r, `${NEXT}-01-05`);
      expect(events.map((e) => [e.kind, e.note])).toEqual([['approved', null], [kind, `${Y}-12-28 → ${NEXT}-01-05`]]);
      expect(await accrualsOf(tx, r.id)).toMatchObject([{ origin: `${Y}-12-28`, day: `${NEXT}-01-05` }]);
      const [journal] = await tx.journalEntry.findMany({ where: { paymentRequestJournal: { paymentRequestId: r.id } } });
      expect(journal!.narration).toMatch(new RegExp(`\\(periode asal ${Y}-12-28\\)$`));
      expect(journal!.sourceKey).toBe(`PAYMENT_REQUEST_ACCRUAL:${r.id}:${Y}-12-28`);
      await pay(tx, w, r, `${NEXT}-01-05`);
      await expectBalances(tx, w, `${Y}-12-31`, { expense: 0, payable: 0, cash: 0 });
      await expectBalances(tx, w, `${NEXT}-01-05`, { expense: 3, payable: 0, cash: -3 });
    });
  });

  it('a receipt of a closed year booked after a newer one: the close of the newer year does not name the claim', async () => {
    await inWorld(async (tx, w) => {
      const next = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: utc(`${NEXT}-01-01`) } });
      await createFiscalYear(tx, { year: NEXT + 1 });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      const r = await pendingReimbursement(tx, w, [[`${Y}-12-28`, 0.7], [`${NEXT}-11-20`, 0.3]]);
      await approve(tx, r, `${NEXT + 1}-01-05`);
      expect(await accrualsOf(tx, r.id)).toMatchObject([{ day: `${NEXT + 1}-01-05` }, { day: `${NEXT}-11-20` }]);
      const cutoff = async (year: number, fy: typeof next) => (await findExpenseCutoff(tx, {
        id: fy.id, name: fy.name, startDate: fy.startDate, endDate: fy.endDate, startDay: `${year}-01-01`, endDay: `${year}-12-31`,
        gte: startOfBusinessDay(`${year}-01-01`), lt: startOfBusinessDay(`${year + 1}-01-01`),
      })).filter((row) => row.requestId === r.id).map((row) => [row.firstDay, Number(row.amount) / JT]);
      expect(await cutoff(NEXT, next)).toEqual([]);
      expect(await cutoff(Y, await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } }))).toEqual([[`${Y}-12-28`, 0.7]]);
    });
  });

  /** The year closed, locked on 31 December and reopened for `from`..31 December until 30 April of the next year (rule 23). */
  const reopenDecember = async (tx: Tx, w: RegisterWorld, from = `${Y}-12-01`, deadline = `${NEXT}-04-30`) => {
    await setLock(tx, w, `${Y}-12-31`);
    await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false, reopenedFrom: utc(from), reopenedUntilDay: utc(`${Y}-12-31`), reopenDeadline: utc(deadline) } });
  };
  const cutoffOfYear = async (tx: Tx, w: RegisterWorld, id: string) => {
    const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } });
    return (await findExpenseCutoff(tx, {
      id: fy.id, name: fy.name, startDate: fy.startDate, endDate: fy.endDate, startDay: `${Y}-01-01`, endDay: `${Y}-12-31`,
      gte: startOfBusinessDay(`${Y}-01-01`), lt: startOfBusinessDay(`${NEXT}-01-01`),
    })).filter((row) => row.requestId === id).map((row) => [row.firstDay, Number(row.amount) / JT]);
  };

  it('D3: a receipt in the reopened days of a year is expensed in its own month, and the close of that year does not name the claim', async () => {
    await inWorld(async (tx, w) => {
      await reopenDecember(tx, w);
      const r = await pendingReimbursement(tx, w, [[`${Y}-12-28`, 3]]);
      const { events } = await approve(tx, r, `${NEXT}-01-05`);
      expect(events.map((e) => [e.kind, e.note])).toEqual([['approved', null]]);
      expect(await accrualsOf(tx, r.id)).toMatchObject([{ origin: `${Y}-12-28`, day: `${Y}-12-28`, status: 'Submitted' }]);
      const [journal] = await tx.journalEntry.findMany({ where: { paymentRequestJournal: { paymentRequestId: r.id } } });
      expect(journal!.narration).not.toMatch(/periode asal/);
      expect(await cutoffOfYear(tx, w, r.id)).toEqual([]);
      await pay(tx, w, r, `${NEXT}-01-05`);
      await expectBalances(tx, w, `${Y}-12-31`, { expense: 3, payable: -3, cash: 0 });
      await expectBalances(tx, w, `${NEXT}-01-05`, { expense: 3, payable: 0, cash: -3 });
    });
  });

  it('D3: a receipt of the reopened year outside its reopened days, or after the reopen deadline, keeps the approval day', async () => {
    await inWorld(async (tx, w) => {
      await reopenDecember(tx, w, `${Y}-12-15`);
      const r = await pendingReimbursement(tx, w, [[`${Y}-11-20`, 1], [`${Y}-12-10`, 2]]);
      await approve(tx, r, `${NEXT}-01-05`);
      // 10 December is in a month the window opens from the 15th: still its own month. November stays shut.
      expect(await accrualsOf(tx, r.id)).toMatchObject([{ origin: `${Y}-11-20`, day: `${NEXT}-01-05` }, { origin: `${Y}-12-10`, day: `${Y}-12-15` }]);
      expect(await cutoffOfYear(tx, w, r.id)).toEqual([[`${Y}-11-20`, 1]]);
    });
    await inWorld(async (tx, w) => {
      await reopenDecember(tx, w, `${Y}-12-01`, `${NEXT}-01-04`);
      const r = await pendingReimbursement(tx, w, [[`${Y}-12-28`, 3]]);
      await approve(tx, r, `${NEXT}-01-05`);
      expect(await accrualsOf(tx, r.id)).toMatchObject([{ origin: `${Y}-12-28`, day: `${NEXT}-01-05` }]);
    });
  });

  it('no fiscal year for the expense month: FISCAL_YEAR_MISSING, the request stays with Finance', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y - 1}-12-28`, 3]]);
      await expect(approve(tx, r, `${Y}-01-05`)).rejects.toMatchObject({ code: 'FISCAL_YEAR_MISSING' });
      expect(await statusOf(tx, r.id)).toBe('PENDING_FINANCE');
    });
  });
});

d('the payable role moved between approval and payment', () => {
  /** Moves the role and its balance to a new leaf on `day`. */
  async function moveRole(tx: Tx, w: RegisterWorld, day: string) {
    const account = await leaf(tx, 'REIMBURSE-BARU', 'LIABILITY', 'CURRENT_LIABILITY', 'OPERATING');
    vi.setSystemTime(at(day));
    const remap = await callRoute(systemAccountsRouter, 'put', '/', {
      body: { mappings: [{ role: 'EMPLOYEE_REIMBURSE_PAYABLE', accountId: account.id }], transferBalance: true, reason: 'Pindah akun' }, userId: w.userId, role: 'Admin',
    });
    expect(remap.status, JSON.stringify(remap.body)).toBe(200);
    return account;
  }

  /** Rows of the check in millions, credit positive. */
  const diffsOn = async (tx: Tx, asOf: string) => new Set((await findReimbursePayableDiffs(tx, { asOf }))
    .map((r) => ({ id: r.accountId, gl: Number(r.gl) / JT, register: Number(r.register) / JT, note: r.note })));

  async function sweepRole(tx: Tx, w: RegisterWorld, day: string) {
    vi.setSystemTime(at(day));
    const sweep = await callRoute(systemAccountsRouter, 'post', '/:role/sweep', {
      params: { role: 'EMPLOYEE_REIMBURSE_PAYABLE' }, body: { reason: 'Sapu sisa pindah akun' }, userId: w.userId, role: 'Admin',
    });
    expect(sweep.status, JSON.stringify(sweep.body)).toBe(200);
  }

  it('debits the account holding the payable now, and not before the day of the move', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-09-25`, 3]]);
      await approve(tx, r, `${Y}-10-02`);
      const moved = await moveRole(tx, w, `${Y}-10-06`);
      expect((await detail(r.id, r.finance)).accrual).toMatchObject({ payFrom: `${Y}-10-06`, account: { id: moved.id } });
      await expect(pay(tx, w, r, `${Y}-10-05`)).rejects.toMatchObject({ code: 'PAYMENT_BEFORE_ACCRUAL' });
      await pay(tx, w, r, `${Y}-10-07`);
      const both = async (day: string) => [await gl(tx, w.registers.reimbursePayable.id, day), await gl(tx, moved.id, day)];
      expect(await both(`${Y}-10-05`)).toEqual([-3, 0]);
      expect(await both(`${Y}-10-06`)).toEqual([0, -3]);
      expect(await both(`${Y}-10-07`)).toEqual([0, 0]);
      for (const day of [`${Y}-10-05`, `${Y}-10-06`, `${Y}-10-07`]) await assertRegistersMatchGl(tx, day, { registers: REGISTER });
    });
  });

  it('a payment voided after the move leaves its amount on the former account; the check says so until the sweep', async () => {
    await inWorld(async (tx, w) => {
      const [paid, open] = [await pendingReimbursement(tx, w, [[`${Y}-09-25`, 1]]), await pendingReimbursement(tx, w, [[`${Y}-09-25`, 2]])];
      for (const r of [paid, open]) await approve(tx, r, `${Y}-10-02`);
      await pay(tx, w, paid, `${Y}-10-02`);
      const former = w.registers.reimbursePayable;
      const moved = await moveRole(tx, w, `${Y}-10-06`);
      await cancelPaymentRequestPaymentInTx(tx, paid.id, paid.finance, 'Salah rekening');
      expect(await diffsOn(tx, `${Y}-10-06`)).toEqual(new Set([
        { id: former.id, gl: 1, register: 0, note: 'remapResidue' }, { id: moved.id, gl: 2, register: 3, note: 'remapResidue' },
      ]));
      await sweepRole(tx, w, `${Y}-10-06`);
      expect(await diffsOn(tx, `${Y}-10-06`)).toEqual(new Set());
      for (const r of [paid, open]) await pay(tx, w, r, `${Y}-10-06`);
      expect([await gl(tx, former.id, `${Y}-10-06`), await gl(tx, moved.id, `${Y}-10-06`)]).toEqual([0, 0]);
    });
  });

  it('a request cancelled after the move owes nothing; both accounts carry the note until the day of the sweep', async () => {
    await inWorld(async (tx, w) => {
      const r = await pendingReimbursement(tx, w, [[`${Y}-09-25`, 3]]);
      await approve(tx, r, `${Y}-10-02`);
      const former = w.registers.reimbursePayable;
      const moved = await moveRole(tx, w, `${Y}-10-06`);
      await cancelPaymentRequestInTx(tx, r.id, r.finance, 'Nota ganda', { mayVoid: true });
      const left = new Set([
        { id: former.id, gl: -3, register: 0, note: 'remapResidue' }, { id: moved.id, gl: 3, register: 0, note: 'remapResidue' },
      ]);
      expect(await diffsOn(tx, `${Y}-10-07`)).toEqual(left);
      expect(await diffsOn(tx, `${Y}-10-05`)).toEqual(new Set());
      await sweepRole(tx, w, `${Y}-10-08`);
      expect(await diffsOn(tx, `${Y}-10-08`)).toEqual(new Set());
      expect(await diffsOn(tx, `${Y}-10-07`)).toEqual(left);
    });
  });

  it('paid again before the sweep: no request is open, and both accounts still carry the note', async () => {
    await inWorld(async (tx, w) => {
      const [paid, open] = [await pendingReimbursement(tx, w, [[`${Y}-09-25`, 3]]), await pendingReimbursement(tx, w, [[`${Y}-09-25`, 1]])];
      for (const r of [paid, open]) await approve(tx, r, `${Y}-10-02`);
      await pay(tx, w, paid, `${Y}-10-05`);
      const former = w.registers.reimbursePayable;
      const moved = await moveRole(tx, w, `${Y}-10-06`);
      await cancelPaymentRequestPaymentInTx(tx, paid.id, paid.finance, 'Salah rekening');
      for (const r of [paid, open]) await pay(tx, w, r, `${Y}-10-08`);
      expect(await diffsOn(tx, `${Y}-10-08`)).toEqual(new Set([
        { id: former.id, gl: 3, register: 0, note: 'remapResidue' }, { id: moved.id, gl: -3, register: 0, note: 'remapResidue' },
      ]));
      await sweepRole(tx, w, `${Y}-10-08`);
    });
  });
});

d('findReimbursePayableDiffs', () => {
  it('counts the overspend of a settlement until it is paid out, and shows a journal written by hand', async () => {
    await inWorld(async (tx, w) => {
      const advance = await paidAdvance(tx, w, { day: `${Y}-12-20`, amount: 5 * JT });
      await tx.paymentRequest.update({
        where: { id: advance.request.id },
        data: { settlementStatus: 'PENDING_FINANCE', settlementLines: { create: [{ lineNo: 1, description: 'Hotel', amount: 6 * JT, expenseAccountId: w.accounts.expense.id, expenseDate: utc(`${Y}-12-22`) }] } },
      });
      const day = `${NEXT}-01-10`;
      await postSettlementInTx(tx, advance.request.id, advance.finance, { settlementDate: day, cashAccountId: w.accounts.cash.id }, { now: at(day) });
      expect(await gl(tx, w.registers.reimbursePayable.id, `${Y}-12-31`)).toBe(-1);
      expect(await findReimbursePayableDiffs(tx, { asOf: `${Y}-12-31` })).toEqual([]);
      expect(await findReimbursePayableDiffs(tx, { asOf: day })).toEqual([]);

      // Posted with DOCUMENT_RULE: the register account guard closes the payable to manual journals (10.G1).
      const { journal } = await postJournal(tx, {
        date: utc(`${NEXT}-01-11`), narration: 'IT-RA manual', sourceType: 'MANUAL', createdBy: w.userId, accountRule: DOCUMENT_RULE, partyRule: 'off',
        lines: [{ accountId: w.accounts.expense.id, debit: 2 * JT, credit: 0 }, { accountId: w.registers.reimbursePayable.id, debit: 0, credit: 2 * JT }],
      });
      const [row] = await findReimbursePayableDiffs(tx, { asOf: `${NEXT}-01-11` });
      expect(row).toMatchObject({ accountId: w.registers.reimbursePayable.id });
      expect(row!.note).toBeUndefined();
      expect([row!.gl, row!.register, row!.difference].map((v) => Number(v) / JT)).toEqual([2, 0, 2]);
      await voidJournalByIdInTx(tx, journal.id);
    });
  });
});

d('two reimbursements on the same accounts in parallel', () => {
  it('are approved and paid without a deadlock and share no number; an account change waits for the approval', async () => {
    const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
    const admin = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
    const finance: Actor = { id: admin.id, role: admin.role, isSuperAdmin: false, isFinance: true };
    const year = await prisma.$transaction((tx) => createFiscalYear(tx, { year: Y }));
    const requester = await prisma.user.create({ data: { username: `it-ra-${tag}`, fullName: 'IT-RA', email: `it-ra-${tag}@test.invalid`, passwordHash: '-', role: 'Viewer' } });
    const account = (label: string, rootType: 'ASSET' | 'EXPENSE' | 'LIABILITY') =>
      prisma.account.create({ data: { name: `IT-RA ${label}`, accountNumber: `IT-RA-${label}-${tag}`, accountType: rootType, rootType } });
    const [cash, expense, other, payable] = [await account('KAS', 'ASSET'), await account('BEBAN', 'EXPENSE'), await account('BEBAN2', 'EXPENSE'), await account('HUTANG', 'LIABILITY')];
    const mapped = await prisma.systemAccountMapping.findFirst({ where: { role: 'EMPLOYEE_REIMBURSE_PAYABLE' } });
    await prisma.systemAccountMapping.create({ data: { role: 'CASH', accountId: cash.id, sortOrder: 900 } });
    // A database that maps the role already keeps its own account; the reservations below are the same.
    if (!mapped) await prisma.systemAccountMapping.create({ data: { role: 'EMPLOYEE_REIMBURSE_PAYABLE', accountId: payable.id } });
    const type = await prisma.paymentRequestType.create({ data: { code: `ITRA-${tag}`, name: 'IT-RA', kind: 'REIMBURSEMENT' } });
    const rules = await prisma.approvalRule.findMany({ where: { documentType: 'PaymentRequest', isActive: true }, select: { id: true } });
    const ids: string[] = [];
    const runs: Array<Promise<unknown>> = [];

    /** Runs the transactions at once: another one holds the number series until each waits for a lock, in the order given. */
    const together = async <T>(day: string, works: ReadonlyArray<(tx: Tx) => Promise<T>>): Promise<Array<Promise<T>>> => {
      const pids: number[] = [];
      const started: Array<Promise<T>> = [];
      await prisma.$transaction(async (holder) => {
        await generateDocumentNumber(holder, 'JV', utc(day), year.id);
        for (const [index, work] of works.entries()) {
          started.push(prisma.$transaction(async (tx) => {
            pids[index] = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
            return work(tx);
          }, { timeout: 60_000, maxWait: 20_000 }));
          runs.push(started[index]!);
          for (let i = 0; ; i += 1) {
            const [row] = pids[index] === undefined ? [] : await prisma.$queryRaw<{ blocked: boolean }[]>`SELECT cardinality(pg_blocking_pids(${pids[index]}::int)) > 0 AS blocked`;
            if (row?.blocked) break;
            if (i > 200) throw new Error(`transaction ${index} never waited`);
            await new Promise((r) => setTimeout(r, 50));
          }
        }
      }, { timeout: 60_000 });
      return started;
    };

    try {
      await prisma.approvalRule.updateMany({ where: { id: { in: rules.map((r) => r.id) } }, data: { isActive: false } });
      for (let i = 0; i < 2; i += 1) {
        const pr = await prisma.paymentRequest.create({ data: {
          number: `PP-ITRA-${tag}-${i}`, requesterId: requester.id, typeId: type.id, payeeName: 'IT-RA', purpose: 'Uji paralel', totalAmount: JT, status: 'PENDING_FINANCE',
          lines: { create: [{ lineNo: 1, description: 'Nota', amount: JT, expenseDate: utc(`${Y}-09-25`) }] },
        }, include: { lines: true } });
        await attachReceipt(prisma, pr.id, requester.id);
        ids.push(pr.id);
      }
      await Promise.all(await together(`${Y}-09-30`, ids.map((id) => async (tx: Tx) => {
        const [line] = await tx.paymentRequestLine.findMany({ where: { paymentRequestId: id } });
        return approvePaymentRequestInTx(tx, id, finance, { lineAccounts: [{ id: line!.id, expenseAccountId: expense.id }] }, { now: at(`${Y}-10-02`) });
      })));
      const paid = await Promise.all(await together(`${Y}-10-05`, ids.map((id) => (tx: Tx) => payPaymentRequestInTx(tx, id, finance, { cashAccountId: cash.id, paymentDate: `${Y}-10-05` }))));
      expect(new Set(paid.map((p) => p.journal.entryNumber)).size).toBe(2);
      const held = await prisma.$transaction((tx) => accountBalancesAsOf(tx, `${Y}-12-31`, { accountIds: [cash.id, expense.id, payable.id] }));
      expect(Number(held.get(expense.id)?.balance)).toBe(2 * JT);
      expect(Number(held.get(cash.id)?.balance)).toBe(-2 * JT);
      expect(Number(held.get(payable.id)?.balance ?? 0)).toBe(0);

      // The director approves two lines on two accounts while Finance puts the first line on the second account.
      const pr = await prisma.paymentRequest.create({ data: {
        number: `PP-ITRA-${tag}-D`, requesterId: requester.id, typeId: type.id, payeeName: 'IT-RA', purpose: 'Uji ganti akun', totalAmount: 2 * JT,
        status: 'PENDING_DIRECTOR', directorRole: admin.role,
        lines: { create: [expense, other].map((a, i) => ({ lineNo: i + 1, description: `Nota ${i + 1}`, amount: JT, expenseDate: utc(`${Y}-09-25`), expenseAccountId: a.id })) },
      }, include: { lines: { orderBy: { lineNo: 'asc' } } } });
      await attachReceipt(prisma, pr.id, requester.id);
      ids.push(pr.id);
      const [approval, change] = await Promise.allSettled(await together<unknown>(`${Y}-09-30`, [
        (tx) => approvePaymentRequestInTx(tx, pr.id, finance, {}, { now: at(`${Y}-10-02`) }),
        (tx) => verifyPaymentRequestAccountsInTx(tx, pr.id, finance, [{ id: pr.lines[0]!.id, expenseAccountId: other.id }], { now: at(`${Y}-10-02`) }),
      ]));
      expect(approval).toMatchObject({ status: 'fulfilled' });
      expect(change).toMatchObject({ status: 'rejected', reason: { code: 'PR_ACCRUED' } });
    } finally {
      await Promise.allSettled(runs);
      const fiscalYearId = year.id;
      const posted = await prisma.journalEntry.findMany({ where: { fiscalYearId, status: { not: 'Cancelled' } }, select: { id: true } });
      await prisma.$transaction(async (tx) => { for (const j of posted) await voidJournalByIdInTx(tx, j.id); }, { timeout: 60_000 });
      await prisma.approvalRule.updateMany({ where: { id: { in: rules.map((r) => r.id) } }, data: { isActive: true } });
      await prisma.paymentRequest.deleteMany({ where: { id: { in: ids } } });
      await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId } });
      await prisma.journalEntry.deleteMany({ where: { fiscalYearId } });
      await prisma.paymentRequestType.delete({ where: { id: type.id } });
      await prisma.systemAccountMapping.deleteMany({ where: { accountId: { in: [cash.id, payable.id] } } });
      await prisma.account.deleteMany({ where: { accountNumber: { endsWith: `-${tag}` } } });
      await prisma.user.delete({ where: { id: requester.id } });
      await prisma.fiscalYear.delete({ where: { id: fiscalYearId } });
    }
  }, 120_000);
});
