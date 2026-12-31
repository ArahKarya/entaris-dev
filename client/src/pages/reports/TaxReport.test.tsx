import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const { get, exportToExcel } = vi.hoisted(() => ({ get: vi.fn(), exportToExcel: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('@/lib/exportExcel', () => ({ exportToExcel }));
vi.mock('@/lib/permissions', async (original) => ({ ...(await original<typeof import('@/lib/permissions')>()), can: () => true, cap: () => true, isSuperAdmin: () => true }));

import TaxReport from './TaxReport';

const agrees = { keluaran: 0, masukan: 0 };
const vat = { ppnKeluaran: 990_000, ppnMasukan: 66_000, ppnDiBiaya: 528_000, pph: null, net: 924_000, jurnalManual: { keluaran: 1_650_000, masukan: 0 }, selisihBukuBesar: agrees };
const REPORT = {
  taxStatus: 'PKP', months: [{ month: '2026-11', ...vat }], totals: vat, tanpaPpn: { dibebaskan: 7_000_000, tidakKena: 0 }, belumDiakrual: [] as unknown[],
  glCheck: {
    output: { accounts: [{ accountNumber: '2.2.1', name: 'PPN Keluaran' }], report: 990_000, manual: 1_650_000, gl: 2_640_000, difference: 0 },
    input: { accounts: [{ accountNumber: '1.5.3', name: 'PPN Masukan' }], report: 66_000, manual: 0, gl: 66_000, difference: 0 },
  },
};
const row = (over: Record<string, unknown>) => ({
  side: 'output', kind: 'INVOICE', day: '2026-11-25', documentType: 'SalesInvoice', documentId: 'si1', number: 'SI-1', party: 'Customer A',
  sourceNumber: null, buyerNoteNumber: null, base: 10_000_000, vat: 1_100_000, inCost: 0, exempt: 0, notTaxable: 0, ...over,
});
const ROWS = {
  rows: [
    row({}),
    row({ kind: 'SALES_RETURN', day: '2026-11-27', documentType: 'SalesReturn', documentId: 'sr1', number: 'RN-1', sourceNumber: 'SI-1', buyerNoteNumber: 'NR-77', base: -1_000_000, vat: -110_000 }),
    row({ kind: 'REST_NOT_CHARGED', documentType: 'DeliveryOrder', documentId: 'do1', number: 'DO-1', base: null, vat: 5_000 }),
    row({ side: 'input', kind: 'PURCHASE_INVOICE', documentType: 'PurchaseInvoice', documentId: 'pi1', number: 'PI-1', party: 'Supplier B', base: 5_400_000, vat: 66_000, inCost: 528_000 }),
  ],
  manualJournals: [{ side: 'output', id: 'j1', day: '2026-11-28', number: 'JV-2611-0009', narration: 'Jual mesin', amount: 1_650_000 }],
};

const answer = (report: unknown, rows: unknown = ROWS) => get.mockImplementation(async (url: string) => ({ data: url === '/tax/report/rows' ? rows : report }));
const show = () => render(
  <MemoryRouter initialEntries={['/reports/tax?startDate=2026-11-10&endDate=2026-12-31']}>
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TaxReport />
    </QueryClientProvider>
  </MemoryRouter>,
);

beforeAll(async () => { await i18n.loadNamespaces(['reports', 'vat']); });
beforeEach(() => { get.mockReset(); exportToExcel.mockReset(); answer(REPORT); });

describe('TaxReport: PPh (S14 #8)', () => {
  it.each([['id', 'PPh belum dihitung'], ['en', 'PPh not calculated']])('%s: says PPh is not calculated instead of Rp 0', async (lang, text) => {
    await i18n.changeLanguage(lang);
    show();
    expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
    expect(await screen.findAllByRole('table')).not.toHaveLength(0);
    expect(screen.queryByRole('columnheader', { name: 'PPh' })).toBeNull();
    await i18n.changeLanguage('id');
  });
});

describe('TaxReport: the figures', () => {
  it('shows credited PPN, the difference and PPN in the cost apart, with sales without PPN', async () => {
    show();
    const month = (await screen.findByRole('button', { name: 'Lihat rincian Nov 2026' })).closest('tr')!;
    expect(within(month).getAllByRole('cell').map((c) => c.textContent?.replace(/\s/g, ' '))).toEqual(['Rp 990.000', 'Rp 66.000', 'Rp 924.000', 'Rp 528.000']);
    expect(screen.getByRole('columnheader', { name: 'PPN Masukan (dikreditkan)' })).toBeInTheDocument();
    expect(screen.getByText(/bukan lagi di PPN Masukan/)).toBeInTheDocument();
    expect(screen.getByText('Dibebaskan').closest('div')).toHaveTextContent('7.000.000');
  });

  it('sets the manual journals beside the report and says that both together are the ledger', async () => {
    show();
    const output = (await screen.findByText('2.2.1 PPN Keluaran')).closest('tr')!;
    expect(within(output).getAllByRole('cell').map((c) => c.textContent)).toEqual(['990.000', '1.650.000', '2.640.000', '0']);
    expect(screen.getByText(/sama dengan Buku Besar di setiap bulan/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('names the months that differ from the ledger, also when the total agrees', async () => {
    const off = (n: number) => ({ ...vat, selisihBukuBesar: { keluaran: n, masukan: 0 } });
    answer({ ...REPORT, months: [{ month: '2026-11', ...off(5) }, { month: '2026-12', ...off(-5) }] });
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Bulan yang berbeda: Nov 2026, Des 2026.');
  });

  it('marks a month whose deliveries are not booked yet, and asks for a missing tax status', async () => {
    answer({ ...REPORT, taxStatus: null, belumDiakrual: [{ month: '2026-11', notes: 2, vat: 396_000, unknown: 1 }] });
    show();
    expect(await screen.findByRole('button', { name: 'Lihat rincian Nov 2026 (sementara)' })).toBeInTheDocument();
    expect(screen.getByText(/dari 2 Surat Jalan belum dicatat/)).toHaveTextContent('396.000');
    expect(screen.getByText(/^1 Surat Jalan belum punya harga atau PPN/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Isi di Pengaturan' })).toHaveAttribute('href', '/settings?tab=company');
  });

  it('still names the deliveries when the range has no figures yet', async () => {
    answer({ ...REPORT, months: [], belumDiakrual: [{ month: '2026-11', notes: 1, vat: 396_000, unknown: 0 }] });
    show();
    expect(await screen.findByText('Angka Nov 2026 masih sementara')).toBeInTheDocument();
  });

  it('exports the same columns, with the manual journals', async () => {
    show();
    await screen.findByRole('button', { name: 'Lihat rincian Nov 2026' });
    fireEvent.click(screen.getByRole('button', { name: 'Ekspor Excel' }));
    expect(exportToExcel.mock.calls[0][0][0]).toMatchObject({
      'PPN Keluaran (Rp)': 990_000, 'PPN Masukan dikreditkan (Rp)': 66_000, 'PPN di biaya (Rp)': 528_000, 'Jurnal manual PPN Keluaran (Rp)': 1_650_000,
    });
  });
});

describe('TaxReport: a month opens to its documents', () => {
  it('asks for the days inside the range and links each document, with the numbers of a return', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Lihat rincian Nov 2026' }));
    const drawer = await screen.findByRole('dialog', { name: 'Rincian PPN Nov 2026' });
    const ret = (await within(drawer).findByRole('link', { name: 'RN-1' })).closest('tr')!;
    expect(get).toHaveBeenCalledWith('/tax/report/rows', { params: { startDate: '2026-11-10', endDate: '2026-11-30' } });
    expect(ret).toHaveTextContent('Atas SI-1');
    expect(ret).toHaveTextContent('Nota retur pembeli NR-77');
    expect(ret).toHaveTextContent('(110.000)');
    expect(within(drawer).getByRole('link', { name: 'SI-1' })).toHaveAttribute('href', '/sales?q=SI-1');
    expect(within(drawer).getByRole('link', { name: 'PI-1' }).closest('tr')).toHaveTextContent('528.000');
    expect(within(drawer).getByRole('link', { name: 'DO-1' }).closest('tr')).toHaveTextContent('—');
    expect(within(drawer).getByRole('link', { name: 'JV-2611-0009' }).closest('tr')).toHaveTextContent('1.650.000');
  });

  it('shows two equal events of one document on one day as two rows', async () => {
    const revision = row({ side: 'input', kind: 'PURCHASE_REVISION', documentType: 'PurchaseInvoice', documentId: 'pi1', number: 'PI-1', base: 100_000, vat: 11_000 });
    answer(REPORT, { rows: [revision, revision], manualJournals: [] });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      show();
      fireEvent.click(await screen.findByRole('button', { name: 'Lihat rincian Nov 2026' }));
      const drawer = await screen.findByRole('dialog', { name: 'Rincian PPN Nov 2026' });
      expect(await within(drawer).findAllByRole('link', { name: 'PI-1' })).toHaveLength(2);
      expect(error.mock.calls.flat().join(' ')).not.toMatch(/same key/);
    } finally {
      error.mockRestore();
    }
  });

  it('a failed load offers a retry', async () => {
    get.mockImplementation(async (url: string) => { if (url === '/tax/report/rows') throw new Error('x'); return { data: REPORT }; });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Lihat rincian Nov 2026' }));
    expect(await screen.findByText('Rincian PPN gagal dimuat')).toBeInTheDocument();
  });
});
