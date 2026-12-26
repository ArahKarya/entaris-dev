import { describe, it, expect, vi } from 'vitest';
import {
  formatLedgerRefs,
  isLedgerDuplicateAcked,
  ledgerDuplicateReason,
  loadLedgerMatches,
  withLedgerDuplicateReason,
} from '../cashBookLedgerMatch';

/** Ledger entry of the cash account; `date` is the stored instant. */
const ale = (date: string, debit: number, credit: number, referenceType: string, referenceId: string) => ({
  date: new Date(date), debit: { toString: () => String(debit) }, credit: { toString: () => String(credit) }, referenceType, referenceId,
});

function fakeTx(entries: ReturnType<typeof ale>[], opts: { cashBookJournals?: string[]; cancelledJournals?: string[] } = {}) {
  return {
    accountingLedgerEntry: { findMany: vi.fn(async () => entries) },
    cashBookDraftRow: {
      findMany: vi.fn(async ({ where }: any) => (opts.cashBookJournals ?? []).filter((j) => where.journalEntryId.in.includes(j)).map((journalEntryId) => ({
        journalEntryId, draftId: 'd-1', direction: 'masuk', description: 'Setoran  toko', draft: { draftNumber: 'DKB-1' },
      }))),
    },
    journalEntry: {
      findMany: vi.fn(async ({ where }: any) => where.id.in
        .filter((id: string) => !(opts.cancelledJournals ?? []).includes(id))
        .map((id: string) => ({ id, entryNumber: `JV-${id}` }))),
    },
    payment: { findMany: vi.fn(async ({ where }: any) => where.id.in.map((id: string) => ({ id, paymentNumber: id }))) },
  } as any;
}

describe('loadLedgerMatches', () => {
  it('matches the same business day, amount and side only', async () => {
    const tx = fakeTx([
      ale('2026-10-10T00:00:00.000Z', 15_000_000, 0, 'JournalEntry', 'PAY-1'),
      // 23:30 WIB on 10/10 is still 10/10 in the business zone.
      ale('2026-10-10T16:30:00.000Z', 0, 2_000_000, 'JournalEntry', 'PAY-2'),
    ]);
    const out = await loadLedgerMatches(tx, 'cash', [
      { key: 'a', day: '2026-10-10', amount: '15000000', direction: 'masuk', description: 'Setoran' },
      { key: 'b', day: '2026-10-11', amount: '15000000', direction: 'masuk', description: 'Setoran' },
      { key: 'c', day: '2026-10-10', amount: '15000000', direction: 'keluar', description: 'Setoran' },
      { key: 'd', day: '2026-10-10', amount: '2000000.00', direction: 'keluar', description: 'Setoran' },
      { key: 'e', day: '2026-10-10', amount: '15000000.01', direction: 'masuk', description: 'Setoran' },
    ]);
    expect([...out]).toEqual([['a', 'JV-PAY-1'], ['d', 'JV-PAY-2']]);
    const where = tx.accountingLedgerEntry.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ accountId: 'cash', isCancelled: false, OR: [{ debit: { in: ['15000000.00', '2000000.00', '15000000.01'] } }, { credit: { in: ['15000000.00', '2000000.00', '15000000.01'] } }] });
    // The range covers both business days in WIB.
    expect(where.date).toEqual({ gte: new Date('2026-10-09T17:00:00.000Z'), lt: new Date('2026-10-11T17:00:00.000Z') });
  });

  it('leaves out other cash book rows, cancelled journals and unnamed references; names an older Payment entry by its number', async () => {
    const tx = fakeTx([
      ale('2026-10-10T00:00:00.000Z', 500, 0, 'JournalEntry', 'cb'),
      ale('2026-10-10T00:00:00.000Z', 500, 0, 'JournalEntry', 'gone'),
      ale('2026-10-10T00:00:00.000Z', 500, 0, 'GoodsReceipt', 'gr'),
      ale('2026-10-10T00:00:00.000Z', 500, 0, 'Payment', 'PAY-OLD'),
    ], { cashBookJournals: ['cb'], cancelledJournals: ['gone'] });
    const out = await loadLedgerMatches(tx, 'cash', [{ key: 'x', day: '2026-10-10', amount: 500, direction: 'masuk', description: 'Setoran' }]);
    expect(out.get('x')).toBe('PAY-OLD');
  });

  it('a posted cash book row matches the same description from another draft only', async () => {
    const tx = fakeTx([ale('2026-10-10T00:00:00.000Z', 500, 0, 'JournalEntry', 'cb')], { cashBookJournals: ['cb'] });
    const same = [{ key: 'x', day: '2026-10-10', amount: 500, direction: 'masuk' as const, description: 'setoran TOKO.' }];
    expect([...await loadLedgerMatches(tx, 'cash', same, 'd-2')]).toEqual([['x', 'JV-cb/DKB-1']]);
    expect((await loadLedgerMatches(tx, 'cash', same, 'd-1')).size).toBe(0);
  });

  it('reads nothing for no rows', async () => {
    const tx = fakeTx([]);
    expect((await loadLedgerMatches(tx, 'cash', [])).size).toBe(0);
    expect(tx.accountingLedgerEntry.findMany).not.toHaveBeenCalled();
  });
});

describe('ledger duplicate texts', () => {
  it('lists refs sorted and unique, at most three', () => {
    expect(formatLedgerRefs(['JV-B', 'JV-A', 'JV-B'])).toBe('JV-A, JV-B');
    expect(formatLedgerRefs(['e', 'd', 'c', 'b', 'a'])).toBe('a, b, c (+2)');
  });

  it('replaces only the ledger part of a row reason', () => {
    const reason = `keyakinan rendah; ${ledgerDuplicateReason('JV-1')}`;
    expect(withLedgerDuplicateReason(reason, 'JV-2')).toBe(`keyakinan rendah; ${ledgerDuplicateReason('JV-2')}`);
    expect(withLedgerDuplicateReason(reason, null)).toBe('keyakinan rendah');
    expect(withLedgerDuplicateReason(null, null)).toBeNull();
  });

  it('a confirmation holds only for its ref', () => {
    const at = new Date();
    expect(isLedgerDuplicateAcked({ duplicateRef: 'JV-1', duplicateAckAt: at }, 'JV-1')).toBe(true);
    expect(isLedgerDuplicateAcked({ duplicateRef: 'JV-1', duplicateAckAt: at }, 'JV-1, JV-2')).toBe(false);
    expect(isLedgerDuplicateAcked({ duplicateRef: 'JV-1', duplicateAckAt: null }, 'JV-1')).toBe(false);
  });
});
