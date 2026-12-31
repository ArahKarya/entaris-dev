/** Which production runs the shrinkage limit of a count is taken from (step 12, rule 25; fixture year 2687). Rollback transactions. */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { averageShrinkage } from '../../services/production/averageShrinkage';
import { inRollback } from '../helpers/mcpHarness';
import { addItem, createSalesFlowWorld, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { recordRunMass } from '../helpers/shrinkageFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2687;
const COUNT_DAY = `${Y}-12-01`;

interface World extends SalesFlowWorld { tx: Tx; paddy: string; rice: string; bran: string; unused: string }
const inWorld = (fn: (w: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const base = await createSalesFlowWorld(tx, Y);
  const item = async (label: string) => (await addItem(tx, label, base.accounts.inventory.id)).id;
  await fn({ ...base, tx, paddy: await item('PADDY'), rice: await item('RICE'), bran: await item('BRAN'), unused: await item('UNUSED') });
});

const run = (w: World, md: string, inputKg: number, mainKg: number, extra: Partial<Parameters<typeof recordRunMass>[3]> = {}) =>
  recordRunMass(w.tx, w.userId, w.fyId, { day: `${Y}-${md}`, inputItemId: w.paddy, mainItemId: w.rice, inputKg, mainKg, ...extra });
const rates = async (w: World, itemIds: string[]) => {
  const found = await averageShrinkage(w.tx, { itemIds, countDay: COUNT_DAY });
  return itemIds.map((id) => { const r = found.get(id)!; return [r.ratePct.toString(), r.basis, r.runCount]; });
};

d('averageShrinkage', () => {
  it('takes the runs of the item from 3 on, as input or main output, else those of the company', inWorld(async (w) => {
    await run(w, '03-01', 1_000, 900);
    await run(w, '04-01', 1_000, 900);
    expect(await rates(w, [w.paddy, w.unused])).toEqual([['10', 'COMPANY', 2], ['10', 'COMPANY', 2]]);
    await run(w, '05-01', 1_000, 960);
    await run(w, '06-01', 1_000, 1_000, { inputItemId: w.bran, mainItemId: w.unused });
    expect(await rates(w, [w.paddy, w.rice, w.bran])).toEqual([['8', 'ITEM', 3], ['8', 'ITEM', 3], ['6', 'COMPANY', 4]]);
  }));

  it('leaves out cancelled runs, runs without a yield, and runs on or after the count day or over a year old', inWorld(async (w) => {
    await run(w, '05-01', 1_000, 950);
    await run(w, '05-02', 1_000, 100, { cancelled: true });
    await run(w, '05-03', 1_000, 100, { withoutYield: true });
    await run(w, '12-01', 1_000, 100);
    await recordRunMass(w.tx, w.userId, w.fyId, { day: `${Y - 1}-11-30`, inputItemId: w.paddy, mainItemId: w.rice, inputKg: 1_000, mainKg: 100 });
    expect(await rates(w, [w.paddy])).toEqual([['5', 'COMPANY', 1]]);
  }));

  it('leaves out a run whose output or by-product has no weight: what is in the sacks is not lost', inWorld(async (w) => {
    const packed = await w.tx.inventoryItem.create({ data: { code: `KRG-${Date.now()}`, name: 'Beras karung', unit: 'karung', accountId: w.accounts.inventory.id } });
    // 10.000 kg in, 4.500 kg loose and 100 sacks of 50 kg out, 300 kg by-product: 200 kg lost, not 5.200.
    for (const md of ['05-01', '06-01', '07-01']) {
      await run(w, md, 10_000, 4_500, { byProductItemId: w.bran, byProductKg: 300, extraOutput: { itemId: packed.id, quantity: 100 } });
    }
    await run(w, '08-01', 1_000, 700, { byProductItemId: packed.id, byProductKg: 5 });
    expect(await rates(w, [w.paddy, w.unused])).toEqual([['0', 'NONE', 0], ['0', 'NONE', 0]]);
    await run(w, '09-01', 1_000, 940, { extraOutput: { itemId: packed.id, quantity: 0 } });
    expect(await rates(w, [w.paddy, w.unused])).toEqual([['6', 'COMPANY', 1], ['6', 'COMPANY', 1]]);
  }));

  it('is none without runs and for an item that is not weighed; a consigned variant has the runs of its base item', inWorld(async (w) => {
    expect(await rates(w, [w.paddy])).toEqual([['0', 'NONE', 0]]);
    for (const md of ['05-01', '06-01', '07-01']) await run(w, md, 1_000, 950);
    await run(w, '08-01', 1_000, 1_000, { inputItemId: w.bran, mainItemId: w.unused });
    const sack = await w.tx.inventoryItem.create({ data: { code: `SACK-${Date.now()}`, name: 'Karung', unit: 'pcs', accountId: w.accounts.inventory.id } });
    const consigned = await w.tx.inventoryItem.create({
      data: { code: `TTP-${Date.now()}`, name: 'Titipan', unit: 'kg', accountId: w.accounts.inventory.id, baseItemId: w.paddy, consignmentOwnerId: w.customer.id },
    });
    expect(await rates(w, [sack.id, consigned.id])).toEqual([['0', 'NONE', 0], ['5', 'ITEM', 3]]);
  }));
});
