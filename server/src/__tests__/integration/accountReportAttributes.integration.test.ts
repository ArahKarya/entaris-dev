/**
 * Integration test: account report attributes (E2-R22, PR-9.G1, plan step 9 §2.4).
 *
 * Fixture year 2406 (plan §6.3): the accounts this file creates are numbered 1.6.2406n / 4.2406n /
 * 2.2.2406n and everything runs in a rollback transaction against the COA route handlers. No
 * journals are posted, so there is no ledger to check with assertReportsAgree.
 * - The backfill (migration on an existing chart, seed on a fresh one) stores the pattern values on
 *   the pattern accounts (source OWN), and every other seed account but the mixed roots 1 and 2
 *   inherits them (source INHERITED); only the parentless system accounts (5.12, 6.41 on a new
 *   database) fall back to the pattern by number. 6.17 is INCOME_TAX, 1.2.3 non-current +
 *   investing, 1.8 current + operating (step 12, rule 38), a cash account CASH.
 * - A user account created under 1.6 without attributes inherits NON_CURRENT_ASSET from 1.6; its own
 *   value wins once set, and null brings the inheritance back.
 * - A revenue account with COGS is 400 ACCOUNT_REPORT_GROUP_MISMATCH on create and update, CASH on a
 *   liability is 400 ACCOUNT_CASH_FLOW_MISMATCH, an unknown value is a 400 validation error.
 */
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import coaRouter from '../../routes/coa';
import { PATTERN_FALLBACK_NUMBERS, SEED_PATTERN } from '../../services/coa/reportAttributes';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;
let actor: { userId: string; role: string };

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

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      try {
        actor = await createCapUser(tx, []);
        await fn(tx);
      } finally {
        state.tx = null;
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const Y = 2406;
let seq = 0;
const numberUnder = (prefix: string) => `${prefix}.${Y}${++seq}`;

interface Resolved { value: string | null; source: string | null; from: string | null }
interface TreeRow {
  id: string;
  accountNumber: string;
  rootType: string;
  reportGroup: string | null;
  cashFlowCategory: string | null;
  reportAttributes: { reportGroup: Resolved; cashFlowCategory: Resolved };
  children: TreeRow[];
}

async function chart(): Promise<Map<string, TreeRow>> {
  const res = await callRoute(coaRouter, 'get', '/', { userId: actor.userId, role: actor.role });
  expect(res.status).toBe(200);
  const out = new Map<string, TreeRow>();
  const walk = (rows: TreeRow[]) => rows.forEach((r) => { out.set(r.accountNumber, r); walk(r.children); });
  walk(res.body as TreeRow[]);
  return out;
}

/** Every account number prisma/seed.ts creates (the default chart and the system-role extras). */
function seedNumbers(): string[] {
  const source = fs.readFileSync(path.resolve(__dirname, '../../../prisma/seed.ts'), 'utf8');
  return [...new Set([...source.matchAll(/accountNumber: '([1-8](?:\.\d+)*)'/g)].map((m) => m[1]))];
}

const create = (body: Record<string, unknown>) => callRoute(coaRouter, 'post', '/', { body, userId: actor.userId, role: actor.role });
const update = (id: string, body: Record<string, unknown>) =>
  callRoute(coaRouter, 'put', '/:id', { params: { id }, body, userId: actor.userId, role: actor.role });

async function groupId(tx: Tx, accountNumber: string): Promise<string> {
  const group = await tx.account.findUnique({ where: { accountNumber }, select: { id: true, isGroup: true } });
  expect(group?.isGroup).toBe(true);
  return group!.id;
}

d('account report attributes (E2-R22)', () => {
  it('gives every seed account an effective report group and cash flow category', async () => {
    await inRollback(async () => {
      const rows = await chart();
      // The roots 1 Aset and 2 Liabilitas hold current and non-current children, so they have no
      // group of their own; their subtotals come from the children.
      const seeded = seedNumbers().filter((n) => rows.has(n) && n !== '1' && n !== '2');
      expect(seeded.length).toBeGreaterThan(80);
      const missing = seeded.filter((n) => {
        const a = rows.get(n)!.reportAttributes;
        return a.reportGroup.value === null || a.cashFlowCategory.value === null;
      });
      expect(missing).toEqual([]);

      // Stored, not just resolved: a broken backfill or seed would still resolve through the pattern.
      const patterned = SEED_PATTERN.filter((p) => rows.get(p.accountNumber)?.rootType === p.rootType);
      expect(patterned.length).toBeGreaterThan(15);
      for (const p of patterned) {
        const row = rows.get(p.accountNumber)!;
        expect({ n: p.accountNumber, reportGroup: row.reportGroup, cashFlowCategory: row.cashFlowCategory })
          .toEqual({ n: p.accountNumber, reportGroup: p.reportGroup, cashFlowCategory: p.cashFlowCategory });
        expect(row.reportAttributes.reportGroup).toEqual({ value: p.reportGroup, source: 'OWN', from: p.accountNumber });
      }
      const fallback = new Set(PATTERN_FALLBACK_NUMBERS);
      const byPattern = seeded.filter((n) => {
        const a = rows.get(n)!.reportAttributes;
        return !fallback.has(n) && (a.reportGroup.source === 'PATTERN' || a.cashFlowCategory.source === 'PATTERN');
      });
      expect(byPattern).toEqual([]);

      expect(rows.get('6.17')!.reportAttributes.reportGroup.value).toBe('INCOME_TAX');
      expect(rows.get('6.17')!.reportAttributes.cashFlowCategory.value).toBe('OPERATING');
      for (const [n, group, category] of [['1.8', 'CURRENT_ASSET', 'OPERATING'], ['1.2.3', 'NON_CURRENT_ASSET', 'INVESTING']]) {
        expect(rows.get(n)!.reportAttributes.reportGroup.value).toBe(group);
        expect(rows.get(n)!.reportAttributes.cashFlowCategory.value).toBe(category);
      }
      expect(rows.get('1.1.1')!.reportAttributes.cashFlowCategory).toMatchObject({ value: 'CASH', from: '1.1' });
      expect(rows.get('1.2.1')!.reportAttributes.reportGroup).toMatchObject({ value: 'CURRENT_ASSET', source: 'INHERITED', from: '1.2' });
      expect(rows.get('7.3')!.reportAttributes.reportGroup.value).toBe('OTHER_INCOME');
      expect(rows.get('2.1.1')!.reportAttributes.reportGroup.value).toBe('CURRENT_LIABILITY');
      expect(rows.get('3.2')!.reportAttributes.reportGroup.value).toBe('EQUITY');
      // 5.12 was created without a parent on older charts; the seed pattern still classifies it.
      expect(rows.get('5.12')!.reportAttributes.reportGroup.value).toBe('COGS');
    });
  });

  it('lets a user account under 1.6 inherit NON_CURRENT_ASSET, then override and clear', async () => {
    await inRollback(async (tx) => {
      const parentId = await groupId(tx, '1.6');
      const accountNumber = numberUnder('1.6');
      const created = await create({ accountNumber, name: `IT-RA ${Y} Mesin Baru`, parentId });
      expect(created.status).toBe(201);
      const id = (created.body as { id: string }).id;

      let row = (await chart()).get(accountNumber)!;
      expect(row.reportGroup).toBeNull();
      expect(row.reportAttributes.reportGroup).toEqual({ value: 'NON_CURRENT_ASSET', source: 'INHERITED', from: '1.6' });
      expect(row.reportAttributes.cashFlowCategory).toEqual({ value: 'INVESTING', source: 'INHERITED', from: '1.6' });

      const own = await update(id, { reportGroup: 'CURRENT_ASSET' });
      expect(own.status).toBe(200);
      row = (await chart()).get(accountNumber)!;
      expect(row.reportAttributes.reportGroup).toEqual({ value: 'CURRENT_ASSET', source: 'OWN', from: accountNumber });
      expect(row.reportAttributes.cashFlowCategory.source).toBe('INHERITED');

      expect((await update(id, { reportGroup: null })).status).toBe(200);
      row = (await chart()).get(accountNumber)!;
      expect(row.reportAttributes.reportGroup).toMatchObject({ value: 'NON_CURRENT_ASSET', source: 'INHERITED' });
    });
  });

  it('refuses attributes that do not fit the root type, and unknown values', async () => {
    await inRollback(async (tx) => {
      const revenueParent = await groupId(tx, '4');
      const bad = await create({ accountNumber: numberUnder('4'), name: `IT-RA ${Y} Pendapatan`, parentId: revenueParent, reportGroup: 'COGS' });
      expect(bad.status).toBe(400);
      expect(bad.body).toMatchObject({ code: 'ACCOUNT_REPORT_GROUP_MISMATCH' });

      const ok = await create({ accountNumber: numberUnder('4'), name: `IT-RA ${Y} Pendapatan`, parentId: revenueParent, reportGroup: 'OTHER_INCOME' });
      expect(ok.status).toBe(201);
      const id = (ok.body as { id: string }).id;
      expect(await tx.account.findUnique({ where: { id }, select: { reportGroup: true } })).toEqual({ reportGroup: 'OTHER_INCOME' });
      const badUpdate = await update(id, { reportGroup: 'COGS' });
      expect(badUpdate.status).toBe(400);
      expect(badUpdate.body).toMatchObject({ code: 'ACCOUNT_REPORT_GROUP_MISMATCH' });

      const liability = await create({
        accountNumber: numberUnder('2.2'), name: `IT-RA ${Y} Hutang`, parentId: await groupId(tx, '2.2'), cashFlowCategory: 'CASH',
      });
      expect(liability.status).toBe(400);
      expect(liability.body).toMatchObject({ code: 'ACCOUNT_CASH_FLOW_MISMATCH' });

      const unknown = await update(id, { reportGroup: 'SALES' });
      expect(unknown.status).toBe(400);
      expect(await tx.account.findUnique({ where: { id }, select: { reportGroup: true } })).toEqual({ reportGroup: 'OTHER_INCOME' });
    });
  });
});
