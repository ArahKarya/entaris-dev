import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ConfirmLegacyDialog } from './ConfirmLegacyDialog';
import { ConfirmLegacyListDialog } from './ConfirmLegacyListDialog';
import { legacyWorkListCsv, parseLegacyConfirmation } from './legacy-confirmation';
import { chooseOption, pick, stubRadixDom, type } from './testing';
import type { FixedAssetRow } from './types';

const legacy = (n: number, over: Partial<FixedAssetRow> = {}) => ({
  id: `fa-${n}`, assetNumber: `FA-${n}`, name: `Mesin ${n}`, category: 'Mesin', status: 'Active', acquisitionSource: 'LEGACY', description: null,
  acquisitionDate: '2094-01-10T00:00:00.000Z', acquisitionCost: '100000000', accumulatedDepreciation: '0', bookValue: '100000000',
  usefulLifeMonths: 60, salvageValue: '0', depreciationMethod: 'straight_line',
  assetAccount: { id: 'a-asset', accountNumber: '1.6.4', name: 'Mesin' }, depreciationAccount: null, accumulatedDepAccount: null, ...over,
}) as FixedAssetRow;
const HEADER = 'asset_number,acquisition_source,opening_accumulated,remaining_months,journal_number,closed_months';

const show = (ui: React.ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

vi.setConfig({ testTimeout: 60_000 });
beforeAll(stubRadixDom);
beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({ data: { count: 2 } });
  get.mockReset();
  get.mockImplementation((url: string, config?: { params: { search?: string } }) => Promise.resolve({
    data: url === '/journals'
      ? { total: 1, data: config?.params.search === 'JV-9' ? [{ id: 'je-9', entryNumber: 'JV-9', items: [] }] : [] }
      : { data: [legacy(1), legacy(2), legacy(3)], total: 3 },
  }));
});

describe('ConfirmLegacyDialog', () => {
  it('confirms an opening balance; the accumulated depreciation is never assumed', async () => {
    const onClose = vi.fn();
    show(<ConfirmLegacyDialog asset={legacy(1, { accumulatedDepreciation: '2000000' })} onClose={onClose} />);
    await chooseOption(/Sumber perolehan/, 'Saldo awal');
    const submit = screen.getByRole('button', { name: 'Pastikan aset' });
    fireEvent.click(submit);
    expect(await screen.findByText('Isi akumulasi penyusutan awal, 0 bila belum ada.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    type(/Akumulasi penyusutan awal/, '60.000.000');
    // 100 less 2 posted and 60 opening.
    expect(screen.getByText('Nilai buku sesudah dipastikan').parentElement).toHaveTextContent('38.000.000');
    post.mockRejectedValueOnce({ response: { data: { code: 'OPENING_REMAINING_MONTHS_REQUIRED', error: 'Sisa umur dalam bulan wajib diisi.' } } });
    fireEvent.click(submit);
    expect(await screen.findByText('Sisa umur dalam bulan wajib diisi.')).toBeInTheDocument();
    type(/Sisa umur/, '12');
    fireEvent.click(submit);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post).toHaveBeenLastCalledWith(
      '/fixed-assets/fa-1/confirm-legacy', { acquisitionSource: 'OPENING', openingAccumulated: 60_000_000, remainingMonths: 12 }, expect.anything(),
    );
  });

  it('a question that follows on an answer joins it: both are sent, and another answer withdraws it', async () => {
    const onClose = vi.fn();
    const ask = (code: string, error: string) => post.mockRejectedValueOnce({ response: { data: { code, error } } });
    const linked = { acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: 'je-9', closedMonths: 'IN_OPENING' };
    get.mockResolvedValue({ data: { total: 1, data: [{ id: 'je-9', entryNumber: 'JV-9', date: '2094-01-10', narration: 'Beli mesin', sourceType: 'MANUAL', items: [{ accountId: 'a-asset', debit: '100000000', credit: '0' }] }] } });
    show(<ConfirmLegacyDialog asset={legacy(1)} onClose={onClose} />);
    await chooseOption(/Sumber perolehan/, 'Tautkan jurnal yang sudah ada');
    await pick(/Jurnal pembelian/, /JV-9/);
    const submit = screen.getByRole('button', { name: 'Pastikan aset' });
    ask('CLOSED_MONTHS_UNDECIDED', 'Semua bulan ada di tahun tertutup.');
    fireEvent.click(submit);
    await screen.findByText('Semua bulan ada di tahun tertutup.');
    await chooseOption(/Penyusutan bulan-bulan itu/, 'Sudah dibebankan di buku besar');
    type(/Jumlah yang sudah dibebankan/, '60.000.000');
    // An old asset keeps its own months until the server says none are left.
    expect(screen.queryByLabelText(/Sisa umur/)).not.toBeInTheDocument();

    ask('OPENING_REMAINING_MONTHS_REQUIRED', 'Sisa umur dalam bulan wajib diisi.');
    fireEvent.click(submit);
    await screen.findByText('Sisa umur dalam bulan wajib diisi.');
    expect(post.mock.lastCall?.[1]).toEqual({ ...linked, openingAccumulated: 60_000_000 });
    expect(submit).toBeDisabled();
    type(/Sisa umur/, '12');

    // The months were asked for because of the amount.
    type(/Jumlah yang sudah dibebankan/, '50.000.000');
    expect(screen.queryByLabelText(/Sisa umur/)).not.toBeInTheDocument();
    ask('OPENING_REMAINING_MONTHS_REQUIRED', 'Sisa umur dalam bulan wajib diisi.');
    fireEvent.click(submit);
    await screen.findByText('Sisa umur dalam bulan wajib diisi.');
    expect(post.mock.lastCall?.[1]).toEqual({ ...linked, openingAccumulated: 50_000_000 });
    expect(submit).toBeDisabled();
    type(/Sisa umur/, '10');
    fireEvent.click(submit);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post.mock.lastCall?.[1]).toEqual({ ...linked, openingAccumulated: 50_000_000, remainingMonths: 10 });
  });
});

