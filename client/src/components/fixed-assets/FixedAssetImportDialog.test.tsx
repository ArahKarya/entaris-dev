import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FixedAssetImportDialog } from './FixedAssetImportDialog';
import { chooseOption, stubRadixDom } from './testing';

const mapped = (id: string, accountNumber: string) => [{ accountId: id, accountNumber, accountName: id }];
/** Without the opening, method and closed month columns: a template from before they existed. */
const OLD_FILE =
  'name,category,description,acquisition_date,acquisition_cost,useful_life_months,salvage_value,asset_account_id,depreciation_account_id,accumulated_dep_account_id\n' +
  'Hilux,Kendaraan,,2097-01-15,1000,12,0,a-16,a-6,a-17';
const NEW_FILE = OLD_FILE.replace('\n', ',depreciation_method,opening_accumulated,remaining_months,closed_months\n') + ',,400,6,';

async function upload(text: string) {
  const file = new File([text], 'aset.csv');
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(text) });
  await waitFor(() => expect(screen.getByLabelText(/Pilih file CSV/)).toBeEnabled());
  fireEvent.change(screen.getByLabelText(/Pilih file CSV/), { target: { files: [file] } });
  await screen.findByText('1 baris terbaca');
}
const importButton = () => screen.findByRole('button', { name: 'Impor 1 aset' });

const checkButton = () => screen.getByRole('button', { name: 'Periksa' });
/** Answer of the check for the one asset of the files above. */
const result = ({ difference = 0, ...over }: { difference?: number; [key: string]: unknown }) => ({
  ready: true, count: 1, openingDay: '2097-06-01', notInFile: [], openDisposals: [], derivedMonths: [], warnings: [],
  accounts: [{
    accountId: 'a-16', accountNumber: '1.6.3', name: 'Kendaraan', kind: 'COST', ledger: 0, registered: 0, disposedWithoutJournal: 0,
    controlTotal: 1000 + difference, inFile: 1000, difference,
  }],
  ...over,
});

vi.setConfig({ testTimeout: 60_000 });
beforeAll(stubRadixDom);
beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({ data: { count: 1, scheduleEntries: 6 } });
  get.mockReset();
  get.mockImplementation((url: string) => Promise.resolve({
    data: url === '/system-accounts'
      ? { mappings: { FIXED_ASSET: mapped('a-16', '1.6.3'), ACCUM_DEPRECIATION: mapped('a-17', '1.7.2'), DEPRECIATION_EXPENSE: mapped('a-6', '6.22') } }
      : [],
  }));
});

describe('FixedAssetImportDialog', () => {
  it('reads an old file, but not as an opening balance without its accumulated depreciation', async () => {
    const onOpenChange = vi.fn();
    render(<QueryClientProvider client={new QueryClient()}><FixedAssetImportDialog open onOpenChange={onOpenChange} /></QueryClientProvider>);
    await upload(OLD_FILE);
    fireEvent.click(checkButton());
    expect(await screen.findByText('Pilih sumber perolehan.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    await chooseOption(/Sumber perolehan/, 'Saldo awal');
    expect((await screen.findAllByText('Baris 2: opening_accumulated kosong')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Impor 1 aset' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Pilih file lain' }));
    await upload(NEW_FILE);
    await chooseOption(/Saldo awal di buku besar/, 'Belum ada, posting jurnal saldo awal');
    post.mockRejectedValueOnce({ response: { status: 400, data: { code: 'CLOSED_MONTHS_UNDECIDED', error: 'Aset ke-1 (Hilux): 3 bulan tertutup.' } } });
    fireEvent.click(checkButton());
    // Decided per row in the file, so it is only shown.
    expect(await screen.findByText('Aset ke-1 (Hilux): 3 bulan tertutup.')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Penyusutan bulan-bulan itu/ })).toBeNull();

    fireEvent.change(screen.getByLabelText(/1\.6\.3/), { target: { value: '1000' } });
    fireEvent.change(screen.getByLabelText(/1\.7\.2/), { target: { value: '400' } });
    post.mockRejectedValueOnce({ response: { status: 409, data: { code: 'OPENING_MAY_DUPLICATE', error: 'Mungkin sudah ada.' } } });
    fireEvent.click(checkButton());
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sudah saya periksa/ }));
    post.mockResolvedValueOnce({ data: result({}) });
    fireEvent.click(checkButton());
    expect(await screen.findByText(/Total setiap akun sama dengan neraca/)).toBeInTheDocument();
    fireEvent.click(await importButton());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const body = {
      acquisitionSource: 'OPENING', alreadyInGl: false, confirmNotInGl: true, controlTotals: [{ accountId: 'a-16', amount: 1000 }, { accountId: 'a-17', amount: 400 }],
      assets: [expect.objectContaining({ name: 'Hilux', openingAccumulated: 400, remainingMonths: 6, assetAccountId: 'a-16' })],
    };
    expect(post).toHaveBeenCalledWith('/fixed-assets/import/check', body);
    expect(post).toHaveBeenLastCalledWith('/fixed-assets/import', body, expect.anything());
  });

  it('cannot be saved while an account differs, and a change after the check asks for a new one', async () => {
    render(<QueryClientProvider client={new QueryClient()}><FixedAssetImportDialog open onOpenChange={vi.fn()} /></QueryClientProvider>);
    await upload(NEW_FILE);
    await chooseOption(/Sumber perolehan/, 'Saldo awal');
    await chooseOption(/Saldo awal di buku besar/, 'Belum ada, posting jurnal saldo awal');
    expect(await importButton()).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/1\.6\.3/), { target: { value: '1001' } });
    post.mockResolvedValueOnce({
      data: result({
        ready: false, difference: 1, openDisposals: [{ assetId: 'fa-9', assetNumber: 'FA-9', name: 'Forklift lama', disposedOn: '2096-06-10', cost: 500, accumulated: 0 }],
        warnings: [{ row: 1, message: 'Aset ke-1 (Hilux) mirip FA-1.' }], derivedMonths: [{ row: 1, name: 'Hilux', remainingMonths: 6 }] }),
    });
    fireEvent.click(checkButton());
    expect(await screen.findByText(/belum sama dengan neraca/)).toBeInTheDocument();
    expect(screen.getByRole('row', { name: /1\.6\.3 Kendaraan .* 1$/ })).toBeInTheDocument();
    expect(screen.getByText('Aset ke-1 (Hilux) mirip FA-1.')).toBeInTheDocument();
    expect(screen.getByText('Hilux: 6 bulan')).toBeInTheDocument();
    expect(screen.getByText(/^FA-9 Forklift lama, dilepas .*2096: harga perolehan Rp.500, akumulasi Rp.0$/)).toBeInTheDocument();
    expect(await importButton()).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/1\.6\.3/), { target: { value: '1000' } });
    post.mockResolvedValueOnce({ data: result({}) });
    fireEvent.click(checkButton());
    await waitFor(async () => expect(await importButton()).toBeEnabled());
    fireEvent.change(screen.getByLabelText(/1\.6\.3/), { target: { value: '999' } });
    expect(await importButton()).toBeDisabled();
    expect(post.mock.calls.map(([url]) => url)).toEqual(['/fixed-assets/import/check', '/fixed-assets/import/check']);
  });
});
