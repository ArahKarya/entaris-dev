import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BusinessError, STOCK_BUSY } from '../../../utils/errors';
import { PERIOD_BUSY, PERIOD_CLOSED } from '../../../utils/periodGuard';
import { runLimitedTx } from '../repairBatch';
import type { Tx } from '../repairPlan';

const tx = { $queryRaw: async () => [] } as unknown as Tx;

/** Runs a transaction that fails `failures` times with `error`; the attempts it took and what came of it. */
async function attempt(error: Error, failures: number) {
  const body = vi.fn(async () => {
    if (body.mock.calls.length <= failures) throw error;
    return 'done';
  });
  const ctx = { lock: { assertHeld: async () => undefined, release: async () => undefined }, transaction: <T>(fn: (t: Tx) => Promise<T>) => fn(tx) };
  const result = runLimitedTx(ctx, body).catch((e: unknown) => e);
  await vi.runAllTimersAsync();
  return { result: await result, attempts: body.mock.calls.length };
}

describe('retry of a batch transaction', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([STOCK_BUSY, PERIOD_BUSY])('%s: a user held the row past the lock wait, so the batch runs again', async (code) => {
    expect(await attempt(new BusinessError('sibuk', code, 409), 2)).toEqual({ result: 'done', attempts: 3 });
  });

  it('gives up after three retries, and never retries a refusal', async () => {
    const busy = new BusinessError('sibuk', STOCK_BUSY, 409);
    expect(await attempt(busy, 9)).toEqual({ result: busy, attempts: 4 });
    const closed = new BusinessError('tutup', PERIOD_CLOSED);
    expect(await attempt(closed, 9)).toEqual({ result: closed, attempts: 1 });
  });
});
