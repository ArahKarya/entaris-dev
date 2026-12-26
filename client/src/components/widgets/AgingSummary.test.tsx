// The dashboard aging widget as of a date (PR-9.A4): it names the position day, and the sixth bucket
// the server sends for adjustments and the GL difference adds the rows up to the GL totals in the
// header; it is flagged only when a party has a GL difference, as the aging page flags it.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../lib/api', () => ({ default: { get } }));

import AgingSummary from './AgingSummary';

const bucket = (label: string, amount: number) => ({ label, amount });
const aged = (amounts: number[]) => ['Belum JT', '1-30 hari', '31-60 hari', '61-90 hari', '>90 hari'].map((l, i) => bucket(l, amounts[i] ?? 0));

function renderWidget() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <AgingSummary />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const NEEDS_REVIEW = /perlu diperiksa|needs review/i;

beforeEach(() => {
  get.mockReset();
});

describe('AgingSummary widget', () => {
  it('names the position day and flags the adjustments and GL difference row', async () => {
    get.mockResolvedValue({
      data: {
        asOf: '2026-03-31',
        // AR: 6 jt aged + 1 jt without age = GL 7 jt; AP: 2 jt aged, nothing without age.
        receivable: [...aged([4_000_000, 2_000_000]), bucket('Penyesuaian & selisih buku besar', 1_000_000)],
        payable: [...aged([2_000_000]), bucket('Penyesuaian & selisih buku besar', 0)],
        totalReceivable: 7_000_000,
        totalPayable: 2_000_000,
        differenceReceivable: 1_000_000,
        differencePayable: 0,
        partiesWithDifferenceReceivable: 1,
        partiesWithDifferencePayable: 0,
      },
    });
    renderWidget();
    const row = await screen.findByRole('row', { name: /penyesuaian & selisih buku besar/i });
    expect(within(row).getByLabelText(NEEDS_REVIEW)).toBeInTheDocument();
    expect(within(row).getByText(/Rp\s?1(,0)?\s?jt|Rp\s?1\.000\.000/i)).toBeInTheDocument();
    expect(screen.getByText(/31 Mar.* 2026/)).toBeInTheDocument();
    expect(screen.getByText(/^Rp\s?7\.000\.000$/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/dashboard/aging-summary');
  });

  it('shows manual adjustments without a GL difference as a neutral row', async () => {
    get.mockResolvedValue({
      data: {
        asOf: '2026-03-31',
        receivable: [...aged([4_000_000]), bucket('Penyesuaian & selisih buku besar', 1_000_000)],
        payable: [...aged([2_000_000]), bucket('Penyesuaian & selisih buku besar', 0)],
        totalReceivable: 5_000_000,
        totalPayable: 2_000_000,
        differenceReceivable: 0,
        differencePayable: 0,
        partiesWithDifferenceReceivable: 0,
        partiesWithDifferencePayable: 0,
      },
    });
    renderWidget();
    const row = await screen.findByRole('row', { name: /penyesuaian & selisih buku besar/i });
    expect(within(row).getByText(/Rp\s?1(,0)?\s?jt|Rp\s?1\.000\.000/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(NEEDS_REVIEW)).toBeNull();
  });

  it('flags the row when party differences offset to a net 0', async () => {
    get.mockResolvedValue({
      data: {
        asOf: '2026-03-31',
        receivable: [...aged([1_000_000]), bucket('Penyesuaian & selisih buku besar', 0)],
        payable: [...aged([]), bucket('Penyesuaian & selisih buku besar', 0)],
        totalReceivable: 1_000_000,
        totalPayable: 0,
        differenceReceivable: 0,
        differencePayable: 0,
        partiesWithDifferenceReceivable: 2,
        partiesWithDifferencePayable: 0,
      },
    });
    renderWidget();
    const row = await screen.findByRole('row', { name: /penyesuaian & selisih buku besar/i });
    expect(within(row).getByLabelText(NEEDS_REVIEW)).toBeInTheDocument();
  });

  it('has only the five age rows when the aging ties to the GL', async () => {
    get.mockResolvedValue({
      data: { asOf: '2026-03-31', receivable: aged([1_000_000]), payable: aged([]), totalReceivable: 1_000_000, totalPayable: 0 },
    });
    renderWidget();
    await screen.findByRole('row', { name: /belum jt/i });
    expect(screen.getAllByRole('row')).toHaveLength(6); // header + five buckets
    expect(screen.queryByLabelText(NEEDS_REVIEW)).toBeNull();
  });
});
