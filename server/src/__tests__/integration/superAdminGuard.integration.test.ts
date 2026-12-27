/**
 * What only a super-admin may do (plan step 13 §2.9, PR-13.W0): make or change a super-admin account,
 * use the backups, and reset the data. Without it "only a super-admin switches a feature on" would not hold
 * for a company that gave the users or audit right to another role. No fiscal year is created.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
vi.mock('../../services/telegramService', async (original) => ({ ...(await original<object>()), getBotUsername: async () => null }));
const service = vi.hoisted(() => ({ restoreBackup: vi.fn(async () => ({ safetyBackup: 'pre-restore-uji.sql.gz' })), createBackup: vi.fn(async () => ({ filename: 'backup-uji.sql.gz', size: 1, date: '' })) }));
vi.mock('../../services/backupService', async (original) => ({ ...(await original<object>()), ...service }));

import backupRouter from '../../routes/backup';
import dummyDataRouter from '../../routes/settings/dummyData';
import usersRouter from '../../routes/users';
import { assertMayChangeAccount } from '../../services/superAdminGuard';
import { airaAdmin, inRollback, type Person } from '../helpers/mcpHarness';
import { createCapUser } from '../helpers/rbacFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const REFUSED = { status: 403, body: { code: 'USER_SUPER_ADMIN_ONLY' } };
let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-admin-')); vi.stubEnv('BACKUP_DIR', dir); });
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

type Method = 'post' | 'put' | 'patch' | 'delete';
const call = (as: Person, method: Method, route: string, id?: string, body: unknown = {}) => callRoute(usersRouter, method, route, { ...as, params: id ? { id } : {}, body });
const newUser = (role: string, name: string) => ({ username: name, fullName: 'Uji akun', email: `${name}@test.invalid`, password: 'Rahasia-Uji-123', role });

d('super-admin accounts', () => {
  it('a holder of the users right cannot make, change, reactivate or link one; ordinary users work as before', () => inRollback(state, async (tx) => {
    const [admin, sleeping] = [await airaAdmin(tx, 'read'), await airaAdmin(tx, 'read')];
    const manager = await createCapUser(tx, ['rbac.manage'], { perms: { users: 'edit' } });
    const clerk = await createCapUser(tx, []);
    await tx.user.update({ where: { id: sleeping.userId }, data: { isActive: false } });
    const people = () => tx.user.findMany({ where: { id: { in: [admin, sleeping, manager].map((p) => p.userId) } }, orderBy: { id: 'asc' } });
    const [before, count] = [await people(), await tx.user.count()];

    const attempts: [string, Method, string, string?, unknown?][] = [
      ['new account', 'post', '/', undefined, newUser(admin.role, 'it-13w0-admin')],
      ['own role', 'put', '/:id', manager.userId, { role: admin.role }],
      ['password', 'put', '/:id', admin.userId, { password: 'Rahasia-Uji-123' }],
      ['demote', 'put', '/:id', admin.userId, { role: manager.role }],
      ['reactivate by edit', 'put', '/:id', sleeping.userId, { isActive: true }],
      ['reactivate', 'patch', '/:id/toggle', sleeping.userId],
      ['deactivate', 'patch', '/:id/toggle', admin.userId],
      ['telegram link', 'post', '/:id/telegram-link', admin.userId],
      ['telegram unlink', 'delete', '/:id/telegram', admin.userId],
    ];
    for (const [name, method, route, id, body] of attempts) expect(await call(manager, method, route, id, body), name).toMatchObject(REFUSED);
    expect(await people()).toEqual(before);
    expect(await tx.user.count()).toBe(count);

    // Ordinary users, by the same person.
    expect(await call(manager, 'post', '/', undefined, newUser(clerk.role, 'it-13w0-staf'))).toMatchObject({ status: 201 });
    expect(await call(manager, 'put', '/:id', clerk.userId, { password: 'Rahasia-Uji-123', role: manager.role })).toMatchObject({ status: 200 });
    expect(await call(manager, 'patch', '/:id/toggle', clerk.userId)).toMatchObject({ status: 200, body: { isActive: false } });
    expect(await call(manager, 'post', '/:id/telegram-link', clerk.userId)).toMatchObject({ status: 200 });
    expect(await call(manager, 'delete', '/:id/telegram', clerk.userId)).toMatchObject({ status: 200 });
    expect(await call(manager, 'put', '/:id', 'tidak-ada', { fullName: 'Uji' })).toMatchObject({ status: 404 });
  }), 60_000);

  it('a super-admin still does all of it, but not one demoted since the session began, nor an agent', () => inRollback(state, async (tx) => {
    const [admin, target] = [await airaAdmin(tx, 'direct'), await airaAdmin(tx, 'read')];
    expect(await call(admin, 'post', '/', undefined, newUser(admin.role, 'it-13w0-admin'))).toMatchObject({ status: 201 });
    expect(await call(admin, 'put', '/:id', target.userId, { password: 'Rahasia-Uji-123' })).toMatchObject({ status: 200 });
    for (const isActive of [false, true]) expect(await call(admin, 'patch', '/:id/toggle', target.userId)).toMatchObject({ status: 200, body: { isActive } });
    expect(await call(admin, 'post', '/:id/telegram-link', target.userId)).toMatchObject({ status: 200 });

    await expect(assertMayChangeAccount({ ...admin, via: 'mcp' }, { userId: target.userId })).rejects.toMatchObject({ status: 403, code: 'USER_SUPER_ADMIN_ONLY' });
    const clerk = await createCapUser(tx, []);
    await tx.user.update({ where: { id: admin.userId }, data: { role: clerk.role } });
    expect(await call(admin, 'put', '/:id', target.userId, { password: 'Rahasia-Uji-123' })).toMatchObject(REFUSED);
  }), 60_000);
});

d('backup', () => {
  it('every backup route is for a super-admin; the audit right is not enough', () => inRollback(state, async (tx) => {
    fs.writeFileSync(path.join(dir, 'uji.sql.gz'), 'x');
    const auditor = await createCapUser(tx, ['doc.cancel'], { perms: { audit: 'edit' } });
    const admin = await airaAdmin(tx, 'read');
    // Over HTTP, because the gate is on the router and callRoute runs only a route's own handlers.
    let person: Person = auditor;
    const app = express();
    app.use(express.json(), (req, _res, next) => { (req as unknown as { user: Person }).user = person; next(); }, backupRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((ready) => server.once('listening', ready));
    const ask = async (method: string, url: string) => {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${url}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify({ filename: 'uji.sql.gz' }) : undefined,
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      for (const [method, url] of [['GET', '/list'], ['GET', '/download/uji.sql.gz'], ['POST', '/create'], ['POST', '/upload'], ['POST', '/restore']]) {
        expect(await ask(method, url), url).toMatchObject(REFUSED);
      }
      expect(fs.readdirSync(dir)).toEqual(['uji.sql.gz']);
      expect(service.restoreBackup).not.toHaveBeenCalled();
      expect(service.createBackup).not.toHaveBeenCalled();

      person = admin;
      expect(await ask('GET', '/list')).toMatchObject({ status: 200, body: [{ filename: 'uji.sql.gz' }] });
      expect(await ask('POST', '/restore')).toMatchObject({ status: 200, body: { safetyBackup: 'pre-restore-uji.sql.gz' } });
    } finally {
      await new Promise((closed) => server.close(closed));
    }
  }), 60_000);

  it('the data reset too: the seed makes an Admin account with a known password', () => inRollback(state, async (tx) => {
    const reset = (as: Person) => callRoute(dummyDataRouter, 'post', '/reset-data', { ...as, body: { confirmation: 'RESET' } });
    const manager = await createCapUser(tx, ['rbac.manage', 'doc.cancel'], { perms: { settings: 'edit', audit: 'edit' } });
    const users = await tx.user.count();
    service.createBackup.mockClear();
    service.createBackup.mockRejectedValue(new Error('berhenti sebelum TRUNCATE'));
    expect(await reset(manager)).toMatchObject(REFUSED);
    expect(service.createBackup).not.toHaveBeenCalled();
    expect(await reset(await airaAdmin(tx, 'read'))).toMatchObject({ status: 500, body: { code: 'SAFETY_BACKUP_FAILED' } });
    expect(await tx.user.count()).toBe(users + 1);
  }), 60_000);
});
