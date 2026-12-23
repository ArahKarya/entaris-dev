/**
 * Employee of the Buku Kas advance rows (E8-R11, plan step 10 PR-10.E1), fixture year 2471.
 *
 * - an advance row without an employee fails on its own (partial posts the others);
 * - a return that points at an open advance request is refused with the settlement named; a return above
 *   the employee's remaining cash book advance is refused, an open travel advance does not block it;
 * - an advance that was spent is two rows (the whole advance back, the expense out) and ends at 0;
 * - the remaining is read per row date from active journals: back-dated returns and cancelled journals;
 * - the employee of an old posted row is set afterwards, then its return posts;
 * - a draft from before the role moved posts to the account the role has now;
 * - an advance that was returned is not cancelled before its return;
 * - while a post is not committed, another post, an edit of the draft and a cancel of the advance wait
 *   for it (committed rows, removed after).
 *
 * Everything else runs in a rollback transaction and ends with assertReportsAgree.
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
import systemAccountsRouter from '../../routes/systemAccounts';
import { createCashBookDraft, NOT_EDITABLE, updateDraftRows } from '../../services/cashBookDraft';
import { postCashBookDraft } from '../../services/cashBookDraftPost';
import { assertCashBookAdvanceCancellable } from '../../services/cashBookEmployee';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { systemAccounts } from '../../services/systemAccounts';
import { voidJournalInTx } from '../../utils/journalCancel';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createRegisterWorld, paidAdvance, type RegisterWorld } from '../helpers/registerFixture';
import { assertReportsAgree, leaf } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2471;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`.toUpperCase();

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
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

async function inWorld(fn: (tx: Tx, w: RegisterWorld) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day('06-30')}T10:00:00+07:00`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      await fn(tx, await createRegisterWorld(tx, Y));
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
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

type User = { userId: string; role: string };
type Row = Record<string, unknown> & { date: string; description: string };
const poster = (tx: Tx, ...caps: string[]) => createCapUser(tx, caps, { perms: { journal: 'edit', payment_request: 'edit' } });

const given = (md: string, amount: number, over: object = {}): Row =>
  ({ date: day(md), description: `Kasbon ${tag()}`, keluar: amount, txnType: 'uang_muka', ...over });
const returned = (md: string, amount: number, over: object = {}): Row =>
  ({ date: day(md), description: `Kembali kasbon ${tag()}`, masuk: amount, txnType: 'terima_kasbon', ...over });

async function createDraft(u: User, cashAccountId: string, rows: Row[]) {
  const res = await callRoute(cashBookDraftsRouter, 'post', '/', { ...u, body: { entryDate: rows[0].date, cashAccountId, rows } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; rows: Array<{ id: string; needsReview: boolean; reason: string | null }> };
}
const postDraft = (u: User, id: string, partial = false) => callRoute(cashBookDraftsRouter, 'post', '/:id/post', { ...u, params: { id }, body: { partial } });
async function postRows(u: User, w: RegisterWorld, rows: Row[], partial = false) {
  return postDraft(u, (await createDraft(u, w.accounts.cash.id, rows)).id, partial);
}
async function posted(u: User, w: RegisterWorld, rows: Row[]) {
  const res = await postRows(u, w, rows);
  expect(res, JSON.stringify(res.body)).toMatchObject({ status: 200, body: { status: 'Posted', failed: [] } });
  return res.body.journals as Array<{ rowIdx: number; journalEntryId: string }>;
}
const assign = (u: User, id: string, employeeId: string) =>
  callRoute(cashBookDraftsRouter, 'patch', '/rows/:id/employee', { ...u, params: { id }, body: { employeeId } });
const cancelJournal = (u: User, id: string) => callRoute(journalsRouter, 'patch', '/:id/cancel', { ...u, params: { id }, body: { reason: 'Salah catat' } });

const glOf = async (tx: Tx, accountId: string): Promise<number> =>
  Number((await accountBalancesAsOf(tx, day('12-31'), { accountIds: [accountId] })).get(accountId)?.balance ?? 0);

async function remainingOf(tx: Tx, employeeId: string, asOf: string): Promise<number> {
  const { fullName } = await tx.user.findUniqueOrThrow({ where: { id: employeeId } });
  const res = await callRoute(cashBookDraftsRouter, 'get', '/employees', { query: { search: fullName, asOf } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.find((e: { id: string }) => e.id === employeeId).cashBookRemaining;
}

d('posting an advance row', () => {
  it('fails without an employee, on its own', async () => {
    await inWorld(async (tx, w) => {
      const u = await poster(tx);
      const { userId: employeeId } = await createCapUser(tx, []);
      const rows = [
        { date: day('03-10'), description: 'Beli ATK', keluar: 0.1 * JT, txnType: 'pengeluaran', accountId: w.accounts.expense.id },
        given('03-10', 2 * JT, { confidence: 0.9 }),
        given('03-10', 3 * JT, { employeeId }),
      ];
      const draft = await createDraft(u, w.accounts.cash.id, rows);
      expect(draft.rows[1]).toMatchObject({ needsReview: true, reason: 'karyawan belum dipilih' });

      const refused = await postDraft(u, draft.id);
      expect(refused).toMatchObject({ status: 400, body: { code: 'CASH_BOOK_EMPLOYEE_REQUIRED', failed: [{ idx: 2, code: 'CASH_BOOK_EMPLOYEE_REQUIRED' }] } });
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(0);

      const partial = await postDraft(u, draft.id, true);
      expect(partial).toMatchObject({ status: 200, body: { status: 'PartiallyPosted', postedCount: 2, failed: [{ idx: 2, code: 'CASH_BOOK_EMPLOYEE_REQUIRED' }] } });
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(3 * JT);

      const fixed = await callRoute(cashBookDraftsRouter, 'put', '/:id/rows', { ...u, params: { id: draft.id }, body: { rows: [{ id: draft.rows[1].id, employeeId }] } });
      expect(fixed.body.draft.rows[1]).toMatchObject({ employeeId, needsReview: false, reason: null });
      expect((await postDraft(u, draft.id)).body).toMatchObject({ status: 'Posted', postedCount: 1 });
      expect(await remainingOf(tx, employeeId, day('03-10'))).toBe(5 * JT);
    });
  });

  it('refuses a return of an open advance request and names the settlement (E8-R11)', async () => {
    await inWorld(async (tx, w) => {
      const u = await poster(tx);
      const { request, employeeId } = await paidAdvance(tx, w, { day: day('03-01'), amount: 5 * JT });
      const linked = await postRows(u, w, [returned('03-10', JT, { paymentRequestId: request.id })]);
      expect(linked).toMatchObject({ status: 400, body: { code: 'CASH_BOOK_USE_SETTLEMENT', failed: [{ idx: 1, error: expect.stringContaining(`${request.number} belum dipertanggungjawabkan`) }] } });

      const unlinked = await postRows(u, w, [returned('03-10', JT, { employeeId })]);
      expect(unlinked).toMatchObject({ status: 400, body: { code: 'CASH_BOOK_ADVANCE_EXCEEDED', failed: [{ error: expect.stringContaining(`Uang muka pengajuan ${request.number} diselesaikan lewat Pertanggungjawaban`) }] } });
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(5 * JT);
    });
  });

  it('does not send a request that was paid without a settlement to its settlement', async () => {
    await inWorld(async (tx, w) => {
      const u = await poster(tx);
      const { request, employeeId } = await paidAdvance(tx, w, { day: day('03-01'), amount: 3 * JT });
      // As paid while its type did not require a settlement.
      await tx.paymentRequest.update({ where: { id: request.id }, data: { settlementStatus: null } });
      const linked = await postRows(u, w, [returned('03-10', 3 * JT, { paymentRequestId: request.id })]);
      expect(linked.body).toMatchObject({ code: 'CASH_BOOK_USE_SETTLEMENT', failed: [{ error: expect.stringContaining(`${request.number} dibayar tanpa pertanggungjawaban`) }] });
      const unlinked = await postRows(u, w, [returned('03-10', 3 * JT, { employeeId })]);
      expect(unlinked.body.code).toBe('CASH_BOOK_ADVANCE_EXCEEDED');
      expect(unlinked.body.failed[0].error).not.toContain('Pertanggungjawaban');
    });
  });

  it('takes back a cash book advance of 2 jt next to an open travel advance, not 2.1 jt', async () => {
    await inWorld(async (tx, w) => {
      const u = await poster(tx);
      const { request, employeeId } = await paidAdvance(tx, w, { day: day('03-01'), amount: 5 * JT });
      await posted(u, w, [given('03-05', 2 * JT, { employeeId })]);
      const over = await postRows(u, w, [returned('03-10', 2.1 * JT, { employeeId })]);
      expect(over.body).toMatchObject({ code: 'CASH_BOOK_ADVANCE_EXCEEDED' });
      expect(over.body.failed[0].error).toMatch(/Rp 2\.100\.000 melebihi sisa kasbon Buku Kas .* per 2471-03-10 \(Rp 2\.000\.000\)/);

      await posted(u, w, [returned('03-10', 2 * JT, { employeeId })]);
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(5 * JT);
      const list = await callRoute(cashBookDraftsRouter, 'get', '/employees', { query: { asOf: day('03-10'), limit: '200', search: (await tx.user.findUniqueOrThrow({ where: { id: employeeId } })).fullName } });
      expect(list.body).toMatchObject({ total: 1, asOf: day('03-10'), data: [{ id: employeeId, cashBookRemaining: 0, openRequests: [{ id: request.id, number: request.number, settlementStatus: 'OPEN' }] }] });
    });
  });

  it('an advance of 500 rb of which 300 rb was spent is two rows and ends at 0', async () => {
    await inWorld(async (tx, w) => {
      const u = await poster(tx);
      const { userId: employeeId } = await createCapUser(tx, []);
      await posted(u, w, [given('03-05', 500_000, { employeeId })]);
      await posted(u, w, [
        returned('03-08', 500_000, { employeeId }),
        { date: day('03-08'), description: 'Nota belanja kasbon', keluar: 300_000, txnType: 'pengeluaran', accountId: w.accounts.expense.id },
      ]);
      expect(await remainingOf(tx, employeeId, day('03-08'))).toBe(0);
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(0);
      expect(await glOf(tx, w.accounts.expense.id)).toBe(300_000);
      expect(await glOf(tx, w.accounts.cash.id)).toBe(-300_000);
    });
  });

  it('reads the remaining on the date of the row, from active journals and the draft itself', async () => {
    await inWorld(async (tx, w) => {
      const u = await poster(tx, 'doc.cancel');
      const { userId: employeeId } = await createCapUser(tx, []);
      // The return stands before the advance in the draft, but not in time; 0.4 jt of the 2 jt is over.
      const own = await postRows(u, w, [
        returned('03-10', 1.2 * JT, { employeeId }), returned('03-12', 1.2 * JT, { employeeId }), given('03-05', 2 * JT, { employeeId }),
      ], true);
      expect(own.body).toMatchObject({ postedCount: 2, failed: [{ idx: 2, code: 'CASH_BOOK_ADVANCE_EXCEEDED' }] });

      // Before the advance there is nothing to return, and between the two only what the later return left.
      expect((await postRows(u, w, [returned('03-04', JT, { employeeId })])).body.code).toBe('CASH_BOOK_ADVANCE_EXCEEDED');
      expect((await postRows(u, w, [returned('03-07', JT, { employeeId })])).body.code).toBe('CASH_BOOK_ADVANCE_EXCEEDED');
      const [last] = await posted(u, w, [returned('03-07', 0.8 * JT, { employeeId })]);
      expect(await remainingOf(tx, employeeId, day('03-31'))).toBe(0);

      expect((await cancelJournal(u, last.journalEntryId)).status).toBe(200);
      expect(await remainingOf(tx, employeeId, day('03-31'))).toBe(0.8 * JT);
    });
  });

  it('posts a draft from before the role moved, and its return, on the account of now', async () => {
    await inWorld(async (tx, w) => {
      const u = await poster(tx);
      const { userId: employeeId } = await createCapUser(tx, []);
      const next = await leaf(tx, 'KASBON-BARU', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
      await posted(u, w, [given('03-01', JT, { employeeId })]);
      const draft = await createDraft(u, w.accounts.cash.id, [given('03-05', 2 * JT, { employeeId }), returned('03-06', 3 * JT, { employeeId })]);
      const remap = await callRoute(systemAccountsRouter, 'put', '/', {
        userId: w.userId, role: 'Admin',
        body: { mappings: [{ role: 'EMPLOYEE_ADVANCE', accountId: next.id }], transferBalance: true, reason: 'Pindah akun kasbon' },
      });
      expect(remap.status, JSON.stringify(remap.body)).toBe(200);
      expect(await glOf(tx, next.id)).toBe(JT);
      expect((await postDraft(u, draft.id)).body).toMatchObject({ status: 'Posted', postedCount: 2 });
      expect([await glOf(tx, w.registers.employeeAdvance.id), await glOf(tx, next.id)]).toEqual([0, 0]);
    });
  });
});

d('the employee of a posted row', () => {
  it('is set on an old row, which can then be returned', async () => {
    await inWorld(async (tx, w) => {
      const u = await poster(tx);
      const manager = await poster(tx, 'doc.cancel');
      const { userId: andi } = await createCapUser(tx, []);
      const { userId: budi } = await createCapUser(tx, []);
      await tx.user.update({ where: { id: andi }, data: { isActive: false } });
      const [{ journalEntryId }] = await posted(u, w, [given('03-01', 2 * JT, { employeeId: budi })]);
      const old = await tx.cashBookDraftRow.findFirstOrThrow({ where: { journalEntryId } });
      // As a row posted before the column existed.
      await tx.cashBookDraftRow.update({ where: { id: old.id }, data: { employeeId: null } });
      expect((await postRows(u, w, [returned('03-10', JT, { employeeId: andi })])).body.code).toBe('CASH_BOOK_ADVANCE_EXCEEDED');

      expect((await assign(u, old.id, andi)).status).toBe(403);
      expect(await assign(manager, old.id, andi)).toMatchObject({ status: 200, body: { id: old.id, employeeId: andi, previousEmployeeId: null, changed: true } });
      expect((await assign(manager, old.id, andi)).body).toMatchObject({ changed: false });
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(2 * JT);
      await posted(u, w, [returned('03-10', 1.5 * JT, { employeeId: andi })]);

      // Moving the advance away would leave Andi's return without it; the return cannot go to Budi either.
      expect((await assign(manager, old.id, budi)).body).toMatchObject({ code: 'CASH_BOOK_ADVANCE_EXCEEDED', error: expect.stringContaining('sudah dikembalikan oleh') });
      const back = await tx.cashBookDraftRow.findFirstOrThrow({ where: { employeeId: andi, txnType: 'terima_kasbon', journalEntryId: { not: null } } });
      expect((await assign(manager, back.id, budi)).body).toMatchObject({ code: 'CASH_BOOK_ADVANCE_EXCEEDED' });
    });
  });

  it('is refused on rows that hold no posted advance, and for an unknown user', async () => {
    await inWorld(async (tx, w) => {
      const manager = await poster(tx, 'doc.cancel');
      const { userId: employeeId } = await createCapUser(tx, []);
      const open = await createDraft(manager, w.accounts.cash.id, [given('03-01', JT)]);
      expect((await assign(manager, open.rows[0].id, employeeId)).body.error).toContain('belum diposting');
      const [expense, advance] = await posted(manager, w, [
        { date: day('03-02'), description: 'Beli ATK', keluar: 1000, txnType: 'pengeluaran', accountId: w.accounts.expense.id },
        given('03-02', JT, { employeeId }),
      ]);
      const rowOf = async (journalEntryId: string) => (await tx.cashBookDraftRow.findFirstOrThrow({ where: { journalEntryId } })).id;
      expect((await assign(manager, await rowOf(expense.journalEntryId), employeeId)).body.error).toContain('hanya untuk baris kasbon');
      const advanceRow = await rowOf(advance.journalEntryId);
      expect(await assign(manager, advanceRow, 'nobody')).toMatchObject({ status: 400, body: { error: 'Karyawan "nobody" tidak ditemukan.' } });
      expect((await cancelJournal(manager, advance.journalEntryId)).status).toBe(200);
      expect((await assign(manager, advanceRow, manager.userId)).body.error).toContain('sudah dibatalkan');
    });
  });
});

d('cancelling the journal of an advance', () => {
  it('is refused once the advance was returned, until the return is cancelled', async () => {
    await inWorld(async (tx, w) => {
      const u = await poster(tx, 'doc.cancel');
      const { userId: employeeId } = await createCapUser(tx, []);
      const [advance] = await posted(u, w, [given('03-05', 2 * JT, { employeeId })]);
      const [spare] = await posted(u, w, [given('03-20', JT, { employeeId })]);
      const [back] = await posted(u, w, [returned('03-10', 2 * JT, { employeeId })]);

      const refused = await cancelJournal(u, advance.journalEntryId);
      expect(refused).toMatchObject({ status: 400, body: { code: 'CASH_BOOK_ADVANCE_EXCEEDED', error: expect.stringContaining('sudah dikembalikan oleh') } });
      // The later advance was not returned, so it can go.
      expect((await cancelJournal(u, spare.journalEntryId)).status).toBe(200);
      expect((await cancelJournal(u, back.journalEntryId)).status).toBe(200);
      expect((await cancelJournal(u, advance.journalEntryId)).status).toBe(200);
      expect(await glOf(tx, w.registers.employeeAdvance.id)).toBe(0);
      expect(await remainingOf(tx, employeeId, day('03-31'))).toBe(0);
    });
  });
});

d('GET /employees', () => {
  it('pages by name and lists inactive users', async () => {
    await inWorld(async (tx) => {
      const mark = tag();
      for (const [i, isActive] of [true, false, true].entries()) {
        const { userId } = await createCapUser(tx, []);
        await tx.user.update({ where: { id: userId }, data: { fullName: `Karyawan ${mark} ${i}`, isActive } });
      }
      const get = (query: Record<string, string>) => callRoute(cashBookDraftsRouter, 'get', '/employees', { query: { search: mark.toLowerCase(), ...query } });
      const first = await get({ limit: '2' });
      expect(first.body).toMatchObject({ total: 3, page: 1, limit: 2, asOf: day('06-30') });
      expect(first.body.data.map((e: { fullName: string; isActive: boolean }) => [e.fullName, e.isActive])).toEqual([[`Karyawan ${mark} 0`, true], [`Karyawan ${mark} 1`, false]]);
      expect((await get({ limit: '2', page: '2' })).body.data).toMatchObject([{ fullName: `Karyawan ${mark} 2`, cashBookRemaining: 0, openRequests: [] }]);
      expect((await get({ asOf: '30/06/2471' })).status).toBe(400);
    });
  });
});

/** A cash account, an employee and the fiscal year, committed for tests that need two connections; removed after `fn`. */
async function committed(fn: (w: { employeeId: string; adminId: string; draftOf: (...rows: Row[]) => Promise<string> }) => Promise<void>) {
  const t = tag();
  state.tx = prisma as unknown as Tx;
  systemAccounts.invalidateCache();
  const cash = await prisma.account.create({ data: { name: `IT-E1 Kas ${t}`, accountNumber: `IT-E1-${t}`, accountType: 'ASSET', rootType: 'ASSET' } });
  const employee = await prisma.user.create({ data: { username: `it-e1-${t}`, fullName: `IT-E1 ${t}`, email: `it-e1-${t}@test.invalid`, passwordHash: '-', role: 'Viewer', isActive: false } });
  const admin = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
  const mapping = await prisma.systemAccountMapping.create({ data: { role: 'CASH', accountId: cash.id, sortOrder: 990 } });
  const fy = await createFiscalYear(prisma as unknown as Tx, { year: Y });
  try {
    systemAccounts.invalidateCache();
    const draftOf = (...rows: Row[]) => prisma.$transaction(async (tx) => (await createCashBookDraft(
      tx, { entryDate: rows[0].date, cashAccountId: cash.id, source: 'manual', rows }, { userId: admin.id, via: 'ui' },
    )).draft.id);
    await fn({ employeeId: employee.id, adminId: admin.id, draftOf });
  } finally {
    await prisma.cashBookDraft.deleteMany({ where: { cashAccountId: cash.id } });
    // Voided first, so the shared advance account gets its stored balance back.
    await prisma.$transaction(async (tx) => {
      for (const j of await tx.journalEntry.findMany({ where: { fiscalYearId: fy.id }, include: { items: true } })) await voidJournalInTx(tx, j);
    });
    await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } });
    await prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: fy.id } } });
    await prisma.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
    await prisma.systemAccountMapping.delete({ where: { id: mapping.id } });
    await prisma.account.delete({ where: { id: cash.id } });
    await prisma.user.delete({ where: { id: employee.id } });
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

