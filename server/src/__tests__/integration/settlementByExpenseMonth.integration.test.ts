/**
 * Integration test: an advance settlement books its expenses in the month they were made (PR-10.P1b,
 * plan step 10 §2.7).
 *
 * Fixture years 2465-2466, `now` always passed in. The advance is 5 jt; every rollback test ends with
 * the advance and the reimbursement payable at 0, neither ever overdrawn, and assertReportsAgree at
 * the end of both years:
 * - spent after the payment, before it (with and without the payable role), more than the advance;
 * - December locked or closed: 1 January, with the origin day in the narration and the sourceKey;
 * - a fixed asset dearer than the advance stays in one journal, so the asset register can link it;
 * - the advance role moved to another account, once or twice, between payment and settlement;
 * - a settlement date after today is refused, also when no journal falls on it;
 * - cancel posting voids every journal or none, also a settlement of a release with one journal;
 * - a settlement date that is not on the calendar is refused by both routes;
 * - two settlements over two months in parallel (committed, removed again).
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
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { setPeriodLockInTx } from '../../services/periodLock';
import type { Actor } from '../../services/paymentRequestRules';
import { payPaymentRequestInTx } from '../../services/paymentRequestService';
import { cancelSettlementPostingInTx, postSettlementInTx, previewSettlementInTx } from '../../services/paymentRequestSettlementService';
import { systemAccounts } from '../../services/systemAccounts';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, leaf } from '../helpers/reportFixture';
import { assertRegistersMatchGl, createRegisterWorld, paidAdvance, registerAsset, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2465;
const NEXT = Y + 1;
const JT = 1_000_000;
const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);
/** 10:00 WIB on a day. */
const at = (day: string) => new Date(`${day}T03:00:00.000Z`);
const JAN10 = `${NEXT}-01-10`;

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

