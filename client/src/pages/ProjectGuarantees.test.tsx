import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, exportToExcel } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), exportToExcel: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, patch: vi.fn() } }));
vi.mock('@/lib/exportExcel', () => ({ exportToExcel }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/lib/date', async (orig) => ({ ...(await orig<typeof import('@/lib/date')>()), todayLocal: () => '2026-03-31' }));
vi.mock('@/hooks/usePartyPicker', () => ({ usePartyPicker: () => ({ pickerProps: { options: [] } }) }));

import { ProjectGuarantees } from './ProjectGuarantees';

// A page render took over 30 s on a loaded laptop.
vi.setConfig({ testTimeout: 90_000 });

const holding = { id: 'a18', accountNumber: '1.8', name: 'Uang Jaminan' };
const row = {
  id: 'g1', guaranteeNumber: 'UJ-202511-0001', date: '2025-11-10T00:00:00.000Z', guaranteeType: 'Pelaksanaan', projectName: 'Proyek Uji',
  amount: '50000000', status: 'Selesai', party: { id: 'p1', name: 'PT Pemberi' }, account: null, settlements: [],
  totalReturned: 50_000_000, totalForfeited: 0, outstanding: 0, dueState: null,
};
/** The same guarantee at 31 Dec 2025: still out, returned in January. */
const rowAsOf = { ...row, totalReturned: 0, outstanding: 50_000_000, statusAsOf: 'Disetor', guaranteeAccount: holding, comparedToGl: true };
const summary = {
  count: 1, cancelledCount: 0, activeCount: 0, settledCount: 1, totalDeposited: 50_000_000, totalReturned: 0, totalForfeited: 0,
  totalOutstanding: 0, overdueCount: 0, overdueOutstanding: 0, dueSoonCount: 0, dueSoonOutstanding: 0,
};
const summaryAsOf = {
  ...summary, asOf: '2025-12-31', accounts: [{ accountId: 'a18', accountNumber: '1.8', name: 'Uang Jaminan', outstanding: 50_000_000.01 }],
  notComparedCount: 1, notComparedOutstanding: 200_000_000,
};

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

let current: object;
beforeEach(() => {
  current = row;
  get.mockReset();
  exportToExcel.mockReset();
  get.mockImplementation(async (url: string, config?: { params?: Record<string, unknown> }) => {
    const asOf = config?.params?.asOf;
    if (url.endsWith('/summary')) return { data: asOf ? summaryAsOf : summary };
    return { data: { data: [asOf ? rowAsOf : current], total: 1, page: 1, limit: 25 } };
  });
});

function open(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}><ProjectGuarantees /></MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.findByText('UJ-202511-0001');
}
const settleButton = () => screen.queryByRole('button', { name: 'Settlement' });
const listCalls = () => get.mock.calls.filter(([url]) => url === '/project-guarantees').map(([, config]) => config.params);

describe('ProjectGuarantees: per tanggal', () => {
  it('shows the position of the day per holding account and allows no posting from it', async () => {
    fireEvent.click(await open('/project-guarantees?asOf=2025-12-31'));
    expect(listCalls()[0]).toMatchObject({ asOf: '2025-12-31', page: 1 });
    expect(get).toHaveBeenCalledWith('/project-guarantees/summary', { params: { asOf: '2025-12-31' } });
    expect(screen.getByText('Posisi per 31 Des 2025')).toBeInTheDocument();
    expect(await screen.findByText(/50\.000\.000,01/)).toBeInTheDocument();
    expect(screen.getByText(/1 jaminan \(Rp\s200\.000\.000\) belum dihitung/)).toBeInTheDocument();

    const sheet = await screen.findByRole('dialog');
    expect(sheet).toHaveTextContent('Disetor');
    expect(sheet).toHaveTextContent('1.8 · Uang Jaminan');
    expect(settleButton()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Batalkan setoran' })).toBeNull();
  });

  it('asks the server for the day picked, and for today again when cleared', async () => {
    await open('/project-guarantees');
    fireEvent.change(screen.getByLabelText('Per tanggal'), { target: { value: '31/12/2025' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Lihat posisi sekarang' }));
    await waitFor(() => expect(screen.queryByText(/Posisi per/)).toBeNull());
    expect(listCalls().map((p) => p.asOf)).toContain('2025-12-31');
    expect(screen.getByLabelText('Per tanggal')).toHaveValue('');
  });

  it('exports the day shown, in pages the endpoint can return', async () => {
    await open('/project-guarantees?asOf=2025-12-31&status=Disetor');
    fireEvent.click(screen.getByRole('button', { name: 'Ekspor Excel' }));
    await waitFor(() => expect(exportToExcel).toHaveBeenCalled());
    expect(listCalls().at(-1)).toEqual({ asOf: '2025-12-31', status: 'Disetor', sort: '-date', page: 1, limit: 200 });
    const [rows, fileName] = exportToExcel.mock.calls[0];
    expect(fileName).toBe('uang-jaminan-per-2025-12-31');
    expect(rows[0]).toMatchObject({ Nomor: 'UJ-202511-0001', Sisa: 50_000_000, Status: 'Disetor' });
  });
});

describe('ProjectGuarantees: tampilan sekarang', () => {
  it('still settles a remainder of Rp 0,01, not before the last settlement', async () => {
    current = {
      ...row, status: 'Disetor', outstanding: 0.01,
      settlements: [{ id: 's1', date: '2026-01-15T00:00:00.000Z', returnAmount: '49999999.99', forfeitAmount: '0', isCancelled: false }],
    };
    fireEvent.click(await open('/project-guarantees'));
    fireEvent.click(await screen.findByRole('button', { name: 'Settlement' }));
    expect(await screen.findByText('Paling awal 15 Jan 2026.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Bulatkan sisa Rp\s0,01/ })).toBeInTheDocument();
  });

  it('says a guarantee registered without a journal leaves the ledger unchanged when cancelled', async () => {
    current = { ...row, status: 'Disetor', outstanding: 50_000_000, isOpening: true, openingAsOf: '2026-01-01T00:00:00.000Z' };
    fireEvent.click(await open('/project-guarantees'));
    expect(await screen.findByText('Tanpa jurnal, dihitung sejak 01 Jan 2026')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Batalkan setoran' }));
    expect(await screen.findByText(/buku besar tidak berubah/)).toBeInTheDocument();
  });
});
