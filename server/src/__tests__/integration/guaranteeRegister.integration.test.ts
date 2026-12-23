/**
 * Integration test: the project guarantee register as of a date, the account that holds a guarantee's
 * balance after role moves, guarantees registered without a journal, and the register against the GL
 * (E8-R8, plan step 10 PR-10.J2; services/guarantees/).
 *
 * Fixture years 2462-2463 (unique to this file); the clock is moved into them, because a reclass is
 * dated today. Everything runs through the real routes in a rollback transaction, except the race case,
 * which commits its own account, year and mapping and takes them back. The rollback cases end with
 * assertReportsAgree and assertRegistersMatchGl on both year ends.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import projectGuaranteesRouter from '../../routes/projectGuarantees';
import systemAccountsRouter from '../../routes/systemAccounts';
import { checkProjectGuaranteesVsGl } from '../../routes/health/guaranteeChecks';
import {
  GUARANTEE_ACCOUNT_SHARED, GUARANTEE_BALANCE_UNAVAILABLE, GUARANTEE_NOT_BEFORE_CUTOVER, registerExistingGuaranteeInTx,
} from '../../services/guarantees/guaranteeOpening';
import { GUARANTEE_ACCOUNT_UNKNOWN } from '../../services/guarantees/guaranteeAsOf';
import { GUARANTEE_DATE_BEFORE_OPENING } from '../../services/guarantees/guaranteePosting';
import { findGuaranteeRegisterDiffs } from '../../services/guarantees/guaranteeRegisterCheck';
import { lockAccounts } from '../../services/coa/accountStructure';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { resolveCutoverDate } from '../../services/ledger/openingBalance';
import { postJournal } from '../../services/ledger/postJournal';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { systemAccounts } from '../../services/systemAccounts';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertReportsAgree, leaf, postReportJournal, setCutoverDay } from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, createRegisterWorld, depositGuarantee, mapRegisterRole, paidAdvance, registerDifferences,
  type RegisterSnapshot, type RegisterWorld,
} from '../helpers/registerFixture';

const MIGRATIONS = join(__dirname, '../../../prisma/migrations');
const MIGRATION = '20261204640000_project_guarantee_register';
const folderSql = readFileSync(join(MIGRATIONS, MIGRATION, 'migration.sql'), 'utf8');
const looseSql = readFileSync(join(MIGRATIONS, `${MIGRATION}_loose.sql`), 'utf8');

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y1 = 2462;
const Y2 = 2463;
const JT = 1_000_000;
const y1 = (md: string) => `${Y1}-${md}`;
const y2 = (md: string) => `${Y2}-${md}`;
const YEAR_ENDS = [y1('12-31'), y2('12-31')];

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

interface World extends RegisterWorld {
  nextYearId: string;
  canceller: { userId: string; role: string };
  /** Holds journal.control, which registerOnly asks for. */
  controller: { userId: string; role: string };
}

/** Only the Date clock moves. */
const clockAt = (day: string) => vi.setSystemTime(new Date(`${day}T10:00:00+07:00`));

async function inRollback(fn: (tx: Tx, w: World) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  clockAt(y1('01-05'));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const base = await createRegisterWorld(tx, Y1);
      const next = await createFiscalYear(tx, { year: Y2 });
      await setCutoverDay(tx, y1('01-01'));
      const w: World = {
        ...base, nextYearId: next.id,
        canceller: await createCapUser(tx, ['doc.cancel']), controller: await createCapUser(tx, ['journal.control']),
      };
      const before = new Map<string, RegisterSnapshot>();
      for (const day of YEAR_ENDS) before.set(day, await registerDifferences(tx, day, ['guarantees']));
      await fn(tx, w);
      for (const day of YEAR_ENDS) {
        await assertReportsAgree(tx, { day, fyStart: `${day.slice(0, 4)}-01-01` });
        await assertRegistersMatchGl(tx, day, { registers: ['guarantees'], before: before.get(day) });
      }
      throw new RollbackSentinel();
    }, { timeout: 240_000, maxWait: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    systemAccounts.invalidateCache();
  }
}