/** The world over both years, without a lock. */
async function inWorld(fn: (tx: Tx, w: RegisterWorld) => Promise<void>) {
  // Only the Date clock moves: a role move is dated today and compared with the payment's creation time.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at(`${Y}-12-20`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const w = await createRegisterWorld(tx, Y);
      await createFiscalYear(tx, { year: NEXT });
      await setLock(tx, w, null);
      await fn(tx, w);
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
  setPeriodLockInTx(tx, { lockDate, reason: 'Uji pertanggungjawaban', userId: w.userId, today: `${NEXT}-12-31` });

const unmapPayable = (tx: Tx) => tx.systemAccountMapping.deleteMany({ where: { role: 'EMPLOYEE_REIMBURSE_PAYABLE' } });

type Spent = ReadonlyArray<readonly [day: string | null, amount: number]>;

const settlementRows = (expenseAccountId: string, spent: Spent) => spent.map(([day, amount], i) => ({
  lineNo: i + 1, description: `Belanja ${i + 1}`, amount: amount * JT, expenseAccountId, expenseDate: day ? utc(day) : null,
}));

/** 5 jt paid on `paidDay`, the realization waiting for Finance. */
async function pendingSettlement(tx: Tx, w: RegisterWorld, paidDay: string, spent: Spent, accountId = w.accounts.expense.id) {
  const advance = await paidAdvance(tx, w, { day: paidDay, amount: 5 * JT });
  await tx.paymentRequest.update({
    where: { id: advance.request.id },
    data: { settlementStatus: 'PENDING_FINANCE', settlementLines: { create: settlementRows(accountId, spent) } },
  });
  return { id: advance.request.id, finance: advance.finance };
}

const post = (tx: Tx, w: RegisterWorld, s: { id: string; finance: Actor }, day = JAN10, now = day) =>
  postSettlementInTx(tx, s.id, s.finance, { settlementDate: day, cashAccountId: w.accounts.cash.id }, { now: at(now) });

/** Debit minus credit in millions. */
async function gl(tx: Tx, accountId: string, asOf: string): Promise<number> {
  const row = (await accountBalancesAsOf(tx, asOf, { accountIds: [accountId] })).get(accountId);
  return row ? Number(row.debit.minus(row.credit)) / JT : 0;
}

async function expectSettled(tx: Tx, w: RegisterWorld, days: readonly string[]) {
  const { employeeAdvance, reimbursePayable } = w.registers;
  for (const day of days) {
    expect(await gl(tx, employeeAdvance.id, day), `advance on ${day}`).toBeGreaterThanOrEqual(0);
    expect(await gl(tx, reimbursePayable.id, day), `payable on ${day}`).toBeLessThanOrEqual(0);
  }
  for (const account of [employeeAdvance, reimbursePayable]) expect(await gl(tx, account.id, `${NEXT}-12-31`)).toBe(0);
  await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01` });
  await assertReportsAgree(tx, { day: `${NEXT}-12-31`, fyStart: `${NEXT}-01-01` });
}

const rowsOf = async (tx: Tx, paymentRequestId: string) => {
  const rows = await tx.paymentRequestJournal.findMany({
    where: { paymentRequestId }, include: { journalEntry: true }, orderBy: [{ originDay: 'asc' }, { createdAt: 'asc' }],
  });
  return rows.map((r) => ({
    origin: r.originDay.toISOString().slice(0, 10), day: r.journalEntry.date.toISOString().slice(0, 10), advance: Number(r.advanceAmount) / JT, status: r.journalEntry.status,
  }));
};

d('settlement journals per expense month (E8-R9)', () => {
  it('advance paid 20 Dec, trip 22-24 Dec, posted 10 Jan: 5 jt expense in December, advance 0 on 31 Dec', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 3], [`${Y}-12-24`, 2]]);
      expect(await gl(tx, w.registers.employeeAdvance.id, `${Y}-12-31`)).toBe(5);
      const { journals } = await post(tx, w, s);
      expect(journals).toHaveLength(1);
      expect(journals[0]).toMatchObject({ sourceType: 'SYSTEM_DOC', sourceKey: `PAYMENT_REQUEST_SETTLEMENT:${s.id}:${Y}-12-31` });
      expect(await gl(tx, w.accounts.expense.id, `${Y}-12-30`)).toBe(0);
      expect(await gl(tx, w.accounts.expense.id, `${Y}-12-31`)).toBe(5);
      expect(await gl(tx, w.registers.employeeAdvance.id, `${Y}-12-31`)).toBe(0);
      expect(await rowsOf(tx, s.id)).toEqual([{ origin: `${Y}-12-31`, day: `${Y}-12-31`, advance: 5, status: 'Submitted' }]);
      await expectSettled(tx, w, [`${Y}-12-20`, `${Y}-12-31`]);
    });
  });

  it('spent 28 Dec, advance paid 5 Jan: December expense through the payable, cleared on 5 Jan', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${NEXT}-01-05`, [[`${Y}-12-28`, 5]]);
      const preview = await previewSettlementInTx(tx, s.id, { settlementDate: JAN10 }, { now: at(JAN10) });
      expect(preview).toMatchObject({ problems: [], warnings: [], mode: 'EXACT' });
      expect(preview.journals.map((j) => [j.originDay, j.day, j.moved])).toEqual([[`${Y}-12-31`, `${Y}-12-31`, false], [`${NEXT}-01-05`, `${NEXT}-01-05`, false]]);
      await post(tx, w, s);
      expect(await gl(tx, w.accounts.expense.id, `${Y}-12-31`)).toBe(5);
      expect(await gl(tx, w.registers.reimbursePayable.id, `${Y}-12-31`)).toBe(-5);
      expect(await gl(tx, w.registers.reimbursePayable.id, `${NEXT}-01-05`)).toBe(0);
      expect(await rowsOf(tx, s.id)).toMatchObject([{ origin: `${Y}-12-31`, advance: 0 }, { origin: `${NEXT}-01-05`, advance: 5 }]);
      await expectSettled(tx, w, [`${Y}-12-31`, `${NEXT}-01-04`, `${NEXT}-01-05`]);
    });
  });

  it('the same without the payable role: expensed on 5 Jan, with a warning', async () => {
    await inWorld(async (tx, w) => {
      await unmapPayable(tx);
      const s = await pendingSettlement(tx, w, `${NEXT}-01-05`, [[`${Y}-12-28`, 5]]);
      const preview = await previewSettlementInTx(tx, s.id, { settlementDate: JAN10 }, { now: at(JAN10) });
      expect(preview.problems).toEqual([]);
      expect(preview.warnings).toEqual([expect.stringContaining(`Belanja bulan ${Y}-12 dibebankan pada ${NEXT}-01-05, terlambat 1 bulan`)]);
      await post(tx, w, s);
      expect(await gl(tx, w.accounts.expense.id, `${NEXT}-01-04`)).toBe(0);
      expect(await gl(tx, w.accounts.expense.id, `${NEXT}-01-05`)).toBe(5);
      await expectSettled(tx, w, [`${NEXT}-01-04`, `${NEXT}-01-05`]);
    });
  });

  it.each([
    ['with the payable role: all 6 jt in December, 1 jt owed until 10 Jan', true, 6],
    ['without it: 5 jt in December, the excess on 10 Jan', false, 5],
  ])('6 jt spent from 5 jt last month, %s', async (_label, mapped, december) => {
    await inWorld(async (tx, w) => {
      if (!mapped) await unmapPayable(tx);
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 6]]);
      const cashBefore = await gl(tx, w.accounts.cash.id, `${NEXT}-01-09`);
      await post(tx, w, s);
      expect(await gl(tx, w.accounts.expense.id, `${Y}-12-31`)).toBe(december);
      expect(await gl(tx, w.accounts.expense.id, JAN10)).toBe(6);
      expect(await gl(tx, w.registers.reimbursePayable.id, `${Y}-12-31`)).toBe(december === 6 ? -1 : 0);
      expect(await gl(tx, w.accounts.cash.id, `${NEXT}-01-09`)).toBe(cashBefore);
      expect(await gl(tx, w.accounts.cash.id, JAN10)).toBe(cashBefore - 1);
      await expectSettled(tx, w, [`${Y}-12-31`, JAN10]);
    });
  });

  it('a machine of 6 jt from 5 jt last month, without the payable role: one journal, linked to the asset at full cost', async () => {
    await inWorld(async (tx, w) => {
      await unmapPayable(tx);
      const yearEnds = [`${Y}-12-31`, `${NEXT}-12-31`];
      const before = await Promise.all(yearEnds.map((day) => registerDifferences(tx, day, ['assets'])));
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 6]], w.registers.fixedAsset.id);
      const preview = await previewSettlementInTx(tx, s.id, { settlementDate: JAN10, cashAccountId: w.accounts.cash.id }, { now: at(JAN10) });
      expect(preview.warnings).toEqual([expect.stringContaining(`Belanja bulan ${Y}-12 dibebankan pada ${JAN10}, terlambat 1 bulan`)]);
      const { journal, journals } = await post(tx, w, s);
      expect(journals).toHaveLength(1);
      expect(await gl(tx, w.registers.fixedAsset.id, `${Y}-12-31`)).toBe(0);
      await registerAsset(w, { day: JAN10, cost: 6 * JT, months: 60, journalId: journal.id });
      for (const [i, day] of yearEnds.entries()) await assertRegistersMatchGl(tx, day, { registers: ['assets'], before: before[i] });
      await expectSettled(tx, w, [`${Y}-12-31`, JAN10]);
    });
  });

  it('the remainder comes back on the settlement date, and a line without a date counts there', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 3], [null, 1]]);
      const { request, journals } = await post(tx, w, s);
      expect(request.settlementJournalId).toBe(journals[1]!.id);
      expect(await rowsOf(tx, s.id)).toMatchObject([{ origin: `${Y}-12-31`, advance: 3 }, { origin: JAN10, advance: 2 }]);
      expect(await gl(tx, w.accounts.expense.id, `${Y}-12-31`)).toBe(3);
      expect(await gl(tx, w.registers.employeeAdvance.id, `${NEXT}-01-09`)).toBe(2);
      expect(await gl(tx, w.accounts.cash.id, JAN10)).toBe(-4);
      await expectSettled(tx, w, [`${Y}-12-31`, JAN10]);
    });
  });
});

