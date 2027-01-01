import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, downloadExcel } = vi.hoisted(() => ({ get: vi.fn(), downloadExcel: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('@/lib/exportExcel', () => ({ downloadExcel }));

import AssetDisposals from './AssetDisposals';
import type { DisposalReport } from '@/components/fixed-assets/disposalReport';

const row = (id: string, name: string, gainLoss: number, over: object = {}) => ({
  assetId: id, assetNumber: `FA-${id}`, name, category: 'Mesin', kind: 'SALE' as const, disposalDate: '2405-06-10', journalDate: '2405-06-10',
  entryNumber: `JV-${id}`, buyerName: null, disposalProof: null, cost: 100_000_000, accumulated: 60_000_000, bookValue: 40_000_000,
  proceeds: 40_000_000 + gainLoss, gainLoss, ...over,
});
const REPORT: DisposalReport = {
  startDate: '2405-01-01', endDate: '2405-12-31',
  account: { id: 'acc', accountNumber: '8.6', name: 'Laba Rugi Pelepasan Aset' },
  rows: [row('1', 'Mesin giling', 5_000_000, { disposalProof: 'INV-77' }), row('2', 'Truk', -2_000_000)],
  totals: { count: 2, cost: 200_000_000, accumulated: 120_000_000, bookValue: 80_000_000, proceeds: 83_000_000, gain: 5_000_000, loss: 2_000_000, net: 3_000_000 },
  elsewhere: [row('3', 'Aset lama', -1_500_000)],
  unjournaled: [row('4', 'Meja', 0)],
  reconciliation: {
    movement: 3_250_000, disposalsNet: 3_000_000, difference: 250_000,
    otherEntries: [{ journalEntryId: 'j', entryNumber: 'JV-9', date: '2405-07-01', narration: 'Koreksi', amount: 250_000 }],
  },
};

beforeEach(() => {
  downloadExcel.mockReset().mockResolvedValue(undefined);
  get.mockReset().mockImplementation(async (url: string) => {
    if (url === '/fixed-assets/disposals') return { data: REPORT };
    if (url === '/fixed-assets/categories') return { data: ['Mesin'] };
    return { data: {} };
  });
});

const open = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={['/reports/asset-disposals?startDate=2405-01-01&endDate=2405-12-31']}><AssetDisposals /></MemoryRouter>
  </QueryClientProvider>,
);
const table = (name: string) => within(screen.getByRole('table', { name }));

describe('Laporan Pelepasan Aset', () => {
  it('lists the disposals with their total and sets them against the ledger', async () => {
    open();
    expect(await screen.findByText('Mesin giling')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/fixed-assets/disposals', { params: { startDate: '2405-01-01', endDate: '2405-12-31' } });
    const list = table('Aset yang dilepas');
    expect(list.getByText('INV-77')).toBeInTheDocument();
    const total = within(list.getByRole('row', { name: /^Total/ }));
    expect(total.getByText('2 aset')).toBeInTheDocument();
    expect(total.getByText('5.000.000')).toBeInTheDocument();
    expect(total.getByText('2.000.000')).toBeInTheDocument();
    expect(list.queryByText('Aset lama')).toBeNull();

    const movement = screen.getByText('Mutasi akun 8.6 Laba Rugi Pelepasan Aset pada periode ini').parentElement!;
    expect(movement).toHaveTextContent(/3\.250\.000/);
    expect(table('Bukan dari pelepasan aset').getByText('250.000')).toBeInTheDocument();
    // Screen check L2: one style for a negative amount on the whole report, as every report: parentheses.
    expect(screen.getByText('Selisih').parentElement).toHaveTextContent('Rp 250.000');
    expect(table('Selisih tidak di akun laba rugi pelepasan').getByText('Aset lama')).toBeInTheDocument();
    expect(table('Belum dijurnal').getByText('Meja')).toBeInTheDocument();
  });

  it('shows a negative amount in parentheses everywhere (screen check L2)', async () => {
    get.mockImplementation(async (url: string) => (url === '/fixed-assets/disposals'
      ? { data: { ...REPORT, reconciliation: { ...REPORT.reconciliation, movement: -2_000_000, difference: -5_000_000, otherEntries: [{ ...REPORT.reconciliation.otherEntries[0], amount: -125_000 }] } } }
      : { data: ['Mesin'] }));
    open();
    expect(await screen.findByText('Mesin giling')).toBeInTheDocument();
    expect(table('Bukan dari pelepasan aset').getByText('(125.000)')).toBeInTheDocument();
    expect(screen.getByText('Mutasi akun 8.6 Laba Rugi Pelepasan Aset pada periode ini').parentElement).toHaveTextContent('(Rp 2.000.000)');
    expect(document.body.textContent).not.toMatch(/-Rp|(?<![\w-])-\d/);
  });

  it('exports the same period to Excel through the server', async () => {
    open();
    await screen.findByText('Mesin giling');
    fireEvent.click(screen.getByRole('button', { name: /Excel/ }));
    await waitFor(() => expect(downloadExcel).toHaveBeenCalledWith(
      '/fixed-assets/disposals/export', { startDate: '2405-01-01', endDate: '2405-12-31' }, 'Pelepasan-Aset-2405-01-01-sd-2405-12-31',
    ));
  });
});
