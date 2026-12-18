// Idempotency-Key on posting forms (E7-R3, owner decision #29; PR-8.C4). A form takes one key when
// it opens (hooks/useIdempotencyKey.ts) and sends it with its posting request as the axios config
// field `idempotencyKey`; the request interceptor in lib/api.ts turns it into the header. A retry of
// the same request (double click, lost response, "Simpan" again after a timeout) carries the same
// key, so the server replays the first answer instead of posting twice. A 4xx/5xx releases the key
// on the server, so a corrected form can be sent again with it. Preview requests never carry a key:
// the server hashes the query string too, and a preview and its commit must not share one.

import type { InternalAxiosRequestConfig } from 'axios';

declare module 'axios' {
  interface AxiosRequestConfig {
    /** Sent as the Idempotency-Key header on a non-GET request (lib/api.ts). */
    idempotencyKey?: string;
  }
}

export const IDEMPOTENCY_HEADER = 'Idempotency-Key';

/** What the server accepts (middleware/idempotency.ts KEY_RE). */
const KEY_RE = /^[A-Za-z0-9:._-]{1,200}$/;
const KEYED_METHODS: ReadonlySet<string> = new Set(['post', 'put', 'patch', 'delete']);

/**
 * A random key. crypto.randomUUID exists only in a secure context (https or localhost); a plant
 * LAN served over plain http still has crypto.getRandomValues.
 */
export function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The key of one request among several a form sends (a draft saved then posted, one journal per
 * row): each needs its own key, because the server ties a key to one route and one body.
 */
export function subKey(key: string, part: string | number): string {
  return `${key}:${part}`;
}

/** Request interceptor step: the config's key becomes the header on POST/PUT/PATCH/DELETE. */
export function applyIdempotencyHeader(config: InternalAxiosRequestConfig): InternalAxiosRequestConfig {
  const key = config.idempotencyKey;
  if (!key || !KEYED_METHODS.has(config.method ?? '')) return config;
  // A malformed key would turn a valid posting into a 400; a bug here must not block the form.
  if (!KEY_RE.test(key)) {
    console.warn('Idempotency-Key ignored: invalid format');
    return config;
  }
  config.headers.set(IDEMPOTENCY_HEADER, key);
  return config;
}