d('settlement of a locked or closed December', () => {
  it('closed: booked on 1 January, the origin day in the narration, the sourceKey and the row; Finance is told', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 4], [`${NEXT}-01-03`, 1]]);
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      const preview = await previewSettlementInTx(tx, s.id, { settlementDate: JAN10 }, { now: at(JAN10) });
      expect(preview.journals).toMatchObject([{ originDay: `${Y}-12-31`, day: `${NEXT}-01-01`, moved: true, crossesOpenYear: false }, { day: JAN10, moved: false }]);
      expect(preview.warnings).toEqual([`Jurnal tanggal ${Y}-12-31 dibukukan pada ${NEXT}-01-01 karena periodenya sudah dikunci atau ditutup.`]);

      const { journals, events } = await post(tx, w, s);
      expect(journals[0]!.narration).toMatch(new RegExp(`\\(periode asal ${Y}-12-31\\)$`));
      expect(journals[0]).toMatchObject({ entryNumber: `JV-${NEXT}01-0001`, sourceKey: `PAYMENT_REQUEST_SETTLEMENT:${s.id}:${Y}-12-31` });
      expect(await rowsOf(tx, s.id)).toMatchObject([{ origin: `${Y}-12-31`, day: `${NEXT}-01-01`, advance: 4 }, { origin: JAN10, day: JAN10, advance: 1 }]);
      expect(events.map((e) => [e.kind, e.note])).toEqual([['settlement_settled', null], ['settlement_journals_moved', `${Y}-12-31 → ${NEXT}-01-01`]]);
      expect(await gl(tx, w.accounts.expense.id, `${Y}-12-31`)).toBe(0);
      await expectSettled(tx, w, [`${Y}-12-31`, `${NEXT}-01-01`, JAN10]);
    });
  });

  it('locked while its year is open: same day, and the warning says to move the lock back', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 5]]);
      await setLock(tx, w, `${Y}-12-31`);
      const preview = await previewSettlementInTx(tx, s.id, { settlementDate: JAN10 }, { now: at(JAN10) });
      expect(preview.journals).toMatchObject([{ day: `${NEXT}-01-01`, crossesOpenYear: true }]);
      expect(preview.warnings).toEqual([expect.stringContaining('Mundurkan kunci periode')]);
      // Locked past today: nothing can be posted, and the preview says so instead of failing.
      await setLock(tx, w, JAN10);
      const blocked = await previewSettlementInTx(tx, s.id, { settlementDate: JAN10 }, { now: at(JAN10) });
      expect(blocked.journals).toMatchObject([{ day: null }]);
      expect(blocked.problems).toEqual([expect.stringContaining('belum tiba')]);
      await expect(post(tx, w, s)).rejects.toMatchObject({ code: 'PERIOD_LOCKED' });
      await setLock(tx, w, `${Y}-12-31`);
      await post(tx, w, s);
      expect(await rowsOf(tx, s.id)).toMatchObject([{ origin: `${Y}-12-31`, day: `${NEXT}-01-01` }]);
      await expectSettled(tx, w, [`${Y}-12-31`, `${NEXT}-01-01`]);
    });
  });
});

