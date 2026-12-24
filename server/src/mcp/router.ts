// Stateless Streamable HTTP endpoint `/mcp`, mounted before the /api auth/CSRF/audit stack; it
// authenticates itself. Gate order: token, kill switch, rate limit, one person per request, actor, SDK.

import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { logger } from '../lib/logger';
import { isAiraOn } from '../services/airaKillSwitch';
import { MCP_BODY_LIMIT } from './constants';
import { claimedUid } from './assertion';
import { recordCall } from './callLog';
import { resolveActor, resolveCloudActor, type ActorContext } from './context';
import { activeOauth, resourceMetadataUrl } from './oauth/metadata';
import { checkRate, countWrongToken } from './rateLimit';
import { buildActorServer, buildAnonymousServer, isCompactMode } from './server';
import { authenticateBearer, touchToken } from './tokenService';
import { wellKnownNotFound } from './wellKnown';

/** Kunci argumen tools/call untuk membawa actor assertion bila klien tak bisa mengatur header per panggilan. */
export const ARG_ACTOR_KEY = '_entaris_actor';
export const ARG_ACTOR_SIG_KEY = '_entaris_actor_sig';

interface EmbeddedAssertion {
  payload: string;
  sig: string;
}

/**
 * Some MCP clients only send static headers, so the assertion may ride in `params.arguments`
 * (stripped before the tool runs). Same HMAC, TTL and single-use nonce checks as the header.
 */
export function extractEmbeddedAssertion(body: unknown): EmbeddedAssertion | null {
  const items = Array.isArray(body) ? body : [body];
  let found: EmbeddedAssertion | null = null;
  for (const m of items) {
    const args = (m as { params?: { arguments?: Record<string, unknown> } } | null)?.params?.arguments;
    if (!args || typeof args !== 'object') continue;
    const payload = args[ARG_ACTOR_KEY];
    const sig = args[ARG_ACTOR_SIG_KEY];
    if (typeof payload === 'string' && typeof sig === 'string' && !found) found = { payload, sig };
    delete args[ARG_ACTOR_KEY]; // selalu dibuang: tak boleh bocor ke handler/hash argumen
    delete args[ARG_ACTOR_SIG_KEY];
  }
  return found;
}

/**
 * True when one request carries calls of two different people. All of its calls run as ONE actor, so
 * the second person's transactions would be recorded under the first one's name. Reads what the
 * assertions name without trusting it: the answer is only ever a refusal. A call without an identity
 * of its own names nobody and follows the request's; for a single call the header wins over the
 * arguments.
 */
export function namesTwoPeople(body: unknown, headerPayload: string | undefined): boolean {
  const items = Array.isArray(body) ? body : [body];
  const people = new Set<string>();
  const add = (payload: string | undefined) => {
    const uid = payload === undefined ? null : claimedUid(payload);
    if (uid !== null) people.add(uid);
  };
  for (const m of items) {
    const payload = (m as { params?: { arguments?: Record<string, unknown> } } | null)?.params?.arguments?.[ARG_ACTOR_KEY];
    if (typeof payload === 'string') add(payload);
  }
  if (methodsOf(body).filter((x) => x === 'tools/call').length > 1) add(headerPayload);
  return people.size > 1;
}

/** True when a call carries identity keys that extractEmbeddedAssertion cannot use as a pair. */
function hasIncompleteIdentity(body: unknown): boolean {
  const items = Array.isArray(body) ? body : [body];
  return items.some((m) => {
    const args = (m as { params?: { arguments?: Record<string, unknown> } } | null)?.params?.arguments;
    const values = [args?.[ARG_ACTOR_KEY], args?.[ARG_ACTOR_SIG_KEY]];
    return values.some((v) => v !== undefined && v !== null) && values.some((v) => typeof v !== 'string');
  });
}

const DEAD_TOKEN_CODES = new Set<unknown>(['token_invalid', 'token_revoked', 'token_expired', 'oauth_token_invalid', 'oauth_token_expired', 'oauth_grant_revoked']);
const OAUTH_UNKNOWN = 'oauth_token_invalid';
/** Unknown tokens, which are what a guesser sends. */
const WRONG_TOKEN_CODES = new Set<string>(['token_invalid', OAUTH_UNKNOWN]);

