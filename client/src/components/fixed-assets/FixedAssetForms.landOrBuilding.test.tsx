import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put } }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: () => false }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FixedAssetEditDialog } from './FixedAssetEditDialog';
import { FixedAssetFormDialog } from './FixedAssetFormDialog';
import { chooseOption, pick, stubRadixDom, type } from './testing';
import type { FixedAssetRow } from './types';

const mapped = (id: string, accountNumber: string, accountName: string) => ({ accountId: id, accountNumber, accountName });
const MAPPINGS = {
  FIXED_ASSET: [mapped('a-machine', '1.6.4', 'Mesin'), mapped('a-building', '1.6.2', 'Bangunan')],
  ACCUM_DEPRECIATION: [mapped('a-accum', '1.7.3', 'Akumulasi')],
  DEPRECIATION_EXPENSE: [mapped('a-exp', '6.22', 'Beban Penyusutan')],
};
const inClient = (ui: React.ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

vi.setConfig({ testTimeout: 60_000 });
beforeAll(stubRadixDom);
beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2097-12-01T05:00:00Z') }); });
afterAll(() => { vi.useRealTimers(); });

beforeEach(() => {
  for (const call of [post, put]) call.mockReset().mockResolvedValue({ data: {} });
  get.mockReset().mockImplementation((url: string) => {
    if (url === '/system-accounts') return Promise.resolve({ data: { mappings: MAPPINGS } });
    if (url === '/settings/company') return Promise.resolve({ data: { purchaseMonthDepreciationFrom: '2097-01-01T00:00:00.000Z' } });
    if (url === '/coa/flat') return Promise.resolve({ data: [{ id: 'a-cash', accountNumber: '1.1.1', name: 'Kas' }] });
    return Promise.resolve({ data: [] });
  });
});

describe('registering an asset', () => {
  const tick = () => screen.getByRole('checkbox', { name: /Tanah atau bangunan/ });

  /** Everything but the asset account. */
  const fill = async () => {
    type(/Nama aset/, 'Gudang');
    type(/^Kategori/, 'Gedung');
    type(/Tanggal perolehan/, '15/03/2097');
    type(/Harga perolehan/, '120000000');
    type(/Masa manfaat/, '240');
    await pick(/^Akun beban/, /6\.22/);
    await pick(/^Akun akumulasi/, /1\.7\.3/);
    await chooseOption(/Sumber perolehan/, 'Buat jurnal perolehan');
    await pick(/^Akun lawan/, /1\.1\.1/);
  };
  const saved = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Simpan aset' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    return post.mock.calls[0][1];
  };

  it.each([
    ['nobody touched the tick: not known', 0, null],
    ['ticked and unticked by hand: no', 2, false],
  ])('on another account, %s', async (_case, clicks, expected) => {
    inClient(<FixedAssetFormDialog open onOpenChange={vi.fn()} />);
    await fill();
    await pick(/^Akun aset/, /1\.6\.4/);
    for (let i = 0; i < clicks; i += 1) fireEvent.click(tick());
    expect(tick()).not.toBeChecked();
    expect(await saved()).toHaveProperty('isLandOrBuilding', expected);
  });

  it('unticked by hand on a building account: no', async () => {
    inClient(<FixedAssetFormDialog open onOpenChange={vi.fn()} />);
    await fill();
    await pick(/^Akun aset/, /1\.6\.2/);
    fireEvent.click(tick());
    expect(await saved()).toHaveProperty('isLandOrBuilding', false);
  });

  it('names the first depreciated month and lets the asset account tick land or building until the user does', async () => {
    inClient(<FixedAssetFormDialog open onOpenChange={vi.fn()} />);
    type(/Nama aset/, 'Gudang');
    type(/^Kategori/, 'Gedung');
    type(/Tanggal perolehan/, '15/03/2097');
    type(/Harga perolehan/, '120000000');
    type(/Masa manfaat/, '240');
    expect(await screen.findByText('Disusutkan mulai Maret 2097.')).toBeInTheDocument();
    type(/Tanggal perolehan/, '15/12/2096');
    expect(screen.getByText('Disusutkan mulai Januari 2097.')).toBeInTheDocument();

    await pick(/^Akun aset/, /1\.6\.4/);
    expect(tick()).not.toBeChecked();
    await pick(/^Akun aset/, /1\.6\.2/);
    expect(tick()).toBeChecked();
    await pick(/^Akun beban/, /6\.22/);
    await pick(/^Akun akumulasi/, /1\.7\.3/);
    await chooseOption(/Sumber perolehan/, 'Buat jurnal perolehan');
    await pick(/^Akun lawan/, /1\.1\.1/);
    fireEvent.click(screen.getByRole('button', { name: 'Simpan aset' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toMatchObject({ isLandOrBuilding: true });

    fireEvent.click(tick());
    expect(tick()).not.toBeChecked();
  });
});

describe('editing an asset', () => {
  const asset = { id: 'x', assetNumber: 'FA-1', name: 'Kantor', category: 'Gedung', status: 'Active', isLandOrBuilding: null } as unknown as FixedAssetRow;

  it('keeps "not confirmed" until it is answered', async () => {
    inClient(<FixedAssetEditDialog asset={asset} onClose={vi.fn()} />);
    expect(screen.getByRole('combobox', { name: /Tanah atau bangunan/ })).toHaveTextContent('Belum dipastikan');
    await chooseOption(/Tanah atau bangunan/, 'Ya, tanah atau bangunan');
    fireEvent.click(screen.getByRole('button', { name: /Simpan/ }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1]).toMatchObject({ isLandOrBuilding: true });
  });
});
