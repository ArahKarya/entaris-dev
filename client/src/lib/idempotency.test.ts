import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AxiosRequestConfig, InternalAxiosRequestConfig } from 'axios';
import api from './api';
import { IDEMPOTENCY_HEADER, newIdempotencyKey, subKey } from './idempotency';

/** Resolves the request locally and returns the headers that would have been sent. */
async function sentHeaders(method: 'get' | 'post' | 'put' | 'patch' | 'delete', config: AxiosRequestConfig = {}) {
  const adapter = async (c: InternalAxiosRequestConfig) => ({ data: c.headers.toJSON(), status: 200, statusText: 'OK', headers: {}, config: c });
  const res = method === 'get' || method === 'delete'
    ? await api[method]('/echo', { ...config, adapter })
    : await api[method]('/echo', {}, { ...config, adapter });
  return res.data as Record<string, unknown>;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Idempotency-Key header', () => {
  it('is sent on POST/PUT/PATCH/DELETE that carry a key', async () => {
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      expect((await sentHeaders(method, { idempotencyKey: 'abc-1' }))[IDEMPOTENCY_HEADER]).toBe('abc-1');
    }
  });

  it('is not sent on GET, nor without a key', async () => {
    expect((await sentHeaders('get', { idempotencyKey: 'abc-1' }))[IDEMPOTENCY_HEADER]).toBeUndefined();
    expect((await sentHeaders('post'))[IDEMPOTENCY_HEADER]).toBeUndefined();
  });

  it('drops a key the server would refuse, so the posting still goes through', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await sentHeaders('post', { idempotencyKey: 'bad key/with spaces' }))[IDEMPOTENCY_HEADER]).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});

describe('newIdempotencyKey', () => {
  it('gives distinct keys the server accepts', () => {
    const keys = new Set(Array.from({ length: 50 }, () => newIdempotencyKey()));
    expect(keys.size).toBe(50);
    for (const k of keys) expect(k).toMatch(/^[A-Za-z0-9:._-]{1,200}$/);
  });

  it('works without crypto.randomUUID (plain http on the plant LAN)', () => {
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array) => real.getRandomValues(a) });
    const key = newIdempotencyKey();
    expect(key).toMatch(/^[0-9a-f]{32}$/);
  });

  it('subKey keeps the server format', () => {
    expect(subKey('abc', 'post')).toBe('abc:post');
    expect(subKey('abc', 2)).toMatch(/^[A-Za-z0-9:._-]{1,200}$/);
  });
});
