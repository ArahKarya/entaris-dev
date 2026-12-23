/**
 * Employee advance controls (E8-R11, plan step 10 PR-10.E2b), fixture year 2474.
 *
 * - an advance type saved without a settlement is refused; paying an advance always opens one;
 * - an opening balance per employee posts nothing and may not exceed what 1.5.6 holds beyond the registered
 *   advances on any day from its own on: 3 jt over an unregistered 2.9 jt is refused, two at the same time
 *   cannot both take it; the money it names cannot be cancelled or lowered away afterwards;
 * - it is returned through the cash book to 0, and not cancelled once returned;
 * - it is followed over a role move, also when it is registered after the move or a residue is left;
 * - a manual journal to 1.5.6 is refused, also with journal.control, while every advance flow still posts.
 *
 * The production list of enforced roles applies here. Everything runs in a rollback transaction and ends
 * with the sub-ledger equal to the GL, apart from the committed rows of the last test, removed after.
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
import coaRouter from '../../routes/coa';
import journalsRouter from '../../routes/journals';
import paymentRequestsRouter from '../../routes/paymentRequests';
import paymentRequestTypesRouter from '../../routes/paymentRequestTypes';
import systemAccountsRouter from '../../routes/systemAccounts';
import { registerAdvanceOpeningInTx } from '../../services/employeeAdvanceOpening';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { postJournal } from '../../services/ledger/postJournal';
import { cancelPaymentRequestPaymentInTx } from '../../services/paymentRequestService';
import { postSettlementInTx } from '../../services/paymentRequestSettlementService';
import { systemAccounts } from '../../services/systemAccounts';
import { voidJournalInTx } from '../../utils/journalCancel';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertRegistersMatchGl, createRegisterWorld, paidAdvance, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';
import { assertReportsAgree, leaf } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2474;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const CUTOVER = day('01-01');
const TODAY = day('06-30');
const utc = (s: string) => new Date(`${s}T00:00:00.000Z`);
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
  /** Finance with journal.control and doc.cancel. */
  control: User;
  matches: (asOf: string) => Promise<void>;
}

