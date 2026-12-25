/**
 * fy_month_check over HTTP to /mcp with the real /api chain behind it (plan step 13 PR-13.M1), fixture
 * year 2616: the accountant's agent gets the answer of the route at every AIRA level, nothing is queued or
 * written, and a role without doc.cancel does not see the tool. Rolled back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { PrismaClient } from '@prisma/client';
import { inSavepoint, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  const prisma = new Proxy({} as PrismaClient, {
    get: (_t, key: string) => {
      if (key === '$transaction' && state.tx) return (fn: (t: Tx) => Promise<unknown>) => inSavepoint(state.tx!, fn);
      const db = state.tx ?? state.real;
      const value = (db as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(db) : value;
    },
  });
  return { prisma };
});

import '../../services/closeCheckPlugins';
import { DEFAULT_CAPS, DEFAULT_MATRIX } from '../../constants/modules';
import mcpRouter from '../../mcp/router';
import { createMcpToken } from '../../mcp/tokenService';
import { auditTrailMiddleware } from '../../middleware/auditTrail';
import { authMiddleware, requireWrite } from '../../middleware/auth';
import { idempotencyMiddleware } from '../../middleware/idempotency';
import fiscalYearsRouter from '../../routes/fiscalYears';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { generateToken } from '../../utils/auth';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const MONTH = '2616-03';
const TOOL = 'fy_month_check';

let server: http.Server;
let base: string;
let savedPort: string | undefined;
beforeAll(async () => {
  const app = express();
  app.use('/mcp', mcpRouter);
  app.use(express.json());
  app.use('/api', authMiddleware, auditTrailMiddleware, idempotencyMiddleware);
  app.use('/api/fiscal-years', requireWrite('settings'), fiscalYearsRouter);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  savedPort = process.env.PORT;
  process.env.PORT = String(port);
});
afterAll(async () => {
  if (savedPort === undefined) delete process.env.PORT;
  else process.env.PORT = savedPort;
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

class RollbackSentinel extends Error {}
async function inRollback(fn: (tx: Tx) => Promise<void>) {
  const forget = () => { invalidatePermissionCache(); systemAccounts.invalidateCache(); };
  try {
    await state.real!.$transaction(async (tx) => {
      state.tx = tx;
      forget();
      try {
        const { count } = await tx.aiSetting.updateMany({ data: { agenticEnabled: true } });
        if (count === 0) await tx.aiSetting.create({ data: { agenticEnabled: true } });
        await tx.aiToolConfig.deleteMany();
        await fn(tx);
      } finally {
        state.tx = null;
        forget();
      }
      throw new RollbackSentinel();
    }, { timeout: 120_000, maxWait: 20_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

interface Person { userId: string; role: string }
/** The rights of a built-in role as shipped, with AIRA access at `level`. */
async function person(tx: Tx, role: 'Accountant' | 'Viewer', level: string): Promise<Person & { token: string }> {
  const who = await createCapUser(tx, DEFAULT_CAPS[role]!, { perms: DEFAULT_MATRIX[role] });
  await tx.user.update({ where: { id: who.userId }, data: { airaEnabled: true, airaTier: level } });
  const { token } = await createMcpToken({ name: `it-13m1-${who.role}`, defaultActorUserId: who.userId, createdById: who.userId });
  return { ...who, token };
}

async function rpc(token: string, method: string, params: Record<string, unknown> = {}): Promise<any> { // JSON-RPC result of any method
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return ((await res.json()) as { result: unknown }).result;
}
const call = async (token: string, args: Record<string, unknown>) => (await rpc(token, 'tools/call', { name: TOOL, arguments: args })).structuredContent;

d('fy_month_check through AIRA', () => {
  it('answers the accountant at every level as the route does, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const fy = await createFiscalYear(tx, { year: 2616 });
      const accountant = await person(tx, 'Accountant', 'direct');
      await tx.journalEntry.createMany({ data: Array.from({ length: 60 }, (_, i) => ({
        entryNumber: `IT-13M1-A-${i}-${accountant.role}`, date: new Date(`${MONTH}-10`), narration: 'IT-13M1', status: 'Draft' as const, fiscalYearId: fy.id, createdBy: accountant.userId,
      })) });
      const written = async () => [
        await tx.journalEntry.count(), await tx.approvalRequest.count(), await tx.closeCheckBaseline.count(), await tx.fiscalYearEvent.count(),
        await tx.$queryRaw`SELECT lock_date::text FROM period_lock`, await tx.fiscalYear.findUnique({ where: { id: fy.id } }),
      ];
      const before = await written();

      const route = await fetch(`${base}/api/fiscal-years/month-check?month=${MONTH}`, {
        headers: { authorization: `Bearer ${generateToken({ userId: accountant.userId, role: accountant.role })}` },
      });
      const expected = await route.json();
      expect(route.status, JSON.stringify(expected)).toBe(200);
      for (const level of ['direct', 'standard', 'read']) {
        await tx.user.update({ where: { id: accountant.userId }, data: { airaTier: level } });
        const answer = await call(accountant.token, { month: MONTH });
        expect(answer, level).toEqual({ ok: true, status: 200, data: expected, sumber: 'data_bisnis' });
      }
      const { data } = await call(accountant.token, { month: MONTH });
      const drafts = data.checks.find((c: { id: string }) => c.id === 'drafts-ledger');
      expect(drafts).toMatchObject({ severity: 'block', status: 'fail', count: 60 });
      expect(drafts.items).toHaveLength(10);
      expect((await call(accountant.token, { month: MONTH, check: 'drafts-ledger' })).data.checks).toMatchObject([{ id: 'drafts-ledger', items: { length: 50 } }]);
      expect(await call(accountant.token, { month: '2616-13' })).toMatchObject({ ok: false, status: 400, details: { code: 'MONTH_INVALID' } });
      expect(await written()).toEqual(before);
    });
  }, 180_000);

  it('is not offered to a role without doc.cancel', async () => {
    await inRollback(async (tx) => {
      const names = async (token: string) => ((await rpc(token, 'tools/list')).tools as { name: string }[]).map((t) => t.name);
      const viewer = await person(tx, 'Viewer', 'direct');
      expect(await names((await person(tx, 'Accountant', 'read')).token)).toContain(TOOL);
      expect(await names(viewer.token)).not.toContain(TOOL);
      expect(await call(viewer.token, { month: MONTH })).toMatchObject({ ok: false, error: expect.stringContaining('Akses ditolak') });
    });
  }, 120_000);
});
