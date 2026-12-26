// The aging page as of a date (PR-9.A4): the date picker sends `asOf`, the parties come from the
// per-party body of GET /reports/aging, and the footer reconciles the aged total to the GL with the
// opening, adjustments and difference rows; a difference other than 0 is flagged.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { asOfForPreset } from '@/components/report-kit';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import AgingAnalysis from './AgingAnalysis';

const zeroParty = { current: 0, d1to30: 0, d31to60: 0, d61to90: 0, over90: 0, opening: 0, adjustments: 0, difference: 0 };

/** 3,5 jt aged (0,5 jt of it an opening balance), a manual journal +0,3 jt and a GL difference -0,2 jt: GL 3,6 jt. */
function agingBody(difference: number) {
  const adjustments = 300_000;
  return {
    type: 'Customer',
    asOf: '2026-03-31',
    parties: [
      { ...zeroParty, partyId: 'p1', name: 'PT Alfa', current: 1_000_000, d1to30: 2_000_000, over90: 500_000, opening: 500_000, total: 3_500_000 },
      { ...zeroParty, partyId: 'p2', name: 'PT Beta', adjustments, difference, total: adjustments + difference },
    ],
    buckets: { current: 1_000_000, d1to30: 2_000_000, d31to60: 0, d61to90: 0, over90: 500_000 },
    documents: 3_000_000,
    opening: 500_000,
    adjustments,
    difference,
    glTotal: 3_500_000 + adjustments + difference,
    total: 3_500_000 + adjustments + difference,
    legacy: [],
  };
}

function respond(body: unknown) {
  get.mockImplementation(async (url: string) => (url === '/reports/aging' ? { data: body } : { data: {} }));
}

function renderPage(entry = '/reports/aging-ar') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[entry]}>
        <AgingAnalysis type="Customer" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const agingCalls = () => get.mock.calls.filter(([url]) => url === '/reports/aging');
const rowNamed = (name: RegExp) => screen.getByRole('row', { name });
const DIFFERENCE = /selisih terhadap buku besar|difference against the ledger/i;

beforeEach(() => {
  get.mockReset();
});

describe('AgingAnalysis as of a date', () => {
  it('asks for the aging as of the date in the URL', async () => {
    respond(agingBody(0));
    renderPage('/reports/aging-ar?date=2026-03-31');
    await screen.findByText('PT Alfa');
    expect(agingCalls()).toEqual([['/reports/aging', { params: { type: 'Customer', asOf: '2026-03-31' } }]]);
  });

  it('asks again as of the date picked', async () => {
    respond(agingBody(0));
    renderPage();
    await screen.findByText('PT Alfa');
    fireEvent.click(screen.getByRole('button', { name: /akhir tahun lalu|end of last year/i }));
    await waitFor(() =>
      expect(agingCalls().at(-1)).toEqual(['/reports/aging', { params: { type: 'Customer', asOf: asOfForPreset('lastYearEnd') } }]),
    );
  });

  it('reconciles the aged total to the GL and flags a difference', async () => {
    respond(agingBody(-200_000));
    renderPage('/reports/aging-ar?date=2026-03-31');
    await screen.findByText('PT Alfa');

    expect(within(rowNamed(/total umur|aged total/i)).getByText(/Rp\s?3\.500\.000/)).toBeInTheDocument();
    expect(within(rowNamed(/saldo awal|opening balances/i)).getByText(/Rp\s?500\.000/)).toBeInTheDocument();
    expect(within(rowNamed(/penyesuaian manual|manual adjustments/i)).getByText(/Rp\s?300\.000/)).toBeInTheDocument();
    const diff = rowNamed(DIFFERENCE);
    expect(within(diff).getByText(/\(Rp\s?200\.000\)/)).toBeInTheDocument();
    expect(within(diff).getByLabelText(/perlu diperiksa|needs review/i)).toBeInTheDocument();
    expect(within(rowNamed(/saldo buku besar|ledger balance/i)).getAllByText(/Rp\s?3\.600\.000/).length).toBeGreaterThan(0);
    // The party whose balance the documents do not explain is flagged too.
    expect(within(rowNamed(/PT Beta/)).getByLabelText(/perlu diperiksa|needs review/i)).toBeInTheDocument();
    expect(within(rowNamed(/PT Alfa/)).queryByLabelText(/perlu diperiksa|needs review/i)).toBeNull();
    expect(screen.getByText(/berbeda .* dari buku besar|differs from the ledger/i).closest('[role="alert"]')).not.toBeNull();
  });

  it('flags party differences that offset each other to a net 0', async () => {
    // PT Alfa's invoice stays open while its AR was cleared on a line without a party: -1 jt and +1 jt.
    const body = agingBody(0);
    respond({
      ...body,
      parties: [
        { ...body.parties[0], difference: -1_000_000, total: 2_500_000 },
        body.parties[1],
        { ...zeroParty, partyId: null, name: 'Tanpa pihak', difference: 1_000_000, total: 1_000_000 },
      ],
    });
    renderPage('/reports/aging-ar?date=2026-03-31');
    await screen.findByText('PT Alfa');
    expect(within(rowNamed(/PT Alfa/)).getByLabelText(/perlu diperiksa|needs review/i)).toBeInTheDocument();
    expect(within(rowNamed(/Tanpa pihak/)).getByLabelText(/perlu diperiksa|needs review/i)).toBeInTheDocument();
    expect(within(rowNamed(DIFFERENCE)).getByLabelText(/perlu diperiksa|needs review/i)).toBeInTheDocument();
    const notice = screen.getByText(/saling meniadakan|offset each other/i);
    expect(notice.closest('[role="alert"]')).not.toBeNull();
    expect(notice.textContent).toMatch(/\b2\b/);
    expect(screen.queryByText(/berbeda .* dari buku besar|differs from the ledger/i)).toBeNull();
  });

  it('shows the difference row unflagged when the aging ties to the GL', async () => {
    respond(agingBody(0));
    renderPage('/reports/aging-ar?date=2026-03-31');
    await screen.findByText('PT Alfa');
    const diff = rowNamed(DIFFERENCE);
    expect(within(diff).queryByLabelText(/perlu diperiksa|needs review/i)).toBeNull();
    expect(screen.queryByText(/berbeda .* dari buku besar|differs from the ledger/i)).toBeNull();
  });
});
