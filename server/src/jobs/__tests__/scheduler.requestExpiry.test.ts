import { afterEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789';
  return { expire: vi.fn().mockResolvedValue(0), locked: true };
});
vi.mock('node-cron', () => ({ default: { schedule: () => ({ stop: vi.fn() }) } }));
vi.mock('../../lib/prisma', () => ({
  prisma: {
    $transaction: (fn: (tx: unknown) => unknown) => fn({ $queryRawUnsafe: async () => [{ locked: m.locked }] }),
    tokenBlacklist: { deleteMany: async () => ({ count: 0 }) },
  },
}));
vi.mock('../quotationSweeper', () => ({ runQuotationSweeper: vi.fn() }));
vi.mock('../../mcp/requestExpiry', () => ({ expireWaitingRequests: m.expire }));

import { startScheduler, stopScheduler } from '../scheduler';

afterEach(() => { stopScheduler(); m.expire.mockClear(); });

it('closes the AIRA requests whose time ended during a downtime at startup, unless another instance does', async () => {
  startScheduler();
  await vi.waitFor(() => expect(m.expire).toHaveBeenCalledTimes(1));
  stopScheduler();
  m.locked = false;
  startScheduler();
  await new Promise((r) => setTimeout(r, 20));
  expect(m.expire).toHaveBeenCalledTimes(1);
});
