import type { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { verifyToken, type TokenPayload } from '../utils/auth';

/** Requests per address and minute on /api. */
export const API_LIMIT_PER_MIN = 300;
/**
 * Tool calls per MCP token, client address and minute. The token's own limit at /mcp counts one HTTP
 * request, which may carry up to 100 calls, so this is the only limit that counts each call. Keep it
 * above API_LIMIT_PER_MIN, the limit these calls shared with the screens before they were separated.
 */
export const MCP_LOOPBACK_LIMIT_PER_MIN = 1200;

/**
 * The claims of a tool call the MCP layer loops back to /api (mcp/execute.ts), else null: it carries
 * a short-lived JWT marked `via: 'mcp'` that only this server can sign. Headers prove nothing here.
 * authMiddleware prefers the session cookie, so a request that has one does not run as that JWT and
 * counts as a normal request.
 */
function mcpLoopback(req: Request): TokenPayload | null {
  const header = req.headers.authorization;
  if (req.cookies?.token || !header?.startsWith('Bearer ')) return null;
  const claims = verifyToken(header.substring(7));
  return claims?.via === 'mcp' ? claims : null;
}

/** One limiter, two kinds of buckets: the agent's calls and the screens do not use up each other's. */
export const apiRateLimit = rateLimit({
  windowMs: 60_000,
  limit: (req) => (mcpLoopback(req) ? MCP_LOOPBACK_LIMIT_PER_MIN : API_LIMIT_PER_MIN),
  keyGenerator: (req) => {
    const address = ipKeyGenerator(req.ip ?? '');
    const claims = mcpLoopback(req);
    return claims ? `mcp:${claims.mcpToken ?? ''}:${address}` : address;
  },
  standardHeaders: true,
  legacyHeaders: false,
});
