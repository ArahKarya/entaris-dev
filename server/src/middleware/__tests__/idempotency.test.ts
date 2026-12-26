import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

const m = vi.hoisted(() => ({
  createMany: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  deleteMany: vi.fn(),
  claims: vi.fn(async () => [] as unknown[]),
  requests: vi.fn(async () => [] as unknown[]),
  calls: vi.fn(async () => [] as unknown[]),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../lib/prisma', () => ({
  prisma: {
    idempotencyKey: { createMany: m.createMany, findUnique: m.findUnique, findMany: m.claims, update: m.update, updateMany: m.updateMany, deleteMany: m.deleteMany },
    approvalRequest: { findMany: m.requests }, mcpCallLog: { findMany: m.calls },
  },
}));
vi.mock('../../lib/logger', () => ({ logger: { info: m.info, warn: m.warn, error: m.error } }));

import {
  IDEMPOTENCY_IN_FLIGHT, IDEMPOTENCY_KEY_INVALID, IDEMPOTENCY_KEY_REUSED, IDEMPOTENCY_NEEDS_CHECK, MAX_STORED_BODY_BYTES,
  apiPath, drainPendingSettles, idempotencyMiddleware, isPostingRoute, purgeExpiredIdempotencyKeys, releaseOrphanedClaims, requestHash, storedBody,
} from '../idempotency';

function fakeRes() {
  const sent: Array<{ status: number; body: unknown }> = [];
  const headers: Record<string, string> = {};
  const res: any = Object.assign(new EventEmitter(), {
    statusCode: 200,
    locals: {},
    setHeader(name: string, value: string) { headers[name] = value; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { sent.push({ status: this.statusCode, body }); return this; },
    end() { sent.push({ status: this.statusCode, body: undefined }); return this; },
  });
  return { res, sent, headers };
}

function fakeReq(over: { method?: string; url?: string; key?: string; body?: unknown; query?: Record<string, unknown>; multipart?: boolean; user?: unknown } = {}) {
  const headers: Record<string, string | undefined> = { 'idempotency-key': over.key };
  return {
    user: over.user === undefined ? { userId: 'u1', role: 'Admin' } : over.user,
    method: over.method ?? 'POST',
    originalUrl: over.url ?? '/api/payments',
    body: over.body ?? { amount: 25_000_000, partyId: 'c1' },
    query: over.query ?? {},
    get: (name: string) => headers[name.toLowerCase()],
    is: (type: string) => (over.multipart && type === 'multipart/form-data' ? type : false),
  } as any;
}

const flush = () => new Promise((r) => setImmediate(r));

async function run(req: any, res: any) {
  const next = vi.fn();
  await idempotencyMiddleware(req, res, next);
  return next;
}

const row = (over: Record<string, unknown> = {}) => ({
  id: 'k1', userId: 'u1', key: 'key-1', method: 'POST', path: '/payments',
  requestHash: requestHash({ amount: 25_000_000, partyId: 'c1' }), status: 'done', responseStatus: 201, responseBody: { id: 'p1' },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.createMany.mockResolvedValue({ count: 1 });
  m.update.mockResolvedValue({});
  m.deleteMany.mockResolvedValue({ count: 1 });
  m.updateMany.mockResolvedValue({ count: 1 });
});

describe('helpers', () => {
  it('strips /api, the query string and a trailing slash', () => {
    expect(apiPath('/api/payments/?x=1')).toBe('/payments');
    expect(apiPath('/api/customer-deposits/abc/refund')).toBe('/customer-deposits/abc/refund');
  });

  it('knows the posting routes, POST only', () => {
    expect(isPostingRoute('POST', '/payments')).toBe(true);
    expect(isPostingRoute('POST', '/inventory/production-runs/drafts/d1/post')).toBe(true);
    expect(isPostingRoute('POST', '/vendor-deposits/v1/refund')).toBe(true);
    expect(isPostingRoute('POST', '/stock-opname/drafts/d1/post')).toBe(true);
    expect(isPostingRoute('POST', '/stock-opname/drafts/d1/recheck')).toBe(false);
    expect(isPostingRoute('POST', '/payments/p1/cancel')).toBe(false);
    expect(isPostingRoute('PUT', '/payments')).toBe(false);
    for (const path of ['/sales-orders', '/sales-orders/s1/generate-do', '/purchase-orders', '/quotations', '/proforma-invoices', '/payment-requests', '/stock-opname']) {
      expect(isPostingRoute('POST', path), path).toBe(true);
    }
    expect(isPostingRoute('POST', '/sales-orders/s1/cancel')).toBe(false);
  });

  it('hashes bodies independently of key order', () => {
    expect(requestHash({ a: 1, b: { c: 2, d: [1, 2] } })).toBe(requestHash({ b: { d: [1, 2], c: 2 }, a: 1 }));
    expect(requestHash({ a: 1 })).not.toBe(requestHash({ a: 2 }));
    expect(requestHash({ a: [1, 2] })).not.toBe(requestHash({ a: [2, 1] }));
  });

  it('adds a non-empty query string to the hash', () => {
    expect(requestHash({ a: 1 }, {})).toBe(requestHash({ a: 1 }));
    expect(requestHash({ a: 1 }, { preview: 'true' })).not.toBe(requestHash({ a: 1 }));
    expect(requestHash({ a: 1 }, { x: '1', preview: 'true' })).toBe(requestHash({ a: 1 }, { preview: 'true', x: '1' }));
  });

  it('redacts secrets and keeps only the id above 64 KB', () => {
    expect(storedBody({ id: 'p1', token: 'abc' })).toEqual({ id: 'p1', token: '[REDACTED]' });
    const big = { id: 'p2', rows: 'x'.repeat(MAX_STORED_BODY_BYTES) };
    expect(storedBody(big)).toEqual({ id: 'p2', truncated: true });
    expect(storedBody(['x'.repeat(MAX_STORED_BODY_BYTES)])).toEqual({ id: null, truncated: true });
  });

  it('above the cap drops the largest fields and keeps the figures of a run', () => {
    const summary = { posted: 300, totalAmount: 360_000_000, jeNumbers: Array.from({ length: 300 }, (_, i) => `DEP-243602-${i}`), skipped: 1, message: '300 entry' };
    const items = Array.from({ length: 300 }, (_, i) => ({ entryId: `e${i}`, name: 'Mesin '.repeat(40) }));
    const kept = storedBody({ ...summary, items, token: 'abc' });
    expect(kept).toEqual({ ...summary, token: '[REDACTED]', id: null, truncated: true });
    // Many middling fields: still within the cap.
    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, 'x'.repeat(4000)]));
    const cut = storedBody({ id: 7, ...wide });
    expect(cut).toMatchObject({ id: '7', truncated: true, f0: wide.f0 });
    expect(Buffer.byteLength(JSON.stringify(cut), 'utf8')).toBeLessThanOrEqual(MAX_STORED_BODY_BYTES);
  });
});