function rpcError(res: Response, status: number, code: number, message: string, data?: Record<string, unknown>, metadataUrl?: string) {
  if (status === 401) {
    const dead = DEAD_TOKEN_CODES.has(data?.code) ? ', error="invalid_token"' : '';
    res.setHeader('WWW-Authenticate', `Bearer realm="entaris-mcp"${dead}${metadataUrl ? `, resource_metadata="${metadataUrl}"` : ''}`);
  }
  return res.status(status).json({ jsonrpc: '2.0', error: { code, message, ...(data ? { data } : {}) }, id: null });
}

function methodsOf(body: unknown): string[] {
  const items = Array.isArray(body) ? body : [body];
  return items.map((m) => (m && typeof m === 'object' && typeof (m as { method?: unknown }).method === 'string' ? (m as { method: string }).method : ''));
}

const router = Router();

// OpenID discovery also looks below the endpoint itself.
router.use('/.well-known', wellKnownNotFound);

router.use(express.json({ limit: MCP_BODY_LIMIT }));

// Body terlalu besar / bukan JSON → galat JSON-RPC (bukan HTML/500 generik).
router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  const e = err as { type?: string; status?: number };
  if (e?.type === 'entity.too.large') return rpcError(res, 413, -32600, `Body permintaan melebihi batas ${MCP_BODY_LIMIT}.`, { code: 'payload_too_large' });
  if (e?.type === 'entity.parse.failed') return rpcError(res, 400, -32700, 'Body bukan JSON yang valid.', { code: 'parse_error' });
  return next(err);
});

// Cek jangkauan tanpa auth (tidak membocorkan apa pun selain bahwa layanan hidup).
router.get('/health', (_req, res) => res.json({ status: 'ok', service: 'entaris-mcp', transport: 'streamable-http', stateless: true }));

// Stateless: tidak ada stream SSE server→klien maupun session untuk dihentikan.
router.get('/', (_req, res) => rpcError(res, 405, -32000, 'Metode tidak didukung: endpoint MCP ini stateless, gunakan POST.', { code: 'method_not_allowed' }));
router.delete('/', (_req, res) => rpcError(res, 405, -32000, 'Metode tidak didukung: tidak ada session untuk dihentikan (stateless).', { code: 'method_not_allowed' }));

