/**
 * Integration test: the depreciation of an asset that was forgotten, entered in last year after it was reopened
 * for corrections (step 12, rules 22 and 24). The month belongs to last year: it never becomes an expense of the
 * next one, because the close of last year waits for it.
 *
 * Fixture years 2549 and 2550, rolled back; only the Date clock is moved.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import fiscalYearsRouter from '../../routes/fiscalYears';
import fixedAssetsRouter from '../../routes/fixedAssets';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { setPeriodLockInTx } from '../../services/periodLock';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createRegisterWorld, mapRegisterRole, registerAsset, type RegisterWorld } from '../helpers/registerFixture';
import { leaf } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2549;
const NEXT = Y + 1;
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

interface World extends RegisterWorld { tx: Tx; actor: { userId: string; role: string } }
class Rollback extends Error {}

/** Last year closed and reopened on 10 March, with the lock date on 28 February. */
async function inReopenedYear(fn: (w: World) => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${NEXT}-03-10T03:00:00Z`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, Y);
      await mapRegisterRole(tx, 'RETAINED_EARNINGS', (await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING')).id);
      await createFiscalYear(tx, { year: NEXT });
      const actor = await createCapUser(tx, [], { superAdmin: true });
      await tx.fiscalYear.update({ where: { id: base.fy.id }, data: { isClosed: true, closedAt: new Date() } });
      await setPeriodLockInTx(tx, { lockDate: `${NEXT}-02-28`, reason: 'Uji penyusutan', userId: actor.userId });
      const reopened = await callRoute(fiscalYearsRouter, 'post', '/:id/reopen', { params: { id: base.fy.id }, body: { reason: 'Aset lupa dicatat' }, ...actor });
      expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
      await fn({ ...base, tx, actor });
      throw new Rollback();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  }
}

const expense = async (w: World, asOf: string) =>
  Number((await accountBalancesAsOf(w.tx, asOf, { accountIds: [w.registers.depreciationExpense.id] })).get(w.registers.depreciationExpense.id)?.balance ?? 0);
const december = (w: World, dryRun = false) => callRoute(fixedAssetsRouter, 'post', '/depreciate-bulk', { body: { month: `${Y}-12`, dryRun }, ...w.actor });

d('depreciation of a reopened year', () => {
  it('is posted in that year by a person, and nothing holds the close back', async () => {
    await inReopenedYear(async (w) => {
      await registerAsset(w, { day: `${Y}-11-15`, cost: 1.2 * JT, months: 1 });
      const waiting = async () => {
        const list = await callRoute(fiscalYearsRouter, 'get', '/:id/close-checklist', { params: { id: w.fy.id }, ...w.actor });
        return list.body.checks.find((c: { id: string }) => c.id === 'depreciation-unposted').count;
      };
      expect(await waiting()).toBe(1);
      expect((await december(w)).body).toMatchObject({ posted: 1, skipped: 0, items: [{ journalDate: `${Y}-12-01` }] });
      expect([await waiting(), await expense(w, `${Y}-12-31`), await expense(w, `${NEXT}-12-31`)]).toEqual([0, 1.2 * JT, 1.2 * JT]);
    });
  }, 120_000);

  it('never becomes an expense of the next year', async () => {
    await inReopenedYear(async (w) => {
      await registerAsset(w, { day: `${Y}-11-15`, cost: 1.2 * JT, months: 1 });
      const run = await december(w);
      expect(run.status, JSON.stringify(run.body)).toBe(200);
      expect(await expense(w, `${NEXT}-12-31`)).toBe(await expense(w, `${Y}-12-31`));
    });
  }, 120_000);
});
