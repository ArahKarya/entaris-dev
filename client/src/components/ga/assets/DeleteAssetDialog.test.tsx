/** The delete question names the records that go along and the ones that stay (14.66). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { DeleteAssetDialog } from './DeleteAssetDialog';

const onConfirm = vi.fn().mockResolvedValue(undefined);
const show = (status = 'ACTIVE') =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DeleteAssetDialog asset={{ id: 'a1', code: 'ALT-1', name: 'Timbangan', status }} loading={false} onClose={() => {}} onConfirm={onConfirm} />
    </QueryClientProvider>,
  );
const confirm = () => screen.getByRole('button', { name: /hapus/i });

describe('DeleteAssetDialog', () => {
  beforeEach(() => {
    get.mockReset();
  });

  it('lists what is deleted, what stays, and the way to only retire the asset', async () => {
    get.mockResolvedValue({ data: { _count: { calibrationLogs: 3, photos: 1, workOrders: 0, documents: 2 }, fixedAsset: { assetNumber: 'FA-3' } } });
    show();
    expect(confirm()).toBeDisabled();
    expect(await screen.findByText('3 log kalibrasi')).toBeInTheDocument();
    expect(screen.getByText('1 foto')).toBeInTheDocument();
    expect(screen.queryByText(/work order/)).toBeNull();
    expect(screen.getByText('Tetap ada, tetapi tidak lagi terkait aset: 2 dokumen, aset tetap FA-3.')).toBeInTheDocument();
    expect(screen.getByText(/ubah statusnya menjadi Dihentikan/)).toBeInTheDocument();
    fireEvent.click(confirm());
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith('a1'));
  });

  it('says so when the records cannot be counted', async () => {
    get.mockRejectedValue(new Error('x'));
    show('RETIRED');
    expect(await screen.findByText(/Seluruh riwayat aset ini ikut terhapus/)).toBeInTheDocument();
    expect(confirm()).toBeEnabled();
    expect(screen.queryByText(/ubah statusnya/)).toBeNull();
  });
});
