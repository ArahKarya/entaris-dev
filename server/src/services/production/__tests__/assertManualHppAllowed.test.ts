import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';

vi.mock('../../permissionService', () => ({
  hasCap: async (role: string, cap: string) => role === 'holder' && cap === 'production.hpp_override',
}));

import {
  assertManualHppAllowed,
  PRODUCTION_HPP_OVERRIDE_FORBIDDEN,
  PRODUCTION_HPP_REASON_REQUIRED,
  type ManualHppBody,
} from '../productionCostContext';

const users: Record<string, { role: string; isActive: boolean }> = {
  holder: { role: 'holder', isActive: true },
  staff: { role: 'staff', isActive: true },
  formerHolder: { role: 'holder', isActive: false },
};
const db = {
  user: { findUnique: async ({ where }: { where: { id: string } }) => users[where.id] ?? null },
} as unknown as Pick<Prisma.TransactionClient, 'user'>;

const reason = 'Harga pasar beras turun';
const body = (over: Partial<ManualHppBody> = {}): ManualHppBody => ({
  hppOverride: null,
  hppOverrideReason: null,
  outputs: [{ unitPrice: null }, { unitPrice: 2000, isByProduct: true }],
  ...over,
});

describe('assertManualHppAllowed (E6-R7)', () => {
  it('lets a run valued by the system through, whoever posts it (a by-product NRV is not a manual price)', async () => {
    await expect(assertManualHppAllowed(db, body(), 'staff')).resolves.toBeUndefined();
    await expect(assertManualHppAllowed(db, body({ outputs: [{ unitPrice: 0 }] }), 'staff')).resolves.toBeUndefined();
  });

  it('needs a reason of at least 10 characters with an override or a typed main price (400)', async () => {
    for (const over of [{ hppOverride: 9000 }, { hppOverride: 0 }, { outputs: [{ unitPrice: 9000 }] }]) {
      await expect(assertManualHppAllowed(db, body(over), 'holder')).rejects.toMatchObject({ code: PRODUCTION_HPP_REASON_REQUIRED, status: 400 });
      await expect(assertManualHppAllowed(db, body({ ...over, hppOverrideReason: '  terlalu  ' }), 'holder'))
        .rejects.toMatchObject({ code: PRODUCTION_HPP_REASON_REQUIRED });
    }
  });

  it('needs production.hpp_override on the acting user (403), an inactive holder included', async () => {
    const manual = body({ hppOverride: 9000, hppOverrideReason: reason });
    await expect(assertManualHppAllowed(db, manual, 'holder')).resolves.toBeUndefined();
    for (const user of ['staff', 'formerHolder', 'missing']) {
      await expect(assertManualHppAllowed(db, manual, user)).rejects.toMatchObject({ code: PRODUCTION_HPP_OVERRIDE_FORBIDDEN, status: 403 });
    }
  });
});
