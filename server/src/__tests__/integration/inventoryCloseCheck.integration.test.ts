/**
 * Integration test: the inventory vs GL year-close check (E3-R15, PR-6.13b), on fixtures made here
 * inside a rollback transaction (helpers/salesFlowFixture.ts; the item's account and two leaves
 * "Persediaan PK" without items sit under one fixture group). Assertions are limited to the fixture
 * accounts, except the total row, whose expected amount is measured on the same database first.
 * - A delivery note of v4.2.5 of 4.000.000 in December 2125 invoiced in January 2126 is a reconciliation item
 *   at the 2125 year end: no difference, nothing blocks.
 * - GL Persediaan PK 1.000.000 without stock blocks 2125; once baselined and 2125 is closed, the
 *   2126 close is not blocked by it (the account key has no year); reduced to 400.000 it stays
 *   covered; grown, or a new difference on another account, blocks.
 * - An INVENTORY remap dated after the 2125 year end: the account rows only warn and the total
 *   blocks, covered by the sum of the account baselines while it does not grow.
 * - An item whose value book starts on 1 Jan 2126 (ValuationBaseline): the 2125 close lists its
 *   account as a warning without an amount; the 2126 close compares it.
 * Every scenario ends with assertLedgerInvariant (warehouses included). Fiscal years 2125 and 2126
 * (2125 is the closed year).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createFiscalYear } from '../helpers/periodFixture';
import { createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { v425Invoice, v425Note } from '../helpers/v425SalesFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { startOfBusinessDay } from '../../utils/businessDate';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { captureCloseBaseline, closeCheckYear, runCloseChecklist, type CloseCheckResult } from '../../services/fiscalYearClose';
import { INVENTORY_VS_GL, INVENTORY_VS_GL_NOTES } from '../../services/inventory/inventoryCloseCheck';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { postRevaluation } from '../../services/inventory/inventoryLedger';
import { inventoryAccountFor } from '../../services/inventory/itemMasterGuard';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2125;
const NEXT = 2126;
const JT = 1_000_000;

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

interface CloseWorld extends SalesFlowWorld {
  pk: { id: string };
  pk2: { id: string };
  fy: FiscalYear;
  next: FiscalYear;
}

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

/** The sales-flow world of 2125 with its inventory account under a fixture group, two item-less PK leaves there, and 2126. */
async function closeWorld(tx: Tx): Promise<CloseWorld> {
  const w = await createSalesFlowWorld(tx, YEAR);
  const next = await createFiscalYear(tx, { year: NEXT });
  const t = tag();
  const group = await tx.account.create({
    data: { name: `IT-CC Persediaan ${t}`, accountNumber: `IT-CC-${t}`, accountType: 'ASSET', rootType: 'ASSET', isGroup: true },
  });
  await tx.account.update({ where: { id: w.accounts.inventory.id }, data: { parentId: group.id } });
  const leaf = (suffix: string) => tx.account.create({
    data: { name: `IT-CC Persediaan ${suffix} ${t}`, accountNumber: `IT-CC-${t}-${suffix}`, accountType: 'ASSET', rootType: 'ASSET', parentId: group.id },
  });
  const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } });
  return { ...w, pk: await leaf('PK'), pk2: await leaf('PK2'), fy, next };
}