d('settlement after the advance role moved', () => {
  /** Moves the advance role and its balance to a new leaf on `day`. */
  async function moveRole(tx: Tx, w: RegisterWorld, label: string, day: string) {
    const account = await leaf(tx, label, 'ASSET', 'CURRENT_ASSET', 'OPERATING');
    vi.setSystemTime(at(day));
    const remap = await callRoute(systemAccountsRouter, 'put', '/', {
      body: { mappings: [{ role: 'EMPLOYEE_ADVANCE', accountId: account.id }], transferBalance: true, reason: 'Pindah akun kasbon' }, userId: w.userId, role: 'Admin',
    });
    expect(remap.status, JSON.stringify(remap.body)).toBe(200);
    return account;
  }
  const balances = async (tx: Tx, accounts: ReadonlyArray<{ id: string }>, day: string) => {
    const out: number[] = [];
    for (const a of accounts) out.push(await gl(tx, a.id, day));
    return out;
  };

  it('credits the account of each day and corrects the reclass: both accounts are right on every date, also once the old one is inactive', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 3], [`${NEXT}-01-08`, 1]]);
      const old = w.registers.employeeAdvance;
      const accounts = [old, await moveRole(tx, w, 'KASBON-BARU', `${NEXT}-01-05`)];
      await tx.account.update({ where: { id: old.id }, data: { isActive: false } });
      const paid = async () => {
        expect(await balances(tx, accounts, `${Y}-12-31`)).toEqual([5, 0]);
        expect(await balances(tx, accounts, JAN10)).toEqual([0, 5]);
      };
      await paid();

      const expectPosted = async () => {
        expect(await balances(tx, accounts, `${Y}-12-31`)).toEqual([2, 0]);
        expect(await balances(tx, accounts, `${NEXT}-01-04`)).toEqual([2, 0]);
        expect(await balances(tx, accounts, `${NEXT}-01-05`)).toEqual([0, 2]);
        expect(await balances(tx, accounts, JAN10)).toEqual([0, 0]);
        expect((await rowsOf(tx, s.id)).filter((r) => r.status === 'Submitted')).toMatchObject([
          { origin: `${Y}-12-31`, advance: 3 }, { origin: `${NEXT}-01-05`, day: `${NEXT}-01-05`, advance: 0 }, { origin: JAN10, advance: 2 },
        ]);
        await expectSettled(tx, w, [`${Y}-12-31`, `${NEXT}-01-05`, JAN10]);
      };
      const preview = await previewSettlementInTx(tx, s.id, { settlementDate: JAN10, cashAccountId: w.accounts.cash.id }, { now: at(JAN10) });
      expect(preview.problems).toEqual([]);
      expect(preview.journals.map((j) => j.day)).toEqual([`${Y}-12-31`, `${NEXT}-01-05`, JAN10]);
      expect(preview.journals[1]!.lines).toMatchObject([{ side: 'DR', accountId: old.id, amount: 3 * JT }, { side: 'CR', accountId: accounts[1]!.id, amount: 3 * JT }]);
      const { journals, request } = await post(tx, w, s);
      expect(journals[1]!.sourceKey).toBe(`PAYMENT_REQUEST_ADVANCE_MOVE:${s.id}:${NEXT}-01-05`);
      expect(request.settlementJournalId).toBe(journals[2]!.id);
      await expectPosted();

      await cancelSettlementPostingInTx(tx, s.id, s.finance, 'Salah akun');
      expect((await rowsOf(tx, s.id)).map((r) => r.status)).toEqual(['Cancelled', 'Cancelled', 'Cancelled']);
      await paid();
      await post(tx, w, s);
      await expectPosted();
    });
  });

  it('all spent before two moves: every account is 0 on 31 Dec and stays there, and the link names the settlement journal', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 5]]);
      const accounts = [w.registers.employeeAdvance, await moveRole(tx, w, 'KASBON-2', `${NEXT}-01-05`), await moveRole(tx, w, 'KASBON-3', `${NEXT}-01-07`)];
      const { journals, request } = await post(tx, w, s);
      expect(journals).toHaveLength(3);
      expect(request.settlementJournalId).toBe(journals[0]!.id);
      for (const day of [`${Y}-12-31`, `${NEXT}-01-05`, `${NEXT}-01-07`, `${NEXT}-12-31`]) expect(await balances(tx, accounts, day), day).toEqual([0, 0, 0]);
      expect((await rowsOf(tx, s.id)).map((r) => r.advance)).toEqual([5, 0, 0]);
      await expectSettled(tx, w, [`${Y}-12-31`, JAN10]);
    });
  });
});

