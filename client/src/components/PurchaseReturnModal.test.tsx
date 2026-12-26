import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/date', async (orig) => ({ ...(await orig<typeof import('@/lib/date')>()), todayLocal: () => '2026-11-20' }));

import PurchaseReturnModal, { type PurchaseReturnPrefill } from './PurchaseReturnModal';
import type { EligibleReturnLine, EligibleReturnSource } from './purchase/purchase-return-lines';

const line = (over: Partial<EligibleReturnLine> = {}): EligibleReturnLine => ({
  purchaseInvoiceItemId: 'pii-1', goodsReceiptItemId: 'gri-1', sttNumber: 'STT-202611-0001', itemName: 'Gabah Kering',
  inventoryItemId: 'item-1', warehouseId: 'wh-1', warehouseName: 'Gudang Utama', unit: 'kg', quantity: 10000, billedQty: 0,
  alreadyReturned: 0, remaining: 10000, apUnitValue: 5000, blockedCode: null, invoices: [], ...over,
});

const eligible = (kind: 'invoice' | 'receipt', outstanding: number, lines: EligibleReturnLine[]): EligibleReturnSource => ({
  source: {
    kind, id: kind === 'invoice' ? 'pi-1' : 'gr-1', number: kind === 'invoice' ? 'PI-202611-0001' : 'STT-202611-0001',
    status: 'Submitted', date: '2026-11-10', earliestReturnDate: '2026-11-12', outstanding,
    supplier: { id: 'sup-1', name: 'Supplier A' }, blockedCode: null,
  },
  lines,
});

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

let source: EligibleReturnSource;
beforeEach(() => {
  get.mockReset();
  post.mockReset();
  put.mockReset();
  toast.success.mockReset();
  post.mockResolvedValue({ status: 201, data: { id: 'ret-1' } });
  get.mockImplementation(async (url: string) => {
    if (url.startsWith('/purchase/returns/eligible/')) return { data: source };
    return { data: { data: [] } };
  });
});

