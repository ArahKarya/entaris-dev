/**
 * Integration test: project guarantee deposit and settlement with an exact date and amount, through
 * postJournal (E8-R7, plan step 10 PR-10.J1; services/guarantees/guaranteePosting.ts).
 *
 * Fixture year 2461 (unique to this file). The routes run in a rollback transaction on fixture
 * accounts mapped to CASH / PROJECT_GUARANTEE / OTHER_EXPENSE / ROUNDING_ACCOUNT, and every case ends
 * with assertReportsAgree.
 * - Dates: a settlement before the deposit or before the last active settlement is 400.
 * - Amounts: one cent over the remainder is 400; 99,999,999.99 of 100 jt leaves 0.01 and Disetor; with
 *   roundRemainder that cent goes to ROUNDING_ACCOUNT in the same journal, Selesai, 1.8 = 0.
 * - Cancelling a settlement reopens the guarantee; a closed year refuses deposit and settlement.
 * - Committed race: two parallel settlements never take more than the guarantee.
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertReportsAgree, createReportWorld, leaf, mapWorldCash, type ReportWorld } from '../helpers/reportFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { mappedCashAccountId } from '../helpers/systemAccountNumbers';

const state = vi.hoisted(() => ({ tx: null as Tx | null, client: null as PrismaClient | null }));
vi.mock('../../lib/prisma', () => {
  const inTx = txPrismaProxy(state);
  // Without a rollback transaction (the race case) the routes use the real client and commit.
  return {
    prisma: new Proxy({} as PrismaClient, {
      get: (_t, key: string) => (state.tx ? inTx : (state.client as PrismaClient))[key as keyof PrismaClient],
    }),
  };
});

import projectGuaranteesRouter from '../../routes/projectGuarantees';
import { AR_ADJUSTMENT_ROUNDING_SHARED } from '../../services/arAdjustment';
import {
  GUARANTEE_DATE_BEFORE_DEPOSIT, GUARANTEE_DATE_BEFORE_LAST, GUARANTEE_OVER_SETTLED, GUARANTEE_ROUNDING_TOO_LARGE,
} from '../../services/guarantees/guaranteePosting';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { sourceKeys } from '../../services/ledger/journalSource';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2461;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
  state.client = prisma;
});

afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

interface World extends ReportWorld {
  guaranteeId: string;
  roundingId: string;
  forfeitId: string;
}

async function mapRole(tx: Tx, role: string, accountId: string): Promise<void> {
  await tx.systemAccountMapping.deleteMany({ where: { role } });
  await tx.systemAccountMapping.create({ data: { role, accountId } });
}

async function inRollback(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const base = await createReportWorld(tx, Y);
      await mapWorldCash(tx, base);
      const guarantee = await leaf(tx, 'JAMINAN', 'ASSET', 'NON_CURRENT_ASSET', 'OPERATING');
      const rounding = await leaf(tx, 'BULAT', 'EXPENSE', 'OTHER_EXPENSE', 'OPERATING');
      const forfeit = await leaf(tx, 'HANGUS', 'EXPENSE', 'OTHER_EXPENSE', 'OPERATING');
      await mapRole(tx, 'PROJECT_GUARANTEE', guarantee.id);
      await mapRole(tx, 'ROUNDING_ACCOUNT', rounding.id);
      await mapRole(tx, 'OTHER_EXPENSE', forfeit.id);
      systemAccounts.invalidateCache();
      await fn(tx, { ...base, guaranteeId: guarantee.id, roundingId: rounding.id, forfeitId: forfeit.id });
      if (!(await tx.fiscalYear.findUniqueOrThrow({ where: { id: base.fy.id } })).isClosed) {
        await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
      }
      throw new RollbackSentinel();
    }, { timeout: 240_000, maxWait: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

const deposit = (w: World, date: string, amount: number) =>
  callRoute(projectGuaranteesRouter, 'post', '/', {
    userId: w.userId,
    body: { date, partyId: w.customer.id, guaranteeType: 'Pelaksanaan', projectName: `IT-UJ Proyek ${Y}`, amount, accountId: w.accounts.cash.id },
  });

async function deposited(w: World, date: string, amount: number): Promise<string> {
  const r = await deposit(w, date, amount);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
}

/** POST /:id/settle; money returned goes to the world's cash account. */
const settle = (w: World, id: string, body: { date: string; returnAmount?: number; forfeitAmount?: number; roundRemainder?: boolean }) =>
  callRoute(projectGuaranteesRouter, 'post', '/:id/settle', {
    userId: w.userId, params: { id }, body: { ...body, returnAccountId: body.returnAmount ? w.accounts.cash.id : null },
  });