d('settlement date after today', () => {
  it('is refused although no journal would fall on it', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 5]]);
      for (const day of [`${NEXT}-12-10`, `${NEXT + 30}-01-10`]) {
        const preview = await previewSettlementInTx(tx, s.id, { settlementDate: day }, { now: at(JAN10) });
        expect(preview.problems).toEqual([`Tanggal pertanggungjawaban ${day} tidak boleh sesudah hari ini (${JAN10}).`]);
        await expect(post(tx, w, s, day, JAN10)).rejects.toMatchObject({ code: 'PERIOD_LOCKED' });
      }
      expect(await rowsOf(tx, s.id)).toEqual([]);
      expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ settlementStatus: 'PENDING_FINANCE', settlementDate: null });
    });
  });
});

d('cancel posting', () => {
  it('voids every journal or none: refused while December is closed or locked, whole once it is open; then posts again', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 3], [`${NEXT}-01-08`, 2]]);
      await post(tx, w, s);
      const cancel = () => cancelSettlementPostingInTx(tx, s.id, s.finance, 'Salah akun');
      const expectUntouched = async () => {
        expect((await rowsOf(tx, s.id)).map((r) => r.status)).toEqual(['Submitted', 'Submitted']);
        expect((await tx.paymentRequest.findUniqueOrThrow({ where: { id: s.id } })).settlementStatus).toBe('SETTLED');
      };
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      await expect(cancel()).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
      await expectUntouched();
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false } });
      await setLock(tx, w, `${Y}-12-31`);
      await expect(cancel()).rejects.toMatchObject({ code: 'PERIOD_LOCKED' });
      await expectUntouched();
      await setLock(tx, w, null);

      const { request } = await cancel();
      expect(request).toMatchObject({ settlementStatus: 'PENDING_FINANCE', settlementJournalId: null, settlementDate: null });
      expect((await rowsOf(tx, s.id)).map((r) => r.status)).toEqual(['Cancelled', 'Cancelled']);
      const voided = await tx.journalEntry.findMany({ where: { paymentRequestJournal: { paymentRequestId: s.id } } });
      expect(voided.every((j) => j.cancelledById === s.finance.id && j.cancelReason === 'Salah akun')).toBe(true);
      expect(await gl(tx, w.accounts.expense.id, `${NEXT}-12-31`)).toBe(0);
      expect(await gl(tx, w.registers.employeeAdvance.id, `${NEXT}-12-31`)).toBe(5);

      await post(tx, w, s);
      expect((await rowsOf(tx, s.id)).filter((r) => r.status === 'Submitted')).toHaveLength(2);
      await expectSettled(tx, w, [`${Y}-12-31`, JAN10]);
    });
  });

  it('a settlement of an older release (one journal, linked directly, no row) still cancels', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${NEXT}-01-02`, [[`${NEXT}-01-08`, 4]]);
      const { journal } = await post(tx, w, s);
      await tx.journalEntry.update({ where: { id: journal.id }, data: { sourceKey: null } });
      await tx.paymentRequestJournal.deleteMany({ where: { paymentRequestId: s.id } });
      await cancelSettlementPostingInTx(tx, s.id, s.finance, 'Salah tanggal');
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: journal.id } })).status).toBe('Cancelled');
      expect(await gl(tx, w.registers.employeeAdvance.id, `${NEXT}-12-31`)).toBe(5);
      await assertReportsAgree(tx, { day: `${NEXT}-12-31`, fyStart: `${NEXT}-01-01` });
    });
  });

  it('needs doc.cancel on the route, and the detail offers it only then', async () => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${NEXT}-01-02`, [[`${NEXT}-01-08`, 5]]);
      await post(tx, w, s);
      const canceller = await createCapUser(tx, ['doc.cancel'], { perms: { payment_request: 'edit' } });
      const call = (who: { userId: string; role: string }) =>
        callRoute(paymentRequestsRouter, 'post', '/:id/settlement/cancel-posting', { params: { id: s.id }, body: { reason: 'Salah akun' }, ...who });
      const offered = async (who: { userId: string; role: string }) =>
        (await callRoute(paymentRequestsRouter, 'get', '/:id', { params: { id: s.id }, ...who })).body.actions.settlement.cancelPosting;
      const without = { userId: s.finance.id, role: s.finance.role };
      expect(await offered(without)).toBe(false);
      expect((await call(without)).status).toBe(403);
      expect(await offered(canceller)).toBe(true);
      const done = await call(canceller);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body.settlementStatus).toBe('PENDING_FINANCE');
    });
  });
});

