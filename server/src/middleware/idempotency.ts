import { createHash, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import type { Response, NextFunction } from 'express';
import type { AuthRequest } from './auth';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { redactForStorage } from '../utils/redact';
import { unsettledRouteKeys } from '../mcp/callLog';
import { approvalIdempotencyKey } from '../mcp/constants';

// Idempotency-Key (E7-R3, owner decision #29): global and opt-in. A non-GET /api request that
// carries the header claims (user, key) in idempotency_keys before the handler runs, outside any
// document transaction (a claim written inside one would vanish on rollback). A 2xx answer is
// stored, redacted and capped, and replayed to a retry with the same body; a retry while the first
// still runs gets 409, the same key with another body or route 422. A 4xx/5xx deletes the claim so
// the corrected form can be sent again with its key. The server runs as one instance, so a claim
// still inflight from before this process started was cut off by a restart: boot marks it
// abandoned. The cut may have come after the handler committed and before the claim was settled,
// so an abandoned claim never runs the handler again: it answers 409 IDEMPOTENCY_NEEDS_CHECK and
// the caller checks the data first (a reopened form sends a new key; AIRA's resolve-check
// `belum_tercatat` deletes the claim). Shutdown drains pending settles to keep that window small.
// Mounted after auditTrailMiddleware: a replay sets res.locals.idempotentReplay so it is not audited twice.

export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const IDEMPOTENCY_KEY_INVALID = 'IDEMPOTENCY_KEY_INVALID';
export const IDEMPOTENCY_IN_FLIGHT = 'IDEMPOTENCY_IN_FLIGHT';
export const IDEMPOTENCY_KEY_REUSED = 'IDEMPOTENCY_KEY_REUSED';
export const IDEMPOTENCY_NEEDS_CHECK = 'IDEMPOTENCY_NEEDS_CHECK';

/** Stored response bodies above this size lose their largest fields (replayed in that compact form, see storedBody). */
export const MAX_STORED_BODY_BYTES = 64 * 1024;
/** Claims older than this are purged by the scheduler, except a proof that is still needed (purgeExpiredIdempotencyKeys). */
export const RETENTION_DAYS = 7;

const KEY_RE = /^[A-Za-z0-9:._-]{1,200}$/;
/** Keys Entaris gives the calls it makes for an agent (mcp/callLog.routeKeyOf). */
const AGENT_CALL_KEY_RE = /^mcp(-auto)?:/;
const CLAIMED_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Posting routes (path below /api) that should carry a key. During the transition a request to
 * one of them without the header still runs and is only logged; a later PR makes the key required.
 */
const POSTING_ROUTES: readonly RegExp[] = [
  /^\/payments$/,
  /^\/(customer|vendor)-deposits\/apply$/,
  /^\/(customer|vendor)-deposits\/[^/]+\/refund$/,
  // Documents without a journal: a double click made two of them (audit 27).
  /^\/(sales-orders|purchase-orders|quotations|proforma-invoices|payment-requests)$/,
  /^\/sales-orders\/[^/]+\/generate-do$/,
  /^\/stock-opname$/,
  /^\/goods-receipts$/,
  /^\/sales\/invoices$/,
  /^\/purchase\/invoices$/,
  /^\/purchase\/invoices\/[^/]+\/revise-price$/,
  /^\/purchase\/returns$/,
  /^\/purchase\/returns\/[^/]+\/cancel$/,
  /^\/journals$/,
  /^\/delivery-orders$/,
  /^\/delivery-orders\/from-invoice\/[^/]+$/,
  /^\/temporary-delivery-notes$/,
  /^\/sales-returns$/,
  /^\/inventory\/production-runs$/,
  /^\/inventory\/production-runs\/drafts\/[^/]+\/post$/,
  /^\/inventory\/movements$/,
  /^\/stock-transfers$/,
  /^\/stock-opname\/drafts\/[^/]+\/post$/,
  /^\/fixed-assets$/,
  /^\/fixed-assets\/import$/,
  /^\/fixed-assets\/confirm-legacy$/,
  /^\/fixed-assets\/depreciate-bulk$/,
  /^\/fixed-assets\/[^/]+\/(depreciate|depreciation\/arrears|dispose|confirm-legacy)$/,
  /^\/cash-book-drafts\/[^/]+\/post$/,
  /^\/payment-requests\/[^/]+\/pay$/,
  /^\/payment-requests\/[^/]+\/settlement\/post$/,
  /^\/payment-requests\/advances\/openings$/,
  /^\/payment-requests\/eam\/[^/]+\/[^/]+\/pay$/,
  /^\/project-guarantees$/,
  /^\/project-guarantees\/[^/]+\/settle$/,
  /^\/recurring\/[^/]+\/(execute|catch-up)$/,
  /^\/ga\/vehicle\/assets\/[^/]+\/services$/,
  /^\/ga\/vehicle\/assets\/[^/]+\/services\/[^/]+\/journal$/,
];

/** The path below /api without query string or trailing slash. */
export function apiPath(originalUrl: string): string {
  return originalUrl.split('?')[0].replace(/\/+$/, '').replace(/^\/api(?=\/|$)/, '');
}

export function isPostingRoute(method: string, path: string): boolean {
  return method === 'POST' && POSTING_ROUTES.some((re) => re.test(path));
}

/** JSON with object keys sorted at every level, so key order does not change the hash. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Hash of what the request asks for: the body and, when present, the query string, which the path
 * comparison leaves out (`?preview=true` and the commit on the same route must not share a replay).
 */
export function requestHash(body: unknown, query?: Record<string, unknown>): string {
  const payload = !query || Object.keys(query).length === 0 ? canonicalJson(body) : canonicalJson({ body, query });
  return createHash('sha256').update(payload).digest('hex');
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? 'null', 'utf8');

/**
 * The body kept for replay: redacted, and above the cap without its largest fields, marked
 * `truncated`. The document id and the small fields (counts, totals, message, numbers) stay, so a
 * replay of a large run still says what was posted.
 */
export function storedBody(body: unknown): Prisma.InputJsonValue {
  const redacted = (redactForStorage(body) ?? null) as Prisma.InputJsonValue;
  if (jsonBytes(redacted) <= MAX_STORED_BODY_BYTES) return redacted;
  const isRecord = redacted !== null && typeof redacted === 'object' && !Array.isArray(redacted);
  const id = isRecord ? (redacted as { id?: unknown }).id : undefined;
  const marks = { id: typeof id === 'string' || typeof id === 'number' ? String(id) : null, truncated: true };
  if (!isRecord) return marks;

  // Smallest first until the cap is reached; + 1 byte for the comma between two fields.
  const fields = Object.entries(redacted as Record<string, Prisma.InputJsonValue>)
    .filter(([key, value]) => !(key in marks) && value !== undefined)
    .map(([key, value]) => ({ key, value, bytes: jsonBytes({ [key]: value }) + 1 }))
    .sort((a, b) => a.bytes - b.bytes);
  let used = jsonBytes(marks);
  const kept = fields.filter(({ bytes }) => {
    used += bytes;
    return used <= MAX_STORED_BODY_BYTES;
  });
  return { ...Object.fromEntries(kept.map(({ key, value }) => [key, value])), ...marks };
}

type Claim =
  | { kind: 'claimed'; id: string }
  | { kind: 'replay'; status: number; body: unknown }
  | { kind: 'inflight' }
  | { kind: 'needsCheck' }
  | { kind: 'mismatch' };

interface ClaimInput { userId: string; key: string; method: string; path: string; hash: string }

/**
 * Claims (user, key). INSERT ... ON CONFLICT DO NOTHING rather than catching P2002, so a lost race
 * never aborts the surrounding connection's transaction (tests run the chain inside one).
 */
async function claim(input: ClaimInput): Promise<Claim> {
  const id = randomUUID();
  const now = new Date();
  const { count } = await prisma.idempotencyKey.createMany({
    data: [{ id, userId: input.userId, key: input.key, method: input.method, path: input.path, requestHash: input.hash, status: 'inflight', createdAt: now, updatedAt: now }],
    skipDuplicates: true,
  });
  if (count === 1) return { kind: 'claimed', id };

  const existing = await prisma.idempotencyKey.findUnique({ where: { userId_key: { userId: input.userId, key: input.key } } });
  // Deleted between the two statements (its request failed): the caller may simply retry.
  if (!existing) return { kind: 'inflight' };
  if (existing.requestHash !== input.hash || existing.method !== input.method || existing.path !== input.path) return { kind: 'mismatch' };
  if (existing.status === 'done') return { kind: 'replay', status: existing.responseStatus ?? 200, body: existing.responseBody };
  // Cut off by a restart, possibly after its handler committed: never run it a second time.
  if (existing.status === 'abandoned') return { kind: 'needsCheck' };
  return { kind: 'inflight' };
}

/** Settles still running, so shutdown can wait for them (see drainPendingSettles). */
const pendingSettles = new Set<Promise<void>>();

/** Settles a claim from the response: 2xx stores it for replay, anything else releases the key. */
async function settle(id: string, status: number, body: Prisma.InputJsonValue | null, route: string): Promise<void> {
  const pending = settleClaim(id, status, body, route);
  pendingSettles.add(pending);
  try {
    await pending;
  } finally {
    pendingSettles.delete(pending);
  }
}

async function settleClaim(id: string, status: number, body: Prisma.InputJsonValue | null, route: string): Promise<void> {
  try {
    if (status >= 200 && status < 300) {
      await prisma.idempotencyKey.update({
        where: { id },
        data: { status: 'done', responseStatus: status, responseBody: body ?? Prisma.DbNull },
      });
    } else {
      await prisma.idempotencyKey.deleteMany({ where: { id } });
    }
  } catch (err) {
    // The claim stays inflight: retries get 409, and after a restart 409 NEEDS_CHECK, never a second posting.
    logger.error({ err, claimId: id, route, status }, 'Idempotency claim could not be settled');
  }
}

/**
 * Keys Entaris makes itself are left to the calls they belong to: a claim under one is later read as
 * the proof that this call ran (mcp/requestFate, mcp/needsCheck, mcp/retry).
 */
function mayUseKey(key: string, user: NonNullable<AuthRequest['user']>): boolean {
  if (key.startsWith(approvalIdempotencyKey(''))) {
    return user.via === 'mcp' && !!user.mcpApprovalId && key === approvalIdempotencyKey(user.mcpApprovalId);
  }
  return user.via === 'mcp' || !AGENT_CALL_KEY_RE.test(key);
}

export const idempotencyMiddleware = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const user = req.user;
  if (!user || !CLAIMED_METHODS.has(req.method)) return next();
  const path = apiPath(req.originalUrl);
  const header = req.get(IDEMPOTENCY_HEADER);

  if (header === undefined) {
    if (isPostingRoute(req.method, path)) {
      logger.info({ route: `${req.method} ${path}`, userId: user.userId, via: user.via ?? null, requestId: res.locals.requestId }, 'Posting request without Idempotency-Key');
    }
    return next();
  }
  if (!KEY_RE.test(header)) {
    return res.status(400).json({ error: 'Idempotency-Key tidak valid: 1-200 karakter huruf, angka, titik dua, titik, garis bawah, atau tanda hubung.', code: IDEMPOTENCY_KEY_INVALID });
  }
  if (!mayUseKey(header, user)) {
    return res.status(400).json({ error: 'Idempotency-Key berawalan approval:, mcp:, atau mcp-auto: hanya dipakai Entaris sendiri. Pakai kunci lain.', code: IDEMPOTENCY_KEY_INVALID });
  }
  // Multipart bodies are not parsed yet here, so their hash would not tell two uploads apart.
  if (req.is('multipart/form-data')) return next();

  const route = `${req.method} ${path}`;
  let result: Claim;
  try {
    result = await claim({ userId: user.userId, key: header, method: req.method, path, hash: requestHash(req.body, req.query as Record<string, unknown>) });
  } catch (err) {
    return next(err);
  }

  if (result.kind === 'mismatch') {
    return res.status(422).json({ error: 'Idempotency-Key ini sudah dipakai untuk permintaan lain. Buka ulang form lalu kirim lagi.', code: IDEMPOTENCY_KEY_REUSED });
  }
  if (result.kind === 'inflight') {
    return res.status(409).json({ error: 'Permintaan yang sama masih diproses. Tunggu sebentar lalu muat ulang data.', code: IDEMPOTENCY_IN_FLIGHT });
  }
  if (result.kind === 'needsCheck') {
    logger.warn({ route, userId: user.userId, requestId: res.locals.requestId }, 'Idempotency claim abandoned by a restart; not run again');
    return res.status(409).json({ error: 'Permintaan dengan key ini terputus sebelum selesai dan mungkin sudah tercatat. Muat ulang data dan periksa sebelum mengirim lagi.', code: IDEMPOTENCY_NEEDS_CHECK });
  }
  if (result.kind === 'replay') {
    res.locals.idempotentReplay = true;
    res.setHeader('Idempotent-Replayed', 'true');
    logger.info({ route, userId: user.userId, requestId: res.locals.requestId }, 'Idempotent replay');
    if (result.body === null || result.body === undefined) return res.status(result.status).end();
    return res.status(result.status).json(result.body);
  }

  const claimId = result.id;
  let settled = false;
  const innerJson = res.json.bind(res);
  res.json = function (body) {
    if (settled) {
      // The first res.json wins, as in auditTrail: a later status(500).json(...) from an error handler
      // must not replace the held response of a committed posting (nor skip its audit row).
      logger.warn({ route, requestId: res.locals.requestId }, 'Extra res.json after the idempotent response was held; ignored');
      return res;
    }
    const status = res.statusCode;
    // Serialised before the response is marked held: a body that cannot be stored (BigInt, a cycle)
    // throws here and the error handler's 500 still goes through this wrapper and releases the claim.
    const kept = status >= 200 && status < 300 ? storedBody(body) : null;
    settled = true;
    // Held until the claim is settled, so a client that saw this response replays it on retry.
    void settle(claimId, status, kept, route).then(() => {
      res.statusCode = status;
      innerJson(body);
    });
    return res;
  };
  // Responses sent without res.json (send/end/204): stored without a body, replayed as status only.
  res.on('finish', () => {
    if (settled) return;
    settled = true;
    void settle(claimId, res.statusCode, null, route);
  });
  next();
};

