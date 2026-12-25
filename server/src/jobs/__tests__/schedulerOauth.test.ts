/** The hourly job also cleans up what cloud clients leave behind (PR-13.L1b). */
import { afterEach, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET ??= 'unit-test-jwt-secret-value-0123456789'; });
const cron = vi.hoisted(() => ({ jobs: new Map<string, () => void>() }));
const purged = vi.hoisted(() => ({ oauth: vi.fn(async () => undefined), clients: vi.fn(async () => 0), nonces: vi.fn(async () => 0) }));
vi.mock('node-cron', () => ({ default: { schedule: (when: string, job: () => void) => { cron.jobs.set(when, job); return { stop: () => undefined }; } } }));
vi.mock('../../lib/prisma', () => ({ prisma: { tokenBlacklist: { deleteMany: async () => ({ count: 0 }) } } }));
vi.mock('../quotationSweeper', () => ({ runQuotationSweeper: async () => undefined }));
vi.mock('../../mcp/tokenService', () => ({ purgeExpiredNonces: purged.nonces }));
vi.mock('../../mcp/oauth/grants', async (original) => ({ ...(await original<object>()), purgeExpiredOauth: purged.oauth }));
vi.mock('../../mcp/oauth/clients', async (original) => ({ ...(await original<object>()), purgePendingClients: purged.clients }));

import { startScheduler, stopScheduler } from '../scheduler';

afterEach(stopScheduler);

it('clears codes, tokens and clients nobody approved, next to the nonces', () => {
  startScheduler();
  expect(purged.oauth).not.toHaveBeenCalled();
  cron.jobs.get('0 * * * *')!();
  for (const purge of Object.values(purged)) expect(purge).toHaveBeenCalledTimes(1);
});
