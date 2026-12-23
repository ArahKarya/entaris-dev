/**
 * Employee advance sub-ledger against the general ledger (E8-R11, plan step 10 PR-10.E2a), fixture years
 * 2472-2473. Advances come from payment requests and from the cash book:
 *
 * - 5 jt + 3 jt through requests and 2 jt through the cash book = 10 jt = the advance account;
 * - as of 31 December and 10 January: settlements and returns count from their journal day;
 * - a cash book advance cancelled from the Journal menu, a cancelled payment and a cancelled settlement
 *   leave the sub-ledger on every date;
 * - a request paid without a settlement and cash book rows without an employee stay listed;
 * - an ordinary payment to an asset account is no advance once its type becomes one; of a payment with
 *   more lines only the one on the advance account is;
 * - a role move that carries the balance keeps every date equal; what a later cancel leaves behind is
 *   named, and gone after the sweep; a cash book row written to the former account stays there;
 * - a journal of another origin on the account shows as the difference, also in the health check;
 * - an employee without finance rights sees only their own.
 *
 * Runs in rollback transactions. Unless a test says otherwise it ends with the sub-ledger equal to the
 * GL on both year ends and assertReportsAgree.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/telegramService', () => ({
  isPersonalTelegramOn: vi.fn(async () => false),
  pushTelegram: vi.fn(async () => undefined),
  pushTelegramToUser: vi.fn(async () => undefined),
}));

import cashBookDraftsRouter from '../../routes/cashBookDrafts';
import journalsRouter from '../../routes/journals';
import paymentRequestsRouter from '../../routes/paymentRequests';
import systemAccountsRouter from '../../routes/systemAccounts';
import { checkEmployeeAdvancesVsGl } from '../../routes/health/advanceChecks';
import { findEmployeeAdvanceDiffs } from '../../services/employeeAdvanceCheck';
import { employeeRegisterLineRules, DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { postJournal } from '../../services/ledger/postJournal';
import { cancelPaymentRequestPaymentInTx, createPaymentRequestInTx, payPaymentRequestInTx } from '../../services/paymentRequestService';
import { cancelSettlementPostingInTx, postSettlementInTx } from '../../services/paymentRequestSettlementService';
import { systemAccounts } from '../../services/systemAccounts';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertRegistersMatchGl, createRegisterWorld, mapRegisterRole, paidAdvance, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';
import { assertReportsAgree, leaf } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const JT = 1_000_000;
const DEC31 = '2472-12-31';
const YEAR_ENDS = [DEC31, '2473-12-31'];
const NOW = '2473-06-30';
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`.toUpperCase();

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

type User = { userId: string; role: string };
interface World extends RegisterWorld {
  /** Finance user who may also cancel. */
  finance: User;
  /** Fails unless the sub-ledger equals the GL on `day`, apart from what the database had before. */
  matches: (day: string) => Promise<void>;
}

