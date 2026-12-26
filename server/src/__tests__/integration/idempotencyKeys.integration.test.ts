/**
 * Idempotency-Key end to end (E7-R3, PR-8.C3, fixture year 2326) through a real Express chain:
 * fake auth -> auditTrailMiddleware -> idempotencyMiddleware -> route, over HTTP on a free port.
 *
 * Two modes share lib/prisma through a switchable proxy:
 * - the POST /payments acceptance and the "delete demo data" check run inside one rollback
 *   transaction (the claim, the posting and the audit row all land in it and vanish);
 * - the middleware mechanics (inflight 409, release on 4xx, size cap, redaction, boot release) run
 *   committed against a stub router, since the claim is written outside every document
 *   transaction. Those rows use keys `it2326-*` and entity `it2326`, and are deleted afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as unknown, real: null as unknown, seq: 0 }));

vi.mock('../../lib/prisma', async () => {
  const actual = await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma');
  state.real = actual.prisma;
  /** state.tx set: every call goes to the rollback transaction, $transaction as a savepoint. */
  const prisma = new Proxy({} as PrismaClient, {
    get: (_t, key: string) => {
      const tx = state.tx as Tx | null;
      if (!tx) {
        const value = (actual.prisma as unknown as Record<string, unknown>)[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(actual.prisma) : value;
      }
      if (key === '$transaction') {
        return async (fn: (t: Tx) => Promise<unknown>) => {
          const name = `it2326_${++state.seq}`;
          await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
          try {
            const result = await fn(tx);
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
            return result;
          } catch (e) {
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
            throw e;
          }
        };
      }
      const value = (tx as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(tx) : value;
    },
  });
  return { prisma };
});

import { logger } from '../../lib/logger';
import { auditTrailMiddleware } from '../../middleware/auditTrail';
import {
  IDEMPOTENCY_IN_FLIGHT, IDEMPOTENCY_KEY_REUSED, IDEMPOTENCY_NEEDS_CHECK, idempotencyMiddleware, releaseOrphanedClaims,
} from '../../middleware/idempotency';
import type { AuthRequest } from '../../middleware/auth';
import paymentsRouter from '../../routes/payments';
import salesOrdersRouter from '../../routes/salesOrders';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { systemAccounts } from '../../services/systemAccounts';
import { wipeDemoData } from '../../services/demoData/wipe';
import { createFiscalYear } from '../helpers/periodFixture';
import { purgeAuditRows } from '../helpers/auditPurge';
import { glBalance } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2326;
const JT = 1_000_000;
const KEY_PREFIX = 'it2326-';
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const newKey = () => `${KEY_PREFIX}${randomUUID()}`;

let server: http.Server;
let base: string;
let adminId: string;

/** Stub handlers: how often each ran, and a gate that holds /slow until the test opens it. */
const stub = { runs: 0, gate: null as null | { promise: Promise<void>; open: () => void } };

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req: AuthRequest, _res: Response, next: NextFunction) => {
    req.user = { userId: adminId, role: 'Admin' } as AuthRequest['user'];
    next();
  });
  app.use('/api', auditTrailMiddleware);
  app.use('/api', idempotencyMiddleware);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/sales-orders', salesOrdersRouter);
  const r = express.Router();
  r.post('/echo', (req, res) => {
    stub.runs += 1;
    if (req.body?.fail) return res.status(400).json({ error: 'Data tidak valid.' });
    return res.status(201).json({ id: `it2326-${stub.runs}`, run: stub.runs, password: 'hunter2', note: req.body?.note ?? null });
  });
  r.post('/big', (_req, res) => {
    stub.runs += 1;
    res.status(201).json({ id: `it2326-big-${stub.runs}`, blob: 'x'.repeat(70 * 1024) });
  });
  r.post('/slow', async (_req, res) => {
    stub.runs += 1;
    await stub.gate?.promise;
    res.status(201).json({ id: `it2326-slow-${stub.runs}` });
  });
  // Commits, answers 201, then a late error path answers 500 on the same response.
  r.post('/twice', (_req, res) => {
    stub.runs += 1;
    res.status(201).json({ id: `it2326-twice-${stub.runs}` });
    res.status(500).json({ error: 'late' });
  });
  app.use('/api/it2326', r);
  return app;
}

