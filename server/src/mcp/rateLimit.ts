// Rate limit per token MCP: jendela geser in-memory (per proses). Cukup untuk satu instance
// (topologi saat ini). Multi-replika → batas efektif = limit × jumlah replika; pindahkan ke DB bila perlu.

import { ipKeyGenerator } from 'express-rate-limit';
import { WRONG_TOKEN_LIMIT_PER_MIN } from './constants';

const WINDOW_MS = 60_000;
const hits = new Map<string, number[]>();
const wrongTokenHits = new Map<string, number[]>();
let wrongTokenSweptAt = 0;

export interface RateResult {
  ok: boolean;
  retryAfterSec: number;
  remaining: number;
}

function slide(store: Map<string, number[]>, key: string, limit: number, now: number): RateResult {
  const recent = (store.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= limit) {
    store.set(key, recent);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((recent[0] + WINDOW_MS - now) / 1000)), remaining: 0 };
  }
  store.set(key, [...recent, now]);
  return { ok: true, retryAfterSec: 0, remaining: limit - recent.length - 1 };
}

export function checkRate(tokenId: string, limitPerMin: number, now: number = Date.now()): RateResult {
  return slide(hits, tokenId, Math.max(1, limitPerMin), now);
}

/**
 * Counts one unknown token from `socketAddress`. The key is the TCP peer, not `req.ip`: a direct
 * caller can put any address in X-Forwarded-For. Behind a proxy all callers share the proxy's
 * count, which is harmless because a valid token is accepted whatever the count says, and a cloud
 * client gets the 401 it renews on (router.ts).
 */
export function countWrongToken(socketAddress: string | undefined, now: number = Date.now()): RateResult {
  if (now - wrongTokenSweptAt >= WINDOW_MS) {
    wrongTokenSweptAt = now;
    for (const [key, times] of wrongTokenHits) if (now - times[times.length - 1] >= WINDOW_MS) wrongTokenHits.delete(key);
  }
  return slide(wrongTokenHits, socketAddress ? ipKeyGenerator(socketAddress) : 'unknown', WRONG_TOKEN_LIMIT_PER_MIN, now);
}

/** Untuk test. */
export function resetRateLimits(): void {
  hits.clear();
  wrongTokenHits.clear();
  wrongTokenSweptAt = 0;
}
