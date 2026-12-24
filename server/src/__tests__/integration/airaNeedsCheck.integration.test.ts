/**
 * AIRA NeedsCheck (E7-R4, PR-8.C5, fixture year 2327) through a real Express chain over HTTP:
 * fake auth -> auditTrailMiddleware -> idempotencyMiddleware -> /api/fixed-assets and /api/approvals.
 * The approval loopback (mcp/execute.callHandler) is the real one, pointed at this server through
 * PORT, with its timeout shortened; a stub in front of the import route holds the answer after the
 * import committed, the way a handler slower than the timeout would.
 *
 * Every lib/prisma call runs inside one transaction that is always rolled back (claims, assets,
 * approval rows and audit rows all vanish).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as unknown, real: null as unknown, seq: 0 }));

vi.mock('../../lib/prisma', async () => {
  const actual = await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma');
  state.real = actual.prisma;
  const prisma = new Proxy({} as PrismaClient, {
    get: (_t, key: string) => {
      const tx = state.tx as Tx | null;
      if (!tx) {
        const value = (actual.prisma as unknown as Record<string, unknown>)[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(actual.prisma) : value;
      }
      if (key === '$transaction') {
        return async (fn: (t: Tx) => Promise<unknown>) => {
          const name = `it2327_${++state.seq}`;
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

// The loopback gives up after 15 s instead of 60 s, long enough for the 300 assets; the held import answers later.
vi.mock('../../mcp/constants', async () => ({
  ...(await vi.importActual<typeof import('../../mcp/constants')>('../../mcp/constants')),
  HANDLER_TIMEOUT_MS: 15_000,
}));

import { auditTrailMiddleware } from '../../middleware/auditTrail';
import { idempotencyMiddleware, releaseOrphanedClaims, requestHash } from '../../middleware/idempotency';
import { buildRequest } from '../../mcp/execute';
import type { AuthRequest } from '../../middleware/auth';
import fixedAssetsRouter from '../../routes/fixedAssets';
import approvalsRouter from '../../routes/approvals';
import { getTool } from '../../ai/registry';
import { verifyToken } from '../../utils/auth';
import { queueToolCall } from '../../mcp/queue';
import { AIRA_EXECUTION_IN_FLIGHT, AIRA_NEEDS_CHECK, RESOLVE_CHECK_AUDIT_ACTION, sweepStaleExecuting } from '../../mcp/needsCheck';
import { invalidatePermissionCache } from '../../services/permissionService';
import { createCapUser } from '../helpers/rbacFixture';
import { createAssetAccounts } from '../helpers/registerFixture';
import { createReportWorld, postReportJournal, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2327;
const COST = 1_200_000;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let server: http.Server;
let base: string;
let savedPort: string | undefined;

/** Stub in front of the import: how often the handler ran, and a gate that holds its answer. */
const stub = { runs: 0, answered: 0, gate: null as null | { promise: Promise<void>; open: () => void } };

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open };
}

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req: AuthRequest, _res: Response, next: NextFunction) => {
    const header = req.get('x-test-user');
    // The loopback signs its session itself: only that session may use the key of its request.
    if (header) {
      const { userId, role } = JSON.parse(header) as { userId: string; role: string };
      req.user = { userId, role };
    } else req.user = verifyToken(req.get('authorization')?.replace('Bearer ', '') ?? '') ?? undefined;
    next();
  });
  app.use('/api', auditTrailMiddleware);
  app.use('/api', idempotencyMiddleware);
  // Counts each run of the import and holds its (already committed) answer while a gate is set.
  app.use('/api/fixed-assets/import', (_req: AuthRequest, res: Response, next: NextFunction) => {
    stub.runs += 1;
    const send = res.json.bind(res);
    res.json = ((body: unknown) => {
      const held = stub.gate;
      void (held ? held.promise : Promise.resolve()).then(() => {
        stub.answered += 1;
        send(body);
      });
      return res;
    }) as Response['json'];
    next();
  });
  app.use('/api/fixed-assets', fixedAssetsRouter);
  app.use('/api/approvals', approvalsRouter);
  return app;
}