async function post(path: string, body: unknown, key?: string) {
  const res = await fetch(`${base}/api${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, replayed: res.headers.get('idempotent-replayed') === 'true' };
}

const real = () => state.real as PrismaClient;

class RollbackSentinel extends Error {}

/** Runs fn with every lib/prisma call inside one transaction that is always rolled back. */
async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await real().$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

beforeAll(async () => {
  if (!hasDb) return;
  const admin = await real().user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  adminId = admin.id;
  server = http.createServer(buildApp());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (!hasDb) return;
  await real().idempotencyKey.deleteMany({ where: { key: { startsWith: KEY_PREFIX } } });
  await purgeAuditRows(real(), { entityType: 'it2326' });
  await new Promise<void>((r) => server.close(() => r()));
});

d('Idempotency-Key on POST /payments (E7-R3 acceptance, rollback)', () => {
  it('a 25 jt receipt sent twice with one key posts once and replays; another body 422; no key runs and is logged', async () => {
    await inRollback(async (tx) => {
      await createFiscalYear(tx, { year: Y });
      // The database may map COGS to a group account; the service invoice below never posts COGS
      // but resolves the role, so map it to a leaf inside this transaction.
      const cogs = await tx.account.create({ data: { name: 'IT2326 COGS', accountNumber: `IT2326-COGS-${tag()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
      await tx.systemAccountMapping.deleteMany({ where: { role: 'COGS' } });
      await tx.systemAccountMapping.create({ data: { role: 'COGS', accountId: cogs.id } });
      systemAccounts.invalidateCache();
      const cash = await tx.account.findFirstOrThrow({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
      const customer = await tx.party.create({ data: { name: `IT2326 Customer ${tag()}`, partyType: 'Customer', isActive: true } });
      const invoice = await submitSalesInvoiceInTx(
        tx,
        { date: `${Y}-03-01`, partyId: customer.id, items: [{ itemName: 'Jasa uji idempotensi', itemType: 'service', quantity: 1, rate: 30 * JT }] } as never,
        adminId,
      );
      const before = await tx.salesInvoice.findUniqueOrThrow({ where: { id: invoice.id }, select: { outstanding: true } });
      expect(before.outstanding.toFixed(2)).toBe('30000000.00');

      const cashBefore = await glBalance(tx, cash.id);
      const body = { date: `${Y}-03-10`, partyId: customer.id, paymentType: 'Receive', accountId: cash.id, amount: 25 * JT };
      const key = newKey();
      const first = await post('/payments', body, key);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(first.replayed).toBe(false);
      const second = await post('/payments', body, key);
      expect(second.status).toBe(201);
      expect(second.replayed).toBe(true);
      expect(second.body.id).toBe(first.body.id);
      expect(second.body.paymentNumber).toBe(first.body.paymentNumber);

      const payments = await tx.payment.findMany({ where: { partyId: customer.id } });
      expect(payments).toHaveLength(1);
      const journalIds = payments.map((p) => p.journalEntryId).filter(Boolean);
      expect(journalIds).toHaveLength(1);
      expect(await tx.accountingLedgerEntry.count({ where: { referenceType: 'JournalEntry', referenceId: journalIds[0]!, isCancelled: false } })).toBeGreaterThan(0);
      const after = await tx.salesInvoice.findUniqueOrThrow({ where: { id: invoice.id }, select: { outstanding: true } });
      expect(after.outstanding.toFixed(2)).toBe('5000000.00');
      // The replay is not audited a second time.
      expect(await tx.auditLog.count({ where: { entityType: 'payments', entityId: first.body.id } })).toBe(1);
      const claim = await tx.idempotencyKey.findUniqueOrThrow({ where: { userId_key: { userId: adminId, key } } });
      expect(claim).toMatchObject({ status: 'done', responseStatus: 201, method: 'POST', path: '/payments' });

      const other = await post('/payments', { ...body, amount: 26 * JT }, key);
      expect(other.status).toBe(422);
      expect(other.body.code).toBe(IDEMPOTENCY_KEY_REUSED);
      expect(await tx.payment.count({ where: { partyId: customer.id } })).toBe(1);

      const info = vi.spyOn(logger, 'info');
      try {
        const noKey = await post('/payments', { ...body, amount: 1 * JT });
        expect(noKey.status, JSON.stringify(noKey.body)).toBe(201);
        expect(info).toHaveBeenCalledWith(expect.objectContaining({ route: 'POST /payments', userId: adminId }), 'Posting request without Idempotency-Key');
      } finally {
        info.mockRestore();
      }
      expect(await tx.payment.count({ where: { partyId: customer.id } })).toBe(2);
      const paidDown = await tx.salesInvoice.findUniqueOrThrow({ where: { id: invoice.id }, select: { outstanding: true } });
      expect(paidDown.outstanding.toFixed(2)).toBe('4000000.00');

      // The GL took 25 + 1 jt, not 51: each payment journal is balanced and the cash account moved once per payment.
      const paid = await tx.payment.findMany({ where: { partyId: customer.id } });
      expect(paid.every((p) => p.journalEntryId)).toBe(true);
      for (const p of paid) {
        const sum = await tx.accountingLedgerEntry.aggregate({
          where: { referenceType: 'JournalEntry', referenceId: p.journalEntryId!, isCancelled: false },
          _sum: { debit: true, credit: true },
        });
        expect(sum._sum.debit?.toFixed(2), `journal of ${p.paymentNumber}`).toBe(p.amount.toFixed(2));
        expect(sum._sum.credit?.toFixed(2), `journal of ${p.paymentNumber}`).toBe(p.amount.toFixed(2));
      }
      expect((await glBalance(tx, cash.id)).minus(cashBefore).toFixed(2)).toBe('26000000.00');
    });
  });

  it('audit 27: a sales order sent twice with one key is made once', async () => {
    await inRollback(async (tx) => {
      await createFiscalYear(tx, { year: Y });
      const customer = await tx.party.create({ data: { name: `IT2326 Customer ${tag()}`, partyType: 'Customer', isActive: true } });
      const body = { date: `${Y}-03-01`, partyId: customer.id, items: [{ itemName: 'Jasa uji', itemType: 'service', unit: 'Kg', quantity: 1, rate: JT }] };
      const key = newKey();
      const first = await post('/sales-orders', body, key);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const second = await post('/sales-orders', body, key);
      expect(second).toMatchObject({ status: 201, replayed: true, body: { id: first.body.id } });
      expect(await tx.salesOrder.count({ where: { partyId: customer.id } })).toBe(1);
    });
  });

  it('"Hapus data uji coba" still succeeds with idempotency_keys rows, and keeps them', async () => {
    await inRollback(async (tx) => {
      const key = newKey();
      await tx.idempotencyKey.create({ data: { userId: adminId, key, method: 'POST', path: '/payments', requestHash: 'h', status: 'done', responseStatus: 201, responseBody: { id: 'x' } } });
      await wipeDemoData();
      expect(await tx.idempotencyKey.count({ where: { key } })).toBe(1);
    });
  });
});