router.post('/', async (req: Request, res: Response) => {
  const started = Date.now();
  try {
    const auth = await authenticateBearer(req.headers.authorization);
    if (!auth.ok) {
      // Counted after the lookup, so a valid token from the same address always gets through.
      const wrong = WRONG_TOKEN_CODES.has(auth.code) ? countWrongToken(req.socket.remoteAddress) : null;
      const overLimit = !!wrong && !wrong.ok;
      const oauth = await activeOauth();
      // The access token of a connection is unknown once it was cleaned up, and its client renews on a 401
      // only. So while the feature is on it gets one over the limit too, without a line in the log.
      if (overLimit && !(oauth && auth.code === OAUTH_UNKNOWN)) {
        res.setHeader('Retry-After', String(wrong.retryAfterSec));
        return rpcError(res, 429, -32003, `Terlalu banyak percobaan token MCP yang salah dari alamat ini. Periksa tokennya, lalu coba lagi dalam ${wrong.retryAfterSec} detik.`, { code: 'token_attempts_limited', retryAfterSec: wrong.retryAfterSec });
      }
      // Server log only: mcp_call_logs needs a known token. Attempts over the limit are not logged one by one.
      if (!overLimit) logger.warn({ code: auth.code, ip: req.ip, socketAddress: req.socket.remoteAddress, ...(wrong?.remaining === 0 ? { limitReached: true } : {}) }, 'MCP: autentikasi token gagal');
      return rpcError(res, 401, -32001, auth.message, { code: auth.code }, oauth ? resourceMetadataUrl(oauth) : undefined);
    }
    const { token, connection } = auth;

    if (!(await isAiraOn())) {
      await recordCall({ tokenId: token.id, tool: '(gate)', risk: 'read', argsHash: '', decision: 'denied', httpStatus: 503, durationMs: Date.now() - started, error: 'agentic_disabled' });
      return rpcError(res, 503, -32002, 'Layanan AIRA sedang dinonaktifkan oleh admin (kill switch). Coba lagi nanti.', { code: 'agentic_disabled' });
    }

    const rate = checkRate(token.id, token.rateLimitPerMin);
    if (!rate.ok) {
      logger.warn({ token: token.name, ip: req.ip }, 'MCP: rate limit terlampaui');
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      return rpcError(res, 429, -32003, `Terlalu banyak permintaan (batas ${token.rateLimitPerMin}/menit). Coba lagi dalam ${rate.retryAfterSec} detik.`, { code: 'rate_limited', retryAfterSec: rate.retryAfterSec });
    }
    touchToken(token.id, req.ip);

    const methods = methodsOf(req.body);
    const compact = isCompactMode(req.headers, req.query);
    // tools/list mode ringkas hanya memuat definisi meta-tool statis → tak perlu aktor
    // (klien dengan header statis dapat menemukan tool tanpa assertion).
    const needsActor = methods.some((m) => m === 'tools/call' || (m === 'tools/list' && !compact));
    const headerActor = req.headers['x-entaris-actor'];
    const hasHeaderAssertion = headerActor !== undefined || req.headers['x-entaris-actor-sig'] !== undefined;
    if (namesTwoPeople(req.body, Array.isArray(headerActor) ? headerActor[0] : headerActor)) {
      // Before any nonce is spent: the same signed calls can be sent again, one person per request.
      await recordCall({ tokenId: token.id, tool: '(auth)', risk: 'read', argsHash: '', decision: 'denied', httpStatus: 400, durationMs: Date.now() - started, error: 'actor_mixed' });
      logger.warn({ token: token.name, code: 'actor_mixed', ip: req.ip }, 'MCP: aktor ditolak');
      return rpcError(res, 400, -32600, 'Kiriman ini memuat panggilan dari lebih dari satu orang, jadi tidak ada yang dijalankan. Kirim panggilan tiap orang dalam permintaan terpisah.', { code: 'actor_mixed' });
    }
    const incomplete = hasIncompleteIdentity(req.body);
    const embedded = extractEmbeddedAssertion(req.body);
    const headers = embedded && !hasHeaderAssertion
      ? { ...req.headers, 'x-entaris-actor': embedded.payload, 'x-entaris-actor-sig': embedded.sig }
      : req.headers;
    const who = connection
      ? await resolveCloudActor(connection, token, hasHeaderAssertion || !!embedded || incomplete)
      : await resolveActor(headers, token, needsActor);
    if (!who.ok) {
      await recordCall({ tokenId: token.id, tool: '(auth)', risk: 'read', argsHash: '', decision: 'denied', httpStatus: who.status, durationMs: Date.now() - started, error: who.code });
      logger.warn({ token: token.name, code: who.code, ip: req.ip }, 'MCP: aktor ditolak');
      return rpcError(res, who.status, -32001, who.message, { code: who.code });
    }

    const actor: ActorContext | null = who.actor;
    if (incomplete && actor && !actor.viaAssertion) {
      // Accepted as before, but the client meant to name someone: its signing step probably failed.
      logger.warn({ token: token.name, code: 'actor_incomplete', ip: req.ip }, 'MCP: identitas di argumen tidak lengkap, panggilan dijalankan sebagai aktor default');
    }
    const server = actor
      ? buildActorServer({ ctx: { token, actor, clientIp: req.ip }, compact })
      : buildAnonymousServer(compact);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    logger.error({ err }, 'MCP: request gagal');
    if (!res.headersSent) rpcError(res, 500, -32603, 'Kesalahan internal pada layanan MCP.', { code: 'internal_error' });
  }
});

export default router;
