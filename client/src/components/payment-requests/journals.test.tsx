import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SettlementCard } from './SettlementCard';
import { requestJournals, settlementJournals } from './journals';
import { advanceDetail, settledInTwoMonths } from './testFixtures';

const settled = advanceDetail(settledInTwoMonths);

describe('journals of a payment request', () => {
  it('lists the payment and every settlement journal, with the origin day of a moved one', () => {
    expect(requestJournals(settled)).toEqual([
      { kind: 'PAYMENT', entryNumber: 'JV-202612-0001', date: '2026-12-20', movedFrom: null },
      { kind: 'SETTLEMENT', entryNumber: 'JV-202701-0008', date: '2027-01-01', movedFrom: '2026-12-31' },
      { kind: 'SETTLEMENT', entryNumber: 'JV-202701-0009', date: '2027-01-10', movedFrom: null },
    ]);
  });

  it('puts an accrual between the payment and the settlement', () => {
    const accrual = { id: 'j-0', kind: 'ACCRUAL' as const, originDay: '2026-12-31T00:00:00.000Z', journalEntry: { entryNumber: 'JV-202612-0007', date: '2026-12-31T00:00:00.000Z', status: 'Posted' } };
    const pr = advanceDetail({ ...settledInTwoMonths, journals: [accrual, ...settled.journals] });
    expect(requestJournals(pr).map((j) => j.kind)).toEqual(['PAYMENT', 'ACCRUAL', 'SETTLEMENT', 'SETTLEMENT']);
    expect(settlementJournals(pr)).toHaveLength(2);
  });

  it('falls back to the single link of an older settlement', () => {
    expect(settlementJournals(advanceDetail({ ...settledInTwoMonths, journals: [] }))).toEqual([
      { kind: 'SETTLEMENT', entryNumber: 'JV-202701-0009', date: '2027-01-10', movedFrom: null },
    ]);
    expect(settlementJournals(advanceDetail())).toEqual([]);
  });
});

describe('SettlementCard', () => {
  const card = (pr = settled) => render(<MemoryRouter><SettlementCard pr={pr} onFill={() => undefined} /></MemoryRouter>);

  it('links every journal of a settlement over two months', () => {
    card();
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/gl?q=JV-202701-0008', '/gl?q=JV-202701-0009']);
    const moved = screen.getByText('JV-202701-0008').closest('li') as HTMLElement;
    expect(within(moved).getByText('01 Jan 2027 · tanggal asal 31 Des 2026')).toBeInTheDocument();
  });

  it('shows the numbers without links when the user may not view journals', () => {
    card({ ...settled, actions: { ...settled.actions, viewJournal: false } });
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('JV-202701-0009')).toBeInTheDocument();
  });
});
