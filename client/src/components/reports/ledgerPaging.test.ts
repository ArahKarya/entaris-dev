import { describe, it, expect, vi, beforeEach } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

import { fetchRemainingLines } from './ledgerPaging';
import type { AccountLedger } from './LedgerAccountCard';

// The Excel export walks an account's nextCursor through ledger-detail and stops reading once the
// lines would pass the export's row limit.

const line = (id: string) => ({ id, date: '2405-03-05T00:00:00.000Z', debit: 1, credit: 0, description: id, referenceType: 'JournalEntry', runningBalance: 1 });
const account = (f: Partial<AccountLedger>): AccountLedger => ({
  accountId: 'kas', accountNumber: '1.1.1', accountName: 'Kas', rootType: 'ASSET', openingBalance: 0,
  entries: [line('a')], totalDebit: 0, totalCredit: 0, closingBalance: 0, truncated: true, nextCursor: 'c1', ...f,
});

beforeEach(() => {
  get.mockReset();
  // c1 -> two lines + c2, c2 -> two lines + c3, c3 -> one line, last page.
  get.mockImplementation(async (_url: string, opts: { params: Record<string, string> }) => {
    const next: Record<string, string | null> = { c1: 'c2', c2: 'c3', c3: null };
    const cursor = opts.params.cursor ?? '';
    const ids = cursor === 'c3' ? [`${cursor}-1`] : [`${cursor}-1`, `${cursor}-2`];
    return { data: account({ entries: ids.map(line), truncated: next[cursor] !== null, nextCursor: next[cursor] ?? null }) };
  });
});

describe('fetchRemainingLines', () => {
  it('reads every page after the first, in the largest pages', async () => {
    const lines = await fetchRemainingLines(account({}), { startDate: '2405-03-01', endDate: '2405-03-31' }, 100);
    expect(lines?.map((l) => l.id)).toEqual(['c1-1', 'c1-2', 'c2-1', 'c2-2', 'c3-1']);
    expect(get.mock.calls.map(([url, opts]) => [url, opts.params.cursor, opts.params.limit])).toEqual([
      ['/reports/ledger-detail', 'c1', '5000'],
      ['/reports/ledger-detail', 'c2', '5000'],
      ['/reports/ledger-detail', 'c3', '5000'],
    ]);
  });

  it('answers null and stops reading once the lines pass the limit', async () => {
    expect(await fetchRemainingLines(account({}), {}, 3)).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('reads nothing for an account that is not truncated', async () => {
    expect(await fetchRemainingLines(account({ truncated: false, nextCursor: null }), {}, 0)).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });
});