describe('work list of old assets', () => {
  it('reads back its own download: rows not filled in are skipped, wrong ones named', () => {
    const assets = [legacy(1), legacy(2)];
    const file = legacyWorkListCsv(assets);
    expect(parseLegacyConfirmation(file, assets)).toEqual({ ok: true, rows: [], skipped: 2 });

    const res = parseLegacyConfirmation([
      HEADER, 'FA-1,OPENING,60000000,,,', 'FA-2,LINK_JOURNAL,,,JV-9,ARREARS', 'FA-2,OPENING,,,,', 'FA-7,JUAL,60.000,x,,NANTI', 'FA-3,,,,,',
    ].join('\n'), assets);
    if (!res.ok) throw new Error(res.error);
    expect(res.skipped).toBe(1);
    expect(res.rows[0]).toMatchObject({ assetId: 'fa-1', source: 'OPENING', openingAccumulated: 60_000_000, remainingMonths: null });
    expect(res.rows[0].error).toBeUndefined();
    expect(res.rows.slice(1).map((r) => r.error)).toEqual([
      'Baris 3: asset_number muncul lebih dari sekali',
      'Baris 4: asset_number muncul lebih dari sekali; opening_accumulated kosong',
      'Baris 5: asset_number bukan aset lama yang perlu dipastikan; acquisition_source tidak valid; opening_accumulated tidak valid; remaining_months tidak valid; closed_months tidak valid',
    ]);
  });

  it('sends the whole list at once, with journals by number; an unknown number stops it', async () => {
    const onClose = vi.fn();
    show(<ConfirmLegacyListDialog onClose={onClose} />);
    const upload = async (...rows: string[]) => {
      const file = new File([[HEADER, ...rows].join('\n')], 'aset-lama.csv');
      Object.defineProperty(file, 'text', { value: () => Promise.resolve([HEADER, ...rows].join('\n')) });
      const input = await screen.findByLabelText(/Berkas CSV/);
      // jsdom does not derive the value from the files above. A browser fires no change event for the path it still holds.
      Object.defineProperty(input, 'value', { configurable: true, writable: true, value: 'C:\\fakepath\\aset-lama.csv' });
      fireEvent.change(input, { target: { files: [file] } });
      expect(input).toHaveProperty('value', '');
      fireEvent.click(await screen.findByRole('button', { name: 'Pastikan 2 aset' }));
    };
    await upload('FA-1,OPENING,60000000,,,', 'FA-2,LINK_JOURNAL,,,JV-8,');
    expect(await screen.findByText('Baris 3: jurnal JV-8 tidak ditemukan')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    await upload('FA-1,OPENING,60000000,,,', 'FA-2,LINK_JOURNAL,,,JV-9,');
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith('/fixed-assets/confirm-legacy', { assets: [
      { assetId: 'fa-1', acquisitionSource: 'OPENING', openingAccumulated: 60_000_000 },
      { assetId: 'fa-2', acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: 'je-9' },
    ] }, expect.anything());
  });
});