d('Idempotency-Key middleware (committed, stub routes)', () => {
  it('answers 409 while the first request is still running, then replays once it finished', async () => {
    const key = newKey();
    let open!: () => void;
    stub.gate = { promise: new Promise<void>((r) => { open = r; }), open };
    const runsBefore = stub.runs;
    const first = post('/it2326/slow', { n: 1 }, key);
    for (let i = 0; i < 50 && stub.runs === runsBefore; i++) await new Promise((r) => setTimeout(r, 20));
    expect(stub.runs).toBe(runsBefore + 1);

    const during = await post('/it2326/slow', { n: 1 }, key);
    expect(during.status).toBe(409);
    expect(during.body.code).toBe(IDEMPOTENCY_IN_FLIGHT);

    stub.gate.open();
    const done = await first;
    stub.gate = null;
    expect(done.status).toBe(201);
    const again = await post('/it2326/slow', { n: 1 }, key);
    expect(again).toMatchObject({ status: 201, replayed: true, body: done.body });
    expect(stub.runs).toBe(runsBefore + 1);
  });

  it('a 4xx releases the claim, so the corrected body runs with the same key', async () => {
    const key = newKey();
    const bad = await post('/it2326/echo', { fail: true }, key);
    expect(bad.status).toBe(400);
    expect(await real().idempotencyKey.count({ where: { userId: adminId, key } })).toBe(0);
    const fixed = await post('/it2326/echo', { fail: false, note: 'ok' }, key);
    expect(fixed.status).toBe(201);
    expect(fixed.replayed).toBe(false);
  });

  it('audits the first response only', async () => {
    const key = newKey();
    const first = await post('/it2326/echo', { note: 'audit' }, key);
    const second = await post('/it2326/echo', { note: 'audit' }, key);
    expect(second.replayed).toBe(true);
    expect(await real().auditLog.count({ where: { entityType: 'it2326', entityId: first.body.id } })).toBe(1);
  });

  it('keeps the first response when the handler answers again: client sees 201, one audit row, claim done', async () => {
    const key = newKey();
    const first = await post('/it2326/twice', { n: 1 }, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.id).toMatch(/^it2326-twice-/);
    expect(await real().auditLog.count({ where: { entityType: 'it2326', entityId: first.body.id } })).toBe(1);
    const stored = await real().idempotencyKey.findUniqueOrThrow({ where: { userId_key: { userId: adminId, key } } });
    expect(stored).toMatchObject({ status: 'done', responseStatus: 201, responseBody: { id: first.body.id } });
  });

  it('the same key and body with another query string is refused 422, not replayed', async () => {
    const key = newKey();
    const runsBefore = stub.runs;
    const preview = await post('/it2326/echo?preview=true', { note: 'q' }, key);
    expect(preview.status).toBe(201);
    const commit = await post('/it2326/echo', { note: 'q' }, key);
    expect(commit.status).toBe(422);
    expect(commit.body.code).toBe(IDEMPOTENCY_KEY_REUSED);
    expect(commit.replayed).toBe(false);
    const again = await post('/it2326/echo?preview=true', { note: 'q' }, key);
    expect(again).toMatchObject({ status: 201, replayed: true, body: { id: preview.body.id } });
    expect(stub.runs).toBe(runsBefore + 1);
  });

  it('stores secrets redacted and a response over 64 KB without its large field', async () => {
    const key = newKey();
    const first = await post('/it2326/echo', { note: 'secret' }, key);
    expect(first.body.password).toBe('hunter2');
    const stored = await real().idempotencyKey.findUniqueOrThrow({ where: { userId_key: { userId: adminId, key } } });
    expect(stored.responseBody).toMatchObject({ id: first.body.id, password: '[REDACTED]' });
    const replay = await post('/it2326/echo', { note: 'secret' }, key);
    expect(replay.body.password).toBe('[REDACTED]');

    const bigKey = newKey();
    const big = await post('/it2326/big', {}, bigKey);
    expect(big.body.blob).toHaveLength(70 * 1024);
    const bigRow = await real().idempotencyKey.findUniqueOrThrow({ where: { userId_key: { userId: adminId, key: bigKey } } });
    expect(bigRow.responseBody).toEqual({ id: big.body.id, truncated: true });
    const bigReplay = await post('/it2326/big', {}, bigKey);
    expect(bigReplay).toMatchObject({ status: 201, replayed: true, body: { id: big.body.id, truncated: true } });
  });

  it('boot marks inflight claims from before the process started abandoned; a retry is not run again (NEEDS_CHECK)', async () => {
    const startedAt = new Date();
    const oldKey = newKey();
    const newKeyValue = newKey();
    const { requestHash } = await import('../../middleware/idempotency');
    const hash = requestHash({ note: 'boot' });
    await real().idempotencyKey.create({ data: { userId: adminId, key: oldKey, method: 'POST', path: '/it2326/echo', requestHash: hash, status: 'inflight', createdAt: new Date(startedAt.getTime() - 60_000) } });
    await real().idempotencyKey.create({ data: { userId: adminId, key: newKeyValue, method: 'POST', path: '/it2326/echo', requestHash: hash, status: 'inflight', createdAt: new Date(startedAt.getTime() + 1_000) } });

    expect(await releaseOrphanedClaims(startedAt)).toBeGreaterThanOrEqual(1);
    expect((await real().idempotencyKey.findUniqueOrThrow({ where: { userId_key: { userId: adminId, key: oldKey } } })).status).toBe('abandoned');
    expect((await real().idempotencyKey.findUniqueOrThrow({ where: { userId_key: { userId: adminId, key: newKeyValue } } })).status).toBe('inflight');

    // The cut-off request may have committed before its claim was settled: the handler must not run again.
    const runsBefore = stub.runs;
    const retried = await post('/it2326/echo', { note: 'boot' }, oldKey);
    expect(retried.status).toBe(409);
    expect(retried.body.code).toBe(IDEMPOTENCY_NEEDS_CHECK);
    expect(stub.runs).toBe(runsBefore);
    expect((await real().idempotencyKey.findUniqueOrThrow({ where: { userId_key: { userId: adminId, key: oldKey } } })).status).toBe('abandoned');
    const blocked = await post('/it2326/echo', { note: 'boot' }, newKeyValue);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe(IDEMPOTENCY_IN_FLIGHT);
    expect(stub.runs).toBe(runsBefore);
  });
});
