/**
 * Register accounts closed to free journals (plan step 10 §2.9, PR-10.G1), fixture year 2460.
 *
 * Every test runs with all five register roles enforced (the production list grows step by step):
 * - matrix 5 roles x 6 paths: manual journal, journal import, recurring template, payment request,
 *   cash book row, manual stock movement; a refusal carries ACCOUNT_CONTROL and posts nothing;
 * - a journal.control holder posts to a fixed asset or accumulated depreciation account by hand or by
 *   import and gets a warning to link the asset;
 * - paying an advance, settling it, and the uang_muka / terima_kasbon rows still post;
 * - an advance row drafted before the role moved posts to the account the role has now;
 * - without journal.control a mistyped cash book advance is cancelled from the Journal menu, any
 *   other journal on a register account is not;
 * - a payment request to 1.6.4 is paid, one to 1.7.3 is refused;
 * - an old template on 1.7.3 fails with its code and a notification, without a journal;
 * - an accumulated or asset account that leaves its role, or never had it, stays closed on every path
 *   while a fixed asset uses it;
 * - the default account of a payment request type follows the same rule when it is saved; a request or
 *   settlement that would take over a refused default, or still stores a refused account, leaves the
 *   line empty for finance (or takes the corrected default), and refuses only a newly picked account.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, rows: [] as Record<string, string>[] }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/ledger/registerRoles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/ledger/registerRoles')>();
  return { ...actual, ENFORCED_REGISTER_ROLES: actual.REGISTER_ACCOUNT_ROLES };
});
vi.mock('../../routes/import/shared', () => ({
  upload: { single: () => (req: { file?: unknown }, _res: unknown, next: () => void) => { req.file = { buffer: Buffer.from(''), originalname: 'x.csv' }; next(); } },
  parseFileDetailed: vi.fn(async () => ({ rows: state.rows, numericCells: state.rows.map(() => ({})) })),
  sanitizeCellValue: (v: unknown) => String(v ?? '').trim(),
}));
vi.mock('../../services/telegramService', () => ({
  isPersonalTelegramOn: vi.fn(async () => false),
  pushTelegram: vi.fn(async () => undefined),
  pushTelegramToUser: vi.fn(async () => undefined),
}));

import cashBookDraftsRouter from '../../routes/cashBookDrafts';
import importJournalsRouter from '../../routes/import/journals';
import journalsRouter from '../../routes/journals';
import movementsRouter from '../../routes/inventory/movements';
import paymentRequestsRouter from '../../routes/paymentRequests';
import paymentRequestTypesRouter from '../../routes/paymentRequestTypes';
import recurringRouter from '../../routes/recurring';
import systemAccountsRouter from '../../routes/systemAccounts';
import { ACCOUNT_CONTROL, DOCUMENT_RULE, ENFORCED_REGISTER_ROLES, REGISTER_ACCOUNT_ROLES, type RegisterAccountRole } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { postJournal } from '../../services/ledger/postJournal';
import { postSettlementInTx, saveSettlementDraftInTx } from '../../services/paymentRequestSettlementService';
import { runRecurringTemplate } from '../../services/recurringExecute';
import { RECURRING_FAILED_NOTIFICATION } from '../../services/recurringNotices';
import { systemAccounts } from '../../services/systemAccounts';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, leaf } from '../helpers/reportFixture';
import { createAsset, createRegisterWorld, paidAdvance, registerAsset, type RegisterWorld } from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2460;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const DAY = day('03-10');
const utc = (s: string) => new Date(`${s}T00:00:00.000Z`);
/** Clock of a settlement on 20 March: its date may not be after today. */
const SETTLED_AT = new Date(`${day('03-20')}T10:00:00+07:00`);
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
  vi.setSystemTime(new Date(`${DAY}T10:00:00+07:00`));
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
const RIGHTS = { journal: 'edit', payment_request: 'edit', inventory: 'edit' } as const;
const user = (tx: Tx, ...caps: string[]) => createCapUser(tx, caps, { perms: RIGHTS });

const registerAccountId = (w: RegisterWorld, role: RegisterAccountRole): string => ({
  FIXED_ASSET: w.registers.fixedAsset, ACCUM_DEPRECIATION: w.registers.accumulated, PROJECT_GUARANTEE: w.registers.guarantee,
  EMPLOYEE_ADVANCE: w.registers.employeeAdvance, EMPLOYEE_REIMBURSE_PAYABLE: w.registers.reimbursePayable,
})[role].id;

const glOf = async (tx: Tx, accountId: string): Promise<number> =>
  Number((await accountBalancesAsOf(tx, day('12-31'), { accountIds: [accountId] })).get(accountId)?.balance ?? 0);
