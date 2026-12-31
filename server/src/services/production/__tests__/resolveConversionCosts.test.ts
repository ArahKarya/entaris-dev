import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';

vi.mock('../../permissionService', () => ({
  hasCap: async (role: string, cap: string) => role === 'holder' && cap === 'production.cost_adhoc',
}));

import {
  PRODUCTION_COST_ADHOC_FORBIDDEN,
  PRODUCTION_COST_STANDARD_INVALID,
  resolveConversionCosts,
  resolveRunConversionCosts,
  type ConversionCostScope,
} from '../productionCostContext';

type Standard = {
  id: string; name: string; isActive: boolean; costSide: string; basis: string; defaultRate: number;
  itemId: string | null; warehouseId: string | null; item: { name: string } | null; warehouse: { name: string } | null;
};

const std = (over: Partial<Standard>): Standard => ({
  id: 's-listrik', name: 'Listrik', isActive: true, costSide: 'InputSide', basis: 'InputQty', defaultRate: 300,
  itemId: null, warehouseId: 'wh-a', item: null, warehouse: { name: 'Gudang A' }, ...over,
});

const users: Record<string, { role: string; isActive: boolean }> = {
  holder: { role: 'holder', isActive: true },
  staff: { role: 'staff', isActive: true },
  formerHolder: { role: 'holder', isActive: false },
};

function dbWith(standards: Standard[]) {
  const lookups = { standards: 0, users: 0 };
  const db = {
    productionCostStandard: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        lookups.standards++;
        return standards.filter((s) => where.id.in.includes(s.id));
      },
    },
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        lookups.users++;
        return users[where.id] ?? null;
      },
    },
    warehouse: { findFirst: async () => ({ id: 'wh-default' }) },
    // No item of the run is a Customer's.
    inventoryItem: { findMany: async () => [] },
  } as unknown as Prisma.TransactionClient;
  return { db, lookups };
}

const scope = (over: Partial<ConversionCostScope> = {}): ConversionCostScope => ({
  warehouseId: 'wh-a', inputItemIds: ['gkp'], mainOutputItemIds: ['beras'], actingUserId: 'staff', ...over,
});

const line = { standardId: 's-listrik', description: 'Listrik', costSide: 'OutputSide' as const, basis: 'Fixed' as const, rate: 500 };
const adhoc = { description: 'Sewa genset', costSide: 'InputSide' as const, basis: 'Fixed' as const, rate: 250_000 };

async function refusal(p: Promise<unknown>): Promise<{ code?: string; status?: number; message: string }> {
  try {
    await p;
  } catch (e) {
    return e as { code?: string; status?: number; message: string };
  }
  throw new Error('expected a refusal');
}

describe('resolveConversionCosts (E6-R6)', () => {
  it('takes rate, side and basis from the standard, whatever the line sent', async () => {
    const { db } = dbWith([std({})]);
    const out = await resolveConversionCosts(db, [line], scope());
    expect(out).toEqual({
      costs: [{ standardId: 's-listrik', description: 'Listrik', costSide: 'InputSide', basis: 'InputQty', rate: 300 }],
      adhoc: [],
    });
  });

  it.each([
    ['missing', [], /tidak ditemukan/],
    ['inactive', [std({ isActive: false })], /tidak aktif/],
    ['of another warehouse', [std({ warehouseId: 'wh-b', warehouse: { name: 'Gudang B' } })], /hanya berlaku di gudang Gudang B/],
    ['of an input item outside the run', [std({ itemId: 'gkg', item: { name: 'GKG' } })], /bahan input 'GKG'/],
    ['of a main output outside the run', [std({ costSide: 'OutputSide', itemId: 'gkp', item: { name: 'GKP' } })], /hasil utama 'GKP'/],
  ])('refuses a standard that is %s (400)', async (_label, standards, message) => {
    const { db } = dbWith(standards);
    const e = await refusal(resolveConversionCosts(db, [line], scope()));
    expect(e).toMatchObject({ code: PRODUCTION_COST_STANDARD_INVALID, status: 400 });
    expect(e.message).toMatch(message);
  });

  it('accepts a global standard and one scoped to an input or a main output of the run', async () => {
    const { db } = dbWith([
      std({ id: 'g', warehouseId: null, warehouse: null }),
      std({ id: 'i', itemId: 'gkp' }),
      std({ id: 'o', costSide: 'OutputSide', basis: 'OutputQty', itemId: 'beras', defaultRate: 100 }),
    ]);
    const out = await resolveConversionCosts(db, ['g', 'i', 'o'].map((standardId) => ({ ...line, standardId })), scope());
    expect(out.costs.map((c) => [c.costSide, c.basis, c.rate])).toEqual([
      ['InputSide', 'InputQty', 300], ['InputSide', 'InputQty', 300], ['OutputSide', 'OutputQty', 100],
    ]);
  });

  it('an ad-hoc line needs production.cost_adhoc on the acting user (403), and is reported for the audit', async () => {
    const { db } = dbWith([]);
    for (const actingUserId of ['staff', 'formerHolder', 'unknown']) {
      const e = await refusal(resolveConversionCosts(db, [adhoc], scope({ actingUserId })));
      expect(e, actingUserId).toMatchObject({ code: PRODUCTION_COST_ADHOC_FORBIDDEN, status: 403 });
    }
    expect(await resolveConversionCosts(db, [adhoc, adhoc], scope({ actingUserId: 'holder' }))).toEqual({ costs: [adhoc, adhoc], adhoc: [adhoc, adhoc] });
  });

  it('keeps a stored line sent back unchanged, unchecked, once per stored line', async () => {
    const stored = { standardId: 's-listrik', description: 'Listrik', costSide: 'InputSide', basis: 'InputQty', rate: '300.0000', costAccountId: null };
    const { db, lookups } = dbWith([std({ defaultRate: 400, isActive: false })]);
    const kept = { standardId: 's-listrik', description: 'Listrik', costSide: 'InputSide' as const, basis: 'InputQty' as const, rate: 300 };
    const storedAdhoc = { ...adhoc, standardId: null, costAccountId: null };
    const out = await resolveConversionCosts(db, [kept, adhoc], scope({ storedCosts: [stored, storedAdhoc] }));
    expect(out).toEqual({ costs: [kept, adhoc], adhoc: [] });
    expect(lookups).toEqual({ standards: 0, users: 0 });

    // A second copy of the stored line is a new line: its standard is checked (and is inactive now).
    const e = await refusal(resolveConversionCosts(db, [kept, kept], scope({ storedCosts: [stored] })));
    expect(e.code).toBe(PRODUCTION_COST_STANDARD_INVALID);
  });

  it('a run body without cost lines needs no lookup; with lines it scopes by the default warehouse', async () => {
    const { db, lookups } = dbWith([std({ warehouseId: 'wh-default' })]);
    const run = { inputs: [{ itemId: 'gkp' }], outputs: [{ itemId: 'beras' }, { itemId: 'bekatul', isByProduct: true }] };
    expect(await resolveRunConversionCosts(db, { ...run, costs: [] }, { actingUserId: 'staff' })).toEqual({ costs: [], adhoc: [] });
    expect(lookups.standards).toBe(0);
    const out = await resolveRunConversionCosts(db, { ...run, costs: [line] }, { actingUserId: 'staff' });
    expect(out.costs[0]!.rate).toBe(300);
  });
});