/**
 * Shutdown: waits up to timeoutMs for claims still being settled, so a request whose handler
 * already committed is not left inflight (and then abandoned) by the exit.
 */
export async function drainPendingSettles(timeoutMs: number): Promise<void> {
  if (pendingSettles.size === 0) return;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
  await Promise.race([Promise.allSettled([...pendingSettles]).then(() => undefined), timeout]);
  clearTimeout(timer);
}

/**
 * Boot: claims still inflight from before this process started belong to a request a restart cut
 * off, perhaps after its handler committed. Marks them abandoned: a retry with that key gets
 * 409 IDEMPOTENCY_NEEDS_CHECK instead of the plain inflight 409, and never runs the handler again.
 */
export async function releaseOrphanedClaims(processStartedAt: Date): Promise<number> {
  const { count } = await prisma.idempotencyKey.updateMany({
    where: { status: 'inflight', createdAt: { lt: processStartedAt } },
    data: { status: 'abandoned' },
  });
  if (count > 0) logger.warn({ released: count }, 'Released idempotency claims left inflight by a previous process');
  return count;
}

/** Claims from before `cutoff` of AIRA requests that exist and are not Approved. */
async function openApprovalKeys(cutoff: Date): Promise<string[]> {
  const prefix = approvalIdempotencyKey('');
  const claims = await prisma.idempotencyKey.findMany({ where: { createdAt: { lt: cutoff }, key: { startsWith: prefix } }, select: { key: true } });
  if (claims.length === 0) return [];
  const requests = await prisma.approvalRequest.findMany({
    where: { id: { in: claims.map((c) => c.key.slice(prefix.length)) }, status: { not: 'Approved' } }, select: { id: true },
  });
  return requests.map((r) => approvalIdempotencyKey(r.id));
}

/**
 * Scheduler: deletes claims older than RETENTION_DAYS. The claim of an agent's call is the only proof
 * that it ran, so it stays as long as something can ask for that (mcp/requestFate, mcp/retry): the
 * AIRA request it belongs to exists and is not Approved (a closed one may still be named by
 * `menggantikan`), or nobody has settled the outcome of the call.
 */
export async function purgeExpiredIdempotencyKeys(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const { count } = await prisma.idempotencyKey.deleteMany({
    where: { createdAt: { lt: cutoff }, key: { notIn: [...(await openApprovalKeys(cutoff)), ...(await unsettledRouteKeys())] } },
  });
  return count;
}