describe('idempotencyMiddleware', () => {
  it('passes reads and unauthenticated requests through untouched', async () => {
    for (const req of [fakeReq({ method: 'GET', key: 'k' }), fakeReq({ user: null, key: 'k' })]) {
      const { res } = fakeRes();
      expect(await run(req, res)).toHaveBeenCalledOnce();
    }
    expect(m.createMany).not.toHaveBeenCalled();
  });

  it('runs a posting request without a key and logs it (transition)', async () => {
    const { res } = fakeRes();
    expect(await run(fakeReq(), res)).toHaveBeenCalledOnce();
    expect(m.info).toHaveBeenCalledWith(expect.objectContaining({ route: 'POST /payments', userId: 'u1' }), 'Posting request without Idempotency-Key');
    expect(m.createMany).not.toHaveBeenCalled();
  });

  it('does not log non-posting requests without a key', async () => {
    const { res } = fakeRes();
    await run(fakeReq({ url: '/api/parties' }), res);
    expect(m.info).not.toHaveBeenCalled();
  });

  it('rejects a malformed key with 400', async () => {
    const { res, sent } = fakeRes();
    const next = await run(fakeReq({ key: 'has space' }), res);
    expect(next).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({ status: 400, body: { code: IDEMPOTENCY_KEY_INVALID } });
  });

  it('keeps the keys Entaris makes for its own calls to those calls', async () => {
    const person = { userId: 'u1', role: 'Admin' };
    const agent = { ...person, via: 'mcp' };
    const attempts: [key: string, user: Record<string, string>, runs: boolean][] = [
      ['approval:abc', person, false], ['approval:abc', agent, false], ['approval:undefined', agent, false],
      ['approval:abc', { ...agent, mcpApprovalId: 'other' }, false], ['approval:abc', { ...person, mcpApprovalId: 'abc' }, false],
      ['approval:abc', { ...agent, mcpApprovalId: 'abc' }, true],
      ['mcp:abc', person, false], ['mcp-auto:abc', person, false], ['mcp:abc', agent, true], ['mcp-auto:abc', agent, true],
      ['mcp-form-1', person, true],
    ];
    for (const [key, user, runs] of attempts) {
      const { res, sent } = fakeRes();
      const next = await run(fakeReq({ key, user }), res);
      expect([key, user, next.mock.calls.length]).toEqual([key, user, runs ? 1 : 0]);
      if (!runs) expect(sent[0]).toMatchObject({ status: 400, body: { code: IDEMPOTENCY_KEY_INVALID } });
    }
  });

  it('skips multipart uploads', async () => {
    const { res } = fakeRes();
    expect(await run(fakeReq({ key: 'k1', multipart: true }), res)).toHaveBeenCalledOnce();
    expect(m.createMany).not.toHaveBeenCalled();
  });

  it('claims, stores the 2xx response before sending it', async () => {
    const { res, sent } = fakeRes();
    const next = await run(fakeReq({ key: 'approval:abc', user: { userId: 'u1', role: 'Admin', via: 'mcp', mcpApprovalId: 'abc' } }), res);
    expect(next).toHaveBeenCalledOnce();
    expect(m.createMany.mock.calls[0][0]).toMatchObject({ skipDuplicates: true, data: [{ userId: 'u1', key: 'approval:abc', method: 'POST', path: '/payments', status: 'inflight' }] });
    res.status(201).json({ id: 'p1', secret: 's' });
    expect(sent).toEqual([]);
    await flush();
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'done', responseStatus: 201, responseBody: { id: 'p1', secret: '[REDACTED]' } } }));
    expect(sent).toEqual([{ status: 201, body: { id: 'p1', secret: 's' } }]);
  });

  it('releases the claim on a 4xx/5xx', async () => {
    for (const status of [400, 500]) {
      vi.clearAllMocks();
      m.createMany.mockResolvedValue({ count: 1 });
      const { res, sent } = fakeRes();
      await run(fakeReq({ key: 'k1' }), res);
      res.status(status).json({ error: 'x' });
      await flush();
      expect(m.deleteMany).toHaveBeenCalledOnce();
      expect(m.update).not.toHaveBeenCalled();
      expect(sent).toEqual([{ status, body: { error: 'x' } }]);
    }
  });

  it('keeps the first res.json when an error handler answers again', async () => {
    const { res, sent } = fakeRes();
    await run(fakeReq({ key: 'k1' }), res);
    res.status(201).json({ id: 'p1' });
    res.status(500).json({ error: 'late' });
    await flush();
    expect(sent).toEqual([{ status: 201, body: { id: 'p1' } }]);
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'done', responseStatus: 201, responseBody: { id: 'p1' } } }));
    expect(m.deleteMany).not.toHaveBeenCalled();
    expect(m.warn).toHaveBeenCalledOnce();
  });

  it('answers 422 for the same key and body with another query string', async () => {
    m.createMany.mockResolvedValue({ count: 0 });
    m.findUnique.mockResolvedValue(row({ path: '/import/coa', requestHash: requestHash({ amount: 25_000_000, partyId: 'c1' }, { preview: 'true' }) }));
    const { res, sent } = fakeRes();
    const next = await run(fakeReq({ key: 'key-1', url: '/api/import/coa' }), res);
    expect(next).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({ status: 422, body: { code: IDEMPOTENCY_KEY_REUSED } });
  });

  it('settles a response sent without res.json on finish', async () => {
    const { res } = fakeRes();
    await run(fakeReq({ key: 'k1' }), res);
    res.statusCode = 204;
    res.emit('finish');
    await flush();
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'done', responseStatus: 204 }) }));
  });

  it('replays a stored response and marks it for the audit trail', async () => {
    m.createMany.mockResolvedValue({ count: 0 });
    m.findUnique.mockResolvedValue(row());
    const { res, sent, headers } = fakeRes();
    const next = await run(fakeReq({ key: 'key-1' }), res);
    expect(next).not.toHaveBeenCalled();
    expect(sent).toEqual([{ status: 201, body: { id: 'p1' } }]);
    expect(res.locals.idempotentReplay).toBe(true);
    expect(headers['Idempotent-Replayed']).toBe('true');
  });

  it('answers 422 for the same key with another body or route', async () => {
    m.createMany.mockResolvedValue({ count: 0 });
    for (const existing of [row({ requestHash: 'other' }), row({ path: '/journals' })]) {
      m.findUnique.mockResolvedValue(existing);
      const { res, sent } = fakeRes();
      await run(fakeReq({ key: 'key-1' }), res);
      expect(sent[0]).toMatchObject({ status: 422, body: { code: IDEMPOTENCY_KEY_REUSED } });
    }
  });

  it('answers 409 while the first request still runs', async () => {
    m.createMany.mockResolvedValue({ count: 0 });
    m.findUnique.mockResolvedValue(row({ status: 'inflight', responseStatus: null, responseBody: null }));
    const { res, sent } = fakeRes();
    await run(fakeReq({ key: 'key-1' }), res);
    expect(sent[0]).toMatchObject({ status: 409, body: { code: IDEMPOTENCY_IN_FLIGHT } });
  });

  it('never runs the handler again for an abandoned claim (it may have committed): 409 NEEDS_CHECK', async () => {
    m.createMany.mockResolvedValue({ count: 0 });
    m.findUnique.mockResolvedValue(row({ status: 'abandoned', responseStatus: null, responseBody: null }));
    const { res, sent } = fakeRes();
    const next = await run(fakeReq({ key: 'key-1' }), res);
    expect(next).not.toHaveBeenCalled();
    expect(sent).toEqual([{ status: 409, body: expect.objectContaining({ code: IDEMPOTENCY_NEEDS_CHECK }) }]);
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it('a body that cannot be stored (BigInt) still lets the error handler answer 500 and releases the claim', async () => {
    const { res, sent } = fakeRes();
    await run(fakeReq({ key: 'key-1' }), res);
    res.status(201);
    expect(() => res.json({ id: 'p1', count: 1n })).toThrow(TypeError);
    // The global error handler's answer goes through the same wrapper and is not dropped.
    res.status(500).json({ error: 'Terjadi kesalahan pada server.' });
    await flush();
    expect(sent).toEqual([{ status: 500, body: { error: 'Terjadi kesalahan pada server.' } }]);
    expect(m.deleteMany).toHaveBeenCalledWith({ where: { id: expect.any(String) } });
    expect(m.update).not.toHaveBeenCalled();
  });

  it('shutdown waits for a settle still running', async () => {
    let finish!: () => void;
    m.update.mockReturnValue(new Promise((r) => { finish = () => r({}); }));
    const { res, sent } = fakeRes();
    await run(fakeReq({ key: 'key-1' }), res);
    res.status(201).json({ id: 'p1' });
    let drained = false;
    const drain = drainPendingSettles(5_000).then(() => { drained = true; });
    await flush();
    expect(drained).toBe(false);
    finish();
    await drain;
    expect(drained).toBe(true);
    await flush();
    expect(sent).toEqual([{ status: 201, body: { id: 'p1' } }]);
  });

  it('shutdown stops waiting after the timeout', async () => {
    m.update.mockReturnValue(new Promise(() => {}));
    const { res } = fakeRes();
    await run(fakeReq({ key: 'key-1' }), res);
    res.status(201).json({ id: 'p1' });
    await expect(drainPendingSettles(10)).resolves.toBeUndefined();
  });
});

