import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { post, get: vi.fn(async () => ({ data: {} })) } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { InvoiceRevisePriceDialog } from './InvoiceRevisePriceDialog';
import { useInvoiceRevise } from './useInvoiceRevise';

const terms = (rate: string, amount: string) => ({ rate, discount: '0', taxPct: '0', pphPct: '0', potonganItem: '0', amount });
const PREVIEW = {
  seq: 1, entryNumber: 'JV-PI-1-REV-1', totalDelta: '500000.00', toStock: '300000.00', toVariance: '200000.00', toLineAccounts: '0.00',
  toCredit: '0.00', creditPaymentNumber: null, grandTotal: '6500000.00', outstanding: '6500000.00',
  lines: [{ itemId: 'l1', itemName: 'Gabah', old: terms('6000', '6000000.00'), new: terms('6500', '6500000.00'), delta: '500000.00' }],
};
const invoice = { id: 'pi1', invoiceNumber: 'PI-1', supplier: { name: 'CV Padi' } };
const items = [
  { id: 'l1', itemName: 'Gabah', quantity: 1000, unit: 'Kg', rate: 6000, discount: 0, taxPct: 0, pphPct: 0, potonganItem: 0 },
  { id: 'l2', itemName: 'Ongkos angkut', quantity: 1, unit: 'Rit', rate: 150000, isLandedCost: true },
];

function Harness() {
  const revise = useInvoiceRevise('pi1', items);
  return (
    <>
      <button type="button" onClick={revise.openRevise}>open</button>
      <InvoiceRevisePriceDialog invoice={invoice} items={items} state={revise} />
    </>
  );
}

function renderHarness() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><Harness /></QueryClientProvider>);
  fireEvent.click(screen.getByText('open'));
}

beforeEach(() => {
  post.mockReset();
  post.mockImplementation(async (url: string) => ({ data: url.endsWith('/preview') ? PREVIEW : { revision: PREVIEW } }));
});

describe('InvoiceRevisePriceDialog (E5-R13, PR-7.10c)', () => {
  it('asks the server preview for the changed line and shows the stock / 5.11 split', async () => {
    renderHarness();
    expect(screen.getByText(/Ubah harga atau syarat baris/)).toBeInTheDocument();
    expect(screen.getByText(/Baris biaya perolehan belum bisa direvisi/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Harga baru Gabah'), { target: { value: '6500' } });

    expect(await screen.findByText('Ke Persediaan (barang masih di stok)')).toBeInTheDocument();
    expect(post).toHaveBeenCalledWith('/purchase/invoices/pi1/revise-price/preview', { lines: [{ itemId: 'l1', newRate: 6500 }] });
    expect(screen.getByText(/300\.000/)).toBeInTheDocument();
    expect(screen.getByText(/200\.000/)).toBeInTheDocument();
    expect(screen.getAllByText(/6\.500\.000/).length).toBeGreaterThan(0);
  });

  it('sends discount, PPN, PPh and deduction only when changed, and posts with the shown total', async () => {
    renderHarness();
    fireEvent.change(screen.getByLabelText('PPN % baru Gabah'), { target: { value: '11' } });
    await waitFor(() => expect(post).toHaveBeenCalledWith('/purchase/invoices/pi1/revise-price/preview', {
      lines: [{ itemId: 'l1', newRate: 6000, taxPct: 11 }],
    }));
    await screen.findByText('Ke Persediaan (barang masih di stok)');
    fireEvent.change(screen.getByPlaceholderText(/Supplier koreksi harga/), { target: { value: 'Supplier mengoreksi harga final' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Revisi' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/purchase/invoices/pi1/revise-price', {
      lines: [{ itemId: 'l1', newRate: 6000, taxPct: 11 }], reason: 'Supplier mengoreksi harga final', previewTotalDelta: 500000, previewToCredit: 0,
    }, { idempotencyKey: expect.any(String) }));
  });

  it('shows the server refusal and blocks saving', async () => {
    post.mockImplementation(async () => {
      throw Object.assign(new Error('400'), { response: { data: { error: 'Invoice PI-1 memiliki Retur Pembelian aktif (RB-1).', code: 'PI_HAS_ACTIVE_RETURNS' } } });
    });
    renderHarness();
    fireEvent.change(screen.getByLabelText('Harga baru Gabah'), { target: { value: '0' } });
    expect(await screen.findByText('Revisi ini akan ditolak')).toBeInTheDocument();
    expect(screen.getByText(/Retur Pembelian aktif/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Simpan Revisi' })).toBeDisabled();
  });

  it('shows the part of a decrease beyond the outstanding that becomes a Supplier credit, and lets it be saved', async () => {
    const credit = {
      ...PREVIEW, totalDelta: '-3000000.00', toStock: '-3000000.00', toVariance: '0.00', toCredit: '1000000.00', creditPaymentNumber: 'PAY-1',
      grandTotal: '3000000.00', outstanding: '0.00',
    };
    post.mockImplementation(async (url: string) => ({ data: url.endsWith('/preview') ? credit : { revision: credit } }));
    renderHarness();
    fireEvent.change(screen.getByLabelText('Harga baru Gabah'), { target: { value: '3000' } });
    expect(await screen.findByText('Menjadi kredit Supplier (Uang Muka)')).toBeInTheDocument();
    expect(screen.getByText(/1\.000\.000 menjadi kredit Supplier di Uang Muka Pembelian/)).toBeInTheDocument();
    expect(screen.queryByText('Revisi ini akan ditolak')).not.toBeInTheDocument();
    // Saved with the credit shown: the server refuses when the outstanding moved and the credit with it.
    fireEvent.change(screen.getByPlaceholderText(/Supplier koreksi harga/), { target: { value: 'Supplier mengoreksi harga final' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Revisi' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/purchase/invoices/pi1/revise-price', {
      lines: [{ itemId: 'l1', newRate: 3000 }], reason: 'Supplier mengoreksi harga final', previewTotalDelta: -3000000, previewToCredit: 1000000,
    }, expect.objectContaining({ idempotencyKey: expect.any(String) })));
  });

  it('hides the credit row when the decrease stays within the outstanding', async () => {
    renderHarness();
    fireEvent.change(screen.getByLabelText('Harga baru Gabah'), { target: { value: '6500' } });
    await screen.findByText('Ke Persediaan (barang masih di stok)');
    expect(screen.queryByText('Menjadi kredit Supplier (Uang Muka)')).not.toBeInTheDocument();
  });

  it('marks an invalid value instead of asking the server', async () => {
    renderHarness();
    fireEvent.change(screen.getByLabelText('Diskon % baru Gabah'), { target: { value: '120' } });
    expect(await screen.findByText(/persen maksimal 100/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });
});
