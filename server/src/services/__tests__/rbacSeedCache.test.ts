// A freshly seeded server must not keep a permission cache read before its roles existed (demoData flake:
// the Admin then had no approval.bypass and the demo found no staff requester).
import { describe, expect, it, vi } from 'vitest';

interface Role { id: string; key: string; isSystem: boolean; isSuperAdmin: boolean; isActive: boolean }

const db = vi.hoisted(() => {
  const roles: Role[] = [];
  let held: (() => void) | null = null;
  let holdNext: 'findMany' | 'findUnique' | null = null;
  const gate = async (method: 'findMany' | 'findUnique') => {
    if (holdNext !== method) return;
    holdNext = null;
    await new Promise<void>((resolve) => { held = resolve; });
  };
  const snapshot = () => roles.map((r) => ({ ...r, permissions: [], capabilities: [] }));
  const prisma = {
    role: {
      findUnique: async ({ where }: { where: { key: string } }) => {
        await gate('findUnique');
        return roles.find((r) => r.key === where.key) ?? null;
      },
      create: async ({ data }: { data: Omit<Role, 'id' | 'isActive'> }) => {
        const role = { ...data, id: `r-${roles.length}`, isActive: true } as Role;
        roles.push(role);
        return role;
      },
      update: async () => undefined,
      // The first read is held, as a request's permission check can be while the seed runs at boot.
      findMany: async () => {
        const rows = snapshot();
        await gate('findMany');
        return rows;
      },
    },
    rolePermission: { createMany: async () => ({ count: 0 }), count: async () => 1 },
    roleCapability: { createMany: async () => ({ count: 0 }) },
    $executeRaw: async () => 0,
    $queryRaw: async () => [{ t: 'data_fix_markers' }],
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return { prisma, hold: (method: 'findMany' | 'findUnique' = 'findMany') => { holdNext = method; }, release: () => held?.() };
});

vi.mock('../../lib/prisma', () => ({ prisma: db.prisma }));
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));

import { hasCap, invalidatePermissionCache } from '../permissionService';
import { ensureRbacSeed } from '../rbacSeed';

describe('ensureRbacSeed and the permission cache', () => {
  it('a permission read that started before the roles existed is not kept once the seed is done', async () => {
    invalidatePermissionCache();
    db.hold();
    const early = hasCap('Admin', 'approval.bypass');
    await ensureRbacSeed();
    db.release();
    expect(await early).toBe(false);
    expect(await hasCap('Admin', 'approval.bypass')).toBe(true);
  });
});

describe('rbacSeedSettled', () => {
  it('waits until the seed started at boot is done', async () => {
    const { rbacSeedSettled } = await import('../rbacSeed');
    let settled = false;
    db.hold('findUnique');
    void ensureRbacSeed();
    const waiting = rbacSeedSettled().then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    db.release();
    await waiting;
    expect(settled).toBe(true);
  });
});
