// The months of the yield chart are named by the screen, in the language of the reader (46).
import { expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';

const { queryRaw } = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock('../../lib/prisma', () => ({ prisma: { $queryRaw: queryRaw } }));
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../middleware/auth', () => ({ requireCap: () => (_req: unknown, _res: unknown, next: () => void) => next() }));

import dashboardRouter from '../inventory/dashboard';

it('gives each month as year and month, with its yield', async () => {
  const now = new Date();
  queryRaw.mockResolvedValue([{ month: new Date(now.getFullYear(), now.getMonth(), 1), avg_yield: 60.5, run_count: 2n }]);
  const server = express().use('/d', dashboardRouter).listen(0);
  try {
    const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/d/yield-trend`);
    const { months } = await answer.json() as { months: { month: string; avgYield: number }[] };
    expect(months).toHaveLength(6);
    expect(months.every((m) => /^\d{4}-\d{2}$/.test(m.month))).toBe(true);
    expect(months[5]).toEqual({ month: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`, avgYield: 60.5, runCount: 2 });
  } finally {
    server.close();
  }
});