async function post(path: string, as: { userId: string; role: string }, body: unknown = {}) {
  const res = await fetch(`${base}/api${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': JSON.stringify(as) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const real = () => state.real as PrismaClient;
class RollbackSentinel extends Error {}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await real().$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

async function waitFor(check: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface Fixture { requester: { userId: string; role: string }; decider: { userId: string; role: string }; prefix: string; args: Record<string, unknown> }

/** A requester with AIRA, a decider with approvals edit + approval.decide who sees every request, and `count` assets to import that the ledger holds already. */
async function fixture(tx: Tx, count: number): Promise<Fixture> {
  const requester = await createCapUser(tx, [], { perms: { fixed_assets: 'edit' } });
  await tx.user.update({ where: { id: requester.userId }, data: { airaEnabled: true } });
  const decider = await createCapUser(tx, ['approval.decide', 'approval.view_all'], { perms: { approvals: 'edit' } });
  const w = await createReportWorld(tx, Y);
  const accounts = await createAssetAccounts(tx);
  await setCutoverDay(tx, `${Y}-01-01`);
  await postReportJournal(tx, w, { at: `${Y}-01-01`, lines: [
    { accountId: accounts.asset.id, debit: count * COST }, { accountId: w.accounts.capital.id, credit: count * COST },
  ] });
  const prefix = `IT${Y} ${tag()}`;
  const assets = Array.from({ length: count }, (_v, i) => ({
    name: `${prefix} #${i + 1}`, category: 'Peralatan', acquisitionDate: `${Y - 1}-12-01`, acquisitionCost: COST, openingAccumulated: 0, remainingMonths: 1,
    usefulLifeMonths: 1, assetAccountId: accounts.asset.id, depreciationAccountId: accounts.expense.id, accumulatedDepAccountId: accounts.accum.id,
  }));
  return { requester, decider, prefix, args: { acquisitionSource: 'OPENING', alreadyInGl: true, assets } };
}

async function queue(f: Fixture): Promise<string> {
  const { approvalId } = await queueToolCall({
    tool: getTool('fa_import')!,
    args: f.args,
    actor: { id: f.requester.userId, fullName: 'Uji AIRA', role: f.requester.role, airaJabatan: null },
    tokenName: `it${Y}`,
    channel: 'panel',
    intendedTwin: true,
  });
  return approvalId;
}

beforeAll(async () => {
  if (!hasDb) return;
  server = http.createServer(buildApp());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  savedPort = process.env.PORT;
  process.env.PORT = String(port);
});

afterAll(async () => {
  if (!hasDb) return;
  if (savedPort === undefined) delete process.env.PORT;
  else process.env.PORT = savedPort;
  await new Promise<void>((r) => server.close(() => r()));
});