const refused = (code: string) => ({ status: 400, body: expect.objectContaining({ code }) });

/** Debit - credit of the accounts at the end of the fixture year, as fixed-2 strings. */
async function gl(tx: Tx, ids: string[]): Promise<string[]> {
  const balances = await accountBalancesAsOf(tx, day('12-31'), { accountIds: ids });
  return ids.map((id) => balances.get(id)?.balance.toFixed(2) ?? '0.00');
}

async function journalOf(tx: Tx, id: string) {
  const je = await tx.journalEntry.findUniqueOrThrow({ where: { id }, include: { items: true } });
  return {
    ...je,
    lines: je.items.map((i) => [i.accountId, i.debit.toFixed(2), i.credit.toFixed(2), i.partyId]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  };
}
const byAccount = (rows: Array<[string, string, string]>) =>
  rows.map((r) => [...r, null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));

const statusOf = async (tx: Tx, id: string) => (await tx.projectGuarantee.findUniqueOrThrow({ where: { id } })).status;

d('project guarantee settlement (E8-R7)', () => {
  it('refuses a settlement dated before the deposit or before the last active settlement', async () => {
    await inRollback(async (tx, w) => {
      const id = await deposited(w, day('02-20'), 50 * JT);

      expect(await settle(w, id, { date: day('01-31'), returnAmount: 50 * JT })).toEqual(refused(GUARANTEE_DATE_BEFORE_DEPOSIT));
      expect(await settle(w, id, { date: day('02-19'), returnAmount: 1 * JT })).toEqual(refused(GUARANTEE_DATE_BEFORE_DEPOSIT));
      expect(await tx.projectGuaranteeSettlement.count({ where: { guaranteeId: id } })).toBe(0);
      expect(await gl(tx, [w.guaranteeId, w.accounts.cash.id])).toEqual(['50000000.00', '-50000000.00']);

      expect((await settle(w, id, { date: day('02-20'), returnAmount: 10 * JT })).status).toBe(201);
      const last = await settle(w, id, { date: day('05-10'), returnAmount: 10 * JT });
      expect(last.status).toBe(201);
      expect(await settle(w, id, { date: day('05-09'), returnAmount: 10 * JT })).toEqual(refused(GUARANTEE_DATE_BEFORE_LAST));
      expect((await settle(w, id, { date: day('05-10'), returnAmount: 5 * JT })).body.outstanding).toBe(25 * JT);

      // A cancelled settlement no longer counts as the last one.
      const canceller = await createCapUser(tx, ['doc.cancel']);
      const active = await tx.projectGuaranteeSettlement.findMany({ where: { guaranteeId: id, date: new Date(day('05-10')) } });
      expect(active).toHaveLength(2);
      for (const s of active) {
        expect((await callRoute(projectGuaranteesRouter, 'post', '/settlements/:id/cancel', { ...canceller, params: { id: s.id } })).status).toBe(200);
      }
      expect((await settle(w, id, { date: day('03-01'), returnAmount: 40 * JT })).body).toMatchObject({ outstanding: 0, status: 'Selesai' });
      expect(await gl(tx, [w.guaranteeId, w.accounts.cash.id])).toEqual(['0.00', '0.00']);
    });
  }, 300_000);

  it('takes exactly the remainder: one cent over is refused, one cent left keeps it Disetor', async () => {
    await inRollback(async (tx, w) => {
      const id = await deposited(w, day('03-01'), 100 * JT);
      const guarantee = await tx.projectGuarantee.findUniqueOrThrow({ where: { id } });
      const depositJournal = await journalOf(tx, guarantee.journalEntryId!);
      expect(depositJournal).toMatchObject({
        entryNumber: `JV-${guarantee.guaranteeNumber}`, sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.guarantee(id), fiscalYearId: w.fy.id,
      });
      expect(depositJournal.lines).toEqual(byAccount([[w.guaranteeId, '100000000.00', '0.00'], [w.accounts.cash.id, '0.00', '100000000.00']]));

      expect(await settle(w, id, { date: day('04-01'), returnAmount: 100_000_000.01 })).toEqual(refused(GUARANTEE_OVER_SETTLED));
      expect(await settle(w, id, { date: day('04-01'), returnAmount: 100 * JT, forfeitAmount: 0.01 })).toEqual(refused(GUARANTEE_OVER_SETTLED));
      const threeDecimals = { status: 400, body: { error: 'Jumlah uang jaminan paling banyak 2 angka desimal.' } };
      expect(await settle(w, id, { date: day('04-01'), returnAmount: 1000.005 })).toEqual(threeDecimals);
      expect(await deposit(w, day('04-01'), 1000.005)).toEqual(threeDecimals);
      expect(await tx.projectGuaranteeSettlement.count({ where: { guaranteeId: id } })).toBe(0);

      const r = await settle(w, id, { date: day('04-01'), returnAmount: 99_999_999.99 });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body).toMatchObject({ outstanding: 0.01, roundedAmount: 0, status: 'Disetor' });
      expect(await statusOf(tx, id)).toBe('Disetor');
      expect(await gl(tx, [w.guaranteeId, w.roundingId])).toEqual(['0.01', '0.00']);

      // The cent left over can still be rounded off on its own.
      const rest = await settle(w, id, { date: day('04-02'), roundRemainder: true });
      expect(rest.body).toMatchObject({ outstanding: 0, roundedAmount: 0.01, status: 'Selesai' });
      expect(await gl(tx, [w.guaranteeId, w.roundingId])).toEqual(['0.00', '0.01']);
    });
  }, 300_000);

  it('roundRemainder posts the cent to ROUNDING_ACCOUNT in the same journal and closes the guarantee; its cancel reopens it', async () => {
    await inRollback(async (tx, w) => {
      const id = await deposited(w, day('03-01'), 100 * JT);
      const r = await settle(w, id, { date: day('04-01'), returnAmount: 99_999_999.99, roundRemainder: true });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body).toMatchObject({ outstanding: 0, roundedAmount: 0.01, status: 'Selesai' });
      expect(await statusOf(tx, id)).toBe('Selesai');

      const settlement = await tx.projectGuaranteeSettlement.findUniqueOrThrow({ where: { id: r.body.settlement.id } });
      expect([settlement.returnAmount.toFixed(2), settlement.forfeitAmount.toFixed(2), settlement.forfeitAccountId]).toEqual(['99999999.99', '0.01', w.roundingId]);
      const journal = await journalOf(tx, settlement.journalEntryId!);
      expect(journal).toMatchObject({ sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.guaranteeSettlement(settlement.id) });
      expect(journal.lines).toEqual(byAccount([
        [w.accounts.cash.id, '99999999.99', '0.00'], [w.roundingId, '0.01', '0.00'], [w.guaranteeId, '0.00', '100000000.00'],
      ]));
      expect(await gl(tx, [w.guaranteeId, w.roundingId, w.accounts.cash.id])).toEqual(['0.00', '0.01', '-0.01']);

      const canceller = await createCapUser(tx, ['doc.cancel']);
      const cancelled = await callRoute(projectGuaranteesRouter, 'post', '/settlements/:id/cancel', { ...canceller, params: { id: settlement.id }, body: { reason: 'salah nominal' } });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(await statusOf(tx, id)).toBe('Disetor');
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: journal.id } })).toMatchObject({
        status: 'Cancelled', cancelledById: canceller.userId, cancelReason: 'salah nominal',
      });
      expect(await gl(tx, [w.guaranteeId, w.roundingId, w.accounts.cash.id])).toEqual(['100000000.00', '0.00', '-100000000.00']);
      const detail = await callRoute(projectGuaranteesRouter, 'get', '/:id', { params: { id } });
      expect(detail.body.outstanding).toBe(100 * JT);
    });
  }, 300_000);

  it('rounds at most Rp 1, beside a forfeited part, and never into the Inventory Variance account', async () => {
    await inRollback(async (tx, w) => {
      const id = await deposited(w, day('03-01'), 10 * JT);
      expect(await settle(w, id, { date: day('04-01'), returnAmount: 9_999_998.99, roundRemainder: true })).toEqual(refused(GUARANTEE_ROUNDING_TOO_LARGE));

      await mapRole(tx, 'INVENTORY_VARIANCE', w.roundingId);
      const full = { date: day('04-01'), returnAmount: 7_999_999, forfeitAmount: 2 * JT, roundRemainder: true };
      expect(await settle(w, id, full)).toEqual(refused(AR_ADJUSTMENT_ROUNDING_SHARED));
      expect(await statusOf(tx, id)).toBe('Disetor');
      await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY_VARIANCE' } });

      const r = await settle(w, id, full);
      expect(r.body).toMatchObject({ outstanding: 0, roundedAmount: 1, status: 'Selesai', settlement: { forfeitAccountId: w.forfeitId } });
      expect(await gl(tx, [w.guaranteeId, w.forfeitId, w.roundingId, w.accounts.cash.id])).toEqual(['0.00', '2000000.00', '1.00', '-2000001.00']);

      // Nothing left to round: no rounding line.
      const exact = await deposited(w, day('05-01'), 5 * JT);
      expect((await settle(w, exact, { date: day('05-02'), returnAmount: 5 * JT, roundRemainder: true })).body).toMatchObject({ roundedAmount: 0, status: 'Selesai' });
      expect(await gl(tx, [w.roundingId])).toEqual(['1.00']);
    });
  }, 300_000);

  it('refuses a deposit and a settlement in a closed fiscal year', async () => {
    await inRollback(async (tx, w) => {
      const id = await deposited(w, day('03-01'), 10 * JT);
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });

      expect(await settle(w, id, { date: day('04-01'), returnAmount: 10 * JT })).toEqual(refused('PERIOD_CLOSED'));
      expect(await deposit(w, day('04-01'), 1 * JT)).toEqual(refused('PERIOD_CLOSED'));
      expect(await statusOf(tx, id)).toBe('Disetor');
      expect(await tx.projectGuaranteeSettlement.count({ where: { guaranteeId: id } })).toBe(0);
    });
  }, 300_000);

  it('two parallel settlements never take more than the guarantee (committed)', async () => {
    systemAccounts.invalidateCache();
    const db = prisma as unknown as Tx;
    const cashId = await mappedCashAccountId(db);
    const guaranteeAccount = await mappedAccount(db, 'PROJECT_GUARANTEE');
    const accounts = await prisma.account.findMany({ where: { id: { in: [cashId, guaranteeAccount.id] } }, select: { id: true, balance: true } });
    const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
    const fy = await createFiscalYear(db, { year: Y });
    const party = await prisma.party.create({ data: { name: `IT-UJ Customer ${randomUUID().slice(0, 8)}`, partyType: 'Customer', isActive: true } });
    try {
      const created = await callRoute(projectGuaranteesRouter, 'post', '/', {
        userId: user.id,
        body: { date: day('02-01'), partyId: party.id, guaranteeType: 'Penawaran', projectName: `IT-UJ Balapan ${Y}`, amount: 100 * JT, accountId: cashId },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const run = () => callRoute(projectGuaranteesRouter, 'post', '/:id/settle', {
        userId: user.id, params: { id: created.body.id }, body: { date: day('03-01'), returnAmount: 60 * JT, returnAccountId: cashId },
      });
      const results = await Promise.all([run(), run()]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
      expect(results.find((r) => r.status === 400)?.body.code).toBe(GUARANTEE_OVER_SETTLED);

      const settlements = await prisma.projectGuaranteeSettlement.findMany({ where: { guaranteeId: created.body.id } });
      expect(settlements.map((s) => s.returnAmount.toFixed(2))).toEqual(['60000000.00']);
      expect(await statusOf(db, created.body.id)).toBe('Disetor');
      const ledger = await prisma.accountingLedgerEntry.aggregate({
        where: { fiscalYearId: fy.id, accountId: guaranteeAccount.id, isCancelled: false }, _sum: { debit: true, credit: true },
      });
      expect(ledger._sum.debit!.minus(ledger._sum.credit!).toFixed(2)).toBe('40000000.00');
    } finally {
      await prisma.projectGuaranteeSettlement.deleteMany({ where: { guarantee: { partyId: party.id } } });
      await prisma.projectGuarantee.deleteMany({ where: { partyId: party.id } });
      // One transaction: the ledger balance triggers check the journal as a whole at commit.
      await prisma.$transaction([
        prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } }),
        prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: fy.id } } }),
        prisma.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } }),
        ...accounts.map((a) => prisma.account.update({ where: { id: a.id }, data: { balance: a.balance } })),
      ]);
      await prisma.party.delete({ where: { id: party.id } });
      await prisma.fiscalYear.delete({ where: { id: fy.id } });
    }
  }, 120_000);
});