const guaranteeLeaf = async (tx: Tx, label: string) => (await leaf(tx, label, 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING')).id;

const settle = (w: World, id: string, date: string, returnAmount: number) =>
  callRoute(projectGuaranteesRouter, 'post', '/:id/settle', {
    userId: w.userId, params: { id }, body: { date, returnAmount, returnAccountId: w.accounts.cash.id },
  });

const cancelGuarantee = (w: World, id: string) =>
  callRoute(projectGuaranteesRouter, 'patch', '/:id/cancel', { ...w.canceller, params: { id }, body: { reason: 'Salah input' } });

/** POST /project-guarantees with registerOnly, as a holder of journal.control unless told otherwise. */
const registerOnly = (w: World, over: Record<string, unknown> = {}, actor = w.controller) =>
  callRoute(projectGuaranteesRouter, 'post', '/', {
    ...actor,
    body: {
      date: `${Y1 - 1}-06-15`, partyId: w.customer.id, guaranteeType: 'Pelaksanaan', projectName: 'IT-GR Jaminan lama',
      amount: 200 * JT, registerOnly: true, ...over,
    },
  });

/** Debit on the guarantee account against capital: what an opening balance, or a manual journal from before the account was closed to them, leaves. */
const fund = (tx: Tx, w: World, day: string, amount: number, accountId = w.registers.guarantee.id) =>
  postReportJournal(tx, w, { at: day, accountRule: DOCUMENT_RULE, lines: [{ accountId, debit: amount }, { accountId: w.accounts.capital.id, credit: amount }] });

async function remap(w: World, accountId: string, transferBalance = true) {
  const res = await callRoute(systemAccountsRouter, 'put', '/', {
    userId: w.userId, role: 'Admin',
    body: { mappings: [{ role: 'PROJECT_GUARANTEE', accountId }], ...(transferBalance ? { transferBalance, reason: 'Pindah akun jaminan' } : {}) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.transfers as unknown[];
}

const glOf = async (tx: Tx, accountId: string, asOf: string): Promise<number> =>
  Number((await accountBalancesAsOf(tx, asOf, { accountIds: [accountId] })).get(accountId)?.balance ?? 0);

/** What GET /summary?asOf= says each account holds, and the GL of the same accounts. */
async function registerAndGl(tx: Tx, asOf: string, accountIds: readonly string[]) {
  const res = await callRoute(projectGuaranteesRouter, 'get', '/summary', { query: { asOf, search: 'IT-' } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const held = new Map((res.body.accounts as Array<{ accountId: string; outstanding: number }>).map((a) => [a.accountId, a.outstanding]));
  const gl: number[] = [];
  for (const id of accountIds) gl.push(await glOf(tx, id, asOf));
  return { register: accountIds.map((id) => held.get(id) ?? 0), gl };
}
const both = (...amounts: number[]) => ({ register: amounts.map((a) => a * JT), gl: amounts.map((a) => a * JT) });

const diffsOn = async (tx: Tx, asOf: string, accountIds: readonly string[]) =>
  (await findGuaranteeRegisterDiffs(tx, { asOf })).filter((r) => accountIds.includes(r.accountId));

const creditOf = async (tx: Tx, settlementId: string) => {
  const s = await tx.projectGuaranteeSettlement.findUniqueOrThrow({ where: { id: settlementId } });
  const items = await tx.journalItem.findMany({ where: { journalEntryId: s.journalEntryId!, credit: { gt: 0 } } });
  return items.map((i) => i.accountId);
};

d('guarantee register as of a date (E8-R8)', () => {
  it('a November deposit returned in January is out on 31 December: register 50 jt = GL', async () => {
    await inRollback(async (tx, w) => {
      const account = w.registers.guarantee.id;
      clockAt(y2('01-20'));
      const { id } = await depositGuarantee(w, { day: y1('11-10'), amount: 50 * JT });
      const cancelled = (await depositGuarantee(w, { day: y1('11-11'), amount: 7 * JT })).id;
      expect((await cancelGuarantee(w, cancelled)).status).toBe(200);
      expect((await settle(w, id, y2('01-15'), 50 * JT)).status).toBe(201);
      expect((await tx.projectGuarantee.findUniqueOrThrow({ where: { id } })).guaranteeAccountId).toBe(account);

      expect(await registerAndGl(tx, y1('11-09'), [account])).toEqual(both(0));
      expect(await registerAndGl(tx, y1('12-31'), [account])).toEqual(both(50));
      expect(await registerAndGl(tx, y2('01-15'), [account])).toEqual(both(0));

      const list = async (query: Record<string, unknown>) => {
        const res = await callRoute(projectGuaranteesRouter, 'get', '/', { query: { partyId: w.customer.id, ...query } });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body;
      };
      const december = await list({ asOf: y1('12-31'), page: 1, status: 'Disetor' });
      expect(december).toMatchObject({ total: 1, asOf: y1('12-31') });
      expect(december.data[0]).toMatchObject({
        id, status: 'Selesai', statusAsOf: 'Disetor', outstanding: 50 * JT, totalReturned: 0, settlements: [],
        comparedToGl: true, guaranteeAccount: { id: account },
      });
      const january = await list({ asOf: y2('01-31') });
      expect(january.data).toHaveLength(1);
      expect(january.data[0]).toMatchObject({ statusAsOf: 'Selesai', outstanding: 0, totalReturned: 50 * JT });
      expect(january.data[0].settlements).toHaveLength(1);
      expect(january.summary).toMatchObject({ totalDeposited: 50 * JT, totalOutstanding: 0, activeCount: 0, settledCount: 1, cancelledCount: 0 });
      // Without asOf nothing changes: the stored status, the cancelled guarantee included.
      expect((await list({ page: 1 })).total).toBe(2);

      const bad = await callRoute(projectGuaranteesRouter, 'get', '/', { query: { asOf: '31-12-2462' } });
      expect(bad).toMatchObject({ status: 400, body: { error: 'Parameter asOf harus tanggal YYYY-MM-DD.' } });
    });
  }, 300_000);

  it('a journal posted to the guarantee account by hand shows as a difference in the health check', async () => {
    await inRollback(async (tx, w) => {
      clockAt(y1('03-02'));
      await depositGuarantee(w, { day: y1('03-01'), amount: 20 * JT });
      const mine = async () => {
        const check = await checkProjectGuaranteesVsGl();
        const account = await tx.account.findUniqueOrThrow({ where: { id: w.registers.guarantee.id } });
        return { check, row: check.details?.find((r) => (r as { account_number: string }).account_number === account.accountNumber) };
      };
      expect((await mine()).row).toBeUndefined();
      const { journal } = await fund(tx, w, y1('03-02'), 5 * JT);
      const found = await mine();
      expect(found.check).toMatchObject({ name: 'Project Guarantees vs GL', status: 'warning', fixable: false });
      expect(found.row).toMatchObject({ gl: 25 * JT, register: 20 * JT, difference: 5 * JT, note: null });
      // Dated after today: not today's balance.
      clockAt(y1('03-01'));
      expect((await mine()).row).toBeUndefined();
      await tx.accountingLedgerEntry.updateMany({ where: { referenceId: journal.id }, data: { isCancelled: true } });
      await tx.journalEntry.update({ where: { id: journal.id }, data: { status: 'Cancelled' } });
    });
  }, 300_000);
});

d('account holding the balance after a role move', () => {
  it('settles on the new account after a move with its balance; register = GL on both accounts throughout', async () => {
    await inRollback(async (tx, w) => {
      const a = w.registers.guarantee.id;
      const [b, c] = [await guaranteeLeaf(tx, 'JAMINAN-B'), await guaranteeLeaf(tx, 'JAMINAN-C')];
      clockAt(y1('02-10'));
      const { id } = await depositGuarantee(w, { day: y1('02-10'), amount: 50 * JT });
      const other = (await depositGuarantee(w, { day: y1('02-10'), amount: 30 * JT })).id;

      clockAt(y1('04-01'));
      expect(await remap(w, b)).toHaveLength(1);
      expect(await registerAndGl(tx, y1('03-31'), [a, b])).toEqual(both(80, 0));
      expect(await registerAndGl(tx, y1('04-01'), [a, b])).toEqual(both(0, 80));

      clockAt(y1('05-02'));
      const first = await settle(w, id, y1('05-02'), 50 * JT);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(await creditOf(tx, first.body.settlement.id)).toEqual([b]);
      expect(await registerAndGl(tx, y1('05-31'), [a, b])).toEqual(both(0, 30));

      // Written after the move, dated before it: the new account is credited, and the days between show it there.
      const early = await settle(w, other, y1('03-15'), 10 * JT);
      expect(await creditOf(tx, early.body.settlement.id)).toEqual([b]);
      expect(await registerAndGl(tx, y1('03-31'), [a, b])).toEqual(both(80, -10));
      expect(await registerAndGl(tx, y1('05-31'), [a, b])).toEqual(both(0, 20));

      clockAt(y1('07-01'));
      expect(await remap(w, c)).toHaveLength(1);
      clockAt(y1('08-01'));
      const last = await settle(w, other, y1('08-01'), 5 * JT);
      expect(await creditOf(tx, last.body.settlement.id)).toEqual([c]);
      expect(await registerAndGl(tx, y1('06-30'), [a, b, c])).toEqual(both(0, 20, 0));
      expect(await registerAndGl(tx, y1('12-31'), [a, b, c])).toEqual(both(0, 0, 15));
      const detail = await callRoute(projectGuaranteesRouter, 'get', '/:id', { params: { id: other } });
      expect(detail.body).toMatchObject({ guaranteeAccountId: a, guaranteeAccount: { id: c }, outstanding: 15 * JT });
    });
  }, 300_000);

  it('keeps crediting the old account when the role moved without the balance (shared account)', async () => {
    await inRollback(async (tx, w) => {
      const a = w.registers.guarantee.id;
      const b = await guaranteeLeaf(tx, 'JAMINAN-B');
      clockAt(y1('02-10'));
      const { id } = await depositGuarantee(w, { day: y1('02-10'), amount: 50 * JT });
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', a);
      expect(await remap(w, b, false)).toEqual([]);

      clockAt(y1('03-01'));
      expect(await registerAndGl(tx, y1('03-01'), [a, b])).toEqual(both(50, 0));
      const r = await settle(w, id, y1('03-01'), 20 * JT);
      expect(await creditOf(tx, r.body.settlement.id)).toEqual([a]);
      expect(await registerAndGl(tx, y1('03-31'), [a, b])).toEqual(both(30, 0));
      expect(await diffsOn(tx, y1('03-31'), [a, b])).toEqual([]);

      // The other role's own postings on the shared account show up, named as such.
      const advance = await paidAdvance(tx, w, { day: y1('03-05'), amount: 2 * JT });
      const [shared] = await diffsOn(tx, y1('03-31'), [a, b]);
      expect(shared).toMatchObject({ accountId: a, note: 'sharedAccount' });
      expect(shared.difference.toNumber()).toBe(2 * JT);
      await tx.accountingLedgerEntry.updateMany({ where: { referenceId: advance.journal.id }, data: { isCancelled: true } });
      await tx.journalEntry.update({ where: { id: advance.journal.id }, data: { status: 'Cancelled' } });
    });
  }, 300_000);

  it('names what a void leaves on the former account until the sweep, which clears it', async () => {
    await inRollback(async (tx, w) => {
      const a = w.registers.guarantee.id;
      const b = await guaranteeLeaf(tx, 'JAMINAN-B');
      clockAt(y1('02-10'));
      const kept = (await depositGuarantee(w, { day: y1('02-10'), amount: 50 * JT })).id;
      const voided = (await depositGuarantee(w, { day: y1('02-10'), amount: 3 * JT })).id;
      const part = await settle(w, kept, y1('02-11'), 10 * JT);
      clockAt(y1('04-01'));
      await remap(w, b);
      clockAt(y1('04-02'));
      expect((await cancelGuarantee(w, voided)).status).toBe(200);
      const undone = await callRoute(projectGuaranteesRouter, 'post', '/settlements/:id/cancel', { ...w.canceller, params: { id: part.body.settlement.id }, body: {} });
      expect(undone.status, JSON.stringify(undone.body)).toBe(200);

      // Left on A: -3 jt of the deposit, +10 jt of the settlement; B holds the opposite.
      const rows = await diffsOn(tx, y1('04-30'), [a, b]);
      expect(rows.map((r) => [r.accountId, r.difference.toNumber(), r.note]).sort((x, y) => Number(x[1]) - Number(y[1]))).toEqual([
        [b, -7 * JT, 'remapResidue'], [a, 7 * JT, 'remapResidue'],
      ]);
      expect(await diffsOn(tx, y1('03-31'), [a, b])).toEqual([]);
      // That excess is not an unregistered balance: nothing can be registered against it.
      expect(await registerOnly(w, { amount: 1 })).toMatchObject({ status: 400, body: { code: GUARANTEE_BALANCE_UNAVAILABLE } });

      clockAt(y1('05-01'));
      const swept = await callRoute(systemAccountsRouter, 'post', '/:role/sweep', {
        params: { role: 'PROJECT_GUARANTEE' }, body: { reason: 'Sisa batal jaminan' }, userId: w.userId, role: 'Admin',
      });
      expect(swept.status, JSON.stringify(swept.body)).toBe(200);
      expect(await registerAndGl(tx, y1('05-01'), [a, b])).toEqual(both(0, 50));
      expect(await diffsOn(tx, y1('05-01'), [a, b])).toEqual([]);
    });
  }, 300_000);
});

d('guarantees registered without a journal (registerOnly)', () => {
  it('names an amount already in the ledger: no journal, cash unchanged, settled normally', async () => {
    await inRollback(async (tx, w) => {
      const account = w.registers.guarantee.id;
      await fund(tx, w, y1('01-01'), 200 * JT);
      const journals = () => tx.journalEntry.count({ where: { fiscalYearId: { in: [w.fy.id, w.nextYearId] } } });
      const before = await journals();

      const noRight = await createCapUser(tx, ['doc.cancel'], { perms: { project_guarantee: 'edit' } });
      expect((await registerOnly(w, {}, noRight)).status).toBe(403);
      expect((await registerOnly(w, { accountId: w.accounts.cash.id })).status).toBe(400);
      expect(await registerOnly(w, { date: y1('01-01') })).toMatchObject({ status: 400, body: { code: GUARANTEE_NOT_BEFORE_CUTOVER } });

      const created = await registerOnly(w);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const { id } = created.body;
      const row = await tx.projectGuarantee.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({
        accountId: null, journalEntryId: null, guaranteeAccountId: account, isOpening: true, status: 'Disetor', fiscalYearId: w.fy.id,
        openingAsOf: new Date(y1('01-01')), date: new Date(`${Y1 - 1}-06-15`),
      });
      expect(await journals()).toBe(before);
      expect(await glOf(tx, w.accounts.cash.id, y1('12-31'))).toBe(0);
      expect(await registerAndGl(tx, y1('01-01'), [account])).toEqual(both(200));

      // Before the cut-over it is out, but the ledger does not carry it.
      const old = await callRoute(projectGuaranteesRouter, 'get', '/summary', { query: { asOf: `${Y1 - 1}-12-31`, partyId: w.customer.id } });
      expect(old.body).toMatchObject({ totalOutstanding: 200 * JT, accounts: [], notComparedCount: 1, notComparedOutstanding: 200 * JT });
      const rows = await callRoute(projectGuaranteesRouter, 'get', '/', { query: { asOf: `${Y1 - 1}-12-31`, partyId: w.customer.id } });
      expect(rows.body.data[0]).toMatchObject({ id, account: null, comparedToGl: false });
      expect(await diffsOn(tx, `${Y1 - 1}-12-31`, [account])).toEqual([]);

      expect(await settle(w, id, `${Y1 - 1}-12-31`, 1 * JT)).toMatchObject({ status: 400, body: { code: GUARANTEE_DATE_BEFORE_OPENING } });
      clockAt(y1('06-01'));
      expect((await settle(w, id, y1('06-01'), 150 * JT)).body).toMatchObject({ outstanding: 50 * JT, status: 'Disetor' });
      expect((await settle(w, id, y2('01-10'), 50 * JT)).body).toMatchObject({ outstanding: 0, status: 'Selesai' });
      expect(await registerAndGl(tx, y1('12-31'), [account])).toEqual(both(50));
      expect(await glOf(tx, w.accounts.cash.id, y2('01-31'))).toBe(200 * JT);
    });
  }, 300_000);

  it('takes at most the unregistered balance, on the opening day and now; its cancel only changes the status', async () => {
    await inRollback(async (tx, w) => {
      await fund(tx, w, y1('01-01'), 199 * JT);
      const refused = { status: 400, body: expect.objectContaining({ code: GUARANTEE_BALANCE_UNAVAILABLE }) };
      expect(await registerOnly(w)).toEqual(refused);
      // A deposit of its own does not free anything: it is registered.
      await depositGuarantee(w, { day: y1('01-05'), amount: 10 * JT });
      expect(await registerOnly(w)).toEqual(refused);
      // 1 jt that reached the account in March was not there at the cut-over.
      const { journal } = await fund(tx, w, y1('03-01'), 1 * JT);
      expect(await registerOnly(w)).toEqual(refused);

      const first = await registerOnly(w, { amount: 150 * JT });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(await registerOnly(w, { amount: 50 * JT })).toEqual(refused);
      const second = await registerOnly(w, { amount: 49 * JT });
      expect(second.status).toBe(201);

      const journals = await tx.journalEntry.count({ where: { fiscalYearId: w.fy.id } });
      expect((await cancelGuarantee(w, second.body.id)).status).toBe(200);
      expect(await tx.journalEntry.count({ where: { fiscalYearId: w.fy.id } })).toBe(journals);
      expect(await tx.projectGuarantee.findUniqueOrThrow({ where: { id: second.body.id } })).toMatchObject({
        status: 'Dibatalkan', cancelledById: w.canceller.userId, cancelReason: 'Salah input',
      });
      expect((await registerOnly(w, { amount: 49 * JT })).status).toBe(201);
      await tx.accountingLedgerEntry.updateMany({ where: { referenceId: journal.id }, data: { isCancelled: true } });
      await tx.journalEntry.update({ where: { id: journal.id }, data: { status: 'Cancelled' } });
    });
  }, 300_000);

  it('registered after the role moved, it stands on the old account before the move', async () => {
    await inRollback(async (tx, w) => {
      const a = w.registers.guarantee.id;
      const b = await guaranteeLeaf(tx, 'JAMINAN-B');
      await fund(tx, w, y1('01-01'), 200 * JT);
      clockAt(y1('04-01'));
      await remap(w, b);
      clockAt(y1('09-01'));
      // Another role on the account the balance moved to: that account is the one named.
      const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: b } });
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', b);
      expect(await registerOnly(w)).toMatchObject({
        status: 400, body: { code: GUARANTEE_ACCOUNT_SHARED, error: expect.stringContaining(`Akun ${accountNumber} `) },
      });
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', w.registers.employeeAdvance.id);
      const created = await registerOnly(w);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(await registerAndGl(tx, y1('03-31'), [a, b])).toEqual(both(200, 0));
      expect(await registerAndGl(tx, y1('04-01'), [a, b])).toEqual(both(0, 200));
      const r = await settle(w, created.body.id, y1('09-02'), 200 * JT);
      expect(await creditOf(tx, r.body.settlement.id)).toEqual([b]);
      expect(await registerAndGl(tx, y1('09-30'), [a, b])).toEqual(both(0, 0));
    });
  }, 300_000);

  it('stands on the account that held the opening balance, also when the role moved there later', async () => {
    await inRollback(async (tx, w) => {
      const a = w.registers.guarantee.id;
      const [b, c] = [await guaranteeLeaf(tx, 'JAMINAN-B'), await guaranteeLeaf(tx, 'JAMINAN-C')];
      await fund(tx, w, y1('01-01'), 200 * JT, b);
      clockAt(y1('11-10'));
      await depositGuarantee(w, { day: y1('11-10'), amount: 50 * JT });
      clockAt(y2('01-10'));
      expect(await remap(w, b)).toHaveLength(1);
      // Nobody registered the 200 jt yet: the check names B, not A.
      const open = await diffsOn(tx, y1('12-31'), [a, b]);
      expect(open.map((r) => [r.accountId, r.difference.toNumber()])).toEqual([[b, 200 * JT]]);

      clockAt(y2('01-15'));
      const created = await registerOnly(w);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body.guaranteeAccountId).toBe(b);
      expect(await registerAndGl(tx, y1('12-31'), [a, b])).toEqual(both(50, 200));
      expect(await registerAndGl(tx, y2('01-15'), [a, b])).toEqual(both(0, 250));
      expect(await diffsOn(tx, y1('12-31'), [a, b])).toEqual([]);

      clockAt(y2('02-01'));
      await remap(w, c);
      const r = await settle(w, created.body.id, y2('02-01'), 200 * JT);
      expect(await creditOf(tx, r.body.settlement.id)).toEqual([c]);
      expect(await registerAndGl(tx, y2('01-31'), [a, b, c])).toEqual(both(0, 250, 0));
      expect(await registerAndGl(tx, y2('02-01'), [a, b, c])).toEqual(both(0, 0, 50));
    });
  }, 300_000);

  it('does not add up two accounts; each part is registered on its own account', async () => {
    await inRollback(async (tx, w) => {
      const a = w.registers.guarantee.id;
      const b = await guaranteeLeaf(tx, 'JAMINAN-B');
      await fund(tx, w, y1('01-01'), 100 * JT);
      clockAt(y1('04-01'));
      await remap(w, b);
      // Written after the move, dated the cut-over day.
      await fund(tx, w, y1('01-01'), 100 * JT, b);
      expect(await registerOnly(w)).toMatchObject({ status: 400, body: { code: GUARANTEE_BALANCE_UNAVAILABLE } });
      const parts = [await registerOnly(w, { amount: 100 * JT }), await registerOnly(w, { amount: 100 * JT })];
      expect(parts.map((r) => r.body.guaranteeAccountId)).toEqual([b, a]);
      expect(await registerOnly(w, { amount: 1 })).toMatchObject({ status: 400, body: { code: GUARANTEE_BALANCE_UNAVAILABLE } });
      expect(await registerAndGl(tx, y1('03-31'), [a, b])).toEqual(both(100, 100));
      expect(await registerAndGl(tx, y1('04-01'), [a, b])).toEqual(both(0, 200));
    });
  }, 300_000);

  it('refuses the balance of an account another role uses', async () => {
    await inRollback(async (tx, w) => {
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', w.registers.guarantee.id);
      const advance = await paidAdvance(tx, w, { day: y1('01-01'), amount: 30 * JT });
      expect(await registerOnly(w, { amount: 30 * JT })).toMatchObject({ status: 400, body: { code: GUARANTEE_ACCOUNT_SHARED } });
      expect(await tx.projectGuarantee.count({ where: { partyId: w.customer.id } })).toBe(0);
      await tx.accountingLedgerEntry.updateMany({ where: { referenceId: advance.journal.id }, data: { isCancelled: true } });
      await tx.journalEntry.update({ where: { id: advance.journal.id }, data: { status: 'Cancelled' } });
    });
  }, 300_000);

  it('finds the balance on the former account when the role moved without it', async () => {
    await inRollback(async (tx, w) => {
      const a = w.registers.guarantee.id;
      const b = await guaranteeLeaf(tx, 'JAMINAN-B');
      await fund(tx, w, y1('01-01'), 200 * JT);
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', a);
      clockAt(y1('04-01'));
      expect(await remap(w, b, false)).toEqual([]);

      // While the other role is there the money is shown on A, but cannot be claimed.
      const [left] = await diffsOn(tx, y1('04-30'), [a, b]);
      expect(left).toMatchObject({ accountId: a, note: 'sharedAccount' });
      expect(left.difference.toNumber()).toBe(200 * JT);
      expect(await registerOnly(w)).toMatchObject({ status: 400, body: { code: GUARANTEE_ACCOUNT_SHARED } });

      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', w.registers.employeeAdvance.id);
      const created = await registerOnly(w);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body.guaranteeAccountId).toBe(a);
      expect(await registerAndGl(tx, y1('12-31'), [a, b])).toEqual(both(200, 0));
      const r = await settle(w, created.body.id, y1('05-01'), 50 * JT);
      expect(await creditOf(tx, r.body.settlement.id)).toEqual([a]);
    });
  }, 300_000);

  it('refuses what a person wrote on the former account after the role left it: a sweep would leave it there', async () => {
    await inRollback(async (tx, w) => {
      const a = w.registers.guarantee.id;
      const b = await guaranteeLeaf(tx, 'JAMINAN-B');
      const [accA, accB] = [await tx.account.findUniqueOrThrow({ where: { id: a } }), await tx.account.findUniqueOrThrow({ where: { id: b } })];
      expect(await remap(w, b)).toEqual([]);
      clockAt(y1('01-10'));
      await fund(tx, w, y1('01-01'), 200 * JT);

      const refused = await registerOnly(w);
      expect(refused).toMatchObject({ status: 400, body: { code: GUARANTEE_BALANCE_UNAVAILABLE } });
      expect(refused.body.error).toContain(`Rp 200000000.00 di akun ${accA.accountNumber} `);
      expect(refused.body.error).toContain(`Petakan Uang Jaminan Proyek kembali ke ${accA.accountNumber} ${accA.name}`);
      expect(refused.body.error).toContain(`dipindah lagi ke ${accB.accountNumber} ${accB.name}`);
      expect(await registerOnly(w, { amount: 1 })).toMatchObject({ status: 400, body: { code: GUARANTEE_BALANCE_UNAVAILABLE } });
      expect(await tx.projectGuarantee.count({ where: { partyId: w.customer.id } })).toBe(0);
      // Unregistered money of B does not cover it either: A's balance never moved to B.
      const { journal } = await fund(tx, w, y1('01-05'), 200 * JT, b);
      expect((await registerOnly(w)).status).toBe(400);
      await tx.accountingLedgerEntry.updateMany({ where: { referenceId: journal.id }, data: { isCancelled: true } });
      await tx.journalEntry.update({ where: { id: journal.id }, data: { status: 'Cancelled' } });

      // The way the message gives: the role goes back, the guarantee is registered, the role moves on with the balance.
      expect(await remap(w, a)).toEqual([]);
      const created = await registerOnly(w);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body.guaranteeAccountId).toBe(a);
      expect(await registerOnly(w, { amount: 1 })).toMatchObject({ status: 400, body: { code: GUARANTEE_BALANCE_UNAVAILABLE } });
      clockAt(y1('02-01'));
      expect(await remap(w, b)).toHaveLength(1);
      clockAt(y1('03-01'));
      expect(await creditOf(tx, (await settle(w, created.body.id, y1('03-01'), 50 * JT)).body.settlement.id)).toEqual([b]);
      const swept = await callRoute(systemAccountsRouter, 'post', '/:role/sweep', {
        params: { role: 'PROJECT_GUARANTEE' }, body: { reason: 'Sisa akun bekas peran' }, userId: w.userId, role: 'Admin',
      });
      expect(swept.status, JSON.stringify(swept.body)).toBe(200);
      expect(await registerAndGl(tx, y1('03-01'), [a, b])).toEqual(both(0, 150));
      expect(await diffsOn(tx, y1('03-01'), [a, b])).toEqual([]);
    });
  }, 300_000);

  it('counts from the start of the next open year when the cut-over year is closed', async () => {
    await inRollback(async (tx, w) => {
      await fund(tx, w, y1('01-01'), 200 * JT);
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      const created = await registerOnly(w);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(await tx.projectGuarantee.findUniqueOrThrow({ where: { id: created.body.id } })).toMatchObject({
        openingAsOf: new Date(y2('01-01')), fiscalYearId: w.nextYearId,
      });
      expect(await registerAndGl(tx, y2('01-01'), [w.registers.guarantee.id])).toEqual(both(200));
      // The closed year keeps the unregistered 200 jt it was closed with.
      const [closed] = await diffsOn(tx, y1('12-31'), [w.registers.guarantee.id]);
      expect([closed.gl.toNumber(), closed.register.toNumber()]).toEqual([200 * JT, 0]);
      expect(await settle(w, created.body.id, y1('12-31'), 1 * JT)).toMatchObject({ status: 400, body: { code: GUARANTEE_DATE_BEFORE_OPENING } });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false } });
      await tx.projectGuarantee.update({ where: { id: created.body.id }, data: { openingAsOf: new Date(y1('01-01')) } });
    });
  }, 300_000);

  /** Committed: a guarantee account with an opening balance of 200 jt in year 2462, mapped for the test; `cleanup` takes all of it back. */
  async function committedOpening() {
    const tag = randomUUID().slice(0, 8);
    const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
    const oldMappings = await prisma.systemAccountMapping.findMany({ where: { role: 'PROJECT_GUARANTEE' } });
    const [settings] = await prisma.$queryRaw<{ cutover: string | null }[]>`SELECT cutover_date::text AS cutover FROM company_settings WHERE slug = 'default'`;
    const db = prisma as unknown as Tx;
    const account = await leaf(db, `BALAPAN-${tag}`, 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
    const capital = await leaf(db, `MODAL-${tag}`, 'EQUITY', 'EQUITY', 'FINANCING');
    const party = await prisma.party.create({ data: { name: `IT-GR Customer ${tag}`, partyType: 'Customer', isActive: true } });
    const fy = await createFiscalYear(db, { year: Y1 });
    const cleanup = async () => {
      await prisma.projectGuarantee.deleteMany({ where: { partyId: party.id } });
      await prisma.$transaction([
        prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } }),
        prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: fy.id } } }),
        prisma.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } }),
        prisma.systemAccountMapping.deleteMany({ where: { role: 'PROJECT_GUARANTEE' } }),
        prisma.systemAccountMapping.createMany({ data: oldMappings }),
        settings
          ? prisma.$executeRaw`UPDATE company_settings SET cutover_date = ${settings.cutover}::date WHERE slug = 'default'`
          : prisma.companySettings.deleteMany({ where: { slug: 'default' } }),
        prisma.account.deleteMany({ where: { id: { in: [account.id, capital.id] } } }),
        prisma.party.delete({ where: { id: party.id } }),
        prisma.fiscalYear.delete({ where: { id: fy.id } }),
      ]);
      systemAccounts.invalidateCache();
    };
    try {
      await prisma.$transaction(async (tx) => {
        await mapRegisterRole(tx, 'PROJECT_GUARANTEE', account.id);
        await setCutoverDay(tx, y1('01-01'));
        await postJournal(tx, {
          date: new Date(y1('01-01')), narration: 'IT-GR saldo awal',
          lines: [{ accountId: account.id, debit: '200000000.00' }, { accountId: capital.id, credit: '200000000.00' }],
          sourceType: 'MANUAL', createdBy: user.id, accountRule: DOCUMENT_RULE, partyRule: 'off',
        });
      });
    } catch (e) {
      await cleanup();
      throw e;
    }
    const register = () => prisma.$transaction((tx) => registerExistingGuaranteeInTx(tx, {
      date: `${Y1 - 1}-06-15`, partyId: party.id, guaranteeType: 'Pelaksanaan', projectName: `IT-GR Balapan ${tag}`, amount: 200 * JT,
    }, user.id), { timeout: 30_000, maxWait: 20_000 });
    return { user, account, party, register, cleanup };
  }

  it('two parallel registrations over the same balance: one passes (committed)', async () => {
    const f = await committedOpening();
    try {
      const results = await Promise.allSettled([f.register(), f.register()]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: GUARANTEE_BALANCE_UNAVAILABLE } });
      expect(await prisma.projectGuarantee.count({ where: { partyId: f.party.id } })).toBe(1);
    } finally {
      await f.cleanup();
    }
  }, 120_000);

  it('a registration during a change of the opening balance waits for it, no 40P01 (committed)', async () => {
    const f = await committedOpening();
    try {
      let registering!: Promise<unknown>;
      // The lock order of setOpeningBalanceInTx: the accounts, then the cut-over date.
      const opening = prisma.$transaction(async (tx) => {
        await lockAccounts(tx, [f.account.id]);
        registering = f.register().then((g) => g.status, (e: unknown) => e);
        await new Promise((r) => setTimeout(r, 600));
        return resolveCutoverDate(tx, f.user.id);
      }, { timeout: 30_000 }).catch((e: unknown) => e);
      expect(await opening).toBe(y1('01-01'));
      expect(await registering).toBe('Disetor');
    } finally {
      await f.cleanup();
    }
  }, 120_000);
});