d('AIRA NeedsCheck (E7-R4)', () => {
  it('a slow import: NeedsCheck, 300 assets; approve again refused; belum_tercatat then approve replays, still 300', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx, 300);
      const id = await queue(f);
      const countAssets = () => tx.fixedAsset.count({ where: { name: { startsWith: f.prefix } } });

      stub.runs = 0;
      stub.answered = 0;
      stub.gate = gate();
      const first = await post(`/approvals/requests/${id}/approve`, f.decider);
      expect(first.status, JSON.stringify(first.body)).toBe(409);
      expect(first.body.code).toBe(AIRA_NEEDS_CHECK);
      const req1 = await tx.approvalRequest.findUniqueOrThrow({ where: { id } });
      expect(req1.status).toBe('NeedsCheck');
      expect((req1.payload as { lastError?: string }).lastError).toBeTruthy();
      expect(stub.runs).toBe(1);
      expect(await countAssets()).toBe(300);
      // The approvers are told.
      expect(await tx.notification.count({ where: { title: 'Perlu Cek: Permintaan AIRA', metadata: { path: ['requestId'], equals: id } } })).toBeGreaterThan(0);

      // Approve, reject and revise all refuse a NeedsCheck request.
      for (const action of ['approve', 'reject', 'request-revision']) {
        const again = await post(`/approvals/requests/${id}/${action}`, f.decider, { notes: 'coba lagi dong' });
        expect(again.status, action).toBe(409);
      }
      // The requester may not resolve their own request.
      const self = await post(`/approvals/requests/${id}/resolve-check`, f.requester, { outcome: 'belum_tercatat' });
      expect(self.status).toBe(403);

      // The timed-out run still holds approval:<id> inflight: it may yet commit or fail, so neither
      // answer is accepted and the request stays NeedsCheck.
      for (const outcome of ['belum_tercatat', 'sudah_tercatat']) {
        const early = await post(`/approvals/requests/${id}/resolve-check`, f.decider, { outcome });
        expect(early.status, outcome).toBe(409);
        expect(early.body.code).toBe(AIRA_EXECUTION_IN_FLIGHT);
      }
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('NeedsCheck');
      expect(await tx.auditLog.count({ where: { action: RESOLVE_CHECK_AUDIT_ACTION, entityId: id } })).toBe(0);

      // The slow import answers at last; its claim is stored for replay.
      stub.gate.open();
      stub.gate = null;
      await waitFor(async () => (await tx.idempotencyKey.findUnique({ where: { userId_key: { userId: f.requester.userId, key: `approval:${id}` } } }))?.status === 'done', 'the claim to settle');

      const resolved = await post(`/approvals/requests/${id}/resolve-check`, f.decider, { outcome: 'belum_tercatat', notes: 'Belum terlihat di daftar' });
      expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
      expect(resolved.body).toMatchObject({ ok: true, status: 'Pending' });
      // A done claim is kept: the next approve replays it.
      expect(await tx.idempotencyKey.count({ where: { userId: f.requester.userId, key: `approval:${id}` } })).toBe(1);
      expect(await tx.auditLog.count({ where: { action: RESOLVE_CHECK_AUDIT_ACTION, entityId: id } })).toBe(1);

      const approved = await post(`/approvals/requests/${id}/approve`, f.decider);
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      expect(approved.body).toMatchObject({ ok: true, status: 'Approved' });
      expect(stub.runs).toBe(1);
      expect(await countAssets()).toBe(300);
      const done = await tx.approvalRequest.findUniqueOrThrow({ where: { id } });
      expect(done).toMatchObject({ status: 'Approved', approvedBy: f.decider.userId });
    });
  }, 60_000);

  it('an orphaned inflight claim: approve gets 409 IDEMPOTENCY_NEEDS_CHECK -> NeedsCheck; belum_tercatat -> approve runs the handler exactly once', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx, 3);
      const id = await queue(f);
      const countAssets = () => tx.fixedAsset.count({ where: { name: { startsWith: f.prefix } } });

      // A process died in the middle of the handler: its claim is still inflight, and boot marks it abandoned.
      const past = new Date(Date.now() - 10 * 60_000);
      await tx.idempotencyKey.create({
        data: { userId: f.requester.userId, key: `approval:${id}`, method: 'POST', path: '/fixed-assets/import', requestHash: requestHash(buildRequest(getTool('fa_import')!, f.args).body), status: 'inflight', createdAt: past, updatedAt: past },
      });
      expect(await releaseOrphanedClaims(new Date(Date.now() - 60_000))).toBeGreaterThanOrEqual(1);

      stub.runs = 0;
      stub.gate = null;
      const first = await post(`/approvals/requests/${id}/approve`, f.decider);
      expect(first.status, JSON.stringify(first.body)).toBe(409);
      expect(first.body.code).toBe(AIRA_NEEDS_CHECK);
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('NeedsCheck');
      expect(stub.runs).toBe(0);
      // The middleware answered NEEDS_CHECK, not a plain 4xx that would have returned it to Pending.
      const payload = (await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).payload as { lastError?: string };
      expect(payload.lastError).toContain('terputus');

      const resolved = await post(`/approvals/requests/${id}/resolve-check`, f.decider, { outcome: 'belum_tercatat' });
      expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
      expect(await tx.idempotencyKey.count({ where: { userId: f.requester.userId, key: `approval:${id}` } })).toBe(0);

      const approved = await post(`/approvals/requests/${id}/approve`, f.decider);
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      expect(approved.body).toMatchObject({ ok: true, status: 'Approved' });
      expect(stub.runs).toBe(1);
      expect(await countAssets()).toBe(3);
    });
  }, 60_000);

  it('sudah_tercatat approves without running the call again, with an audit row', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx, 2);
      const id = await queue(f);
      await tx.approvalRequest.update({ where: { id }, data: { status: 'NeedsCheck' } });
      stub.runs = 0;
      const bad = await post(`/approvals/requests/${id}/resolve-check`, f.decider, { outcome: 'mungkin' });
      expect(bad.status).toBe(400);
      const res = await post(`/approvals/requests/${id}/resolve-check`, f.decider, { outcome: 'sudah_tercatat', notes: 'Sudah ada FA di daftar' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ ok: true, status: 'Approved' });
      expect(stub.runs).toBe(0);
      expect(await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Approved', approvedBy: f.decider.userId, notes: 'Sudah ada FA di daftar' });
      const audit = await tx.auditLog.findFirstOrThrow({ where: { action: RESOLVE_CHECK_AUDIT_ACTION, entityId: id } });
      expect(audit).toMatchObject({ userId: f.decider.userId, entityType: 'approvals' });
      expect(audit.newValues).toMatchObject({ outcome: 'sudah_tercatat', status: 'Approved', tool: 'fa_import' });
      // No claim of this approval's key: nothing to link.
      expect(await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ documentId: null, documentNumber: null });
      // Already decided: a second resolve is a stale 409; an unknown id is 404.
      expect((await post(`/approvals/requests/${id}/resolve-check`, f.decider, { outcome: 'belum_tercatat' })).status).toBe(409);
      expect((await post('/approvals/requests/00000000-0000-4000-8000-000000000000/resolve-check', f.decider, { outcome: 'belum_tercatat' })).status).toBe(404);
    });
  }, 60_000);

  it('sudah_tercatat over a done claim links the document its stored answer names', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx, 1);
      const id = await queue(f);
      await tx.approvalRequest.update({ where: { id }, data: { status: 'NeedsCheck' } });
      // The timed-out run committed later and its answer was stored for replay.
      await tx.idempotencyKey.create({
        data: {
          userId: f.requester.userId, key: `approval:${id}`, method: 'POST', path: '/fixed-assets/import',
          requestHash: requestHash(buildRequest(getTool('fa_import')!, f.args).body), status: 'done',
          responseStatus: 201, responseBody: { id: `doc-${Y}-1`, number: `FA-${Y}-0001` },
        },
      });
      stub.runs = 0;
      const res = await post(`/approvals/requests/${id}/resolve-check`, f.decider, { outcome: 'sudah_tercatat' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(stub.runs).toBe(0);
      expect(await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: 'Approved', documentId: `doc-${Y}-1`, documentNumber: `FA-${Y}-0001`,
      });
    });
  }, 60_000);

  it('boot sweep: Executing from before the process started -> NeedsCheck; one claimed since stays', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx, 1);
      const boot = new Date();
      const oldId = await queue(f);
      const newId = await queue(f);
      const legacyId = await queue(f);
      const mark = (rid: string, since: string | null) => tx.$executeRaw`
        UPDATE approval_requests SET status = 'Executing',
               payload = CASE WHEN ${since}::text IS NULL THEN payload ELSE payload || jsonb_build_object('executingSince', ${since}::text) END
         WHERE id = ${rid}`;
      await mark(oldId, new Date(boot.getTime() - 5 * 60_000).toISOString());
      await mark(newId, new Date(boot.getTime() + 1_000).toISOString());
      await mark(legacyId, null);

      expect(await sweepStaleExecuting(boot)).toBeGreaterThanOrEqual(2);
      const status = async (rid: string) => (await tx.approvalRequest.findUniqueOrThrow({ where: { id: rid } })).status;
      expect(await status(oldId)).toBe('NeedsCheck');
      expect(await status(legacyId)).toBe('NeedsCheck');
      expect(await status(newId)).toBe('Executing');
      const swept = (await tx.approvalRequest.findUniqueOrThrow({ where: { id: oldId } })).payload as { lastError?: string; tool?: string };
      expect(swept).toMatchObject({ tool: 'fa_import' });
      expect(swept.lastError).toContain('dimulai ulang');
    });
  }, 60_000);
});