/** `matched: false` = the test leaves a difference on purpose. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>, { matched = true } = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${NOW}T10:00:00+07:00`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const world = await createRegisterWorld(tx, 2472);
      await createFiscalYear(tx, { year: 2473 });
      const finance = await createCapUser(tx, ['doc.cancel'], { perms: { journal: 'edit', payment_request: 'edit' } });
      // Nothing is dated in the fixture years yet, so the differences of any of their days are those of the first.
      const before = await registerDifferences(tx, '2472-01-01', ['advances']);
      const matches = (day: string) => assertRegistersMatchGl(tx, day, { registers: ['advances'], before });
      await fn(tx, { ...world, finance, matches });
      for (const day of YEAR_ENDS) {
        if (matched) await matches(day);
        await assertReportsAgree(tx, { day, fyStart: `${day.slice(0, 4)}-01-01` });
      }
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

async function employee(tx: Tx, mark: string): Promise<string> {
  const { userId } = await createCapUser(tx, []);
  await tx.user.update({ where: { id: userId }, data: { fullName: `Karyawan ${mark} ${tag()}` } });
  return userId;
}

/** Posts one cash book row; `amount` is negative for a return. */
async function cashBook(w: World, day: string, amount: number, employeeId: string) {
  const row = {
    date: day, description: `Kasbon ${tag()}`, employeeId,
    ...(amount > 0 ? { keluar: amount, txnType: 'uang_muka' } : { masuk: -amount, txnType: 'terima_kasbon' }),
  };
  const draft = await callRoute(cashBookDraftsRouter, 'post', '/', { ...w.finance, body: { entryDate: day, cashAccountId: w.accounts.cash.id, rows: [row] } });
  expect(draft.status, JSON.stringify(draft.body)).toBe(201);
  const res = await callRoute(cashBookDraftsRouter, 'post', '/:id/post', { ...w.finance, params: { id: draft.body.id }, body: {} });
  expect(res, JSON.stringify(res.body)).toMatchObject({ status: 200, body: { status: 'Posted' } });
  return { rowId: draft.body.rows[0].id as string, journalId: res.body.journals[0].journalEntryId as string };
}

/** A paid request of an ordinary type, one line per account. */
async function paidOrdinary(tx: Tx, w: World, day: string, amounts: ReadonlyArray<readonly [accountId: string, amount: number]>) {
  const type = await tx.paymentRequestType.create({ data: { code: `ITE2A-${tag()}`, name: 'IT-E2A Lain', kind: 'OTHER' } });
  const employeeId = await employee(tx, tag());
  const { id } = await createPaymentRequestInTx(tx, { id: employeeId, role: 'User', isSuperAdmin: false, isFinance: false }, {
    typeId: type.id, payeeKind: 'EMPLOYEE', payeeName: 'IT-E2A', purpose: 'IT-E2A lain',
    lines: amounts.map(([expenseAccountId, amount], i) => ({ description: `Baris ${i + 1}`, amount, expenseAccountId })),
  });
  await tx.paymentRequest.update({ where: { id }, data: { status: 'APPROVED' } });
  await payPaymentRequestInTx(tx, id, { id: w.finance.userId, role: w.finance.role, isSuperAdmin: false, isFinance: true }, { cashAccountId: w.accounts.cash.id, paymentDate: day });
  return { id, typeId: type.id, employeeId };
}

type Paid = Awaited<ReturnType<typeof paidAdvance>>;
async function settle(tx: Tx, w: World, paid: Paid, spent: number, day: string) {
  await tx.paymentRequest.update({ where: { id: paid.request.id }, data: {
    settlementStatus: 'PENDING_FINANCE',
    settlementLines: { create: [{ lineNo: 1, description: 'Nota', amount: spent, expenseDate: new Date(`${day}T00:00:00Z`), expenseAccountId: w.accounts.expense.id }] },
  } });
  await postSettlementInTx(tx, paid.request.id, paid.finance, { settlementDate: day, cashAccountId: w.accounts.cash.id });
}