d('project_guarantee_register migration', () => {
  it('fills the guarantee account from the deposit journal, also after a role move, and keeps its rules', async () => {
    const block = (sql: string) => sql.slice(sql.indexOf('DO $project_guarantee_register$'));
    expect(block(looseSql)).toBe(block(folderSql));
    await inRollback(async (tx, w) => {
      const a = w.registers.guarantee.id;
      clockAt(y1('02-10'));
      const { id } = await depositGuarantee(w, { day: y1('02-10'), amount: 50 * JT });
      const voided = (await depositGuarantee(w, { day: y1('02-10'), amount: 3 * JT })).id;
      expect((await cancelGuarantee(w, voided)).status).toBe(200);
      clockAt(y1('04-01'));
      await remap(w, await guaranteeLeaf(tx, 'JAMINAN-B'));
      await tx.projectGuarantee.updateMany({ where: { id: { in: [id, voided] } }, data: { guaranteeAccountId: null } });

      // Without the account the balance cannot be located: the settlement is refused, the check says why.
      expect(await settle(w, id, y1('04-02'), 1 * JT)).toMatchObject({ status: 400, body: { code: GUARANTEE_ACCOUNT_UNKNOWN } });
      expect((await findGuaranteeRegisterDiffs(tx, { asOf: y1('12-31') })).find((r) => r.note === 'accountUnknown')?.register.toNumber())
        .toBeGreaterThanOrEqual(50 * JT);

      await tx.$executeRawUnsafe(folderSql);
      await tx.$executeRawUnsafe(looseSql);
      const rows = await tx.projectGuarantee.findMany({ where: { id: { in: [id, voided] } } });
      expect(rows.map((r) => [r.guaranteeAccountId, r.isOpening, r.openingAsOf])).toEqual([[a, false, null], [a, false, null]]);

      for (const column of ['account_id = NULL', 'is_opening = true, account_id = NULL']) {
        await tx.$executeRawUnsafe('SAVEPOINT rule');
        await expect(tx.$executeRawUnsafe(`UPDATE project_guarantees SET ${column} WHERE id = '${id}'`)).rejects.toThrow(/_check/);
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT rule');
      }
    });
  }, 300_000);
});