/** Posts a draft, keeps the transaction open, checks that `other` waits for it, then commits; returns the outcome of `other`. */
async function whilePosting(draftId: string, adminId: string, other: () => Promise<unknown>): Promise<unknown> {
  let release = (): void => undefined;
  let reached = (): void => undefined;
  const written = new Promise<void>((r) => { reached = r; });
  const mayCommit = new Promise<void>((r) => { release = r; });
  const holding = {
    $transaction: (fn: (tx: Tx) => Promise<unknown>, opts: object) => prisma.$transaction(async (tx) => {
      const result = await fn(tx);
      reached();
      await mayCommit;
      return result;
    }, opts),
  } as unknown as PrismaClient;
  const posting = postCashBookDraft(holding, draftId, adminId);
  try {
    await Promise.race([written, posting]);
    const outcome = other().catch((e) => e);
    expect(await Promise.race([outcome, new Promise((r) => { setTimeout(() => r('waiting'), 300); })])).toBe('waiting');
    release();
    expect(await posting).toMatchObject({ status: 'Posted' });
    return await outcome;
  } finally {
    release();
    await posting.catch(() => undefined);
  }
}

d('at the same time as a post', () => {
  it('another draft does not return the same advance', async () => {
    await committed(async ({ employeeId, adminId, draftOf }) => {
      const first = await draftOf(given('03-01', 2 * JT, { employeeId }));
      const a = await draftOf(returned('03-10', 1.5 * JT, { employeeId }));
      const b = await draftOf(returned('03-11', 1.5 * JT, { employeeId }));
      await postCashBookDraft(prisma, first, adminId);
      expect(await whilePosting(a, adminId, () => postCashBookDraft(prisma, b, adminId))).toMatchObject({ code: 'CASH_BOOK_ADVANCE_EXCEEDED' });
    });
  }, 60_000);

  it('an edit of the draft waits, and does not change the posted row', async () => {
    await committed(async ({ employeeId, adminId, draftOf }) => {
      const id = await draftOf(given('03-01', 2 * JT, { employeeId }), returned('03-02', 2 * JT, { employeeId }));
      const row = await prisma.cashBookDraftRow.findFirstOrThrow({ where: { draftId: id, txnType: 'uang_muka' } });
      const edit = () => prisma.$transaction((tx) => updateDraftRows(tx, id, [{ id: row.id, employeeId: adminId, amount: JT }]));
      expect(await whilePosting(id, adminId, edit)).toMatchObject({ message: NOT_EDITABLE });
      const after = await prisma.cashBookDraftRow.findUniqueOrThrow({ where: { id: row.id } });
      expect(after).toMatchObject({ employeeId, journalEntryId: expect.any(String) });
      expect(Number(after.amount)).toBe(2 * JT);
    });
  }, 60_000);

  it('a cancel of the advance waits for its return, and is refused', async () => {
    await committed(async ({ employeeId, adminId, draftOf }) => {
      const first = await postCashBookDraft(prisma, await draftOf(given('03-01', 2 * JT, { employeeId })), adminId);
      const back = await draftOf(returned('03-10', 2 * JT, { employeeId }));
      const journal = await prisma.journalEntry.findUniqueOrThrow({ where: { id: first.journals[0].journalEntryId } });
      const cancel = () => prisma.$transaction((tx) => assertCashBookAdvanceCancellable(tx, journal));
      expect(await whilePosting(back, adminId, cancel)).toMatchObject({ code: 'CASH_BOOK_ADVANCE_EXCEEDED' });
    });
  }, 60_000);
});
