import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock('../../lib/prisma', () => ({ prisma: { role: { findMany } } }));
vi.mock('../../lib/logger', () => ({ logger: { error: vi.fn() } }));

import { can, hasCap, invalidatePermissionCache } from '../permissionService';

const ACCOUNTANT = { key: 'Accountant', isSuperAdmin: false, isActive: true, permissions: [{ module: 'journal', canView: true, canEdit: true }], capabilities: [{ capability: 'period.lock' }] };

beforeEach(() => { vi.clearAllMocks(); invalidatePermissionCache(); });

describe('permission cache', () => {
  it('a failed read denies and is not kept: the next check reads again, then the cache answers', async () => {
    findMany.mockRejectedValueOnce(new Error('db down')).mockResolvedValue([ACCOUNTANT]);
    expect(await can('Accountant', 'journal', 'edit')).toBe(false);
    expect(await can('Accountant', 'journal', 'edit')).toBe(true);
    expect(await hasCap('Accountant', 'period.lock')).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});
