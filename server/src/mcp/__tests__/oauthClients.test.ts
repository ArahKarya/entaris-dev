/** Rules of cloud clients that need no database (PR-13.L1a): return addresses, the registration window, the public address, what an anonymous request costs while it is off. */
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const switchRows = vi.hoisted(() => vi.fn(async () => []));
vi.mock('../../lib/prisma', () => ({ prisma: { airaSwitch: { findMany: switchRows } } }));

import { AIRA_FEATURES, publicOrigin } from '../../services/airaFeatures';
import { isAllowedRedirectUri } from '../oauth/clients';
import { REGISTRATIONS_PER_WINDOW, REGISTRATION_WINDOW_MS } from '../oauth/constants';
import { discoveryLimit, oauthDiscovery, oauthEndpoints, registrationLimit, tokenLimit } from '../oauth/routes';
import { closeWindow, openWindow, takeSlot } from '../oauth/window';
import { wellKnownNotFound } from '../wellKnown';

afterEach(() => { closeWindow(); vi.unstubAllEnvs(); });

describe('return address of a client', () => {
  it.each(['https://claude.ai/api/cb', 'https://klien.test:8443/cb?tenant=1', 'http://127.0.0.1:33418/cb', 'http://localhost/cb'])('accepts %s', (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(true);
  });

  it.each([
    'http://klien.test/cb', 'http://localhost.jahat.test/cb', 'http://192.168.1.5/cb', 'https://claude.ai@jahat.test/cb', 'https://@jahat.test/cb', 'https://claude.ai\\@jahat.test/cb',
    'https://klien.test/cb#', 'https://klien.test/cb#x', 'https://*.klien.test/cb', 'https:klien.test/cb', 'https:///klien.test/cb', 'https://klien.test/ cb', 'https://klien.test/cb\n',
    'https://kliеn.test/cb', 'javascript:alert(1)', 'klien://cb', '/cb', '', 'https://klien.test/cb?code=1', 'https://klien.test/cb?a=1&state=2', `https://klien.test/${'a'.repeat(2000)}`,
  ])('refuses %s', (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(false);
  });
});

describe('registration window', () => {
  const start = new Date('2026-12-24T03:00:00Z');
  const after = (ms: number) => new Date(start.getTime() + ms);

  it('is closed until it is opened, and again after ten minutes', () => {
    expect(takeSlot(start)).toEqual({ ok: false, reason: 'closed' });
    expect(openWindow(start).until).toEqual(after(REGISTRATION_WINDOW_MS));
    expect(takeSlot(after(REGISTRATION_WINDOW_MS - 1)).ok).toBe(true);
    expect(takeSlot(after(REGISTRATION_WINDOW_MS))).toEqual({ ok: false, reason: 'closed' });
  });

  it('takes five clients; a slot given back counts for its own window only', () => {
    openWindow(start);
    const slots = Array.from({ length: REGISTRATIONS_PER_WINDOW }, () => takeSlot(start));
    expect(slots.every((s) => s.ok)).toBe(true);
    expect(takeSlot(start)).toEqual({ ok: false, reason: 'full' });
    if (slots[0].ok) slots[0].giveBack();
    expect(takeSlot(start).ok).toBe(true);
    openWindow(start);
    if (slots[1].ok) slots[1].giveBack();
    expect(Array.from({ length: REGISTRATIONS_PER_WINDOW + 1 }, () => takeSlot(start).ok).filter(Boolean)).toHaveLength(REGISTRATIONS_PER_WINDOW);
  });
});

it('the public address comes from the settings: https, without a path', () => {
  const origin = (address: string) => { vi.stubEnv('APP_BASE_URL', ''); vi.stubEnv('PUBLIC_BASE_URL', address); return publicOrigin(); };
  expect(['https://ERP.example.test/', ' https://erp.example.test:8443 '].map(origin)).toEqual(['https://erp.example.test', 'https://erp.example.test:8443']);
  expect(['', 'http://erp.example.test', 'https://erp.example.test/app', 'https://u:p@erp.example.test', 'https://erp.example.test/?x=1', 'erp.example.test'].map(origin)).toEqual([null, null, null, null, null, null]);
});

describe('the addresses outside /api while the feature is off', () => {
  const REQUESTS = [
    ['GET', '/.well-known/oauth-protected-resource/mcp', 60], ['GET', '/.well-known/oauth-authorization-server', 60], ['POST', '/oauth/register', 20], ['POST', '/oauth/token', 60], ['POST', '/oauth/revoke', 60],
  ] as const;
  const shipped = AIRA_FEATURES.cloud_oauth.installed;
  let server: Server;
  let base = '';

  beforeAll(async () => {
    const app = express().use('/.well-known', oauthDiscovery).use('/oauth', oauthEndpoints).use('/.well-known', wellKnownNotFound);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.closeAllConnections(); server.close(); });
  beforeEach(() => { switchRows.mockClear(); for (const limit of [discoveryLimit, registrationLimit, tokenLimit]) limit.resetKey('127.0.0.1'); });
  afterEach(() => { AIRA_FEATURES.cloud_oauth.installed = shipped; });

  /** Statuses of `times` anonymous requests to one address. */
  const flood = async (method: string, path: string, times: number): Promise<number[]> => {
    const statuses: number[] = [];
    for (let i = 0; i < times; i++) {
      const res = await fetch(base + path, { method });
      statuses.push(res.status);
      await res.arrayBuffer();
    }
    return statuses;
  };

  it.each(REQUESTS)('not installed: %s %s is the 404 of before, without a query', async (method, path) => {
    expect(shipped).toBe(false);
    expect(new Set(await flood(method, path, 70))).toEqual(new Set([404]));
    expect(switchRows).not.toHaveBeenCalled();
  });

  it.each(REQUESTS)('installed and off: %s %s answers 429 above the limit, before a query', async (method, path, allowed) => {
    AIRA_FEATURES.cloud_oauth.installed = true;
    expect(await flood(method, path, allowed + 3)).toEqual([...Array(allowed).fill(404), 429, 429, 429]);
    expect(switchRows).toHaveBeenCalledTimes(allowed);
  });
});