/** `openingGl`: what the advance account holds from the cut-over day on, named by nobody yet. */
async function inWorld(openingGl: number, fn: (tx: Tx, w: World) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T10:00:00+07:00`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const world = await createRegisterWorld(tx, Y);
      await tx.companySettings.upsert({
        where: { slug: 'default' }, update: { cutoverDate: utc(CUTOVER) }, create: { slug: 'default', companyName: '', cutoverDate: utc(CUTOVER) },
      });
      const control = await createCapUser(tx, ['journal.control', 'doc.cancel'], { perms: { journal: 'edit', payment_request: 'edit' } });
      const before = await registerDifferences(tx, CUTOVER, ['advances']);
      const w: World = { ...world, control, matches: (asOf) => assertRegistersMatchGl(tx, asOf, { registers: ['advances'], before }) };
      if (openingGl > 0) await looseAdvance(tx, w, CUTOVER, openingGl);
      await fn(tx, w);
      await w.matches(day('12-31'));
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: CUTOVER });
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

/** A journal to the advance account that no module explains, as from before the account was closed; `amount` is negative for a credit. */
async function looseAdvance(tx: Tx, w: RegisterWorld, on: string, amount: number): Promise<string> {
  const [debit, credit] = [Math.max(amount, 0), Math.max(-amount, 0)];
  const lines = [{ accountId: w.registers.employeeAdvance.id, debit, credit }, { accountId: w.accounts.cash.id, debit: credit, credit: debit }];
  const { journal } = await postJournal(tx, {
    date: utc(on), narration: 'IT-E2B kasbon lama', sourceType: 'MANUAL', createdBy: w.userId, accountRule: DOCUMENT_RULE, partyRule: 'off', lines,
  });
  return journal.id;
}
const cancelJournal = (u: User, id: string) => callRoute(journalsRouter, 'patch', '/:id/cancel', { ...u, params: { id }, body: { reason: 'Salah catat' } });

async function employee(tx: Tx): Promise<string> {
  return (await createCapUser(tx, [])).userId;
}
const open = (u: User, employeeId: string, amount: number, over: object = {}) =>
  callRoute(paymentRequestsRouter, 'post', '/advances/openings', { ...u, body: { employeeId, amount, ...over } });
async function opened(u: User, employeeId: string, amount: number, over: object = {}) {
  const res = await open(u, employeeId, amount, over);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; asOf: string; accountId: string };
}
const cancelOpening = (u: User, id: string, reason = 'Salah karyawan') =>
  callRoute(paymentRequestsRouter, 'post', '/advances/openings/:id/cancel', { ...u, params: { id }, body: { reason } });

/** Posts one cash book row; `amount` is negative for a return. */
async function cashBook(w: World, on: string, amount: number, employeeId: string) {
  const row = {
    date: on, description: `Kasbon ${tag()}`, employeeId,
    ...(amount > 0 ? { keluar: amount, txnType: 'uang_muka' } : { masuk: -amount, txnType: 'terima_kasbon' }),
  };
  const draft = await callRoute(cashBookDraftsRouter, 'post', '/', { ...w.control, body: { entryDate: on, cashAccountId: w.accounts.cash.id, rows: [row] } });
  expect(draft.status, JSON.stringify(draft.body)).toBe(201);
  return callRoute(cashBookDraftsRouter, 'post', '/:id/post', { ...w.control, params: { id: draft.body.id }, body: {} });
}

async function standing(w: World, asOf: string, employeeId: string) {
  const res = await callRoute(paymentRequestsRouter, 'get', '/advances', { ...w.control, query: { asOf, limit: '200' } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.find((e: { employeeId: string }) => e.employeeId === employeeId);
}
const glOf = async (tx: Tx, accountId: string): Promise<number> =>
  Number((await accountBalancesAsOf(tx, day('12-31'), { accountIds: [accountId] })).get(accountId)?.balance ?? 0);

async function moveRole(w: World, accountId: string) {
  const res = await callRoute(systemAccountsRouter, 'put', '/', {
    userId: w.userId, role: 'Admin', body: { mappings: [{ role: 'EMPLOYEE_ADVANCE', accountId }], transferBalance: true, reason: 'Pindah akun kasbon' },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

d('advance request types', () => {
  it('are refused without a settlement, on create and update; left out it is on', async () => {
    await inWorld(0, async (tx, w) => {
      const body = (kind: string, over: object = {}) => ({ code: `ITE2B-${tag()}`, name: 'IT-E2B Jenis', kind, ...over });
      const post = (b: object) => callRoute(paymentRequestTypesRouter, 'post', '/', { ...w.control, body: b });
      const refused = { status: 400, body: { code: 'ADVANCE_TYPE_NEEDS_SETTLEMENT' } };
      for (const kind of ['CASH_ADVANCE', 'TRAVEL']) {
        const off = body(kind, { requiresSettlement: false });
        expect(await post(off), kind).toMatchObject(refused);
        expect(await tx.paymentRequestType.count({ where: { code: off.code } })).toBe(0);
        const saved = await post(body(kind));
        expect(saved, JSON.stringify(saved.body)).toMatchObject({ status: 201, body: { requiresSettlement: true } });
        const put = await callRoute(paymentRequestTypesRouter, 'put', '/:id', { ...w.control, params: { id: saved.body.id }, body: off });
        expect(put, kind).toMatchObject(refused);
      }
      expect(await post(body('OTHER'))).toMatchObject({ status: 201, body: { requiresSettlement: false } });
    });
  });

  it('a paid advance opens its settlement, whatever its type says', async () => {
    await inWorld(0, async (tx, w) => {
      const first = await paidAdvance(tx, w, { day: day('03-01'), amount: JT });
      expect(first.request.settlementStatus).toBe('OPEN');
      // Left as an old type: paying again must not lose the settlement.
      await cancelPaymentRequestPaymentInTx(tx, first.request.id, first.finance, 'Salah bayar');
      await tx.paymentRequestType.update({ where: { id: first.request.typeId }, data: { requiresSettlement: false } });
      const res = await callRoute(paymentRequestsRouter, 'post', '/:id/pay', {
        ...w.control, params: { id: first.request.id }, body: { cashAccountId: w.accounts.cash.id, paymentDate: day('03-02') },
      });
      expect(res, JSON.stringify(res.body)).toMatchObject({ status: 200, body: { status: 'PAID', settlementStatus: 'OPEN' } });
    });
  });
});

d('POST /payment-requests/advances/openings', () => {
  it('refuses 3 jt over an unregistered 2.9 jt, takes 2.9 jt and posts nothing', async () => {
    await inWorld(2.9 * JT, async (tx, w) => {
      const andi = await employee(tx);
      // Registered advances are not free, whoever holds them.
      await paidAdvance(tx, w, { day: day('02-01'), amount: 5 * JT });
      expect((await cashBook(w, day('02-02'), JT, andi)).status).toBe(200);
      const journals = await tx.journalEntry.count({ where: { fiscalYearId: w.fy.id } });

      const refused = await open(w.control, andi, 3 * JT);
      expect(refused).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_EXCEEDED', error: expect.stringContaining('Rp 2900000.00') } });
      const row = await opened(w.control, andi, 2.9 * JT, { notes: 'Kasbon 2473' });
      expect(row).toMatchObject({ asOf: CUTOVER, accountId: w.registers.employeeAdvance.id, amount: 2.9 * JT });
      expect(await open(w.control, andi, 0.01)).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_EXCEEDED' } });

      expect(await tx.journalEntry.count({ where: { fiscalYearId: w.fy.id } })).toBe(journals);
      expect(await standing(w, TODAY, andi)).toMatchObject({
        balance: 3.9 * JT, cashBookBalance: 3.9 * JT, documents: [{ source: 'OPENING', id: row.id, day: CUTOVER, description: 'Kasbon 2473', number: null }, { source: 'CASH_BOOK' }],
      });
      for (const asOf of [CUTOVER, day('02-01'), TODAY]) await w.matches(asOf);
    });
  });

  it('needs journal.control, an existing employee, and a day from the cut-over date to today on which the money was there', async () => {
    await inWorld(0, async (tx, w) => {
      const andi = await employee(tx);
      await looseAdvance(tx, w, day('03-10'), 2 * JT);
      const plain = await createCapUser(tx, ['doc.cancel'], { perms: { payment_request: 'edit' } });
      expect((await open(plain, andi, JT)).status).toBe(403);
      expect((await cancelOpening(plain, 'x')).status).toBe(403);
      expect((await open(w.control, 'tidak-ada', JT)).status).toBe(400);
      for (const asOf of [`${Y - 1}-12-31`, day('07-01')]) {
        expect(await open(w.control, andi, JT, { asOf }), asOf).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_DAY_INVALID' } });
      }
      // The body schema refuses a day that is not on the calendar before the service reads it.
      expect(await open(w.control, andi, JT, { asOf: day('02-30') })).toMatchObject({ status: 400, body: { error: 'Tanggal tidak valid.' } });

      // On the cut-over date the account was still empty.
      expect(await open(w.control, andi, 2 * JT)).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_EXCEEDED' } });
      expect(await opened(w.control, andi, 2 * JT, { asOf: day('03-10') })).toMatchObject({ asOf: day('03-10') });
      for (const asOf of [day('03-09'), day('03-10')]) await w.matches(asOf);
    });
  });

  it('counts the lowest day from its own on, not only that day and now', async () => {
    await inWorld(3 * JT, async (tx, w) => {
      const [andi, budi] = [await employee(tx), await employee(tx)];
      await looseAdvance(tx, w, day('02-10'), -3 * JT);
      await looseAdvance(tx, w, day('03-10'), 3 * JT);
      expect(await open(w.control, andi, 3 * JT)).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_EXCEEDED', error: expect.stringContaining('Rp 0.00') } });
      await opened(w.control, budi, 3 * JT, { asOf: day('03-10') });
      for (const asOf of [day('02-10'), day('03-10')]) await w.matches(asOf);
    });
  });

  it('names a request paid without a settlement that a manual journal cleared; undone in that order, both fit', async () => {
    await inWorld(3 * JT, async (tx, w) => {
      const andi = await employee(tx);
      const { request, finance } = await paidAdvance(tx, w, { day: day('03-01'), amount: 5 * JT });
      // As paid while its type did not require a settlement.
      await tx.paymentRequest.update({ where: { id: request.id }, data: { settlementStatus: null } });
      const clearing = await looseAdvance(tx, w, day('04-10'), -5 * JT);

      const refused = await open(w.control, andi, 3 * JT);
      expect(refused).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_EXCEEDED' } });
      expect(refused.body.error).toContain(`Pengajuan ${request.number} dibayar tanpa pertanggungjawaban`);

      expect((await cancelJournal(w.control, clearing)).status).toBe(200);
      await cancelPaymentRequestPaymentInTx(tx, request.id, finance, 'Dibayar ulang');
      const paid = await callRoute(paymentRequestsRouter, 'post', '/:id/pay', {
        ...w.control, params: { id: request.id }, body: { cashAccountId: w.accounts.cash.id, paymentDate: day('03-01') },
      });
      expect(paid, JSON.stringify(paid.body)).toMatchObject({ status: 200, body: { settlementStatus: 'OPEN' } });
      await opened(w.control, andi, 3 * JT);
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(8 * JT);
    });
  });

  it('starts in the next open year when the year of the cut-over date is closed', async () => {
    await inWorld(0, async (tx, w) => {
      const andi = await employee(tx);
      await looseAdvance(tx, w, CUTOVER, 2 * JT);
      const closed = await createFiscalYear(tx, { year: Y - 1, isClosed: true });
      await tx.companySettings.update({ where: { slug: 'default' }, data: { cutoverDate: utc(`${Y - 1}-07-01`) } });
      expect((await open(w.control, andi, 2 * JT, { asOf: `${Y - 1}-07-01` })).body.code).toBe('PERIOD_CLOSED');
      const row = await opened(w.control, andi, 2 * JT);
      expect(row.asOf).toBe(CUTOVER);

      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      expect(await cancelOpening(w.control, row.id)).toMatchObject({ status: 400, body: { code: 'PERIOD_CLOSED' } });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false } });
      await tx.fiscalYear.delete({ where: { id: closed.id } });
    });
  });

  it('is refused on an account another role uses too', async () => {
    await inWorld(JT, async (tx, w) => {
      const andi = await employee(tx);
      const { id } = await tx.systemAccountMapping.create({ data: { role: 'PREPAID_EXPENSE', accountId: w.registers.employeeAdvance.id, sortOrder: 990 } });
      expect(await open(w.control, andi, JT)).toMatchObject({ status: 400, body: { code: 'ADVANCE_ACCOUNT_SHARED' } });
      await tx.systemAccountMapping.delete({ where: { id } });
      await opened(w.control, andi, JT);
    });
  });
});

d('returning and cancelling an opening balance', () => {
  it('terima_kasbon brings it to 0; it is not cancelled before its return', async () => {
    await inWorld(3 * JT, async (tx, w) => {
      const andi = await employee(tx);
      expect((await cashBook(w, day('02-10'), -3 * JT, andi)).body.code).toBe('CASH_BOOK_ADVANCE_EXCEEDED');
      const row = await opened(w.control, andi, 3 * JT);
      expect((await cashBook(w, day('02-10'), -3.1 * JT, andi)).body.code).toBe('CASH_BOOK_ADVANCE_EXCEEDED');
      const back = await cashBook(w, day('02-10'), -3 * JT, andi);
      expect(back, JSON.stringify(back.body)).toMatchObject({ status: 200, body: { status: 'Posted' } });
      expect(await standing(w, day('02-09'), andi)).toMatchObject({ balance: 3 * JT });
      expect(await standing(w, day('02-10'), andi)).toBeUndefined();
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(0);

      expect(await cancelOpening(w.control, row.id)).toMatchObject({ status: 400, body: { code: 'CASH_BOOK_ADVANCE_EXCEEDED' } });
    });
  });

  it('a cancelled one counts nowhere, keeps who and why, and frees its amount', async () => {
    await inWorld(3 * JT, async (tx, w) => {
      const [andi, budi] = [await employee(tx), await employee(tx)];
      const row = await opened(w.control, andi, 3 * JT);
      expect((await cancelOpening(w.control, row.id)).status).toBe(200);
      expect(await tx.employeeAdvanceOpening.findUniqueOrThrow({ where: { id: row.id } }))
        .toMatchObject({ cancelledAt: expect.any(Date), cancelledById: w.control.userId, cancelReason: 'Salah karyawan' });
      expect(await standing(w, TODAY, andi)).toBeUndefined();
      expect((await cashBook(w, day('02-10'), -JT, andi)).body.code).toBe('CASH_BOOK_ADVANCE_EXCEEDED');
      expect((await cancelOpening(w.control, 'tidak-ada')).status).toBe(404);
      await opened(w.control, budi, 3 * JT);
    });
  });

  it('the second cancel of the same opening is refused', async () => {
    await inWorld(JT, async (tx, w) => {
      const andi = await employee(tx);
      const row = await opened(w.control, andi, JT);
      expect((await cancelOpening(w.control, row.id)).status).toBe(200);
      expect(await cancelOpening(w.control, row.id)).toMatchObject({ status: 400, body: { code: 'STALE_STATUS' } });
      await opened(w.control, andi, JT);
    });
  });
});

d('the money an opening names', () => {
  it('stays: its journal is cancelled only after the opening, also once the role moved', async () => {
    await inWorld(0, async (tx, w) => {
      const [andi, budi] = [await employee(tx), await employee(tx)];
      const uncovered = { status: 400, body: { code: 'ADVANCE_OPENING_UNCOVERED', error: expect.stringContaining('Rp 2000000.00') } };
      const first = await looseAdvance(tx, w, day('03-10'), 2 * JT);
      const row = await opened(w.control, andi, 2 * JT, { asOf: day('03-10') });
      expect(await cancelJournal(w.control, first)).toMatchObject(uncovered);
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(2 * JT);
      expect((await cancelOpening(w.control, row.id)).status).toBe(200);
      expect((await cancelJournal(w.control, first)).status).toBe(200);

      const second = await looseAdvance(tx, w, day('04-01'), 2 * JT);
      await opened(w.control, budi, 2 * JT, { asOf: day('04-01') });
      await moveRole(w, (await leaf(tx, 'KASBON-BARU', 'ASSET', 'CURRENT_ASSET', 'OPERATING')).id);
      expect(await cancelJournal(w.control, second)).toMatchObject(uncovered);
    });
  });

  it('stays in the opening balance of the account: lowered only down to what is registered', async () => {
    await inWorld(0, async (tx, w) => {
      const andi = await employee(tx);
      const id = w.registers.employeeAdvance.id;
      const setBalance = (balance: number) => callRoute(coaRouter, 'patch', '/:id/balance', { userId: w.userId, role: 'Admin', params: { id }, body: { balance } });
      const set = await setBalance(4 * JT);
      expect(set.status, JSON.stringify(set.body)).toBe(200);
      await opened(w.control, andi, 3 * JT);
      expect(await setBalance(JT)).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_UNCOVERED', error: expect.stringContaining('Rp 2000000.00') } });
      expect(await glOf(tx, id)).toBe(4 * JT);
      expect((await setBalance(3 * JT)).status).toBe(200);
      expect(await glOf(tx, id)).toBe(3 * JT);
    });
  });
});

d('a role move', () => {
  it('on the day of an opening takes it along when it comes after it', async () => {
    await inWorld(3 * JT, async (tx, w) => {
      const [andi, budi] = [await employee(tx), await employee(tx)];
      const to = (await leaf(tx, 'KASBON-BARU', 'ASSET', 'CURRENT_ASSET', 'OPERATING')).id;
      await opened(w.control, andi, 3 * JT, { asOf: TODAY });
      vi.setSystemTime(new Date(`${TODAY}T14:00:00+07:00`));
      await moveRole(w, to);
      await w.matches(TODAY);
      expect(await glOf(tx, to)).toBe(3 * JT);
      expect(await open(w.control, budi, 3 * JT, { asOf: TODAY })).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_EXCEEDED' } });
      expect((await cashBook(w, TODAY, -3 * JT, andi)).status).toBe(200);
    });
  });

  it('takes an opening along; one registered afterwards stands on the account of its day', async () => {
    await inWorld(5 * JT, async (tx, w) => {
      const [andi, budi] = [await employee(tx), await employee(tx)];
      const from = w.registers.employeeAdvance.id;
      const to = (await leaf(tx, 'KASBON-BARU', 'ASSET', 'CURRENT_ASSET', 'OPERATING')).id;
      await opened(w.control, andi, 2 * JT);
      await moveRole(w, to);

      expect(await open(w.control, budi, 3.1 * JT)).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_EXCEEDED' } });
      expect(await opened(w.control, budi, 2 * JT)).toMatchObject({ asOf: CUTOVER, accountId: from });
      // The reclass is dated today, so from today on the money is on the new account.
      expect(await opened(w.control, budi, JT, { asOf: TODAY })).toMatchObject({ accountId: to });
      // The last 1 jt has no employee before today.
      const [row] = await registerDiffOf(tx, day('06-29'), from);
      expect(row).toBe(JT);
      expect(await glOf(tx, from)).toBe(0);
      expect((await cashBook(w, TODAY, -4 * JT, budi)).body.code).toBe('CASH_BOOK_ADVANCE_EXCEEDED');
      expect((await cashBook(w, TODAY, -3 * JT, budi)).status).toBe(200);
      expect(await glOf(tx, to)).toBe(2 * JT);
    });
  });

  it('what a cancelled document leaves on both accounts is not free', async () => {
    await inWorld(JT, async (tx, w) => {
      const andi = await employee(tx);
      const paid = await paidAdvance(tx, w, { day: day('03-01'), amount: 5 * JT });
      const to = (await leaf(tx, 'KASBON-BARU', 'ASSET', 'CURRENT_ASSET', 'OPERATING')).id;
      await moveRole(w, to);
      await cancelPaymentRequestPaymentInTx(tx, paid.request.id, paid.finance, 'Salah bayar');
      expect(await glOf(tx, to)).toBe(6 * JT);

      expect(await open(w.control, andi, 2 * JT, { asOf: TODAY })).toMatchObject({ status: 400, body: { code: 'ADVANCE_OPENING_EXCEEDED', error: expect.stringContaining('Rp 1000000.00') } });
      await opened(w.control, andi, JT, { asOf: TODAY });
      const sweep = await callRoute(systemAccountsRouter, 'post', '/:role/sweep', { userId: w.userId, role: 'Admin', params: { role: 'EMPLOYEE_ADVANCE' }, body: { reason: 'Sapu sisa kasbon' } });
      expect(sweep.status, JSON.stringify(sweep.body)).toBe(200);
      expect(await glOf(tx, to)).toBe(JT);
    });
  });
});

/** gl - register of one account on a day, 0 left out. */
async function registerDiffOf(tx: Tx, asOf: string, accountId: string): Promise<number[]> {
  const found = await registerDifferences(tx, asOf, ['advances']);
  return [...found].filter(([key]) => key === `advances:${accountId}`).map(([, v]) => v.toNumber());
}

d('1.5.6 closed to free journals', () => {
  it('refuses a manual journal, also with journal.control, and names the way in', async () => {
    await inWorld(0, async (tx, w) => {
      const accountId = w.registers.employeeAdvance.id;
      const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: accountId } });
      const journal = (u: User) => callRoute(journalsRouter, 'post', '/', {
        ...u, body: { date: day('03-10'), narration: 'IT-E2B manual', items: [{ accountId, debit: JT, credit: 0 }, { accountId: w.accounts.cash.id, debit: 0, credit: JT }] },
      });
      const plain = await createCapUser(tx, [], { perms: { journal: 'edit' } });
      for (const u of [w.control, plain]) {
        const res = await journal(u);
        expect(res).toMatchObject({ status: 400, body: { code: 'ACCOUNT_CONTROL', error: expect.stringContaining('saldo awal per karyawan') } });
        expect(res.body.error).toContain(accountNumber);
      }
      expect(await glOf(tx, accountId)).toBe(0);
    });
  });

  it('every advance flow still posts: payment, settlement, cash book advance, its return and its cancel', async () => {
    await inWorld(0, async (tx, w) => {
      const andi = await employee(tx);
      const advanceId = w.registers.employeeAdvance.id;
      const { request, finance } = await paidAdvance(tx, w, { day: day('03-01'), amount: 2 * JT });
      await tx.paymentRequest.update({ where: { id: request.id }, data: {
        settlementStatus: 'PENDING_FINANCE',
        settlementLines: { create: [{ lineNo: 1, description: 'Nota', amount: 1.5 * JT, expenseDate: utc(day('03-05')), expenseAccountId: w.accounts.expense.id }] },
      } });
      await postSettlementInTx(tx, request.id, finance, { settlementDate: day('03-10'), cashAccountId: w.accounts.cash.id });
      expect(await glOf(tx, advanceId)).toBe(0);

      expect((await cashBook(w, day('03-11'), 2 * JT, andi)).status).toBe(200);
      expect((await cashBook(w, day('03-12'), -0.5 * JT, andi)).status).toBe(200);
      const wrong = await cashBook(w, day('03-13'), 4 * JT, andi);
      const canceller = await createCapUser(tx, ['doc.cancel'], { perms: { journal: 'edit' } });
      const cancelled = await callRoute(journalsRouter, 'patch', '/:id/cancel', { ...canceller, params: { id: wrong.body.journals[0].journalEntryId }, body: { reason: 'Salah ketik' } });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(await glOf(tx, advanceId)).toBe(1.5 * JT);
      expect(await standing(w, TODAY, andi)).toMatchObject({ balance: 1.5 * JT });
    });
  });
});

d('two openings at the same time', () => {
  const NOW = new Date(`${TODAY}T10:00:00+07:00`);

  it('take turns: the second waits for the first and finds nothing left', async () => {
    const t = tag();
    systemAccounts.invalidateCache();
    const { accountId } = await prisma.systemAccountMapping.findFirstOrThrow({ where: { role: 'EMPLOYEE_ADVANCE' } });
    // On a shared database the account may differ from the register already.
    const free = (await registerDifferences(prisma as unknown as Tx, day('12-31'), ['advances'])).get(`advances:${accountId}`)?.toNumber() ?? 0;
    const cash = await prisma.account.create({ data: { name: `IT-E2B Kas ${t}`, accountNumber: `IT-E2B-${t}`, accountType: 'ASSET', rootType: 'ASSET' } });
    const user = await prisma.user.create({ data: { username: `it-e2b-${t}`, fullName: `IT-E2B ${t}`, email: `it-e2b-${t}@test.invalid`, passwordHash: '-', role: 'Viewer', isActive: false } });
    const fy = await createFiscalYear(prisma as unknown as Tx, { year: Y });
    const register = (tx: Tx) => registerAdvanceOpeningInTx(tx, { employeeId: user.id, amount: JT + Math.max(free, 0), asOf: TODAY }, user.id, NOW);
    let release = (): void => undefined;
    const mayCommit = new Promise<void>((r) => { release = r; });
    let reached = (): void => undefined;
    const written = new Promise<void>((r) => { reached = r; });
    try {
      const amount = JT - Math.min(free, 0);
      const { journal } = await prisma.$transaction((tx) => postJournal(tx, {
        date: utc(TODAY), narration: 'IT-E2B kasbon lama', sourceType: 'MANUAL', createdBy: user.id, accountRule: DOCUMENT_RULE, partyRule: 'off',
        lines: [{ accountId, debit: amount, credit: 0 }, { accountId: cash.id, debit: 0, credit: amount }],
      }));
      expect(journal.fiscalYearId).toBe(fy.id);
      const first = prisma.$transaction(async (tx) => { const row = await register(tx); reached(); await mayCommit; return row; }, { timeout: 30_000 });
      await Promise.race([written, first]);
      const second = prisma.$transaction(register, { timeout: 30_000 }).catch((e: unknown) => e);
      expect(await Promise.race([second, new Promise((r) => { setTimeout(() => r('waiting'), 300); })])).toBe('waiting');
      release();
      expect(await first).toMatchObject({ accountId });
      expect(await second).toMatchObject({ code: 'ADVANCE_OPENING_EXCEEDED' });
    } finally {
      release();
      await prisma.employeeAdvanceOpening.deleteMany({ where: { employeeId: user.id } });
      // Voided first, so the shared advance account gets its stored balance back.
      await prisma.$transaction(async (tx) => {
        for (const j of await tx.journalEntry.findMany({ where: { fiscalYearId: fy.id }, include: { items: true } })) await voidJournalInTx(tx, j);
      });
      await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: fy.id } } });
      await prisma.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await prisma.fiscalYear.delete({ where: { id: fy.id } });
      await prisma.account.delete({ where: { id: cash.id } });
      await prisma.user.delete({ where: { id: user.id } });
      systemAccounts.invalidateCache();
    }
  }, 60_000);
});