const journalCount = (tx: Tx, w: RegisterWorld) => tx.journalEntry.count({ where: { fiscalYearId: w.fy.id } });
const accountNumber = async (tx: Tx, id: string) => (await tx.account.findUniqueOrThrow({ where: { id } })).accountNumber;

/** What a path answered: OK, or the refusal's code. */
interface Outcome { code: string; warnings: string[] }
const outcome = (body: { code?: string; error?: string; warnings?: string[] }, ok: boolean): Outcome =>
  ({ code: ok ? 'OK' : body.code ?? body.error ?? 'no code', warnings: body.warnings ?? [] });

/** An approved payment request of one line, paid by finance. */
async function payRequest(tx: Tx, w: RegisterWorld, u: User, accountId: string) {
  const type = await tx.paymentRequestType.create({ data: { code: `ITG1-${tag()}`, name: 'IT-G1 Lain-lain', kind: 'OTHER' } });
  const request = await tx.paymentRequest.create({
    data: {
      number: `IT-G1-${tag()}`, requesterId: w.userId, typeId: type.id, payeeName: 'IT-G1', purpose: 'IT-G1 belanja', status: 'APPROVED', totalAmount: JT,
      lines: { create: [{ lineNo: 1, description: 'Belanja', amount: JT, expenseAccountId: accountId }] },
    },
  });
  return callRoute(paymentRequestsRouter, 'post', '/:id/pay', {
    ...u, params: { id: request.id }, body: { cashAccountId: w.accounts.cash.id, paymentDate: DAY },
  });
}

type RowInput = { description: string; masuk?: number; keluar?: number; txnType: string; accountCode?: string; employeeId?: string };

