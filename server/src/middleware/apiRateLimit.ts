import type { Request } from 'express';
import rateLimit from 'express-rate-limit';
import { verifyToken } from '../utils/auth';

/**
 * True for a tool call the MCP layer loops back to /api (mcp/execute.ts): it carries a short-lived
 * JWT marked `via: 'mcp'` that only this server can sign. Headers prove nothing here. Those calls are
 * already limited per token at /mcp. authMiddleware prefers the session cookie, so a request that has
 * one does not run as that JWT and is counted.
 */
export function isMcpLoopback(req: Request): boolean {
  const header = req.headers.authorization;
  if (req.cookies?.token || !header?.startsWith('Bearer ')) return false;
  return verifyToken(header.substring(7))?.via === 'mcp';
}

/** 300 requests per address and minute on /api. */
export const apiRateLimit = rateLimit({
  windowMs: 60_000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: isMcpLoopback,
});
