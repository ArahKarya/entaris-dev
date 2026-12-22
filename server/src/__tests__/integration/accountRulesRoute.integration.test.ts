/**
 * Integration test: the step 8 account rule pickers (plan §2.9, PR-8.F3) on a real chart.
 * GET /api/coa/flat?rule=sales_line|payment_split|payment_split_receive|cash_book|payment_account lists
 * exactly the accounts SALES_LINE_RULE, PAYMENT_SPLIT_RULE, PAYMENT_SPLIT_RECEIVE_DEBIT_RULE,
 * cashBookRule and PAYMENT_ACCOUNT_RULE accept:
 * - sales_line: active detail revenue accounts, no group, expense or tax account; the revenue
 *   accounts mapped to SALES_RETURN and SALES_DISCOUNT stay listed (plan §2.9, as the service item
 *   rule accepts them today);
 * - payment_split: accounts mapped to CASH (by id; an account that only shares a CASH account's
 *   number prefix is left out), expense and revenue accounts; no control, tax, liability or plain
 *   asset account, and not the withheld tax account 1.5.4 (accepted only on a Receive debit split);
 * - payment_split_receive: payment_split plus 1.5.4, for the splits of a Receive
 *   (PAYMENT_SPLIT_RECEIVE_DEBIT_RULE, owner decision #11);
 * - cash_book: no control account whatever the caller's rights; tax accounts only for a
 *   journal.control holder;
 * - payment_account (PAYMENT_ACCOUNT_RULE, PR-8.P1): exactly the active detail accounts mapped to
 *   CASH, for the cash/bank picker of a payment or deposit.
 * Every fixture lives in a rollback transaction. Account numbers carry the fixture year 2335.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type RootType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { CONTROL_ACCOUNT_ROLES, TAX_ACCOUNT_ROLES, WITHHELD_TAX_ACCOUNT_NUMBER } from '../../services/ledger/accountGuard';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import coaRouter from '../../routes/coa';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2335;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inTx(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

let seq = 0;
async function account(
  tx: Tx,
  rootType: RootType,
  opts: { number?: string; role?: string; isGroup?: boolean } = {},
): Promise<{ id: string; accountNumber: string }> {
  const accountNumber = opts.number ?? `IT${YEAR}-${rootType}-${Date.now()}-${++seq}`;
  const created = await tx.account.create({
    data: { name: `IT-${YEAR} ${rootType}`, accountNumber, accountType: rootType, rootType, isGroup: !!opts.isGroup },
    select: { id: true, accountNumber: true },
  });
  if (opts.role) await tx.systemAccountMapping.create({ data: { role: opts.role, accountId: created.id } });
  return created;
}

type Row = { id: string; rootType: string; isGroup: boolean; isActive: boolean };

async function listed(rule: string, who?: { userId: string; role: string }): Promise<Row[]> {
  const r = await callRoute(coaRouter, 'get', '/flat', { query: { rule }, ...who });
  expect(r.status).toBe(200);
  return r.body as Row[];
}

async function roleIds(tx: Tx, roles: readonly string[]): Promise<Set<string>> {
  const rows = await tx.systemAccountMapping.findMany({ where: { role: { in: [...roles] } }, select: { accountId: true } });
  return new Set(rows.map((m) => m.accountId));
}

d('GET /api/coa/flat step 8 account rule pickers (PR-8.F3)', () => {
  it('sales_line: active detail revenue accounts only, never a tax account; contra-revenue accounts stay listed', async () => {
    await inTx(async (tx) => {
      const revenue = await account(tx, 'REVENUE');
      const revenueGroup = await account(tx, 'REVENUE', { isGroup: true });
      const expense = await account(tx, 'EXPENSE');
      const revenueAsTax = await account(tx, 'REVENUE', { role: 'TAX_OUTPUT' });
      const salesReturn = await account(tx, 'REVENUE', { role: 'SALES_RETURN' });
      const salesDiscount = await account(tx, 'REVENUE', { role: 'SALES_DISCOUNT' });

      const rows = await listed('sales_line');
      const ids = new Set(rows.map((a) => a.id));
      expect(ids.has(revenue.id)).toBe(true);
      for (const id of [revenueGroup.id, expense.id, revenueAsTax.id]) expect(ids.has(id)).toBe(false);
      // Every active detail revenue account mapped to SALES_RETURN or SALES_DISCOUNT is listed, the
      // seed's own (4.3, 4.4) included: a service item or draft invoice line on one keeps saving.
      expect(ids.has(salesReturn.id)).toBe(true);
      expect(ids.has(salesDiscount.id)).toBe(true);
      const contra = await roleIds(tx, ['SALES_RETURN', 'SALES_DISCOUNT']);
      expect(contra.size).toBeGreaterThanOrEqual(2);
      const contraPostable = await tx.account.findMany({
        where: { id: { in: [...contra] }, rootType: 'REVENUE', isGroup: false, isActive: true },
        select: { id: true },
      });
      expect(contraPostable.length).toBeGreaterThanOrEqual(2);
      for (const { id } of contraPostable) expect(ids.has(id)).toBe(true);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((a) => a.rootType === 'REVENUE' && !a.isGroup && a.isActive)).toBe(true);
      const taxIds = await roleIds(tx, TAX_ACCOUNT_ROLES);
      expect(rows.filter((a) => taxIds.has(a.id))).toEqual([]);
    });
  });

  it('payment_split: CASH accounts by id, expense and revenue; no prefix match, control, tax or 1.5.4', async () => {
    await inTx(async (tx) => {
      const cash = await account(tx, 'ASSET', { role: 'CASH' });
      const expense = await account(tx, 'EXPENSE');
      const revenue = await account(tx, 'REVENUE');
      const plainAsset = await account(tx, 'ASSET');
      const liability = await account(tx, 'LIABILITY');
      const expenseAsTax = await account(tx, 'EXPENSE', { role: 'TAX_INPUT' });
      // Shares the number prefix of a CASH account: the old prefix check would take it as cash.
      const firstCash = await tx.systemAccountMapping.findFirst({
        where: { role: 'CASH', accountId: { not: cash.id } }, select: { account: { select: { accountNumber: true } } },
      });
      const prefixNumber = `${firstCash?.account.accountNumber ?? cash.accountNumber}${YEAR}${++seq}`;
      const prefixTwin = await account(tx, 'ASSET', { number: prefixNumber });
      systemAccounts.invalidateCache();
      expect(await systemAccounts.isCashAccountId(prefixTwin.id, tx)).toBe(false);

      const rows = await listed('payment_split');
      const ids = new Set(rows.map((a) => a.id));
      for (const id of [cash.id, expense.id, revenue.id]) expect(ids.has(id)).toBe(true);
      for (const id of [plainAsset.id, liability.id, expenseAsTax.id, prefixTwin.id]) expect(ids.has(id)).toBe(false);

      const cashIds = await roleIds(tx, ['CASH']);
      const restricted = await roleIds(tx, [...CONTROL_ACCOUNT_ROLES, ...TAX_ACCOUNT_ROLES]);
      expect(rows.filter((a) => !(cashIds.has(a.id) || a.rootType === 'EXPENSE' || a.rootType === 'REVENUE'))).toEqual([]);
      expect(rows.filter((a) => restricted.has(a.id) || a.isGroup)).toEqual([]);
      const withheld = await tx.account.findFirst({ where: { accountNumber: WITHHELD_TAX_ACCOUNT_NUMBER }, select: { id: true } });
      if (withheld) expect(ids.has(withheld.id)).toBe(false);
      // Every active detail CASH account the seed maps is offered.
      const activeCash = await tx.account.findMany({ where: { id: { in: [...cashIds] }, isActive: true, isGroup: false }, select: { id: true } });
      expect(activeCash.filter((a) => !ids.has(a.id))).toEqual([]);
    });
  });

  it('payment_split_receive: payment_split plus the withheld tax account 1.5.4', async () => {
    await inTx(async (tx) => {
      // The seed creates 1.5.4; make sure it is there and active inside the rollback.
      const existing = await tx.account.findFirst({ where: { accountNumber: WITHHELD_TAX_ACCOUNT_NUMBER }, select: { id: true } });
      const withheld = existing
        ? await tx.account.update({ where: { id: existing.id }, data: { isActive: true, isGroup: false }, select: { id: true } })
        : await account(tx, 'ASSET', { number: WITHHELD_TAX_ACCOUNT_NUMBER });
      const cash = await account(tx, 'ASSET', { role: 'CASH' });
      const expense = await account(tx, 'EXPENSE');
      const plainAsset = await account(tx, 'ASSET');
      const expenseAsTax = await account(tx, 'EXPENSE', { role: 'TAX_INPUT' });

      const base = new Set((await listed('payment_split')).map((a) => a.id));
      const rows = await listed('payment_split_receive');
      const ids = new Set(rows.map((a) => a.id));
      expect(base.has(withheld.id)).toBe(false);
      expect(ids.has(withheld.id)).toBe(true);
      for (const id of [cash.id, expense.id]) expect(ids.has(id)).toBe(true);
      for (const id of [plainAsset.id, expenseAsTax.id]) expect(ids.has(id)).toBe(false);
      // Exactly the payment_split list plus 1.5.4.
      expect([...ids].sort()).toEqual([...base, withheld.id].sort());
    });
  });

  it('cash_book: control accounts never; tax accounts only with journal.control', async () => {
    await inTx(async (tx) => {
      const expense = await account(tx, 'EXPENSE');
      const liability = await account(tx, 'LIABILITY');
      const plain = await createCapUser(tx, []);
      const controller = await createCapUser(tx, ['journal.control']);

      const control = await roleIds(tx, CONTROL_ACCOUNT_ROLES);
      const tax = await roleIds(tx, TAX_ACCOUNT_ROLES);
      const items = await tx.inventoryItem.findMany({
        where: { accountId: { not: null }, account: { rootType: 'ASSET' } }, select: { accountId: true },
      });
      const itemAccounts = new Set(items.map((i) => i.accountId!));
      expect(control.size).toBeGreaterThan(0);
      expect(tax.size).toBeGreaterThan(0);

      for (const who of [plain, controller]) {
        const rows = await listed('cash_book', who);
        const ids = new Set(rows.map((a) => a.id));
        expect(ids.has(expense.id)).toBe(true);
        expect(ids.has(liability.id)).toBe(true);
        expect(rows.filter((a) => control.has(a.id) || itemAccounts.has(a.id) || a.isGroup)).toEqual([]);
      }
      const activeTax = await tx.account.findMany({ where: { id: { in: [...tax] }, isActive: true, isGroup: false }, select: { id: true } });
      expect(activeTax.length).toBeGreaterThan(0);
      const plainIds = new Set((await listed('cash_book', plain)).map((a) => a.id));
      const controllerIds = new Set((await listed('cash_book', controller)).map((a) => a.id));
      for (const { id } of activeTax) {
        expect(plainIds.has(id)).toBe(false);
        expect(controllerIds.has(id)).toBe(true);
      }
    });
  });

  it('payment_account: exactly the active detail CASH accounts, no prefix match or expense', async () => {
    await inTx(async (tx) => {
      const cash = await account(tx, 'ASSET', { role: 'CASH' });
      const expense = await account(tx, 'EXPENSE');
      const firstCash = await tx.systemAccountMapping.findFirst({
        where: { role: 'CASH', accountId: { not: cash.id } }, select: { account: { select: { accountNumber: true } } },
      });
      const prefixTwin = await account(tx, 'ASSET', { number: `${firstCash?.account.accountNumber ?? cash.accountNumber}${YEAR}${++seq}` });

      const rows = await listed('payment_account');
      const ids = new Set(rows.map((a) => a.id));
      expect(ids.has(cash.id)).toBe(true);
      for (const id of [expense.id, prefixTwin.id]) expect(ids.has(id)).toBe(false);
      const cashIds = await roleIds(tx, ['CASH']);
      const activeCash = await tx.account.findMany({ where: { id: { in: [...cashIds] }, isActive: true, isGroup: false }, select: { id: true } });
      expect([...ids].sort()).toEqual(activeCash.map((a) => a.id).sort());
    });
  });

  it('an unknown rule is still refused', async () => {
    await inTx(async () => {
      const bad = await callRoute(coaRouter, 'get', '/flat', { query: { rule: 'ga_vehicle' } });
      expect(bad).toEqual({ status: 400, body: { error: 'Aturan daftar akun tidak dikenal.' } });
    });
  });
});
