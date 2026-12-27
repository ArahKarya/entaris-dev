/**
 * Integration test: the cash book refuses control accounts (E7-R7, owner decision #28, PR-8.C7).
 *
 * Fixture year 2329 (unique to this file). Everything runs in a rollback transaction; the fixtures
 * are created in it: a fiscal year, a cash account mapped to CASH, a payment request type and
 * requests, users holding (or not) journal.control or the payment request module. The seeded chart
 * gives the accounts the acceptance names: 1.4.1 (in the inventory group next to the INVENTORY
 * account), an expense account 6.x, the EMPLOYEE_ADVANCE, AR, AP and input VAT accounts.
 * E7-R7 acceptance:
 * - a cash book row out 5 jt to 1.4.1 fails to post, with or without journal.control;
 * - a row to an expense account 6.x is posted, and so is an employee advance row;
 * - (decision #28) a row to AR is refused even with journal.control; a tax account still follows it;
 * - preparing rows: an engine account that is a control account becomes needsReview with the reason
 *   "akun kontrol, pakai modul Pembayaran", and a learned map onto one is ignored; a row edit to a
 *   control account is a 400 ACCOUNT_CONTROL, and so is assertCounterAccount;
 * - payment request (regression, PAYMENT_REQUEST_RULE): a 5 jt "Pembayaran Vendor" to 2.1.1 is a
 *   400 when finance sets the account and a 400 when it is paid.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import cashBookDraftsRouter from '../../routes/cashBookDrafts';
import paymentRequestsRouter from '../../routes/paymentRequests';
import { assertCounterAccount, CONTROL_ACCOUNT_REASON } from '../../services/cashBookDraft';
import { descriptionPattern } from '../../utils/cashBookRules';
import { CONTROL_ACCOUNT_ROLES, TAX_ACCOUNT_ROLES } from '../../services/ledger/accountGuard';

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
  state.tx = null;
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
      await fn(tx);
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
  }
}

const Y = 2329;
const DAY_STR = `${Y}-03-10`;
const DAY = new Date(`${DAY_STR}T00:00:00.000Z`);
const tag = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

const mapped = async (tx: Tx, role: string) => {
  const m = await tx.systemAccountMapping.findFirst({ where: { role }, orderBy: { sortOrder: 'asc' }, select: { accountId: true } });
  expect(m, `system account ${role} is mapped`).not.toBeNull();
  return m!.accountId;
};

interface Books {
  fy: FiscalYear;
  cashId: string;
  rawId: string;
  expenseId: string;
  advanceId: string;
  arId: string;
  apId: string;
  taxId: string;
}

async function books(tx: Tx): Promise<Books> {
  const fy = await createFiscalYear(tx, { year: Y });
  const cash = await tx.account.create({
    data: { name: `IT-CBC Kas ${Y}`, accountNumber: `1.1.IT${Y}-${tag()}`, accountType: 'ASSET', rootType: 'ASSET' },
  });
  await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId: cash.id, sortOrder: 99 } });

  // 1.4.1 sits in the group of the INVENTORY account, and no role or item names it (as on dev).
  const raw = await tx.account.findUniqueOrThrow({ where: { accountNumber: '1.4.1' } });
  const inventory = await tx.account.findUniqueOrThrow({ where: { id: await mapped(tx, 'INVENTORY') } });
  expect(raw).toMatchObject({ isGroup: false, isActive: true, parentId: inventory.parentId });
  expect(inventory.parentId).not.toBeNull();

  const restricted = await tx.systemAccountMapping.findMany({
    where: { role: { in: [...CONTROL_ACCOUNT_ROLES, ...TAX_ACCOUNT_ROLES] } }, select: { accountId: true },
  });
  const expense = await tx.account.findFirst({
    where: {
      accountNumber: { startsWith: '6.' }, rootType: 'EXPENSE', isGroup: false, isActive: true,
      id: { notIn: restricted.map((r) => r.accountId) },
    },
    orderBy: { accountNumber: 'asc' },
  });
  expect(expense, 'a 6.x expense account').not.toBeNull();
  return {
    fy,
    cashId: cash.id,
    rawId: raw.id,
    expenseId: expense!.id,
    advanceId: await mapped(tx, 'EMPLOYEE_ADVANCE'),
    arId: await mapped(tx, 'AR'),
    apId: await mapped(tx, 'AP'),
    taxId: await mapped(tx, 'TAX_INPUT'),
  };
}

interface RowFixture { direction: 'masuk' | 'keluar'; txnType: string; accountId: string; amount?: string }

async function draft(tx: Tx, b: Books, userId: string, rows: RowFixture[]) {
  const created = await tx.cashBookDraft.create({
    data: { draftNumber: `IT-DKB-${Y}-${tag()}`, title: `IT-CBC ${Y}`, entryDate: DAY, cashAccountId: b.cashId, createdById: userId },
  });
  await tx.cashBookDraftRow.createMany({
    data: rows.map((r, i) => ({
      draftId: created.id, idx: i + 1, rowDate: DAY, description: `IT-CBC ${Y} baris ${i + 1}`,
      amount: r.amount ?? '5000000', direction: r.direction, txnType: r.txnType, accountId: r.accountId,
      employeeId: r.txnType === 'uang_muka' ? userId : null,
    })),
  });
  return created.id;
}

const post = (id: string, user: { userId: string; role: string }, partial?: boolean) =>
  callRoute(cashBookDraftsRouter, 'post', '/:id/post', { ...user, params: { id }, body: partial === undefined ? {} : { partial } });

const balance = async (tx: Tx, id: string) => (await tx.account.findUniqueOrThrow({ where: { id } })).balance.toString();
const journalsIn = (tx: Tx, fy: FiscalYear) => tx.journalEntry.count({ where: { fiscalYearId: fy.id } });

d('posting a cash book draft (E7-R7 acceptance)', () => {
  it('a row out 5 jt to 1.4.1 fails to post, with or without journal.control', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      for (const caps of [[], ['journal.control']]) {
        const user = await createCapUser(tx, caps);
        const id = await draft(tx, b, user.userId, [{ direction: 'keluar', txnType: 'pengeluaran', accountId: b.rawId }]);
        const before = await balance(tx, b.rawId);
        const res = await post(id, user);
        expect(res.status, caps.join()).toBe(400);
        expect(res.body).toMatchObject({
          code: 'ACCOUNT_CONTROL',
          rowErrors: [expect.stringMatching(/^Baris 1: Akun Buku Kas: akun 1\.4\.1 .* berada di kelompok akun Persediaan\.$/)],
          failed: [{ idx: 1, code: 'ACCOUNT_CONTROL', error: expect.stringContaining('1.4.1') }],
        });
        expect(await balance(tx, b.rawId)).toBe(before);
        expect((await tx.cashBookDraft.findUniqueOrThrow({ where: { id } })).status).toBe('Draft');
      }
      expect(await journalsIn(tx, b.fy)).toBe(0);
    });
  });

  it('a row to an expense account 6.x and an employee advance row are posted', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      const user = await createCapUser(tx, []);
      const id = await draft(tx, b, user.userId, [
        { direction: 'keluar', txnType: 'pengeluaran', accountId: b.expenseId, amount: '750000' },
        { direction: 'keluar', txnType: 'uang_muka', accountId: b.advanceId, amount: '1000000' },
      ]);
      const res = await post(id, user);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'Posted', postedCount: 2, failed: [], totalAmount: 1750000 });
      const rows = await tx.cashBookDraftRow.findMany({ where: { draftId: id }, orderBy: { idx: 'asc' } });
      const ale = await tx.accountingLedgerEntry.findMany({
        where: { referenceType: 'JournalEntry', referenceId: { in: rows.map((r) => r.journalEntryId!) } },
      });
      const net = (accountId: string) => ale.filter((r) => r.accountId === accountId)
        .reduce((s, r) => s + Number(r.debit) - Number(r.credit), 0);
      expect(net(b.expenseId)).toBe(750000);
      expect(net(b.advanceId)).toBe(1000000);
      expect(net(b.cashId)).toBe(-1750000);
      expect(await balance(tx, b.cashId)).toBe('-1750000');
    });
  });

  it('a row to AR is refused even with journal.control (decision #28); the other row is posted with partial', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      const controller = await createCapUser(tx, ['journal.control']);
      const id = await draft(tx, b, controller.userId, [
        { direction: 'keluar', txnType: 'pengeluaran', accountId: b.expenseId, amount: '125000' },
        { direction: 'masuk', txnType: 'pemasukan', accountId: b.arId, amount: '300000' },
      ]);
      const arBefore = await balance(tx, b.arId);
      const res = await post(id, controller, true);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'PartiallyPosted', postedCount: 1 });
      expect(res.body.failed).toEqual([{ idx: 2, code: 'ACCOUNT_CONTROL', error: expect.stringContaining('adalah akun kontrol Piutang Usaha') }]);
      expect(res.body.failed[0].error).toContain('gunakan modul Pembayaran');
      expect(await balance(tx, b.arId)).toBe(arBefore);
    });
  });

  it('a group that also holds the cash account is not the inventory group: the cash line and a sibling counter account post', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      // A chart whose INVENTORY account shares its group with the cash account (as when both sit
      // straight under 1 or 1.1).
      const group = await tx.account.create({
        data: { name: `IT-CBC Aset ${Y}`, accountNumber: `1.IT${Y}-${tag()}`, accountType: 'ASSET', rootType: 'ASSET', isGroup: true },
      });
      await tx.account.update({ where: { id: b.cashId }, data: { parentId: group.id } });
      const detail = (name: string) => tx.account.create({
        data: { name: `IT-CBC ${name} ${Y}`, accountNumber: `1.IT${Y}-${tag()}`, accountType: 'ASSET', rootType: 'ASSET', parentId: group.id },
      });
      const inventory = await detail('Persediaan');
      const sibling = await detail('Lain');
      const mapping = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'INVENTORY' }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
      await tx.systemAccountMapping.update({ where: { id: mapping.id }, data: { accountId: inventory.id } });

      const user = await createCapUser(tx, []);
      const id = await draft(tx, b, user.userId, [
        { direction: 'keluar', txnType: 'pengeluaran', accountId: b.expenseId, amount: '200000' },
        { direction: 'keluar', txnType: 'uang_muka', accountId: b.advanceId, amount: '300000' },
        { direction: 'keluar', txnType: 'pengeluaran', accountId: sibling.id, amount: '400000' },
      ]);
      const res = await post(id, user, true);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'Posted', postedCount: 3, totalAmount: 900000, failed: [] });
      expect(await balance(tx, b.cashId)).toBe('-900000');
      expect(await balance(tx, sibling.id)).toBe('400000');
      // The INVENTORY account itself is still a control account.
      const second = await draft(tx, b, user.userId, [{ direction: 'keluar', txnType: 'pengeluaran', accountId: inventory.id, amount: '100000' }]);
      const refused = await post(second, user, true);
      expect(refused.body.failed).toEqual([{ idx: 1, code: 'ACCOUNT_CONTROL', error: expect.stringContaining('akun kontrol Persediaan') }]);
    });
  });

  it('a tax account still follows journal.control', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      const plain = await createCapUser(tx, []);
      const controller = await createCapUser(tx, ['journal.control']);
      const rows: RowFixture[] = [{ direction: 'keluar', txnType: 'pengeluaran', accountId: b.taxId, amount: '110000' }];
      const refused = await post(await draft(tx, b, plain.userId, rows), plain);
      expect(refused).toMatchObject({ status: 400, body: { code: 'ACCOUNT_CONTROL', failed: [{ idx: 1, error: expect.stringContaining('journal.control') }] } });
      const posted = await post(await draft(tx, b, controller.userId, rows), controller);
      expect(posted).toMatchObject({ status: 200, body: { status: 'Posted', postedCount: 1 } });
    });
  });
});

d('preparing and editing rows', () => {
  const create = (user: { userId: string; role: string }, cashAccountId: string, rows: unknown[]) =>
    callRoute(cashBookDraftsRouter, 'post', '/', { ...user, body: { entryDate: DAY_STR, cashAccountId, rows } });

  it('an engine account that is a control account is dropped: needsReview with the control reason', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      const user = await createCapUser(tx, []);
      const [ar, raw, expense] = await Promise.all([b.arId, b.rawId, b.expenseId].map((id) => tx.account.findUniqueOrThrow({ where: { id } })));
      const res = await create(user, b.cashId, [
        { description: `Pelunasan toko ${Y}`, masuk: 300000, txnType: 'pemasukan', accountCode: ar.accountNumber, confidence: 0.95 },
        { description: `Beli gabah ${Y}`, keluar: 5000000, txnType: 'pengeluaran', accountId: raw.id, confidence: 0.95 },
        { description: `Bayar internet ${Y}`, keluar: 750000, txnType: 'pengeluaran', accountCode: expense.accountNumber, confidence: 0.95 },
      ]);
      expect(res.status).toBe(201);
      const [arRow, rawRow, expRow] = res.body.rows;
      for (const [row, acc] of [[arRow, ar], [rawRow, raw]] as const) {
        expect(row.needsReview, acc.accountNumber).toBe(true);
        expect(row.accountId, acc.accountNumber).not.toBe(acc.id);
        expect(row.reason).toContain(`akun ${acc.accountNumber} ${acc.name}: ${CONTROL_ACCOUNT_REASON}`);
      }
      expect(expRow).toMatchObject({ accountId: expense.id, needsReview: false });
    });
  });

  it('a learned map onto a control account is ignored', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      const user = await createCapUser(tx, []);
      const description = `Setoran pelunasan langganan ${Y} ${tag()}`;
      await tx.cashBookLearnedMap.create({
        data: { pattern: descriptionPattern(description), txnType: 'pemasukan', accountId: b.arId, hits: 12, updatedBy: user.userId },
      });
      const res = await create(user, b.cashId, [{ description, masuk: 400000, txnType: 'pemasukan', confidence: 0.2 }]);
      expect(res.status).toBe(201);
      expect(res.body.rows[0].accountId).not.toBe(b.arId);
      expect(res.body.rows[0].needsReview).toBe(true);
    });
  });

  it('a row edit to a control account is a 400 ACCOUNT_CONTROL; an expense account is accepted', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      const user = await createCapUser(tx, []);
      const id = await draft(tx, b, user.userId, [{ direction: 'keluar', txnType: 'pengeluaran', accountId: b.expenseId }]);
      const [row] = await tx.cashBookDraftRow.findMany({ where: { draftId: id } });
      const edit = (accountId: string) =>
        callRoute(cashBookDraftsRouter, 'put', '/:id/rows', { ...user, params: { id }, body: { rows: [{ id: row!.id, accountId }] } });

      for (const accountId of [b.rawId, b.apId]) {
        const res = await edit(accountId);
        expect(res).toMatchObject({ status: 400, body: { code: 'ACCOUNT_CONTROL', rowErrors: [expect.stringMatching(/^Baris 1: Akun Buku Kas: akun /)] } });
        expect((await tx.cashBookDraftRow.findUniqueOrThrow({ where: { id: row!.id } })).accountId).toBe(b.expenseId);
      }
      // A tax account is decided at posting, by the poster's journal.control.
      expect((await edit(b.taxId)).status).toBe(200);
      expect((await edit(b.expenseId)).status).toBe(200);

      await expect(assertCounterAccount(tx, b.arId, b.cashId)).rejects.toMatchObject({ code: 'ACCOUNT_CONTROL' });
      await expect(assertCounterAccount(tx, b.rawId, b.cashId)).rejects.toMatchObject({ code: 'ACCOUNT_CONTROL' });
      // Only the advance rows post there, on the account the server sets.
      await expect(assertCounterAccount(tx, b.advanceId, b.cashId)).rejects.toMatchObject({ code: 'ACCOUNT_CONTROL' });
    });
  });
});

d('payment request "Pembayaran Vendor" to 2.1.1 (regression, PAYMENT_REQUEST_RULE)', () => {
  async function request(tx: Tx, status: string, requesterId: string, expenseAccountId: string | null) {
    const type = await tx.paymentRequestType.create({
      data: { code: `IT${Y}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`, name: `IT Pembayaran Vendor ${Y}`, kind: 'VENDOR_PAYMENT' },
    });
    return tx.paymentRequest.create({
      data: {
        number: `IT-PP-${Y}-${tag()}`, requesterId, typeId: type.id, payeeName: `IT Supplier ${Y}`, purpose: `IT bayar supplier ${Y}`,
        status, totalAmount: '5000000',
        lines: { create: [{ lineNo: 1, description: 'Tagihan supplier', amount: '5000000', expenseAccountId }] },
      },
      include: { lines: true },
    });
  }

  it('400 when finance sets the account, and 400 when it is paid', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      const ap = await tx.account.findUniqueOrThrow({ where: { id: b.apId } });
      expect(ap.accountNumber).toBe('2.1.1');
      const requester = await createCapUser(tx, []);
      const finance = await createCapUser(tx, [], { perms: { payment_request: 'edit' } });

      const pending = await request(tx, 'PENDING_FINANCE', requester.userId, null);
      const verify = await callRoute(paymentRequestsRouter, 'put', '/:id/accounts', {
        ...finance, params: { id: pending.id }, body: { lineAccounts: [{ id: pending.lines[0]!.id, expenseAccountId: b.apId }] },
      });
      expect(verify).toMatchObject({ status: 400, body: { code: 'ACCOUNT_CONTROL', error: expect.stringContaining('akun kontrol Hutang Usaha') } });
      expect((await tx.paymentRequestLine.findUniqueOrThrow({ where: { id: pending.lines[0]!.id } })).expenseAccountId).toBeNull();

      // A line that already holds 2.1.1 (set before the rule) is refused when paid.
      const approved = await request(tx, 'APPROVED', requester.userId, b.apId);
      const apBefore = await balance(tx, b.apId);
      const pay = await callRoute(paymentRequestsRouter, 'post', '/:id/pay', {
        ...finance, params: { id: approved.id }, body: { cashAccountId: b.cashId, paymentDate: DAY_STR },
      });
      expect(pay).toMatchObject({ status: 400, body: { code: 'ACCOUNT_CONTROL', error: expect.stringContaining('Pengajuan Pembayaran') } });
      expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id: approved.id } })).toMatchObject({ status: 'APPROVED', journalEntryId: null });
      expect(await balance(tx, b.apId)).toBe(apBefore);
      expect(await journalsIn(tx, b.fy)).toBe(0);
    });
  });
});
