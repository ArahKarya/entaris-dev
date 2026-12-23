/**
 * HTTP gate of /mcp (PR-13.G1) on the real chain: /mcp router -> loopback -> rate limit -> auth ->
 * audit trail -> idempotency -> /api/warehouses. The agent acts for users at level "Langsung", so
 * every accepted call runs at once.
 *
 * - P6: several calls of the same person in one request, unknown arguments and nulls all run;
 * - calls of two different people in one request: refused, nothing runs, no nonce is spent; on a
 *   token with a default actor, a call without an identity is a call of that actor;
 * - an address over the 300/min limit of /api does not stop the agent's own loopback calls.
 *
 * Calls of one request run side by side, so the fixtures are committed (own role, users, token and
 * warehouse codes) and deleted after. Warehouses post nothing: no fixture year. The kill switch is
 * answered by the mock below, so the installation's own setting is neither needed nor changed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';
import type { PrismaClient } from '@prisma/client';

vi.mock('../../lib/prisma', async () => {
  const actual = await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma');
  const prisma = new Proxy(actual.prisma, {
    get: (target, key) => {
      if (key === 'aiSetting') return { findFirst: async () => ({ agenticEnabled: true }) };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { prisma };
});

import { prisma as mockedPrisma } from '../../lib/prisma';
import { authMiddleware, requireWrite } from '../../middleware/auth';
import { apiRateLimit } from '../../middleware/apiRateLimit';
import { auditTrailMiddleware } from '../../middleware/auditTrail';
import { idempotencyMiddleware } from '../../middleware/idempotency';
import mcpRouter from '../../mcp/router';
import { createMcpToken } from '../../mcp/tokenService';
import warehouseRoutes from '../../routes/warehouses';
import { generateToken } from '../../utils/auth';
import { signActor } from '../helpers/actorSigner';
import { purgeAuditRows } from '../helpers/auditPurge';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const prisma = mockedPrisma as PrismaClient;

const PREFIX = `G1-${Date.now().toString(36)}`.toUpperCase();
let server: Server;
let base: string;
let savedPort: string | undefined;
interface TestToken { token: string; signingSecret: string; tokenId: string }
let mcp: TestToken;
const people: Array<{ userId: string; role: string }> = [];

interface RpcAnswer { id: number | null; result?: { isError?: boolean; structuredContent?: Record<string, unknown> }; error?: { data?: { code?: string } } }

/** The assertion of `uid` the way a client with static headers sends it: inside the arguments. */
function identity(uid: string, by: TestToken = mcp): Record<string, string> {
  const h = signActor(by.signingSecret, { uid, ch: 'whatsapp' });
  return { _entaris_actor: h['X-Entaris-Actor'], _entaris_actor_sig: h['X-Entaris-Actor-Sig'] };
}

const createWarehouse = (id: number, code: string, args: Record<string, unknown> = {}) =>
  ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'wh_create', arguments: { code: `${PREFIX}-${code}`, name: `Gudang ${code}`, ...args } } });

async function send(body: unknown, headers: Record<string, string> = {}, by: TestToken = mcp): Promise<{ status: number; body: RpcAnswer | RpcAnswer[] }> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${by.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as RpcAnswer | RpcAnswer[] };
}

const codes = async (part: string) =>
  (await prisma.warehouse.findMany({ where: { code: { startsWith: `${PREFIX}-${part}` } }, select: { code: true }, orderBy: { code: 'asc' } })).map((w) => w.code.slice(PREFIX.length + 1));

