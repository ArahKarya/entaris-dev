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
    fireEvent.click(await importButton());
    expect(await screen.findByText('Pilih sumber perolehan.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    await chooseOption(/Sumber perolehan/, 'Saldo awal');
    expect((await screen.findAllByText('Baris 2: opening_accumulated kosong')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Impor 1 aset' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Pilih file lain' }));
    await upload(NEW_FILE);
    await chooseOption(/Saldo awal di buku besar/, 'Belum ada, posting jurnal saldo awal');
    post.mockRejectedValueOnce({ response: { status: 400, data: { code: 'CLOSED_MONTHS_UNDECIDED', error: 'Aset ke-1 (Hilux): 3 bulan tertutup.' } } });
    fireEvent.click(await importButton());
    // Decided per row in the file, so it is only shown.
    expect(await screen.findByText('Aset ke-1 (Hilux): 3 bulan tertutup.')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Penyusutan bulan-bulan itu/ })).toBeNull();

    post.mockRejectedValueOnce({ response: { status: 409, data: { code: 'OPENING_MAY_DUPLICATE', error: 'Mungkin sudah ada.' } } });
    fireEvent.click(await importButton());
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sudah saya periksa/ }));
    fireEvent.click(await importButton());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(post).toHaveBeenLastCalledWith('/fixed-assets/import', {
      acquisitionSource: 'OPENING', alreadyInGl: false, confirmNotInGl: true,
      assets: [expect.objectContaining({ name: 'Hilux', openingAccumulated: 400, remainingMonths: 6, assetAccountId: 'a-16' })],
    }, expect.anything());
  });
});