async function inWorld(fn: (tx: Tx, w: CloseWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      try {
        const w = await closeWorld(tx);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** A submitted, balanced journal DR `debitId` / CR `creditId` with its ledger rows, in `fyId`. */
async function journal(tx: Tx, w: SalesFlowWorld, fyId: string, day: string, debitId: string, creditId: string, amount: number) {
  const at = new Date(`${day}T03:00:00.000Z`);
  const lines = [
    { accountId: debitId, debit: amount, credit: 0 },
    { accountId: creditId, debit: 0, credit: amount },
  ];
  const je = await tx.journalEntry.create({
    data: {
      entryNumber: `IT-CC-${tag()}`, date: at, narration: 'IT-CC fixture', status: 'Submitted', fiscalYearId: fyId,
      createdBy: w.userId, submittedAt: new Date(), items: { create: lines },
    },
  });
  await tx.accountingLedgerEntry.createMany({
    data: lines.map((l) => ({ ...l, date: at, referenceType: 'JournalEntry', referenceId: je.id, fiscalYearId: fyId })),
  });
  return je;
}

/** Moves `amount` (signed) of GL onto `accountId` against the fixture's counter account. */
function glOnto(tx: Tx, w: SalesFlowWorld, fyId: string, day: string, accountId: string, amount: number) {
  return amount >= 0
    ? journal(tx, w, fyId, day, accountId, w.accounts.receiptOffset.id, amount)
    : journal(tx, w, fyId, day, w.accounts.receiptOffset.id, accountId, -amount);
}

async function checkOf(tx: Tx, fy: FiscalYear, id: string): Promise<CloseCheckResult> {
  const list = await runCloseChecklist(tx, fy);
  const found = list.checks.find((c) => c.id === id);
  if (!found) throw new Error(`check ${id} missing from ${JSON.stringify(list.checks.map((c) => c.id))}`);
  return found;
}

/** The check's items on the given keys: [key, amount, baselined]. */
async function itemsOn(tx: Tx, fy: FiscalYear, id: string, keys: string[]) {
  const check = await checkOf(tx, fy, id);
  return check.items.filter((i) => keys.includes(i.key)).map((i) => [i.key, i.amount ?? null, !!i.baselined]);
}

const yearEnd = (fy: FiscalYear) => closeCheckYear(fy).lt;
const account = (id: string) => `Account:${id}`;

d('inventory vs GL year-close check (PR-6.13b)', () => {
  it('a delivery note of v4.2.5 invoiced after the year end counts as a year-end reconciliation item: nothing blocks', async () => {
    await inWorld(async (tx, w) => {
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 1_000, avg: 10_000, day: `${YEAR}-12-10` });
      const book = { fyId: w.fy.id, userId: w.userId };
      const note = await v425Note(tx, book, {
        partyId: w.customer.id, day: `${YEAR}-12-20`, lines: [{ itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 400, unitCost: 10_000 }],
      });
      const accounts = {
        receivable: (await systemAccounts.getAccount('AR')).id, revenue: (await systemAccounts.getAccount('SALES')).id,
        cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id,
      };
      await v425Invoice(tx, { ...book, fyId: w.next.id }, { partyId: w.customer.id, day: `${NEXT}-01-05`, deliveryOrderId: note.id, rate: 15_000, accounts });

      const atEnd = await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id], asOf: yearEnd(w.fy) });
      expect(atEnd.accounts.map((r) => [r.gl.toFixed(2), r.bookValue.toFixed(2), r.doUninvoiced.toFixed(2), r.difference.toFixed(2)]))
        .toEqual([['10000000.00', '6000000.00', '4000000.00', '0.00']]);
      const keys = [account(w.accounts.inventory.id)];
      expect(await itemsOn(tx, w.fy, INVENTORY_VS_GL, keys)).toEqual([]);
      expect(await itemsOn(tx, w.fy, INVENTORY_VS_GL_NOTES, keys)).toEqual([]);
      expect(await itemsOn(tx, w.next, INVENTORY_VS_GL, keys)).toEqual([]);
    });
  });

  it('a baselined difference of the closed year does not block the next; reduced it stays covered; grown or new it blocks', async () => {
    await inWorld(async (tx, w) => {
      const keys = [account(w.pk.id), account(w.pk2.id)];
      await glOnto(tx, w, w.fy.id, `${YEAR}-06-01`, w.pk.id, JT);
      expect(await itemsOn(tx, w.fy, INVENTORY_VS_GL, keys)).toEqual([[account(w.pk.id), '1000000.00', false]]);
      expect((await checkOf(tx, w.fy, INVENTORY_VS_GL)).status).toBe('fail');

      // Release: the accountant reviewed the list; the baseline is captured, then 2125 is closed.
      const captured = await captureCloseBaseline(tx, w.fy, true, [INVENTORY_VS_GL]);
      expect(captured.filter((c) => c.item.key === account(w.pk.id)).map((c) => [c.item.amount, c.added])).toEqual([['1000000.00', true]]);
      const closed = await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true, closedAt: new Date() } });

      expect(await itemsOn(tx, w.next, INVENTORY_VS_GL, keys)).toEqual([[account(w.pk.id), '1000000.00', true]]);
      expect((await checkOf(tx, w.next, INVENTORY_VS_GL)).status).toBe('ok');
      expect((await checkOf(tx, closed, INVENTORY_VS_GL)).status).toBe('ok');

      await glOnto(tx, w, w.next.id, `${NEXT}-02-01`, w.pk.id, -600_000);
      expect(await itemsOn(tx, w.next, INVENTORY_VS_GL, keys)).toEqual([[account(w.pk.id), '400000.00', true]]);
      expect((await checkOf(tx, w.next, INVENTORY_VS_GL)).status).toBe('ok');

      await glOnto(tx, w, w.next.id, `${NEXT}-03-01`, w.pk2.id, 500_000);
      // Counted items come first, then the baselined ones.
      expect(await itemsOn(tx, w.next, INVENTORY_VS_GL, keys)).toEqual([
        [account(w.pk2.id), '500000.00', false],
        [account(w.pk.id), '400000.00', true],
      ]);
      const blocked = await checkOf(tx, w.next, INVENTORY_VS_GL);
      expect([blocked.status, blocked.count]).toEqual(['fail', 1]);

      await glOnto(tx, w, w.next.id, `${NEXT}-03-01`, w.pk2.id, -500_000);
      await glOnto(tx, w, w.next.id, `${NEXT}-04-01`, w.pk.id, 700_000);
      expect(await itemsOn(tx, w.next, INVENTORY_VS_GL, keys)).toEqual([[account(w.pk.id), '1100000.00', false]]);
      const list = await runCloseChecklist(tx, w.next);
      expect(list.checks.find((c) => c.id === INVENTORY_VS_GL)?.status).toBe('fail');
      expect(list.canClose).toBe(false);
    });
  });

  it('after an INVENTORY remap dated past the year end the accounts only warn and the total blocks unless the baselines cover it', async () => {
    await inWorld(async (tx, w) => {
      // Same sign as what the rest of the database already carries, so the total only moves away from or towards zero.
      const before = (await findInventoryGlDiffs(tx, { asOf: yearEnd(w.fy) })).total.difference;
      const s = before.isNegative() ? -1 : 1;
      await glOnto(tx, w, w.fy.id, `${YEAR}-06-01`, w.pk.id, s * JT);
      await captureCloseBaseline(tx, w.fy, true, [INVENTORY_VS_GL]);

      const role = await inventoryAccountFor(tx, { accountId: null });
      await tx.systemAccountRoleMove.create({
        data: { role: 'INVENTORY', fromAccountId: w.pk.id, toAccountId: role, movedBy: w.userId, movedAt: new Date(`${NEXT}-01-15T03:00:00Z`) },
      });
      const totalKey = `Total:${w.fy.id}`;
      const expected = before.plus(s * JT).toFixed(2);
      expect(await itemsOn(tx, w.fy, INVENTORY_VS_GL_NOTES, [account(w.pk.id)])).toEqual([[account(w.pk.id), (s * JT).toFixed(2), false]]);
      expect(await itemsOn(tx, w.fy, INVENTORY_VS_GL, [account(w.pk.id), totalKey])).toEqual([[totalKey, expected, true]]);

      await glOnto(tx, w, w.fy.id, `${YEAR}-07-01`, w.pk.id, -s * 600_000);
      expect(await itemsOn(tx, w.fy, INVENTORY_VS_GL, [totalKey])).toEqual([[totalKey, before.plus(s * 400_000).toFixed(2), true]]);

      await glOnto(tx, w, w.fy.id, `${YEAR}-08-01`, w.pk.id, s * JT);
      expect(await itemsOn(tx, w.fy, INVENTORY_VS_GL, [totalKey])).toEqual([[totalKey, before.plus(s * 1_400_000).toFixed(2), false]]);
      expect((await checkOf(tx, w.fy, INVENTORY_VS_GL)).status).toBe('fail');
    });
  });

  it('before an item\'s value book starts the year end has no value: a warning with the day, no amount', async () => {
    await inWorld(async (tx, w) => {
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 10_000, day: `${YEAR}-03-10` });
      await postRevaluation(tx, {
        itemId: w.item.id, date: startOfBusinessDay(`${NEXT}-01-01`), fiscalYearId: w.next.id, createdById: w.userId,
        delta: JT, referenceType: 'ValuationBaseline', wholeToInventory: true, notes: 'Nilai awal buku nilai (fixture)',
      });
      const keys = [account(w.accounts.inventory.id)];
      const notes = (await checkOf(tx, w.fy, INVENTORY_VS_GL_NOTES)).items.filter((i) => keys.includes(i.key));
      expect(notes.map((i) => [i.kind, i.date, i.amount])).toEqual([['ValuationBaseline', `${NEXT}-01-01`, undefined]]);
      expect(await itemsOn(tx, w.fy, INVENTORY_VS_GL, keys)).toEqual([]);

      // 2126 is past the start: the book (2.000.000) is compared with the GL (1.000.000).
      expect(await itemsOn(tx, w.next, INVENTORY_VS_GL, keys)).toEqual([[account(w.accounts.inventory.id), '-1000000.00', false]]);
      expect(await itemsOn(tx, w.next, INVENTORY_VS_GL_NOTES, keys)).toEqual([]);
      expect(new Decimal((await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } })).stockValue.toString()).toFixed(2)).toBe('2000000.00');
    });
  });
});