async function advances(u: User, query: Record<string, string>) {
  const res = await callRoute(paymentRequestsRouter, 'get', '/advances', { ...u, query });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
type Listed = { employeeId: string | null; balance: number; documents: Array<{ id: string; remaining: number }> };
const balanceOf = async (w: World, asOf: string, employeeId: string): Promise<number> => {
  const { data } = await advances(w.finance, { asOf, limit: '200' });
  return data.find((e: Listed) => e.employeeId === employeeId)?.balance ?? 0;
};
const accountOf = async (w: World, asOf: string, id = w.registers.employeeAdvance.id) =>
  (await advances(w.finance, { asOf })).accounts.find((a: { accountId: string }) => a.accountId === id);

d('GET /payment-requests/advances', () => {
  it('5 jt and 3 jt from requests and 2 jt from the cash book are 10 jt, the GL balance (E8-R11)', async () => {
    await inWorld(async (tx, w) => {
      const mark = tag();
      const first = await paidAdvance(tx, w, { day: '2472-03-01', amount: 5 * JT });
      const second = await paidAdvance(tx, w, { day: '2472-03-05', amount: 3 * JT });
      const andi = await employee(tx, mark);
      await tx.user.update({ where: { id: first.employeeId }, data: { fullName: `Budi ${mark}` } });
      await tx.user.update({ where: { id: second.employeeId }, data: { fullName: `Citra ${mark}` } });
      const { rowId } = await cashBook(w, '2472-03-10', 2 * JT, andi);

      const list = await advances(w.finance, { asOf: '2472-03-31', search: mark.toLowerCase() });
      expect(list).toMatchObject({ asOf: '2472-03-31', total: 3, totals: { balance: 10 * JT, requestBalance: 8 * JT, cashBookBalance: 2 * JT } });
      expect(list.data).toMatchObject([
        { employeeId: first.employeeId, name: `Budi ${mark}`, balance: 5 * JT, oldestDays: 30, documents: [{ source: 'REQUEST', id: first.request.id, number: first.request.number, settlementStatus: 'OPEN' }] },
        { employeeId: second.employeeId, balance: 3 * JT, oldestDays: 26 },
        { employeeId: andi, balance: 2 * JT, cashBookBalance: 2 * JT, oldestDays: 21, documents: [{ source: 'CASH_BOOK', id: rowId, amount: 2 * JT, remaining: 2 * JT, day: '2472-03-10' }] },
      ]);
      expect(await accountOf(w, '2472-03-31')).toMatchObject({ gl: 10 * JT, register: 10 * JT, difference: 0, note: null });

      const page = await advances(w.finance, { asOf: '2472-03-31', search: mark, page: '2', limit: '2' });
      expect(page).toMatchObject({ total: 3, page: 2, limit: 2, totals: { balance: 10 * JT }, data: [{ employeeId: andi }] });
      expect((await callRoute(paymentRequestsRouter, 'get', '/advances', { ...w.finance, query: { asOf: '31/03/2472' } })).status).toBe(400);
    });
  });

  it('31 December and 10 January: a settlement and a return count from their journal day', async () => {
    await inWorld(async (tx, w) => {
      const paid = await paidAdvance(tx, w, { day: '2472-12-20', amount: 5 * JT });
      const andi = await employee(tx, tag());
      await cashBook(w, '2472-12-28', 2 * JT, andi);
      await cashBook(w, '2473-01-05', -0.5 * JT, andi);
      await settle(tx, w, paid, 4 * JT, '2473-01-10');

      expect([await balanceOf(w, DEC31, paid.employeeId), await balanceOf(w, DEC31, andi)]).toEqual([5 * JT, 2 * JT]);
      expect([await balanceOf(w, '2473-01-09', paid.employeeId), await balanceOf(w, '2473-01-09', andi)]).toEqual([5 * JT, 1.5 * JT]);
      expect([await balanceOf(w, '2473-01-10', paid.employeeId), await balanceOf(w, '2473-01-10', andi)]).toEqual([0, 1.5 * JT]);
      expect(await accountOf(w, DEC31)).toMatchObject({ gl: 7 * JT, register: 7 * JT });
      for (const day of ['2472-12-19', '2473-01-05', '2473-01-10']) await w.matches(day);
    });
  });

  it('a cancelled cash book journal, payment and settlement leave it', async () => {
    await inWorld(async (tx, w) => {
      const andi = await employee(tx, tag());
      const { journalId } = await cashBook(w, '2472-05-01', 2 * JT, andi);
      const cancelled = await callRoute(journalsRouter, 'patch', '/:id/cancel', { ...w.finance, params: { id: journalId }, body: { reason: 'Salah catat' } });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(await tx.cashBookDraftRow.count({ where: { journalEntryId: journalId } })).toBe(1);
      expect(await balanceOf(w, DEC31, andi)).toBe(0);

      const paid = await paidAdvance(tx, w, { day: '2472-05-02', amount: 5 * JT });
      await settle(tx, w, paid, 5 * JT, '2472-05-20');
      expect(await balanceOf(w, DEC31, paid.employeeId)).toBe(0);
      await cancelSettlementPostingInTx(tx, paid.request.id, paid.finance, 'Salah tanggal');
      expect(await balanceOf(w, DEC31, paid.employeeId)).toBe(5 * JT);
      await w.matches('2472-05-20');

      const wrong = await paidAdvance(tx, w, { day: '2472-05-03', amount: 3 * JT });
      expect(await accountOf(w, DEC31)).toMatchObject({ gl: 8 * JT, register: 8 * JT });
      await cancelPaymentRequestPaymentInTx(tx, wrong.request.id, wrong.finance, 'Salah bayar');
      expect(await balanceOf(w, DEC31, wrong.employeeId)).toBe(0);
      expect(await accountOf(w, DEC31)).toMatchObject({ gl: 5 * JT, register: 5 * JT });
    });
  });

  it('lists a request paid without a settlement, and rows without an employee', async () => {
    await inWorld(async (tx, w) => {
      const paid = await paidAdvance(tx, w, { day: '2472-02-01', amount: 3 * JT });
      // As paid while its type did not require a settlement; the type became an ordinary one since.
      const pr = await tx.paymentRequest.update({ where: { id: paid.request.id }, data: { settlementStatus: null } });
      await tx.paymentRequestType.update({ where: { id: pr.typeId }, data: { kind: 'OTHER' } });
      const { rowId } = await cashBook(w, '2472-02-02', 2 * JT, await employee(tx, tag()));
      await tx.cashBookDraftRow.update({ where: { id: rowId }, data: { employeeId: null } });

      const { data } = await advances(w.finance, { asOf: DEC31, limit: '200' });
      expect(data[0]).toMatchObject({ employeeId: null, name: null });
      expect(data[0].documents).toContainEqual(expect.objectContaining({ id: rowId, remaining: 2 * JT }));
      expect(data.find((e: Listed) => e.employeeId === paid.employeeId)).toMatchObject({
        name: expect.any(String), balance: 3 * JT, documents: [{ number: paid.request.number, settlementStatus: null }],
      });
    });
  });

  it('an ordinary payment to an asset account is no advance once its type becomes one', async () => {
    await inWorld(async (tx, w) => {
      const machine = await paidOrdinary(tx, w, '2472-06-01', [[w.registers.fixedAsset.id, 50 * JT]]);
      await tx.paymentRequestType.update({ where: { id: machine.typeId }, data: { kind: 'CASH_ADVANCE' } });
      expect(await balanceOf(w, DEC31, machine.employeeId)).toBe(0);
      expect(await accountOf(w, DEC31, w.registers.fixedAsset.id)).toBeUndefined();

      // An advance without a settlement, on an account the role left without a trace, is still one.
      const paid = await paidAdvance(tx, w, { day: '2472-06-02', amount: 3 * JT });
      await tx.paymentRequest.update({ where: { id: paid.request.id }, data: { settlementStatus: null } });
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', (await leaf(tx, 'KASBON-LAIN', 'ASSET', 'CURRENT_ASSET', 'OPERATING')).id);
      expect(await balanceOf(w, DEC31, paid.employeeId)).toBe(3 * JT);
      expect(await accountOf(w, DEC31)).toMatchObject({ gl: 3 * JT, register: 3 * JT });
    });
  });

  it('counts the line on the advance account of a payment with more lines', async () => {
    await inWorld(async (tx, w) => {
      const advanceId = w.registers.employeeAdvance.id;
      // Paid while the account was still open to request lines.
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', (await leaf(tx, 'KASBON-LAIN', 'ASSET', 'CURRENT_ASSET', 'OPERATING')).id);
      const paid = await paidOrdinary(tx, w, '2472-06-03', [[advanceId, 2 * JT], [w.accounts.expense.id, 10_000]]);
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', advanceId);
      expect(await balanceOf(w, DEC31, paid.employeeId)).toBe(2 * JT);
      expect(await accountOf(w, DEC31)).toMatchObject({ gl: 2 * JT, register: 2 * JT });
    });
  });

  it('shows an employee without finance rights only their own, without the accounts', async () => {
    await inWorld(async (tx, w) => {
      await paidAdvance(tx, w, { day: '2472-04-01', amount: 5 * JT });
      const own = await createCapUser(tx, []);
      await cashBook(w, '2472-04-02', 2 * JT, own.userId);
      expect(await advances(own, { asOf: DEC31 })).toMatchObject({ total: 1, totals: { balance: 2 * JT }, data: [{ employeeId: own.userId }], accounts: null });
      const noSuchDay = await callRoute(paymentRequestsRouter, 'get', '/advances', { ...own, query: { asOf: '2472-02-30' } });
      expect(noSuchDay).toMatchObject({ status: 400, body: { code: 'REPORT_DAY_INVALID' } });
    });
  });
});

d('Employee Advances vs GL', () => {
  it('stays equal over a role move with its balance; what a later cancel leaves is named until the sweep', async () => {
    await inWorld(async (tx, w) => {
      const paid = await paidAdvance(tx, w, { day: '2472-12-20', amount: 5 * JT });
      const andi = await employee(tx, tag());
      const { journalId } = await cashBook(w, '2472-12-28', 2 * JT, andi);
      const from = w.registers.employeeAdvance.id;
      const to = (await leaf(tx, 'KASBON-BARU', 'ASSET', 'CURRENT_ASSET', 'OPERATING')).id;
      const remap = await callRoute(systemAccountsRouter, 'put', '/', {
        userId: w.userId, role: 'Admin',
        body: { mappings: [{ role: 'EMPLOYEE_ADVANCE', accountId: to }], transferBalance: true, reason: 'Pindah akun kasbon' },
      });
      expect(remap.status, JSON.stringify(remap.body)).toBe(200);

      for (const day of [DEC31, '2473-06-29', NOW]) await w.matches(day);
      expect(await accountOf(w, DEC31, from)).toMatchObject({ gl: 7 * JT, register: 7 * JT });
      expect(await accountOf(w, NOW, to)).toMatchObject({ gl: 7 * JT, register: 7 * JT });
      expect(await balanceOf(w, NOW, paid.employeeId)).toBe(5 * JT);
      await cashBook(w, NOW, 1 * JT, andi);
      await w.matches(NOW);

      const cancelled = await callRoute(journalsRouter, 'patch', '/:id/cancel', { ...w.finance, params: { id: journalId }, body: { reason: 'Salah catat' } });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      const diffs = (await findEmployeeAdvanceDiffs(tx, { asOf: NOW })).filter((r) => [from, to].includes(r.accountId));
      expect(diffs.map((r) => [r.accountId, r.difference.toNumber(), r.note]).sort()).toEqual([[from, -2 * JT, 'remapResidue'], [to, 2 * JT, 'remapResidue']].sort());
      await w.matches(DEC31);

      const sweep = await callRoute(systemAccountsRouter, 'post', '/:role/sweep', { userId: w.userId, role: 'Admin', params: { role: 'EMPLOYEE_ADVANCE' }, body: { reason: 'Sapu sisa kasbon' } });
      expect(sweep.status, JSON.stringify(sweep.body)).toBe(200);
      await w.matches(NOW);
    });
  });

  it('a sweep leaves a cash book row written to the former account there; a later move takes it along', async () => {
    await inWorld(async (tx, w) => {
      const clockAt = (day: string) => vi.setSystemTime(new Date(`${day}T10:00:00+07:00`));
      const move = async (accountId: string) => {
        const res = await callRoute(systemAccountsRouter, 'put', '/', {
          userId: w.userId, role: 'Admin', body: { mappings: [{ role: 'EMPLOYEE_ADVANCE', accountId }], transferBalance: true, reason: 'Pindah akun kasbon' },
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
      };
      const from = w.registers.employeeAdvance.id;
      const [to, last] = [await leaf(tx, 'KASBON-B', 'ASSET', 'CURRENT_ASSET', 'OPERATING'), await leaf(tx, 'KASBON-C', 'ASSET', 'CURRENT_ASSET', 'OPERATING')];
      clockAt('2473-01-02');
      await paidAdvance(tx, w, { day: '2473-01-02', amount: 5 * JT });
      const wrong = await paidAdvance(tx, w, { day: '2473-01-02', amount: 3 * JT });
      clockAt('2473-01-05');
      await move(to.id);
      // As drafts from before the move were posted until 10.G1: to the account stored on the row.
      clockAt('2473-01-06');
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', from);
      await cashBook(w, '2473-01-06', 2 * JT, await employee(tx, tag()));
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', to.id);
      clockAt('2473-01-10');
      await cancelPaymentRequestPaymentInTx(tx, wrong.request.id, wrong.finance, 'Salah bayar');

      clockAt('2473-01-12');
      const sweep = await callRoute(systemAccountsRouter, 'post', '/:role/sweep', { userId: w.userId, role: 'Admin', params: { role: 'EMPLOYEE_ADVANCE' }, body: { reason: 'Sapu sisa kasbon' } });
      expect(sweep.body.transfers, JSON.stringify(sweep.body)).toEqual([expect.objectContaining({ fromAccountId: from, amount: '-3000000.00' })]);
      expect(await accountOf(w, '2473-01-12', from)).toMatchObject({ gl: 2 * JT, register: 2 * JT });
      expect(await accountOf(w, '2473-01-12', to.id)).toMatchObject({ gl: 5 * JT, register: 5 * JT });
      await w.matches('2473-01-12');

      clockAt('2473-01-20');
      await move(from);
      clockAt('2473-01-25');
      await move(last.id);
      expect(await accountOf(w, '2473-01-25', last.id)).toMatchObject({ gl: 7 * JT, register: 7 * JT });
      for (const day of ['2473-01-20', '2473-01-25']) await w.matches(day);
    });
  });

  it('reports a journal the modules did not post, and an account shared with another role', async () => {
    await inWorld(async (tx, w) => {
      const accountId = w.registers.employeeAdvance.id;
      const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: accountId } });
      await paidAdvance(tx, w, { day: '2472-06-01', amount: 5 * JT });
      await postJournal(tx, {
        date: new Date('2472-06-02T00:00:00.000Z'), narration: 'IT-E2A kasbon lama', sourceType: 'MANUAL', createdBy: w.userId, partyRule: 'off',
        accountRule: DOCUMENT_RULE, lineRules: employeeRegisterLineRules(accountId),
        lines: [{ accountId, debit: JT, credit: 0 }, { accountId: w.accounts.cash.id, debit: 0, credit: JT }],
      });
      const check = await checkEmployeeAdvancesVsGl(new Date('2472-06-02T08:00:00+07:00'));
      expect(check).toMatchObject({ name: 'Employee Advances vs GL', status: 'warning', fixable: false });
      expect(check.details).toContainEqual({ account_number: accountNumber, account_name: expect.any(String), gl: 6 * JT, register: 5 * JT, difference: JT, note: null });
      expect((await checkEmployeeAdvancesVsGl(new Date('2472-06-01T08:00:00+07:00'))).details).not.toContainEqual(expect.objectContaining({ account_number: accountNumber }));

      await tx.systemAccountMapping.create({ data: { role: 'OTHER_EXPENSE', accountId, sortOrder: 990 } });
      expect(await accountOf(w, DEC31)).toMatchObject({ difference: JT, note: 'sharedAccount' });
    }, { matched: false });
  });
});
