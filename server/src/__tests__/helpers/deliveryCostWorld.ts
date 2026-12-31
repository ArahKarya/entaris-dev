import { expect } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { inSavepoint, type Tx } from './routeHarness';
import { createSalesFlowWorld, glBalance, bookOf, type SalesFlowWorld } from './salesFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';

class Rollback extends Error {}

export interface CostWorld extends SalesFlowWorld {
  /** Accounts of the note types, mapped to fresh detail accounts inside the transaction. */
  sample: string; donation: string; replacement: string; taxOutput: string; openingEquity: string;
}

async function mapRole(tx: Tx, role: string, rootType: 'EXPENSE' | 'LIABILITY'): Promise<string> {
  const account = await tx.account.create({ data: { name: `IT ${role}`, accountNumber: `IT-${role}-${Math.random().toString(36).slice(2, 9)}`, accountType: rootType, rootType } });
  await tx.systemAccountMapping.deleteMany({ where: { role } });
  await tx.systemAccountMapping.create({ data: { role, accountId: account.id } });
  return account.id;
}

/** Runs `fn` on a sales world whose note accounts are its own, in a transaction that is always rolled back. */
export async function inCostWorld(
  prisma: PrismaClient, year: number, fn: (tx: Tx, w: CostWorld) => Promise<void>, opts: { nextYear?: boolean } = {},
): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      const base = await createSalesFlowWorld(tx, year, opts);
      const w: CostWorld = {
        ...base,
        sample: await mapRole(tx, 'SAMPLE_EXPENSE', 'EXPENSE'), donation: await mapRole(tx, 'DONATION_EXPENSE', 'EXPENSE'),
        replacement: await mapRole(tx, 'REPLACEMENT_EXPENSE', 'EXPENSE'), taxOutput: await mapRole(tx, 'TAX_OUTPUT', 'LIABILITY'),
        openingEquity: (await tx.account.create({ data: { name: 'IT Laba Ditahan', accountNumber: `IT-RE-${Date.now()}`, accountType: 'EQUITY', rootType: 'EQUITY' } })).id,
      };
      systemAccounts.invalidateCache();
      try {
        await fn(tx, w);
      } finally {
        systemAccounts.invalidateCache();
      }
      throw new Rollback();
    }, { timeout: 90_000, maxWait: 30_000 });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

/** The item's inventory account in the ledger equals its value book. */
export async function expectBookInLedger(tx: Tx, w: SalesFlowWorld): Promise<void> {
  expect((await glBalance(tx, w.accounts.inventory.id)).toFixed(2)).toBe((await bookOf(tx, w.item.id)).value);
}

/** The refusal of `fn`, without what it wrote before. */
export async function refusalOf(tx: Tx, fn: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await inSavepoint(tx, fn);
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    return { code, message };
  }
  throw new Error('expected a refusal');
}
