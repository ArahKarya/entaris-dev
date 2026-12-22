// checkReports (PR-9.X1) runs its snapshot with a generous maxWait and never rejects: a failure shows
// as an error on its own three checks instead of failing GET /health-check for every check.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  inAgingSnapshot: vi.fn(),
  loggerError: vi.fn(),
}));
vi.mock('../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../lib/logger', () => ({ logger: { error: mocks.loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../../services/reports/agingViews', () => ({ inAgingSnapshot: mocks.inAgingSnapshot }));

import {
  AGING_STORED_OUTSTANDING_CHECK, AGING_VS_GL_CHECK, REPORTS_AGREE_CHECK, REPORT_CHECKS_MAX_WAIT_MS, checkReports,
} from '../health/reportChecks';

beforeEach(() => vi.clearAllMocks());

describe('checkReports', () => {
  it('waits up to REPORT_CHECKS_MAX_WAIT_MS for a connection', async () => {
    mocks.inAgingSnapshot.mockResolvedValue([]);
    await checkReports();
    expect(mocks.inAgingSnapshot).toHaveBeenCalledWith({}, expect.any(Function), { maxWait: REPORT_CHECKS_MAX_WAIT_MS });
    expect(REPORT_CHECKS_MAX_WAIT_MS).toBeGreaterThan(2_000);
  });

  it('turns a failed snapshot into an error on each of its three checks', async () => {
    const failure = Object.assign(new Error('Unable to start a transaction in the given time.'), { code: 'P2028' });
    mocks.inAgingSnapshot.mockRejectedValue(failure);
    const checks = await checkReports();
    expect(checks.map((c) => [c.name, c.status, c.fixable])).toEqual([
      [REPORTS_AGREE_CHECK, 'error', false],
      [AGING_VS_GL_CHECK, 'error', false],
      [AGING_STORED_OUTSTANDING_CHECK, 'error', false],
    ]);
    expect(checks.every((c) => !c.message.includes('P2028') && !c.message.includes('transaction'))).toBe(true);
    expect(mocks.loggerError).toHaveBeenCalledWith({ err: failure }, expect.any(String));
  });
});
