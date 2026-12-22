import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { post } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { DepreciationArrearsDialog } from './DepreciationArrearsDialog';
import type { FixedAssetRow } from './types';

const asset = {
  id: 'fa-1', assetNumber: 'FA-1', name: 'Mesin Uji', accumulatedDepAccount: { accountNumber: '1.7.3', name: 'Akumulasi Mesin' },
} as unknown as FixedAssetRow;
const months = ['2096-11-01', '2096-12-01'].map((d) => ({ entryId: d, periodDate: `${d}T00:00:00.000Z`, amount: '1000000.00' }));
const QUESTION = 'Belum ada tahun buku untuk penyusutan 2096-11. Periksa saldo awal akun akumulasi.';

function open() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DepreciationArrearsDialog asset={asset} months={months} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}
const submit = () => screen.getByRole('button', { name: 'Posting susulan' });
const typeReason = (value: string) => fireEvent.change(screen.getByLabelText(/Alasan/), { target: { value } });
const lastBody = () => post.mock.lastCall?.[1];

// Role queries are slow in jsdom on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  post.mockReset();
});

describe('DepreciationArrearsDialog', () => {
  it('posts the chosen months with a reason', async () => {
    post.mockResolvedValue({ data: { posted: 1 } });
    const onClose = open();
    fireEvent.click(submit());
    expect(await screen.findByText(/Isi alasan/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    typeReason('Terlambat didaftarkan');
    fireEvent.click(screen.getByRole('checkbox', { name: /November 2096/ }));
    fireEvent.click(submit());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(lastBody()).toEqual({ entryIds: ['2096-12-01'], counter: 'RETAINED_EARNINGS', reason: 'Terlambat didaftarkan', confirmNotInOpening: false });
  });

  it('asks about the opening balance when the server does, and again after the months change', async () => {
    post.mockRejectedValue({ response: { status: 409, data: { error: QUESTION, code: 'DEPRECIATION_MAY_BE_IN_OPENING' } } });
    open();
    typeReason('Terlambat didaftarkan');
    fireEvent.click(submit());
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    expect(submit()).toBeDisabled();

    fireEvent.click(screen.getByRole('checkbox', { name: /Sudah saya periksa/ }));
    fireEvent.click(submit());
    await waitFor(() => expect(lastBody()).toMatchObject({ confirmNotInOpening: true }));

    await waitFor(() => expect(submit()).toBeEnabled());
    fireEvent.click(screen.getByRole('checkbox', { name: /November 2096/ }));
    expect(screen.queryByText(QUESTION)).toBeNull();
    fireEvent.click(submit());
    await waitFor(() => expect(lastBody()).toMatchObject({ entryIds: ['2096-12-01'], confirmNotInOpening: false }));
  });
});
