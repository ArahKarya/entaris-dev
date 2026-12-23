/** The 300/min limit on /api, and the wider one of the MCP loopback, proven by its JWT (PR-13.G1). */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';

vi.hoisted(() => { process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789'; });

import { API_LIMIT_PER_MIN, apiRateLimit, MCP_LOOPBACK_LIMIT_PER_MIN } from '../apiRateLimit';
import { generateShortLivedToken, generateToken } from '../../utils/auth';

const PERSON = { userId: 'u1', role: 'Admin' };
let server: http.Server;
let url: string;

beforeAll(async () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.use('/api', apiRateLimit);
  app.get('/api/ping', (_req, res) => { res.json({ ok: true }); });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ping`;
});
afterAll(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }));

const get = async (headers: Record<string, string>) => (await fetch(url, { headers })).status;
/** The answers of `n` requests, in parallel batches: the limit counts them in any order. */
const getMany = async (n: number, headers: Record<string, string>) => {
  const seen = new Set<number>();
  for (let left = n; left > 0; left -= 50) {
    for (const status of await Promise.all(Array.from({ length: Math.min(50, left) }, () => get(headers)))) seen.add(status);
  }
  return [...seen];
};
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('apiRateLimit', () => {
  it('MCP loopback calls do not share the limit of the screens; everything else does', async () => {
    const internal = bearer(generateShortLivedToken({ ...PERSON, via: 'mcp', mcpToken: 'aira', mcpTool: 'si_list' }, 120));
    expect(await getMany(310, internal)).toEqual([200]);

    const person = bearer(generateToken(PERSON));
    expect(await getMany(300, person)).toEqual([200]);
    expect(await get(person)).toBe(429);
    expect(await get(internal)).toBe(200);

    // The address is over its limit now: nothing but a valid internal JWT gets past it.
    const claims = { ...PERSON, via: 'mcp' as const };
    const fakes: Record<string, Record<string, string>> = {
      'headers that look internal': { 'user-agent': 'entaris-mcp/1 (aira)', 'x-entaris-via': 'mcp', via: 'mcp' },
      'the same headers on a session of a person': { ...person, 'user-agent': 'entaris-mcp/1 (aira)' },
      'a JWT signed with another secret': bearer(jwt.sign(claims, 'another-secret-value-0123456789abcdef')),
      'an unsigned JWT': bearer(jwt.sign(claims, null, { algorithm: 'none' })),
      'an expired internal JWT': bearer(generateShortLivedToken(claims, -1)),
      'an internal JWT next to a session cookie': { ...internal, cookie: `token=${generateToken(PERSON)}` },
      'a JWT of the demo generator': bearer(generateShortLivedToken({ ...PERSON, via: 'demo' }, 120)),
    };
    for (const [name, headers] of Object.entries(fakes)) expect(await get(headers), name).toBe(429);
  }, 30_000);

  it('MCP loopback calls have their own limit per token and client address', async () => {
    expect(MCP_LOOPBACK_LIMIT_PER_MIN).toBeGreaterThan(API_LIMIT_PER_MIN);
    const agent = (mcpToken: string, address: string) =>
      ({ ...bearer(generateShortLivedToken({ ...PERSON, via: 'mcp', mcpToken, mcpTool: 'je_create' }, 120)), 'x-forwarded-for': address });
    expect(await getMany(MCP_LOOPBACK_LIMIT_PER_MIN, agent('busy', '203.0.113.5'))).toEqual([200]);
    expect(await get(agent('busy', '203.0.113.5'))).toBe(429);

    expect(await get(agent('other', '203.0.113.5'))).toBe(200);
    expect(await get(agent('busy', '203.0.113.6'))).toBe(200);
    expect(await get({ ...bearer(generateToken(PERSON)), 'x-forwarded-for': '203.0.113.5' })).toBe(200);
  }, 60_000);
});