/** A cash book draft through its route; returns its id and stored rows. */
async function cashBookDraft(tx: Tx, w: RegisterWorld, u: User, rows: RowInput[]) {
  const res = await callRoute(cashBookDraftsRouter, 'post', '/', { ...u, body: { entryDate: DAY, cashAccountId: w.accounts.cash.id, rows } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const draft = await tx.cashBookDraft.findFirstOrThrow({ where: { createdById: u.userId }, orderBy: { createdAt: 'desc' }, include: { rows: { orderBy: { idx: 'asc' } } } });
  return draft;
}
const postDraft = (u: User, id: string) => callRoute(cashBookDraftsRouter, 'post', '/:id/post', { ...u, params: { id }, body: {} });

type Path = (tx: Tx, w: RegisterWorld, u: User, accountId: string) => Promise<Outcome>;

/** Dr the register account / Cr cash (or inventory) for 1 jt over each path a person can pick accounts on. */
const PATHS: Record<'manual' | 'import' | 'template' | 'paymentRequest' | 'cashBook' | 'stock', Path> = {
  manual: async (_tx, w, u, accountId) => {
    const res = await callRoute(journalsRouter, 'post', '/', {
      ...u, body: { date: DAY, narration: 'IT-G1 manual', controlReason: 'Alasan uji akun kontrol', items: [{ accountId, debit: JT, credit: 0 }, { accountId: w.accounts.cash.id, debit: 0, credit: JT }] },
    });
    return outcome(res.body, res.status === 201);
  },
  import: async (tx, w, u, accountId) => {
    const row = { date: DAY, narration: `IT-G1 impor ${tag()}`, description: '', ref: '', partyCode: '', alasan: 'Alasan uji akun kontrol' };
    state.rows = [
      { ...row, accountNumber: await accountNumber(tx, accountId), debit: String(JT), credit: '0' },
      { ...row, accountNumber: await accountNumber(tx, w.accounts.cash.id), debit: '0', credit: String(JT) },
    ];
    const res = await callRoute(importJournalsRouter, 'post', '/journals', u);
    return outcome({ code: res.body.errors?.[0]?.code, warnings: res.body.warnings }, res.body.success === 1);
  },
  template: async (_tx, w, u, accountId) => {
    const res = await callRoute(recurringRouter, 'post', '/', {
      ...u,
      body: {
        name: `IT-G1 ${tag()}`, templateType: 'journal', frequency: 'monthly', nextRunDate: day('04-10'),
        templateData: { narration: 'IT-G1', items: [{ accountId, debit: JT, credit: 0 }, { accountId: w.accounts.cash.id, debit: 0, credit: JT }] },
      },
    });
    return outcome(res.body, res.status === 201);
  },
  paymentRequest: async (tx, w, u, accountId) => {
    const res = await payRequest(tx, w, u, accountId);
    return outcome(res.body, res.status === 200);
  },
  cashBook: async (tx, w, u, accountId) => {
    // Not 1 jt: a journal of the same day and amount on the cash account would be a ledger duplicate.
    const draft = await cashBookDraft(tx, w, u, [{ description: `Belanja ${tag()}`, keluar: JT + 1, txnType: 'pengeluaran' }]);
    // Stored before the account became a register account; choosing it now is refused as well.
    await tx.cashBookDraftRow.update({ where: { id: draft.rows[0].id }, data: { accountId } });
    const edit = await callRoute(cashBookDraftsRouter, 'put', '/:id/rows', {
      ...u, params: { id: draft.id }, body: { rows: [{ id: draft.rows[0].id, accountId }] },
    });
    const res = await postDraft(u, draft.id);
    expect(edit.body.code, JSON.stringify(edit.body)).toBe(res.body.code);
    return outcome(res.body, res.status === 200);
  },
  stock: async (tx, w, u, accountId) => {
    const warehouse = await tx.warehouse.create({ data: { code: `ITG1${tag()}`, name: 'IT-G1 Gudang' } });
    const item = await tx.inventoryItem.create({
      data: { code: `ITG1${tag()}`, name: 'IT-G1 Item', unit: 'kg', accountId: (await leaf(tx, 'STOK', 'ASSET', 'CURRENT_ASSET', 'OPERATING')).id },
    });
    const res = await callRoute(movementsRouter, 'post', '/', {
      ...u, body: { itemId: item.id, warehouseId: warehouse.id, movementType: 'In', quantity: 100, unitCost: JT / 100, date: DAY, offsetAccountId: accountId },
    });
    return outcome(res.body, res.status === 201);
  },
};

const ASSET_ROLES: readonly RegisterAccountRole[] = ['FIXED_ASSET', 'ACCUM_DEPRECIATION'];

d('five register roles x six paths', () => {
  it('runs with the full list enforced', () => {
    expect([...ENFORCED_REGISTER_ROLES]).toEqual([...REGISTER_ACCOUNT_ROLES]);
  });

  it.each([...REGISTER_ACCOUNT_ROLES])('%s', async (role) => {
    await inWorld(async (tx, w) => {
      const accountId = registerAccountId(w, role);
      const control = await user(tx, 'journal.control');
      const plain = await user(tx);
      const isAsset = ASSET_ROLES.includes(role);
      let posted = 0;
      for (const [name, path] of Object.entries(PATHS)) {
        const byHand = name === 'manual' || name === 'import';
        for (const [who, u] of [['control', control], ['plain', plain]] as const) {
          const allowed = (byHand && isAsset && who === 'control') || (name === 'paymentRequest' && role === 'FIXED_ASSET');
          const result = await path(tx, w, u, accountId);
          expect(result.code, `${name} ${who}`).toBe(allowed ? 'OK' : ACCOUNT_CONTROL);
          if (allowed) posted += 1;
          expect(result.warnings, `${name} ${who}`).toEqual(allowed && byHand ? [expect.stringContaining('harus sama dengan register Aset Tetap')] : []);
          expect(await journalCount(tx, w), `${name} ${who}`).toBe(posted);
        }
      }
      expect(await glOf(tx, accountId)).toBe(posted * JT);
    });
  }, 120_000);

  it('every path still takes an ordinary expense account, without a warning', async () => {
    await inWorld(async (tx, w) => {
      const plain = await user(tx);
      for (const [name, path] of Object.entries(PATHS)) {
        expect(await path(tx, w, plain, w.accounts.expense.id), name).toEqual({ code: 'OK', warnings: [] });
      }
    });
  });
});

d('asset accounts a fixed asset still uses', () => {
  it.each([['ACCUM_DEPRECIATION', 'accumulated'], ['FIXED_ASSET', 'fixedAsset']] as const)('%s dropped from the mapping stays closed on the six paths', async (role, register) => {
    await inWorld(async (tx, w) => {
      const accountId = w.registers[register].id;
      const plain = await user(tx);
      const drop = async () => {
        const rest = await tx.systemAccountMapping.findMany({ where: { role, accountId: { not: accountId } }, select: { role: true, accountId: true, sortOrder: true } });
        const res = await callRoute(systemAccountsRouter, 'put', '/', {
          userId: w.userId, role: 'Admin',
          body: rest.length > 0 ? { mappings: rest, reason: 'Rapikan akun aset' } : { mappings: [], clearRoles: [role], reason: 'Rapikan akun aset' },
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(await tx.systemAccountMapping.count({ where: { role, accountId } })).toBe(0);
      };
      await registerAsset(w, { day: DAY, cost: 40 * JT, months: 40 });
      await drop();

      for (const [name, path] of Object.entries(PATHS)) {
        const allowed = name === 'paymentRequest' && role === 'FIXED_ASSET';
        expect((await path(tx, w, plain, accountId)).code, name).toBe(allowed ? 'OK' : ACCOUNT_CONTROL);
      }
      const control = await user(tx, 'journal.control');
      expect(await PATHS.manual(tx, w, control, accountId)).toEqual({ code: 'OK', warnings: [expect.stringContaining('harus sama dengan register Aset Tetap')] });
    });
  }, 120_000);

  it('closes an account that was never mapped once an asset uses it, and leaves it open before', async () => {
    await inWorld(async (tx, w) => {
      const plain = await user(tx);
      const unmapped = await leaf(tx, 'AKUM-LAIN', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      expect((await PATHS.manual(tx, w, plain, unmapped.id)).code).toBe('OK');
      // A row from before registration asked for the role of each account.
      await createAsset(tx, w, { asset: w.registers.fixedAsset, accum: unmapped, expense: w.registers.depreciationExpense }, { acquired: DAY, cost: 40 * JT });
      expect((await PATHS.manual(tx, w, plain, unmapped.id)).code).toBe(ACCOUNT_CONTROL);
    });
  });
});

d('the employee advance flows while EMPLOYEE_ADVANCE is enforced', () => {
  it('pays an advance and posts its settlement', async () => {
    await inWorld(async (tx, w) => {
      const advanceId = w.registers.employeeAdvance.id;
      const { request, finance } = await paidAdvance(tx, w, { day: DAY, amount: 2 * JT });
      expect(await glOf(tx, advanceId)).toBe(2 * JT);

      await tx.paymentRequestSettlementLine.create({
        data: { paymentRequestId: request.id, lineNo: 1, description: 'Bensin', amount: 1.5 * JT, expenseDate: utc(DAY), expenseAccountId: advanceId },
      });
      await tx.paymentRequest.update({ where: { id: request.id }, data: { settlementStatus: 'PENDING_FINANCE' } });
      const line = await tx.paymentRequestSettlementLine.findFirstOrThrow({ where: { paymentRequestId: request.id } });
      const post = (expenseAccountId: string) => postSettlementInTx(tx, request.id, finance, {
        settlementDate: day('03-20'), cashAccountId: w.accounts.cash.id, lineAccounts: [{ id: line.id, expenseAccountId }],
      }, { now: SETTLED_AT });
      // The advance account is open for the server's line only, never as an expense account.
      await expect(post(advanceId)).rejects.toMatchObject({ code: ACCOUNT_CONTROL });
      await post(w.accounts.expense.id);
      expect(await glOf(tx, advanceId)).toBe(0);
      expect(await glOf(tx, w.accounts.expense.id)).toBe(1.5 * JT);
      expect(await glOf(tx, w.accounts.cash.id)).toBe(-1.5 * JT);
    });
  });

  it('posts the uang_muka and terima_kasbon rows, also when the engine names the advance account', async () => {
    await inWorld(async (tx, w) => {
      const plain = await user(tx);
      const advanceId = w.registers.employeeAdvance.id;
      const draft = await cashBookDraft(tx, w, plain, [
        { description: 'Kasbon Andi', keluar: 5 * JT, txnType: 'uang_muka', employeeId: plain.userId, accountCode: await accountNumber(tx, advanceId) },
        { description: 'Kembali kasbon Andi', masuk: 2 * JT, txnType: 'terima_kasbon', employeeId: plain.userId, accountCode: await accountNumber(tx, advanceId) },
      ]);
      expect(draft.rows.map((r) => [r.txnType, r.accountId, r.needsReview])).toEqual([['uang_muka', advanceId, false], ['terima_kasbon', advanceId, false]]);
      const res = await postDraft(plain, draft.id);
      expect(res, JSON.stringify(res.body)).toMatchObject({ status: 200, body: { status: 'Posted', postedCount: 2, failed: [] } });
      expect(await glOf(tx, advanceId)).toBe(3 * JT);
    });
  });

  it('drops a guarantee account the engine proposes and says which module takes it', async () => {
    await inWorld(async (tx, w) => {
      const plain = await user(tx);
      const draft = await cashBookDraft(tx, w, plain, [
        { description: 'Jaminan tender', keluar: JT, txnType: 'pengeluaran', accountCode: await accountNumber(tx, w.registers.guarantee.id) },
      ]);
      expect(draft.rows[0]).toMatchObject({ needsReview: true, reason: expect.stringContaining('hanya lewat modul Uang Jaminan Proyek') });
      expect(draft.rows[0].accountId).not.toBe(w.registers.guarantee.id);
    });
  });

  it('a draft made before the role moved posts to the account the role has now', async () => {
    await inWorld(async (tx, w) => {
      const plain = await user(tx);
      const oldId = w.registers.employeeAdvance.id;
      const next = await leaf(tx, 'KASBON-BARU', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
      const draft = await cashBookDraft(tx, w, plain, [{ description: 'Kasbon Budi', keluar: 5 * JT, txnType: 'uang_muka', employeeId: plain.userId }]);
      expect(draft.rows[0].accountId).toBe(oldId);

      const remap = await callRoute(systemAccountsRouter, 'put', '/', {
        userId: w.userId, role: 'Admin',
        body: { mappings: [{ role: 'EMPLOYEE_ADVANCE', accountId: next.id }], transferBalance: true, reason: 'Pindah akun kasbon' },
      });
      expect(remap.status, JSON.stringify(remap.body)).toBe(200);

      expect((await postDraft(plain, draft.id)).status).toBe(200);
      expect([await glOf(tx, oldId), await glOf(tx, next.id)]).toEqual([0, 5 * JT]);
      expect(await tx.cashBookDraftRow.findUniqueOrThrow({ where: { id: draft.rows[0].id } }))
        .toMatchObject({ accountId: next.id, accountCode: await accountNumber(tx, next.id) });
    });
  });

  it('an unmapped role is a row error, not a post to the stored account', async () => {
    await inWorld(async (tx, w) => {
      const plain = await user(tx);
      const draft = await cashBookDraft(tx, w, plain, [{ description: 'Kasbon Budi', keluar: 5 * JT, txnType: 'uang_muka', employeeId: plain.userId }]);
      await tx.systemAccountMapping.deleteMany({ where: { role: 'EMPLOYEE_ADVANCE' } });
      const res = await postDraft(plain, draft.id);
      expect(res).toMatchObject({ status: 400, body: { code: 'ACCOUNT_MAPPING_MISSING', failed: [{ idx: 1 }] } });
      expect(await journalCount(tx, w)).toBe(0);
    });
  });
});

d('the default account of a payment request type', () => {
  const typeBody = (defaultExpenseAccountId: string, over: object = {}) =>
    ({ code: `ITG1-${tag()}`, name: 'IT-G1 Jaminan tender', kind: 'OTHER', defaultExpenseAccountId, ...over });
  const refused = { status: 400, body: { code: ACCOUNT_CONTROL, error: expect.stringMatching(/^Akun biaya bawaan jenis pengajuan: .*modul Uang Jaminan Proyek/) } };

  it('is refused when saved on a register account, except a fixed asset or a type being switched off', async () => {
    await inWorld(async (tx, w) => {
      const admin = await user(tx);
      const guaranteeId = w.registers.guarantee.id;
      const post = (body: object) => callRoute(paymentRequestTypesRouter, 'post', '/', { ...admin, body });
      const put = (id: string, body: object) => callRoute(paymentRequestTypesRouter, 'put', '/:id', { ...admin, params: { id }, body });

      const body = typeBody(guaranteeId);
      expect(await post(body)).toMatchObject(refused);
      expect(await tx.paymentRequestType.count({ where: { code: body.code } })).toBe(0);
      expect((await post(typeBody(w.registers.fixedAsset.id))).status).toBe(201);

      const saved = await post(typeBody(w.accounts.expense.id));
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      expect(await put(saved.body.id, body)).toMatchObject(refused);

      // Saved before the account was closed: it can be switched off, not on again.
      const old = await tx.paymentRequestType.create({ data: { code: body.code, name: body.name, kind: 'OTHER', defaultExpenseAccountId: guaranteeId } });
      expect((await put(old.id, { ...body, isActive: false })).status).toBe(200);
      expect(await put(old.id, { ...body, isActive: true })).toMatchObject(refused);
    });
  });

  /** A request of one line through its route; `accountId` is what the form sends for that line. */
  const requestBody = (type: { id: string; kind: string }, expenseAccountId: string | null, amount = JT) => ({
    typeId: type.id, payeeKind: 'EMPLOYEE', payeeName: 'IT-G1', purpose: 'IT-G1 pengajuan', lines: [{ description: 'Belanja', amount, expenseAccountId }],
    ...(type.kind === 'TRAVEL' ? { travelDestination: 'Lampung', travelStartDate: DAY, travelEndDate: DAY } : {}),
  });
  const storedLine = (tx: Tx, paymentRequestId: string) => tx.paymentRequestLine.findFirstOrThrow({ where: { paymentRequestId } });

  it.each(['OTHER', 'CASH_ADVANCE', 'TRAVEL'] as const)('leaves the line of a new %s request empty when the default is closed or inactive', async (kind) => {
    await inWorld(async (tx, w) => {
      const requester = await user(tx);
      const inactive = await leaf(tx, 'BEBAN-MATI', 'EXPENSE', 'OPERATING_EXPENSE', 'OPERATING');
      await tx.account.update({ where: { id: inactive.id }, data: { isActive: false } });
      const type = await tx.paymentRequestType.create({ data: { code: `ITG1-${tag()}`, name: 'IT-G1 Jaminan', kind, requiresSettlement: kind !== 'OTHER' } });
      const create = (expenseAccountId: string | null) => callRoute(paymentRequestsRouter, 'post', '/', { ...requester, body: requestBody(type, expenseAccountId) });

      for (const refusedId of [w.registers.guarantee.id, inactive.id]) {
        await tx.paymentRequestType.update({ where: { id: type.id }, data: { defaultExpenseAccountId: refusedId } });
        for (const sent of [null, refusedId]) {
          const res = await create(sent);
          expect(res.status, JSON.stringify(res.body)).toBe(201);
          expect((await storedLine(tx, res.body.id)).expenseAccountId).toBeNull();
        }
      }
      // An account that is not the default is the requester's own choice.
      expect(await create(w.registers.reimbursePayable.id)).toMatchObject({ status: 400, body: { code: ACCOUNT_CONTROL } });
      expect((await storedLine(tx, (await create(w.accounts.expense.id)).body.id)).expenseAccountId).toBe(w.accounts.expense.id);

      await tx.paymentRequestType.update({ where: { id: type.id }, data: { defaultExpenseAccountId: w.accounts.expense.id } });
      expect((await storedLine(tx, (await create(null)).body.id)).expenseAccountId).toBe(w.accounts.expense.id);
    });
  });

  it('left empty, an advance is still paid and any other request waits for finance to fill it', async () => {
    await inWorld(async (tx, w) => {
      const requester = await user(tx);
      const finance = await user(tx);
      for (const kind of ['CASH_ADVANCE', 'OTHER'] as const) {
        const type = await tx.paymentRequestType.create({ data: { code: `ITG1-${tag()}`, name: 'IT-G1', kind, defaultExpenseAccountId: w.registers.guarantee.id } });
        const { body } = await callRoute(paymentRequestsRouter, 'post', '/', { ...requester, body: requestBody(type, null) });
        await tx.paymentRequest.update({ where: { id: body.id }, data: { status: 'APPROVED' } });
        const pay = () => callRoute(paymentRequestsRouter, 'post', '/:id/pay', { ...finance, params: { id: body.id }, body: { cashAccountId: w.accounts.cash.id, paymentDate: DAY } });
        if (kind === 'OTHER') {
          expect(await pay()).toMatchObject({ status: 400, body: { error: expect.stringContaining('belum diisi') } });
          await tx.paymentRequestLine.updateMany({ where: { paymentRequestId: body.id }, data: { expenseAccountId: w.accounts.expense.id } });
        }
        expect((await pay()).status, kind).toBe(200);
      }
      expect([await glOf(tx, w.registers.employeeAdvance.id), await glOf(tx, w.accounts.expense.id), await glOf(tx, w.registers.guarantee.id)]).toEqual([JT, JT, 0]);
    });
  });

  it('a draft that stores a closed account can be edited after the type was corrected', async () => {
    await inWorld(async (tx, w) => {
      const requester = await user(tx);
      const guaranteeId = w.registers.guarantee.id;
      const type = await tx.paymentRequestType.create({ data: { code: `ITG1-${tag()}`, name: 'IT-G1 Jaminan', kind: 'OTHER', defaultExpenseAccountId: w.accounts.expense.id } });
      const { body } = await callRoute(paymentRequestsRouter, 'post', '/', { ...requester, body: requestBody(type, null) });
      const edit = (accountId: string | null) => callRoute(paymentRequestsRouter, 'put', '/:id', { ...requester, params: { id: body.id }, body: requestBody(type, accountId, 2 * JT) });
      const storeClosed = () => tx.paymentRequestLine.updateMany({ where: { paymentRequestId: body.id }, data: { expenseAccountId: guaranteeId } });

      // Not on the request yet: a new choice.
      expect(await edit(guaranteeId)).toMatchObject({ status: 400, body: { code: ACCOUNT_CONTROL } });
      // Saved before the account was closed, returned for revision; the form sends it back unchanged.
      await storeClosed();
      await tx.paymentRequest.update({ where: { id: body.id }, data: { status: 'REVISION' } });
      const saved = await edit(guaranteeId);
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      const line = await storedLine(tx, body.id);
      expect([line.expenseAccountId, Number(line.amount)]).toEqual([w.accounts.expense.id, 2 * JT]);

      await storeClosed();
      await tx.paymentRequestType.update({ where: { id: type.id }, data: { defaultExpenseAccountId: null } });
      expect((await edit(guaranteeId)).status).toBe(200);
      expect((await storedLine(tx, body.id)).expenseAccountId).toBeNull();
    });
  });

  it('a settlement draft that stores a closed account can be saved again after the type was corrected', async () => {
    await inWorld(async (tx, w) => {
      const guaranteeId = w.registers.guarantee.id;
      const { request, employeeId } = await paidAdvance(tx, w, { day: DAY, amount: 2 * JT });
      const requester = { id: employeeId, role: 'Viewer', isSuperAdmin: false, isFinance: false };
      const save = (expenseAccountId: string) => saveSettlementDraftInTx(tx, request.id, requester, { lines: [{ description: 'Realisasi', amount: JT, expenseAccountId }] });
      const setDefault = (defaultExpenseAccountId: string | null) => tx.paymentRequestType.update({ where: { id: request.typeId }, data: { defaultExpenseAccountId } });
      const stored = async () => (await tx.paymentRequestSettlementLine.findFirstOrThrow({ where: { paymentRequestId: request.id } })).expenseAccountId;

      await setDefault(w.accounts.expense.id);
      await expect(save(guaranteeId)).rejects.toMatchObject({ code: ACCOUNT_CONTROL });
      await tx.paymentRequestSettlementLine.create({ data: { paymentRequestId: request.id, lineNo: 1, description: 'Realisasi', amount: JT, expenseAccountId: guaranteeId } });
      await save(guaranteeId);
      expect(await stored()).toBe(w.accounts.expense.id);

      await tx.paymentRequestSettlementLine.updateMany({ where: { paymentRequestId: request.id }, data: { expenseAccountId: guaranteeId } });
      await setDefault(null);
      await save(guaranteeId);
      expect(await stored()).toBeNull();
    });
  });

  it('is left empty on the settlement of an advance already paid, and finance fills it', async () => {
    await inWorld(async (tx, w) => {
      const guaranteeId = w.registers.guarantee.id;
      const { request, employeeId, finance } = await paidAdvance(tx, w, { day: DAY, amount: 2 * JT });
      // Planned and configured before the account was closed.
      const planned = await tx.paymentRequestLine.findFirstOrThrow({ where: { paymentRequestId: request.id } });
      await tx.paymentRequestLine.update({ where: { id: planned.id }, data: { expenseAccountId: guaranteeId } });
      await tx.paymentRequestType.update({ where: { id: request.typeId }, data: { defaultExpenseAccountId: guaranteeId } });

      const requester = { id: employeeId, role: 'Viewer', isSuperAdmin: false, isFinance: false };
      const line = (over: object) => ({ description: 'Realisasi', amount: 0.5 * JT, ...over });
      const save = (...lines: ReturnType<typeof line>[]) => saveSettlementDraftInTx(tx, request.id, requester, { lines });
      await expect(save(line({ expenseAccountId: w.registers.reimbursePayable.id }))).rejects.toMatchObject({ code: ACCOUNT_CONTROL });
      await save(
        line({ plannedLineId: planned.id }),
        line({ plannedLineId: planned.id, expenseAccountId: guaranteeId }),
        line({}),
        line({ expenseAccountId: w.accounts.expense.id }),
      );
      const rows = await tx.paymentRequestSettlementLine.findMany({ where: { paymentRequestId: request.id }, orderBy: { lineNo: 'asc' } });
      expect(rows.map((r) => r.expenseAccountId)).toEqual([null, null, null, w.accounts.expense.id]);

      await tx.paymentRequest.update({ where: { id: request.id }, data: { settlementStatus: 'PENDING_FINANCE' } });
      const post = (lineAccounts?: { id: string; expenseAccountId: string }[]) =>
        postSettlementInTx(tx, request.id, finance, { settlementDate: day('03-20'), cashAccountId: w.accounts.cash.id, lineAccounts }, { now: SETTLED_AT });
      await expect(post()).rejects.toThrow(/belum diisi/);
      await post(rows.map((r) => ({ id: r.id, expenseAccountId: w.accounts.expense.id })));
      expect([await glOf(tx, w.accounts.expense.id), await glOf(tx, guaranteeId)]).toEqual([2 * JT, 0]);
    });
  });
});

d('cancelling from the Journal menu', () => {
  it('without journal.control only the cash book advance may be reversed', async () => {
    await inWorld(async (tx, w) => {
      const plain = await user(tx);
      const canceller = await user(tx, 'doc.cancel');
      const cancel = (id: string, u: User) => callRoute(journalsRouter, 'patch', '/:id/cancel', { ...u, params: { id }, body: { reason: 'Salah ketik' } });
      const advanceId = w.registers.employeeAdvance.id;

      const draft = await cashBookDraft(tx, w, plain, [{ description: 'Kasbon salah ketik', keluar: 5 * JT, txnType: 'uang_muka', employeeId: plain.userId }]);
      const [{ journalEntryId }] = (await postDraft(plain, draft.id)).body.journals;
      expect((await cancel(journalEntryId, canceller)).status).toBe(200);
      expect(await glOf(tx, advanceId)).toBe(0);

      // Journals from before the accounts were closed.
      const old = async (sourceType: 'MANUAL' | 'CASH_BOOK', accountId: string) => (await postJournal(tx, {
        date: utc(DAY), narration: 'IT-G1 jurnal lama', sourceType, createdBy: w.userId, accountRule: DOCUMENT_RULE, partyRule: 'off',
        lines: [{ accountId, debit: JT, credit: 0 }, { accountId: w.accounts.cash.id, debit: 0, credit: JT }],
      })).journal.id;
      const controller = await user(tx, 'doc.cancel', 'journal.control');
      for (const [source, accountId] of [['MANUAL', advanceId], ['CASH_BOOK', w.registers.guarantee.id]] as const) {
        const id = await old(source, accountId);
        expect(await cancel(id, canceller), source).toMatchObject({ status: 400, body: { code: ACCOUNT_CONTROL } });
        expect(await glOf(tx, accountId), source).toBe(JT);
        expect((await cancel(id, controller)).status, source).toBe(200);
        expect(await glOf(tx, accountId), source).toBe(0);
      }
    });
  });
});

d('seeded asset accounts', () => {
  const seeded = (tx: Tx, number: string) => tx.account.findUniqueOrThrow({ where: { accountNumber: number } });

  it('a payment request to 1.6.4 is paid, one to 1.7.3 is refused with the module named', async () => {
    await inWorld(async (tx, w) => {
      const finance = await user(tx);
      const machine = await seeded(tx, '1.6.4');
      const before = await glOf(tx, machine.id);
      expect((await payRequest(tx, w, finance, machine.id)).status).toBe(200);
      expect(await glOf(tx, machine.id)).toBe(before + JT);
      expect(await payRequest(tx, w, finance, (await seeded(tx, '1.7.3')).id)).toMatchObject({
        status: 400, body: { code: ACCOUNT_CONTROL, error: expect.stringContaining('Penyusutan hanya lewat modul Aset Tetap.') },
      });
      expect(await journalCount(tx, w)).toBe(1);
    });
  });

  it('an old template on 1.7.3 fails with its code and a notification, without a journal', async () => {
    await inWorld(async (tx, w) => {
      await tx.user.create({
        data: { username: `it-g1-${tag()}`, fullName: 'IT-G1 Akuntan', email: `it-g1-${tag()}@test.invalid`, passwordHash: '-', role: 'Accountant' },
      });
      const template = await tx.recurringTemplate.create({
        data: {
          name: `IT-G1 Susut ${tag()}`, templateType: 'journal', frequency: 'monthly', nextRunDate: utc(DAY), createdBy: w.userId,
          templateData: {
            narration: 'Susut mesin bulanan',
            items: [{ accountId: w.accounts.expense.id, debit: JT, credit: 0 }, { accountId: (await seeded(tx, '1.7.3')).id, debit: 0, credit: JT }],
          },
        },
      });
      const run = await runRecurringTemplate(template.id, { userId: w.userId, now: new Date(`${DAY}T10:00:00+07:00`) });
      expect(run).toMatchObject({ outcome: 'failed', code: ACCOUNT_CONTROL, message: expect.stringContaining('modul Aset Tetap') });
      expect(await journalCount(tx, w)).toBe(0);
      const after = await tx.recurringTemplate.findUniqueOrThrow({ where: { id: template.id } });
      expect(after).toMatchObject({ lastError: expect.stringContaining('Akumulasi Penyusutan'), nextRunDate: utc(DAY) });
      expect(await tx.notification.count({
        where: { type: RECURRING_FAILED_NOTIFICATION, metadata: { path: ['templateId'], equals: template.id } },
      })).toBeGreaterThan(0);
    });
  });
});
