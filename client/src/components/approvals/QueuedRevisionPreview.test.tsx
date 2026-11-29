import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { post, get: vi.fn(async () => ({ data: {} })) } }));

import { QueuedRevisionPreview } from './QueuedRevisionPreview';
import { queuedRevisionLines } from '@/components/invoice-detail/revise-price';

const terms = (rate: string, amount: string) => ({ rate, discount: '0', taxPct: '0', pphPct: '0', potonganItem: '0', amount });
const preview = (totalDelta: string) => ({
  seq: 1, entryNumber: 'JV-PI-1-REV-1', totalDelta, toStock: totalDelta, toVariance: '0.00', toLineAccounts: '0.00',
  grandTotal: '6500000.00', outstanding: '6500000.00',
  lines: [{ itemId: 'l1', itemName: 'Gabah', old: terms('6000', '6000000.00'), new: terms('6500', '6500000.00'), delta: totalDelta }],
});

function renderPreview(payload: Record<string, unknown>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><QueuedRevisionPreview invoiceId="pi1" payload={payload} /></QueryClientProvider>);
}

const lines = [{ itemId: 'l1', newRate: 6500, taxPct: null, _note: 'x' }];

beforeEach(() => post.mockReset());

describe('QueuedRevisionPreview (owner decision #14)', () => {
  it('previews the stored lines again and shows both totals when they agree', async () => {
    post.mockResolvedValue({ data: preview('500000.00') });
    renderPreview({ lines, reason: 'Supplier mengoreksi harga final', previewTotalDelta: 500000 });
    expect(await screen.findByText('Ke Persediaan (barang masih di stok)')).toBeInTheDocument();
    expect(post).toHaveBeenCalledWith('/purchase/invoices/pi1/revise-price/preview', { lines: [{ itemId: 'l1', newRate: 6500 }] });
    expect(screen.getByText('Selisih saat diajukan')).toBeInTheDocument();
    expect(screen.getByText('Selisih bila disetujui sekarang')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('warns that approve will refuse when the fresh total differs by more than Rp 0,01', async () => {
    post.mockResolvedValue({ data: preview('620000.00') });
    renderPreview({ lines, previewTotalDelta: 500000 });
    expect(await screen.findByText(/Persetujuan akan ditolak; minta pengaju mengajukan ulang/)).toBeInTheDocument();
  });

  it('warns for a request queued without a stored preview', async () => {
    post.mockResolvedValue({ data: preview('500000.00') });
    renderPreview({ lines });
    expect(await screen.findByText(/tidak menyimpan pratinjau/)).toBeInTheDocument();
  });
});

describe('queuedRevisionLines', () => {
  it('keeps only the fields the revision reads, and drops malformed lines', () => {
    expect(queuedRevisionLines([{ itemId: 'a', newRate: '10', discount: 5, pphPct: null, extra: 1 }, { newRate: 1 }, null])).toEqual([
      { itemId: 'a', newRate: 10, discount: 5 },
    ]);
    expect(queuedRevisionLines(undefined)).toEqual([]);
  });
});