d('settlement date on the routes', () => {
  // The day used to roll over (31 February = 3 March) or end in a 500.
  it.each([`${NEXT}-13-45`, `${NEXT}-02-31`])('refuses %s, a day that does not exist: 400 on preview and post, nothing posted', async (settlementDate) => {
    await inWorld(async (tx, w) => {
      const s = await pendingSettlement(tx, w, `${Y}-12-20`, [[`${Y}-12-22`, 3]]);
      for (const path of ['/:id/settlement/preview', '/:id/settlement/post']) {
        const res = await callRoute(paymentRequestsRouter, 'post', path, {
          params: { id: s.id }, body: { settlementDate, cashAccountId: w.accounts.cash.id }, userId: s.finance.id, role: s.finance.role,
        });
        expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(400);
        expect(res.body.error).toBe('Tanggal tidak valid.');
      }
      expect(await rowsOf(tx, s.id)).toEqual([]);
      expect((await tx.paymentRequest.findUniqueOrThrow({ where: { id: s.id } })).settlementStatus).toBe('PENDING_FINANCE');
    });
  });
});

d('two settlements over two months in parallel', () => {
  it('post without a deadlock and share no number', async () => {
    const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
    const payer = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
    const finance: Actor = { id: payer.id, role: payer.role, isSuperAdmin: false, isFinance: true };
    const account = (label: string, rootType: 'ASSET' | 'EXPENSE') =>
      prisma.account.create({ data: { name: `IT-SEM ${label}`, accountNumber: `IT-SEM-${label}-${tag}`, accountType: rootType, rootType } });
    const pids: number[] = [];
    const waitUntilBlocked = async (index: number) => {
      for (let i = 0; i < 200; i += 1) {
        if (pids[index] !== undefined) {
          const [row] = await prisma.$queryRaw<{ blocked: boolean }[]>`SELECT cardinality(pg_blocking_pids(${pids[index]}::int)) > 0 AS blocked`;
          if (row.blocked) return;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`settlement ${index} never waited`);
    };

    const years = [await prisma.$transaction((tx) => createFiscalYear(tx, { year: Y })), await prisma.$transaction((tx) => createFiscalYear(tx, { year: NEXT }))];
    const fiscalYearId = { in: years.map((y) => y.id) };
    const requester = await prisma.user.create({ data: { username: `it-sem-${tag}`, fullName: 'IT-SEM', email: `it-sem-${tag}@test.invalid`, passwordHash: '-', role: 'Viewer' } });
    const [cash, advance, first, second] = [await account('KAS', 'ASSET'), await account('KASBON', 'ASSET'), await account('BEBAN-1', 'EXPENSE'), await account('BEBAN-2', 'EXPENSE')];
    await prisma.systemAccountMapping.create({ data: { role: 'CASH', accountId: cash.id, sortOrder: 900 } });
    const type = await prisma.paymentRequestType.create({ data: { code: `ITSEM-${tag}`, name: 'IT-SEM', kind: 'TRAVEL', requiresSettlement: true } });
    const ids: string[] = [];
    const runs: Array<ReturnType<typeof postSettlementInTx>> = [];
    try {
      // December and January, and January and February.
      for (const spent of [[[`${Y}-12-28`, 2], [`${NEXT}-01-05`, 1]], [[`${NEXT}-02-03`, 1], [`${NEXT}-01-05`, 2]]] as Spent[]) {
        const pr = await prisma.paymentRequest.create({ data: {
          number: `PP-ITSEM-${tag}-${ids.length}`, requesterId: requester.id, typeId: type.id, payeeName: 'IT-SEM', purpose: 'Uji paralel', totalAmount: 5 * JT,
          status: 'APPROVED', lines: { create: [{ lineNo: 1, description: 'Uang muka', amount: 5 * JT }] },
        } });
        ids.push(pr.id);
        const { journal } = await prisma.$transaction((tx) => payPaymentRequestInTx(tx, pr.id, finance, { cashAccountId: cash.id, paymentDate: `${Y}-12-20` }));
        // The advance sits on the fixture's own account, whatever the shared database maps.
        const mapped = await prisma.journalItem.findFirstOrThrow({ where: { journalEntryId: journal.id, debit: { gt: 0 } } });
        await prisma.$transaction([
          prisma.account.update({ where: { id: mapped.accountId }, data: { balance: { decrement: 5 * JT } } }),
          prisma.account.update({ where: { id: advance.id }, data: { balance: { increment: 5 * JT } } }),
          prisma.journalItem.update({ where: { id: mapped.id }, data: { accountId: advance.id } }),
          prisma.accountingLedgerEntry.updateMany({ where: { referenceId: journal.id, accountId: mapped.accountId }, data: { accountId: advance.id } }),
          prisma.paymentRequest.update({ where: { id: pr.id }, data: {
            settlementStatus: 'PENDING_FINANCE', settlementLines: { create: settlementRows(first.id, spent).map((l) => ({ ...l, expenseAccountId: null })) },
          } }),
        ]);
      }
      const run = (index: number) => prisma.$transaction(async (tx) => {
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        pids[index] = pid;
        const lines = await tx.paymentRequestSettlementLine.findMany({ where: { paymentRequestId: ids[index] }, orderBy: { lineNo: 'asc' } });
        const accounts = index === 0 ? [first.id, second.id] : [second.id, first.id];
        return postSettlementInTx(tx, ids[index]!, finance, {
          settlementDate: index === 0 ? JAN10 : `${NEXT}-02-10`, cashAccountId: cash.id, lineAccounts: lines.map((l, i) => ({ id: l.id, expenseAccountId: accounts[i]! })),
        }, { now: at(`${NEXT}-02-10`) });
      }, { timeout: 60_000, maxWait: 20_000 });

      // A third transaction holds the January series, the second settlement first in the queue. Taking
      // number and accounts per journal, the first would hold the accounts of its December journal
      // while it waits for January, and the second would hold January and want those accounts.
      await prisma.$transaction(async (tx) => {
        await generateDocumentNumber(tx, 'JV', utc(JAN10), years[1]!.id);
        runs.push(run(1));
        await waitUntilBlocked(1);
        runs.push(run(0));
        await waitUntilBlocked(0);
      }, { timeout: 60_000 });
      const numbers = (await Promise.all(runs)).flatMap((r) => r.journals.map((j) => j.entryNumber));
      expect(numbers).toHaveLength(4);
      expect(new Set(numbers).size).toBe(4);
      const left = await prisma.$transaction((tx) => accountBalancesAsOf(tx, `${NEXT}-12-31`, { accountIds: [advance.id] }));
      expect(Number(left.get(advance.id)?.balance ?? 0)).toBe(0);
    } finally {
      await Promise.allSettled(runs);
      const posted = await prisma.journalEntry.findMany({ where: { fiscalYearId, status: { not: 'Cancelled' } }, select: { id: true } });
      await prisma.$transaction(async (tx) => { for (const j of posted) await voidJournalByIdInTx(tx, j.id); }, { timeout: 60_000 });
      await prisma.paymentRequest.deleteMany({ where: { id: { in: ids } } });
      await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId } });
      await prisma.journalEntry.deleteMany({ where: { fiscalYearId } });
      await prisma.paymentRequestType.delete({ where: { id: type.id } });
      await prisma.systemAccountMapping.deleteMany({ where: { accountId: cash.id } });
      await prisma.account.deleteMany({ where: { accountNumber: { endsWith: `-${tag}` } } });
      await prisma.user.delete({ where: { id: requester.id } });
      await prisma.fiscalYear.deleteMany({ where: { id: fiscalYearId } });
    }
  }, 120_000);
});
