/**
 * E7-R2: the approval rule form lists the approver roles from GET /roles/assignable, so a holder of
 * approval.manage_rules reads it as well as a holder of the users module; anyone else gets 403.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

const { findMany, roleCaps, roleModules } = vi.hoisted(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789';
  return {
    findMany: vi.fn(async () => [{ key: 'Admin', name: 'Admin' }, { key: 'Direktur', name: 'Direktur' }]),
    roleCaps: {} as Record<string, string[]>,
    roleModules: {} as Record<string, string[]>,
  };
});
vi.mock('../../lib/prisma', () => ({ prisma: { role: { findMany } } }));
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../services/permissionService', () => ({
  hasCap: async (role: string, cap: string) => (roleCaps[role] ?? []).includes(cap),
  can: async (role: string, module: string) => (roleModules[role] ?? []).includes(module),
  invalidatePermissionCache: vi.fn(),
}));

import rolesRouter from '../roles';

roleCaps.RuleKeeper = ['approval.manage_rules'];
roleCaps.Admin = ['approval.decide'];
roleModules.UserAdmin = ['users'];

let server: Server;
let base = '';
let role = 'Viewer';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = { userId: 'u1', role };
    next();
  });
  app.use('/roles', rolesRouter);
  await new Promise<void>((r) => {
    server = app.listen(0, () => r());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});

describe('GET /roles/assignable', () => {
  it('lists active roles for a holder of approval.manage_rules', async () => {
    role = 'RuleKeeper';
    const res = await fetch(`${base}/roles/assignable`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ key: 'Admin', name: 'Admin', canDecide: true }, { key: 'Direktur', name: 'Direktur', canDecide: false }]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { isActive: true } }));
  });

  it('still lists them for the users module', async () => {
    role = 'UserAdmin';
    expect((await fetch(`${base}/roles/assignable`)).status).toBe(200);
  });

  it('refuses everyone else', async () => {
    role = 'Viewer';
    const res = await fetch(`${base}/roles/assignable`);
    expect(res.status).toBe(403);
  });

  it('keeps the full role list behind rbac.manage', async () => {
    role = 'RuleKeeper';
    expect((await fetch(`${base}/roles`)).status).toBe(403);
  });
});
