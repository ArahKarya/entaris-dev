import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

import CashFlow, { type CashFlowData } from './CashFlow';

// E2-R20 (PR-9.K2): the cash flow page shows the ledger's opening and closing cash, and the
// difference row and warning only when opening + net change != closing.

const report = (over: Partial<CashFlowData> = {}): CashFlowData => ({
  operating: 272, investing: 0, financing: 200, netChange: 472,
  details: {
    operating: [{ accountId: 'ar', accountNumber: '1.2.1', name: 'Piutang Usaha', amount: 280 }, { accountId: 'fee', accountNumber: '6.5', name: 'Beban Komisi', amount: -8 }],
    investing: [],
    financing: [{ accountId: 'cap', accountNumber: '3.3', name: 'Setoran Modal', amount: 200 }],
  },
  openingCash: 500, openingBalanceEntries: 0, closingCash: 972, difference: 0, meta: { review: [] },
  ...over,
});

function renderPage(data: CashFlowData) {
  get.mockImplementation(async (url: string) => (url === '/reports/cash-flow' ? { data } : { data: {} }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/reports/cash-flow?startDate=2413-06-01&endDate=2413-06-30']}>
        <CashFlow />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const footerRow = async (label: RegExp) => {
  const cell = await screen.findByRole('rowheader', { name: label }).catch(() => null)
    ?? (await screen.findAllByText(label)).find((el) => el.closest('tfoot'));
  const row = cell?.closest('tr');
  if (!row) throw new Error(`no footer row ${label}`);
  return row;
};

beforeEach(() => get.mockReset());

describe('CashFlow page (E2-R20)', () => {
  it('asks for the selected range and shows opening and closing cash from the ledger, account numbers on the rows', async () => {
    renderPage(report());
    expect(within(await footerRow(/^(Saldo Kas Awal|Opening Cash)$/)).getByText(/500/)).toBeTruthy();
    expect(within(await footerRow(/^(Saldo Kas Akhir|Closing Cash)$/)).getByText(/972/)).toBeTruthy();
    expect(get).toHaveBeenCalledWith('/reports/cash-flow', { params: { startDate: '2413-06-01', endDate: '2413-06-30' } });
    expect(screen.getByText('1.2.1')).toBeTruthy();
    expect(screen.queryByText(/^(Selisih|Difference) \(/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the difference row and a warning when the ledger does not close', async () => {
    renderPage(report({ closingCash: 985, difference: -13 }));
    expect(within(await footerRow(/^(Selisih|Difference) \(/)).getByText(/13/)).toBeTruthy();
    expect((await screen.findByRole('alert')).textContent).toMatch(/13/);
  });

  it('98: an account line opens its ledger, an asset sale is one line, and the net change is in Indonesian', async () => {
    renderPage(report({ investing: 100, netChange: 572, closingCash: 1072, details: {
      ...report().details, investing: [{ accountId: null, accountNumber: '', name: 'Penjualan aset tetap', amount: 100, kind: 'assetSale' }],
    } }));
    fireEvent.click(await screen.findByRole('button', { name: /Piutang Usaha/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Piutang Usaha');
    expect(get).toHaveBeenCalledWith(expect.stringContaining('ledger-detail'), expect.objectContaining({ params: expect.objectContaining({ startDate: '2413-06-01', endDate: '2413-06-30' }) }));
    expect(screen.getByText('Penjualan Aset Tetap')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Penjualan Aset/ })).toBeNull();
    expect(screen.getByText('Perubahan Kas Bersih (Kenaikan/Penurunan)')).toBeInTheDocument();
    expect(screen.queryByText(/Net Change/i)).toBeNull();
  });

  it('explains opening balance journals inside the range and counterparts without a category', async () => {
    renderPage(report({ openingBalanceEntries: 500, meta: { review: [{ accountId: 'x', accountNumber: '9.9', name: 'Lain-lain', amount: -5 }] } }));
    const opening = await screen.findByText(/(jurnal saldo awal|opening balance journals)/);
    expect(opening.closest('[role="status"]')?.textContent).toMatch(/Rp\s?500\b/);
    expect(screen.getByText(/(tanpa kategori arus kas|without a cash flow category)/).textContent).toContain('9.9');
  });
});
