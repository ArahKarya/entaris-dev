import { describe, expect, it } from 'vitest';
import { lockPostingAccounts } from '../postingLocks';

/** Records what is locked, in order; the AR role is mapped to `ar`. */
function recorder() {
  const locks: string[] = [];
  const record = async (sql: TemplateStringsArray, ...values: unknown[]) => {
    const text = sql.join('?');
    if (text.includes('FROM accounts') && text.includes('FOR UPDATE')) locks.push((values[0] as string[]).join(','));
    else if (text.includes('pg_advisory_xact_lock')) locks.push('series');
    else throw new Error(`unexpected query: ${text}`);
    return [];
  };
  const tx = { $queryRaw: record, $executeRaw: record, systemAccountMapping: { findMany: async () => [{ accountId: 'ar' }] } };
  return { tx: tx as never, locks };
}

describe('lockPostingAccounts', () => {
  it('locks AR, then the journal series, then every account once in id order', async () => {
    const { tx, locks } = recorder();
    await lockPostingAccounts(tx, { seriesDay: '2026-12-31', accountIds: ['stock', 'ar', 'cogs', 'stock'] });
    expect(locks).toEqual(['ar', 'series', 'ar,cogs,stock']);
  });

  it('takes no series without a day, and no AR when no journal uses it', async () => {
    const { tx, locks } = recorder();
    await lockPostingAccounts(tx, { accountIds: ['stock', 'cogs'] });
    expect(locks).toEqual(['cogs,stock']);
  });
});
