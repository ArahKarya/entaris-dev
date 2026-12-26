/**
 * Gates of /mcp before a tool runs (PR-13.G1), over HTTP: unknown tokens limited per address, the
 * WWW-Authenticate challenge, JSON 404 for login metadata, whose calls one request carries, and the
 * official MCP client still connecting. The real-chain cases are in mcpHttpGate.integration.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

const m = vi.hoisted(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789';
  process.env.MCP_SECRET_KEY = 'unit-test-mcp-key-0123456789';
  return {
    prisma: {
      user: { findUnique: vi.fn() },
      aiSetting: { findFirst: vi.fn() },
      mcpToken: { findUnique: vi.fn(), update: vi.fn() },
      mcpNonce: { create: vi.fn() },
      mcpCallLog: { create: vi.fn() },
      aiToolConfig: { findMany: vi.fn() },
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});
vi.mock('../../lib/prisma', () => ({ prisma: m.prisma }));
vi.mock('../../lib/logger', () => ({ logger: m.logger }));
vi.mock('../../services/permissionService', () => ({ can: vi.fn().mockResolvedValue(true), hasCap: vi.fn().mockResolvedValue(true), isSuperAdminRole: async () => true }));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import router, { ARG_ACTOR_KEY, ARG_ACTOR_SIG_KEY, mixesGroupMarks, namesTwoPeople } from '../router';
import { wellKnownNotFound } from '../wellKnown';
import { WRONG_TOKEN_LIMIT_PER_MIN } from '../constants';
import { encryptSecret, generateMcpToken, sha256Hex } from '../crypto';
import { countWrongToken, resetRateLimits } from '../rateLimit';
import { signActor } from '../../__tests__/helpers/actorSigner';

const SECRET = 'entsig_unit-secret';
const TOKEN = generateMcpToken();
const ROW = {
  id: 't1', name: 'aira-dev', prefix: 'p', tokenHash: sha256Hex(TOKEN), signingSecretEnc: encryptSecret(SECRET), defaultActorUserId: null as string | null,
  expiresAt: null, revokedAt: null as Date | null, lastUsedAt: null, lastUsedIp: null, createdById: 'a', createdAt: new Date(), rateLimitPerMin: 120,
  allUsers: true, allowPrivileged: true, allowedUserIds: [], confirmedUserIds: [], maxTier: null, allowedToolsets: [], tokenKind: null,
};
const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

let server: http.Server;
let origin: string;

beforeAll(async () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use('/mcp', router);
  app.use('/.well-known', wellKnownNotFound);
  app.get('*path', (_req, res) => { res.type('html').send('<!doctype html>'); }); // the SPA fallback
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }));

let row: typeof ROW;
beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimits();
  row = ROW;
  m.prisma.user.findUnique.mockResolvedValue({ id: 'u1', fullName: 'Budi', email: 'b@x', role: 'Admin', isActive: true, airaEnabled: true, airaTier: 'direct', airaJabatan: null });
  m.prisma.aiSetting.findFirst.mockResolvedValue({ agenticEnabled: true });
  m.prisma.mcpToken.findUnique.mockImplementation(async ({ where }: { where: { tokenHash: string } }) => (where.tokenHash === row.tokenHash ? row : null));
  m.prisma.mcpToken.update.mockResolvedValue({});
  m.prisma.mcpNonce.create.mockResolvedValue({});
  m.prisma.mcpCallLog.create.mockResolvedValue({ id: 'c1' });
  m.prisma.aiToolConfig.findMany.mockResolvedValue([]);
});

async function post(token: string | null, headers: Record<string, string> = {}, body: unknown = LIST) {
  const res = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { error?: { data?: { code?: string; retryAfterSec?: number } } };
  return { status: res.status, headers: res.headers, code: json.error?.data?.code, json };
}

describe('unknown tokens', { timeout: 30_000 }, () => { // dozens of requests one after another
  it('50 from one address are limited whatever X-Forwarded-For says; the valid token still works', async () => {
    const seen: number[] = [];
    let last: Awaited<ReturnType<typeof post>> | undefined;
    for (let i = 0; i < 50; i++) {
      last = await post(`entmcp_wrong-${i}`, { 'x-forwarded-for': `203.0.113.${i}`, 'x-real-ip': `203.0.113.${i}` });
      seen.push(last.status);
    }
    expect(seen).toEqual([...Array<number>(WRONG_TOKEN_LIMIT_PER_MIN).fill(401), ...Array<number>(50 - WRONG_TOKEN_LIMIT_PER_MIN).fill(429)]);
    expect(last!.code).toBe('token_attempts_limited');
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);

    const good = await post(TOKEN, signActor(SECRET, { uid: 'u1', ch: 'cli' }));
    expect(good.status).toBe(200);
  });

  it('go to the server log only, with the socket address and without the token', async () => {
    for (let i = 0; i < 25; i++) await post('entmcp_not-a-real-token', { 'x-forwarded-for': '203.0.113.9' });
    expect(m.prisma.mcpCallLog.create).not.toHaveBeenCalled();
    expect(m.logger.warn).toHaveBeenCalledTimes(WRONG_TOKEN_LIMIT_PER_MIN);
    const lines = m.logger.warn.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(lines[0]).toEqual({ code: 'token_invalid', ip: '203.0.113.9', socketAddress: '127.0.0.1' });
    expect(lines.at(-1)).toMatchObject({ limitReached: true });
    expect(JSON.stringify(m.logger.warn.mock.calls)).not.toContain('not-a-real-token');
  });

  it('a revoked or missing token keeps its own answer, however often it comes', async () => {
    row = { ...ROW, revokedAt: new Date() };
    for (let i = 0; i < WRONG_TOKEN_LIMIT_PER_MIN + 5; i++) expect((await post(TOKEN)).code).toBe('token_revoked');
    for (let i = 0; i < WRONG_TOKEN_LIMIT_PER_MIN + 5; i++) expect((await post(null)).code).toBe('token_missing');
  });

  it('counts per address, frees up after a minute, and one IPv6 network is one address', () => {
    for (let i = 0; i < WRONG_TOKEN_LIMIT_PER_MIN; i++) expect(countWrongToken(`2001:db8:1:1::${i + 1}`, 1_000).ok).toBe(true);
    expect(countWrongToken('2001:db8:1:1::ffff', 1_000)).toMatchObject({ ok: false, retryAfterSec: 60 });
    expect(countWrongToken('198.51.100.7', 1_000).ok).toBe(true);
    expect(countWrongToken('2001:db8:1:1::1', 61_000).ok).toBe(true);
  });
});

describe('401 and login metadata', () => {
  it('every 401 carries WWW-Authenticate; invalid_token only when the token itself is the problem', async () => {
    expect((await post(null)).headers.get('www-authenticate')).toBe('Bearer realm="entaris-mcp"');
    expect((await post('entmcp_wrong')).headers.get('www-authenticate')).toBe('Bearer realm="entaris-mcp", error="invalid_token"');
    const noActor = await post(TOKEN);
    expect([noActor.status, noActor.code, noActor.headers.get('www-authenticate')]).toEqual([401, 'actor_required', 'Bearer realm="entaris-mcp"']);
    expect((await post(TOKEN, signActor(SECRET, { uid: 'u1', ch: 'cli' }))).headers.get('www-authenticate')).toBeNull();
  });

  it.each([
    '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration', '/mcp/.well-known/openid-configuration',
  ])('GET %s is a JSON 404, not the app page', async (path) => {
    const res = await fetch(`${origin}${path}`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ error: 'not_found' });
  });
});

describe('whose calls are in one request', () => {
  const payload = (uid: string) => signActor(SECRET, { uid, ch: 'whatsapp' })['X-Entaris-Actor'];
  const call = (uid?: string) => ({ method: 'tools/call', params: { name: 'whoami', arguments: uid ? { [ARG_ACTOR_KEY]: payload(uid) } : {} } });

  it.each([
    ['one call', call('a'), undefined, false],
    ['one call, the header wins over the arguments', call('b'), 'a', false],
    ['same person twice', [call('a'), call('a')], undefined, false],
    ['same person in header and arguments', [call('a'), call()], 'a', false],
    ['calls without an identity', [call(), call()], undefined, false],
    ['two people', [call('a'), call('b')], undefined, true],
    ['two people, not next to each other', [call('a'), call(), call('b')], undefined, true],
    ['header of one, call of another', [call(), call('b')], 'a', true],
    ['a call without an identity names nobody', [call(), call('a')], undefined, false],
  ])('%s', (_name, body, header, expected) => {
    expect(namesTwoPeople(body, header ? payload(header) : undefined)).toBe(expected);
  });

  it('token with a default actor: half an identity in the arguments still runs, with a warning in the log', async () => {
    row = { ...ROW, defaultActorUserId: 'def' };
    const h = signActor(SECRET, { uid: 'u1', ch: 'whatsapp' });
    const whoami = (args: Record<string, unknown>) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: args } });
    const warned = () => m.logger.warn.mock.calls.filter((c) => (c[0] as { code?: string }).code === 'actor_incomplete');

    for (const args of [{ [ARG_ACTOR_KEY]: h['X-Entaris-Actor'] }, { [ARG_ACTOR_KEY]: h['X-Entaris-Actor'], [ARG_ACTOR_SIG_KEY]: null }, { [ARG_ACTOR_SIG_KEY]: h['X-Entaris-Actor-Sig'] }]) {
      m.logger.warn.mockClear();
      m.prisma.user.findUnique.mockClear();
      expect((await post(TOKEN, {}, whoami(args))).status).toBe(200);
      expect(m.prisma.user.findUnique.mock.calls[0][0]).toMatchObject({ where: { id: 'def' } });
      expect(warned()).toEqual([[{ token: 'aira-dev', code: 'actor_incomplete', ip: '127.0.0.1' }, expect.any(String)]]);
    }

    m.logger.warn.mockClear();
    const full = { [ARG_ACTOR_KEY]: h['X-Entaris-Actor'], [ARG_ACTOR_SIG_KEY]: h['X-Entaris-Actor-Sig'] };
    for (const args of [{}, { [ARG_ACTOR_KEY]: null, [ARG_ACTOR_SIG_KEY]: null }, full]) expect((await post(TOKEN, {}, whoami(args))).status).toBe(200);
    expect(warned()).toEqual([]);
  });

  it('an identity that cannot be read names nobody', () => {
    const odd = (v: unknown) => ({ method: 'tools/call', params: { arguments: { [ARG_ACTOR_KEY]: v } } });
    expect(namesTwoPeople([call('a'), odd('%%%'), odd(5), odd('x'.repeat(3000)), odd(Buffer.from('null').toString('base64url')), null], undefined)).toBe(false);
  });

  it.each([
    ['nothing signed', [], undefined, false],
    ['private only', [false, false], 0, false],
    ['group only', [true, true], 0, false],
    ['private, then group', [false, true], 0, true],
    ['group, then private', [true, false], 0, true],
    ['group that is not what the request runs under', [true], undefined, true],
  ])('group marks: %s', (_name, marks, used, expected) => {
    const payloads = marks.map((gf) => signActor(SECRET, { uid: 'a', ch: 'whatsapp', gf })['X-Entaris-Actor']);
    expect(mixesGroupMarks(payloads, used === undefined ? undefined : payloads[used])).toBe(expected);
    expect(mixesGroupMarks(['%%%', ...payloads], used === undefined ? undefined : payloads[used])).toBe(expected);
  });

  it('is refused before the assertions are spent', async () => {
    const signed = (uid: string) => {
      const h = signActor(SECRET, { uid, ch: 'whatsapp' });
      return { jsonrpc: '2.0', id: uid, method: 'tools/call', params: { name: 'whoami', arguments: { [ARG_ACTOR_KEY]: h['X-Entaris-Actor'], [ARG_ACTOR_SIG_KEY]: h['X-Entaris-Actor-Sig'] } } };
    };
    expect(await post(TOKEN, {}, [signed('u1'), signed('u2')])).toMatchObject({ status: 400, code: 'actor_mixed' });
    expect(m.prisma.mcpNonce.create).not.toHaveBeenCalled();
    expect((await post(TOKEN, {}, [signed('u1'), signed('u1')])).status).toBe(200);
  });
});

describe('official MCP client', () => {
  it.each([['full list', '/mcp', 100], ['compact list', '/mcp?mode=compact', 5]])('initialize + tools/list: %s', async (_name, path, atLeast) => {
    row = { ...ROW, defaultActorUserId: 'u1' };
    const client = new Client({ name: 'unit', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}${path}`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
    expect(client.getServerVersion()?.name).toBe('entaris');
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(atLeast);
    await client.close();
  });
});