function renderModal(prefill: PurchaseReturnPrefill, onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <PurchaseReturnModal open prefill={prefill} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

const saveButton = () => screen.getByRole('button', { name: 'Simpan Retur' });
const qtyInput = (name = 'Gabah Kering') => screen.findByLabelText(`Qty retur ${name}`);

describe('PurchaseReturnModal', () => {
  it('PRD acceptance: 500 kg from an invoice with 20 jt outstanding lowers the payable by 2,5 jt and posts the line', async () => {
    source = eligible('invoice', 20_000_000, [line()]);
    const onClose = renderModal({ kind: 'invoice', sourceId: 'pi-1' });
    expect(await screen.findByText('PI-202611-0001')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/purchase/returns/eligible/pi-1');

    fireEvent.change(await qtyInput(), { target: { value: '500' } });
    expect(screen.getByText(/Mengurangi hutang Invoice/).parentElement).toHaveTextContent(/2\.500\.000/);
    expect(screen.queryByText(/Menjadi kredit Supplier/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: 'Alasan' }), { target: { value: 'basah' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith('/purchase/returns', {
      date: '2026-11-20', purchaseInvoiceId: 'pi-1', reason: 'basah', items: [{ purchaseInvoiceItemId: 'pii-1', quantity: 500 }],
    }, { idempotencyKey: expect.any(String) });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith('Retur Pembelian diposting.');
  });

  it('a paid invoice turns the value into a Supplier credit; a queued return says it waits for approval', async () => {
    source = eligible('invoice', 0, [line()]);
    post.mockResolvedValue({ status: 202, data: { pendingApproval: true } });
    renderModal({ kind: 'invoice', sourceId: 'pi-1' });
    fireEvent.change(await qtyInput(), { target: { value: '500' } });
    expect(screen.getByText(/Menjadi kredit Supplier/).parentElement).toHaveTextContent(/2\.500\.000/);
    fireEvent.click(saveButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Retur Pembelian menunggu persetujuan.'));
  });

  it('blocks a quantity above what is left to return', async () => {
    source = eligible('invoice', 20_000_000, [line({ remaining: 400, alreadyReturned: 9600 })]);
    renderModal({ kind: 'invoice', sourceId: 'pi-1' });
    fireEvent.change(await qtyInput(), { target: { value: '401' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Maksimal 400 kg');
    expect(saveButton()).toBeDisabled();
  });

  it('blocks a date before the source document', async () => {
    const base = eligible('invoice', 20_000_000, [line()]);
    // The modal opens on 2026-11-20; the invoice is dated later.
    source = { ...base, source: { ...base.source, earliestReturnDate: '2026-11-25' } };
    renderModal({ kind: 'invoice', sourceId: 'pi-1' });
    fireEvent.change(await qtyInput(), { target: { value: '10' } });
    expect(await screen.findByText(/Tanggal retur tidak boleh sebelum/)).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('an STT not billed yet lowers the accrual, sends STT line ids, and points billed parts to their Invoice', async () => {
    source = eligible('receipt', 0, [
      line({ purchaseInvoiceItemId: null, quantity: 1000, billedQty: 600, remaining: 400, invoices: [{ id: 'pi-1', invoiceNumber: 'PI-202611-0001' }] }),
    ]);
    renderModal({ kind: 'receipt', sourceId: 'gr-1' });
    expect(await screen.findByText(/600 kg sudah ditagih di PI-202611-0001/)).toBeInTheDocument();
    fireEvent.change(await qtyInput(), { target: { value: '100' } });
    expect(screen.getByText(/Mengurangi Hutang Pembelian Belum Ditagih/).parentElement).toHaveTextContent(/500\.000/);
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toEqual({
      date: '2026-11-20', goodsReceiptId: 'gr-1', reason: null, items: [{ goodsReceiptItemId: 'gri-1', quantity: 100 }],
    });
  });

  it('explains a line that cannot be returned and keeps its input disabled', async () => {
    source = eligible('invoice', 1_000_000, [
      line({ purchaseInvoiceItemId: 'pii-svc', goodsReceiptItemId: null, itemName: 'Ongkos angkut', remaining: 0, blockedCode: 'PURCHASE_RETURN_SERVICE_LINE' }),
    ]);
    renderModal({ kind: 'invoice', sourceId: 'pi-1' });
    expect(await screen.findByText('Baris jasa atau biaya tidak bisa diretur.')).toBeInTheDocument();
    expect(await qtyInput('Ongkos angkut')).toBeDisabled();
    expect(saveButton()).toBeDisabled();
  });

  it('without a prefill, searches invoices or STTs not billed yet on the server (audit #15, #16)', async () => {
    source = eligible('invoice', 0, [line()]);
    get.mockImplementation(async (url: string, config?: { params?: { kind?: string; search?: string } }) => {
      if (url !== '/purchase/returns/sources') return { data: source };
      const { kind, search } = config?.params ?? {};
      const all = kind === 'receipt'
        ? [{ id: 'stt-1', number: 'STT-202501-0002', date: '2026-01-10', status: null, party: { id: 's1', name: 'Supplier A' } }]
        : [{ id: 'pi-1', number: 'PI-202501-0001', date: '2026-01-10', status: 'Paid', party: { id: 's1', name: 'Supplier A' } }];
      const data = all.filter((r) => !search || r.number.includes(search));
      return { data: { data, total: data.length } };
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><PurchaseReturnModal open onClose={vi.fn()} /></QueryClientProvider>);
    const group = screen.getByRole('radiogroup', { name: 'Sumber retur' });
    fireEvent.click(within(group).getByRole('radio', { name: 'Dari STT belum ditagih' }));
    expect(within(group).getByRole('radio', { name: 'Dari STT belum ditagih' })).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(await screen.findByRole('combobox', { name: 'STT' }));
    const search = await screen.findByPlaceholderText('Cari…');
    fireEvent.change(search, { target: { value: 'STT-9999' } });
    expect(await screen.findByText('Tidak ditemukan.')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '202501' } });
    fireEvent.click(await screen.findByRole('option', { name: /STT-202501-0002 · Supplier A/ }));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/purchase/returns/eligible/stt-1'));
    expect(get).toHaveBeenCalledWith('/purchase/returns/sources', { params: { kind: 'receipt', search: '202501', limit: 50 } });
  });

  it('resubmit mode reopens the queued payload and sends the corrected return to the request, not as a new one', async () => {
    source = eligible('invoice', 20_000_000, [line()]);
    put.mockResolvedValue({ data: { id: 'req-1', status: 'Pending' } });
    const onClose = renderModal({
      kind: 'invoice', sourceId: 'pi-1',
      resubmit: { requestId: 'req-1', draft: { kind: 'invoice', sourceId: 'pi-1', date: '2026-11-18', reason: 'basah', notes: 'n1', qty: { 'pii-1': '500' } } },
    });
    const input = await qtyInput();
    expect(input).toHaveValue('500');
    expect(screen.getByRole('textbox', { name: 'Alasan' })).toHaveValue('basah');

    fireEvent.change(input, { target: { value: '400' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put).toHaveBeenCalledWith('/approvals/requests/req-1/resubmit', {
      payload: { date: '2026-11-18', purchaseInvoiceId: 'pi-1', reason: 'basah', notes: 'n1', items: [{ purchaseInvoiceItemId: 'pii-1', quantity: 400 }] },
    });
    expect(post).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith('Retur Pembelian diajukan ulang untuk persetujuan.');
  });
});