d('POST /mcp: whose calls are in one request', () => {
  beforeAll(async () => {
    for (let i = 0; i < 2; i++) {
      const u = await prisma.$transaction((tx) => createCapUser(tx, [], { perms: { warehouse: 'edit' } }));
      await prisma.user.update({ where: { id: u.userId }, data: { airaEnabled: true, airaTier: 'direct' } });
      people.push(u);
    }
    const created = await createMcpToken({ name: `it-${PREFIX}`, createdById: people[0].userId, rateLimitPerMin: 1000 });
    mcp = { token: created.token, signingSecret: created.signingSecret, tokenId: created.record.id };

    const app = express();
    app.set('trust proxy', 1);
    app.use(cookieParser());
    app.use('/mcp', mcpRouter);
    app.use(express.json());
    app.use('/api', apiRateLimit);
    app.use('/api', authMiddleware);
    app.use('/api', auditTrailMiddleware);
    app.use('/api', idempotencyMiddleware);
    app.use('/api/warehouses', requireWrite('warehouse'), warehouseRoutes);
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    savedPort = process.env.PORT;
    process.env.PORT = String(port);
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    if (savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = savedPort;
    if (server) await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
    const ids = people.map((p) => p.userId);
    await prisma.warehouse.deleteMany({ where: { code: { startsWith: PREFIX } } });
    if (mcp) await prisma.mcpToken.delete({ where: { id: mcp.tokenId } }); // cascades to its calls and nonces
    await purgeAuditRows(prisma, { userId: { in: ids } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.role.deleteMany({ where: { key: { in: people.map((p) => p.role) } } });
    await prisma.$disconnect();
  });

  it('P6: calls of the same person all run, with an unknown argument and a null', async () => {
    const [a] = people;
    const res = await send([
      createWarehouse(1, 'SAME-1', { ...identity(a.userId), tidakDikenal: 'x' }),
      createWarehouse(2, 'SAME-2', { ...identity(a.userId), location: null }),
      createWarehouse(3, 'SAME-3'), // no identity of its own: follows the request's
    ]);
    expect(res.status).toBe(200);
    const answers = res.body as RpcAnswer[];
    expect(answers.map((x) => x.id).sort()).toEqual([1, 2, 3]);
    expect(answers.every((x) => !x.result?.isError && x.result?.structuredContent?.ok === true)).toBe(true);
    expect(await codes('SAME')).toEqual(['SAME-1', 'SAME-2', 'SAME-3']);
  });

  it('P6: the same with one identity header for the whole request', async () => {
    const [a] = people;
    const res = await send([createWarehouse(1, 'HEAD-1'), createWarehouse(2, 'HEAD-2', identity(a.userId))], signActor(mcp.signingSecret, { uid: a.userId, ch: 'whatsapp' }));
    expect(res.status).toBe(200);
    expect(await codes('HEAD')).toEqual(['HEAD-1', 'HEAD-2']);
  });

  it('calls of two people: refused, nothing runs, and each can be sent again on its own', async () => {
    const [a, b] = people;
    const callA = createWarehouse(1, 'TWO-A', identity(a.userId));
    const callB = createWarehouse(2, 'TWO-B', identity(b.userId));
    const nonces = await prisma.mcpNonce.count({ where: { tokenId: mcp.tokenId } });

    const res = await send([callA, callB]);
    expect(res.status).toBe(400);
    expect((res.body as RpcAnswer).error?.data?.code).toBe('actor_mixed');
    expect(await codes('TWO')).toEqual([]);
    expect(await prisma.mcpNonce.count({ where: { tokenId: mcp.tokenId } })).toBe(nonces);
    const log = await prisma.mcpCallLog.findFirst({ where: { tokenId: mcp.tokenId, error: 'actor_mixed' } });
    expect(log).toMatchObject({ tool: '(auth)', decision: 'denied', httpStatus: 400, actorUserId: null });

    expect((await send(callA)).status).toBe(200);
    expect((await send(callB)).status).toBe(200);
    expect(await codes('TWO')).toEqual(['TWO-A', 'TWO-B']);
    const rows = await prisma.mcpCallLog.findMany({ where: { tokenId: mcp.tokenId, tool: 'wh_create' }, orderBy: { createdAt: 'desc' }, take: 2 });
    expect(rows.map((r) => r.actorUserId)).toEqual([b.userId, a.userId]);
  });

  it('an identity header of one person with a call of another: refused too', async () => {
    const [a, b] = people;
    const res = await send([createWarehouse(1, 'MIX-1'), createWarehouse(2, 'MIX-2', identity(b.userId))], signActor(mcp.signingSecret, { uid: a.userId, ch: 'whatsapp' }));
    expect(res.status).toBe(400);
    expect((res.body as RpcAnswer).error?.data?.code).toBe('actor_mixed');
    expect(await codes('MIX')).toEqual([]);
  });

  it('token with a default actor: a call without an identity is that actor\'s, so not next to another person\'s', async () => {
    const [a, b] = people;
    const created = await createMcpToken({ name: `it-${PREFIX}-def`, createdById: a.userId, defaultActorUserId: a.userId, rateLimitPerMin: 1000 });
    const own: TestToken = { token: created.token, signingSecret: created.signingSecret, tokenId: created.record.id };
    try {
      const plain = createWarehouse(1, 'DEF-A');
      const callB = createWarehouse(2, 'DEF-B', identity(b.userId, own));
      const res = await send([plain, callB], {}, own);
      expect(res.status).toBe(400);
      expect((res.body as RpcAnswer).error?.data?.code).toBe('actor_mixed');
      expect(await codes('DEF')).toEqual([]);
      expect(await prisma.mcpNonce.count({ where: { tokenId: own.tokenId } })).toBe(0);

      expect((await send(plain, {}, own)).status).toBe(200);
      expect((await send(callB, {}, own)).status).toBe(200);
      const rows = await prisma.mcpCallLog.findMany({ where: { tokenId: own.tokenId, tool: 'wh_create' }, orderBy: { createdAt: 'asc' } });
      expect(rows.map((x) => x.actorUserId)).toEqual([a.userId, b.userId]);

      expect((await send([createWarehouse(1, 'DEF-C'), createWarehouse(2, 'DEF-D', identity(a.userId, own))], {}, own)).status).toBe(200);
      expect((await send([createWarehouse(1, 'DEF-E'), createWarehouse(2, 'DEF-F')], {}, own)).status).toBe(200);
      expect((await send([createWarehouse(1, 'DEF-G'), createWarehouse(2, 'DEF-H')], signActor(own.signingSecret, { uid: b.userId, ch: 'whatsapp' }), own)).status).toBe(200);
      expect(await codes('DEF')).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((x) => `DEF-${x}`));
    } finally {
      await prisma.mcpToken.delete({ where: { id: own.tokenId } }); // cascades to its calls and nonces
    }
  });

  it('screens of the same address that used up the /api limit do not stop the agent', async () => {
    const [a] = people;
    const screen = () => fetch(`${base}/api/warehouses-none`, { headers: { authorization: `Bearer ${generateToken(a)}` } });
    let last = 0;
    for (let i = 0; i < 301; i++) last = (await screen()).status;
    expect(last).toBe(429);
    const res = await send(createWarehouse(1, 'BUSY-1', identity(a.userId)));
    expect((res.body as RpcAnswer).result?.structuredContent?.ok).toBe(true);
    expect(await codes('BUSY')).toEqual(['BUSY-1']);
  });
});