describe('maintenance', () => {
  it('marks inflight claims older than the process start abandoned', async () => {
    m.updateMany.mockResolvedValue({ count: 2 });
    const start = new Date('2326-01-01T00:00:00Z');
    expect(await releaseOrphanedClaims(start)).toBe(2);
    expect(m.updateMany).toHaveBeenCalledWith({ where: { status: 'inflight', createdAt: { lt: start } }, data: { status: 'abandoned' } });
  });

  it('keeps the claims that still prove what an agent call did', async () => {
    m.claims.mockResolvedValueOnce([{ key: 'approval:r1' }, { key: 'approval:r2' }]);
    m.requests.mockResolvedValueOnce([{ id: 'r1' }]);
    m.calls.mockResolvedValueOnce([{ id: 'c1', actorUserId: 'u1', idempotencyKey: null }]);
    await purgeExpiredIdempotencyKeys(new Date('2326-01-08T00:00:00Z'));
    expect(m.requests).toHaveBeenCalledWith({ where: { id: { in: ['r1', 'r2'] }, status: { not: 'Approved' } }, select: { id: true } });
    expect(m.deleteMany.mock.calls[0][0].where.key).toEqual({ notIn: ['approval:r1', 'mcp-auto:c1'] });
  });

  it('purges claims older than 7 days', async () => {
    m.deleteMany.mockResolvedValue({ count: 3 });
    expect(await purgeExpiredIdempotencyKeys(new Date('2326-01-08T00:00:00Z'))).toBe(3);
    expect(m.deleteMany).toHaveBeenCalledWith({ where: { createdAt: { lt: new Date('2326-01-01T00:00:00Z') }, key: { notIn: [] } } });
  });
});
