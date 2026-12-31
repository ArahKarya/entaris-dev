import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/date', async (orig) => ({ ...(await orig<typeof import('@/lib/date')>()), todayLocal: () => '2026-11-20' }));

import SalesReturnModal from './SalesReturnModal';
import type { SalesReturnPreview } from './sales-return/useSalesReturnPreview';

interface Line {
  salesInvoiceItemId: string; itemName: string; isInventory: boolean; warehouseName: string | null; unit: string;
  rate: number; discount: number; taxPct: number; quantity: number; alreadyReturned: number; remaining: number;
}

const line = (over: Partial<Line> = {}): Line => ({
  salesInvoiceItemId: 'sii-1', itemName: 'Beras Premium', isInventory: true, warehouseName: 'Gudang A', unit: 'kg',
  rate: 10_000, discount: 0, taxPct: 11, quantity: 1000, alreadyReturned: 0, remaining: 1000, ...over,
});

const previewBody = (over: Partial<SalesReturnPreview> = {}): SalesReturnPreview => ({
  lines: [], grossAmount: '10000000.00', adjustment: '0.00', subtotal: '10000000.00', taxAmount: '1100000.00',
  pphAmount: '0.00', totalReturn: '11100000.00', outstanding: '11100000.00', received: '0.00', alreadyCredited: '0.00',
  arReduce: '11100000.00', credit: '0.00', residual: '0.00', ...over,
});

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

let lines: Line[];
let previewResult: () => Promise<{ data: SalesReturnPreview }>;
beforeEach(() => {
  get.mockReset();
  post.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
  lines = [line()];
  previewResult = async () => ({ data: previewBody() });
  get.mockImplementation(async (url: string) => {
    if (url.startsWith('/sales-returns/eligible/')) {
      return { data: { invoice: { id: 'si-1', invoiceNumber: 'SI-202611-0001', outstanding: 10_100_000, grandTotal: 10_100_000 }, lines } };
    }
    return { data: { data: [] } };
  });
  post.mockImplementation(async (url: string) => {
    if (url === '/sales-returns/preview') return previewResult();
    return { status: 201, data: { id: 'ret-1' } };
  });
});

function renderModal(onClose = vi.fn(), prefillInvoiceId: string | null = 'si-1') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <SalesReturnModal open prefillInvoiceId={prefillInvoiceId} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

const previewCalls = () => post.mock.calls.filter(([url]) => url === '/sales-returns/preview');
const panel = () => screen.findByRole('region', { name: 'Nilai retur dari server' });
const row = (scope: HTMLElement, label: string | RegExp) => within(scope).getByText(label).nextElementSibling as HTMLElement;
const saveButton = () => screen.getByRole('button', { name: 'Simpan Retur' });

describe('SalesReturnModal', () => {
  it('E4-R5 acceptance: shows the server values for an invoice with a 1 jt discount, not a client formula', async () => {
    previewResult = async () => ({
      data: previewBody({
        grossAmount: '10000000.00', adjustment: '-1000000.00', subtotal: '9000000.00', taxAmount: '1100000.00',
        totalReturn: '10100000.00', arReduce: '10100000.00', credit: '0.00',
      }),
    });
    renderModal();
    fireEvent.change(await screen.findByLabelText('Qty retur Beras Premium'), { target: { value: '1000' } });

    const region = await panel();
    await waitFor(() => expect(row(region, 'DPP retur (neto)')).toHaveTextContent(/9\.000\.000/));
    expect(previewCalls()).toHaveLength(1);
    expect(previewCalls()[0][1]).toEqual({
      salesInvoiceId: 'si-1', date: '2026-11-20', items: [{ salesInvoiceItemId: 'sii-1', quantity: 1000, restock: true }],
    });
    expect(row(region, 'Porsi potongan/biaya lain Invoice')).toHaveTextContent(/-.*1\.000\.000/);
    expect(row(region, 'PPN')).toHaveTextContent(/1\.100\.000/);
    expect(row(region, 'Total Retur')).toHaveTextContent(/10\.100\.000/);
    expect(row(region, /Mengurangi piutang Invoice/)).toHaveTextContent(/10\.100\.000/);
    expect(within(region).queryByText(/Menjadi kredit Customer/)).not.toBeInTheDocument();
    expect(within(region).queryByText(/PPh yang dipotong/)).not.toBeInTheDocument();
  });

  it('E4-R5 acceptance: shows the PPh share as a deduction and the Customer credit the server splits off', async () => {
    previewResult = async () => ({
      data: previewBody({
        subtotal: '10000000.00', taxAmount: '1100000.00', pphAmount: '200000.00', totalReturn: '10900000.00',
        arReduce: '4000000.00', credit: '6900000.00',
      }),
    });
    renderModal();
    fireEvent.change(await screen.findByLabelText('Qty retur Beras Premium'), { target: { value: '1000' } });

    const region = await panel();
    await waitFor(() => expect(row(region, 'PPh yang dipotong Customer')).toHaveTextContent(/−.*200\.000/));
    expect(row(region, 'Total Retur')).toHaveTextContent(/10\.900\.000/);
    expect(row(region, /Mengurangi piutang Invoice/)).toHaveTextContent(/4\.000\.000/);
    expect(row(region, /Menjadi kredit Customer/)).toHaveTextContent(/6\.900\.000/);
    expect(within(region).queryByText('Porsi potongan/biaya lain Invoice')).not.toBeInTheDocument();
  });

  it('asks the server once after typing settles, with the last quantity', async () => {
    renderModal();
    const input = await screen.findByLabelText('Qty retur Beras Premium');
    fireEvent.change(input, { target: { value: '1' } });
    fireEvent.change(input, { target: { value: '10' } });
    fireEvent.change(input, { target: { value: '100' } });

    await panel();
    await waitFor(() => expect(previewCalls()).toHaveLength(1));
    expect(previewCalls()[0][1].items[0].quantity).toBe(100);
  });

  it('sends restock false for a non-inventory line and for an unticked inventory line', async () => {
    lines = [line(), line({ salesInvoiceItemId: 'sii-2', itemName: 'Jasa Angkut', isInventory: false, warehouseName: null })];
    renderModal();
    fireEvent.change(await screen.findByLabelText('Qty retur Beras Premium'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Masuk stok Beras Premium' }));
    fireEvent.change(screen.getByLabelText('Qty retur Jasa Angkut'), { target: { value: '1' } });

    await waitFor(() => expect(previewCalls().length).toBeGreaterThan(0));
    await waitFor(() =>
      expect(previewCalls().at(-1)![1].items).toEqual([
        { salesInvoiceItemId: 'sii-1', quantity: 5, restock: false },
        { salesInvoiceItemId: 'sii-2', quantity: 1, restock: false },
      ]),
    );
  });

  it('shows the server refusal and keeps Save disabled', async () => {
    previewResult = async () => {
      throw Object.assign(new Error('Request failed'), { response: { status: 400, data: { error: 'Nilai retur melebihi sisa tagihan Invoice SI-202611-0001.' } } });
    };
    renderModal();
    fireEvent.change(await screen.findByLabelText('Qty retur Beras Premium'), { target: { value: '1000' } });

    const alert = await screen.findByText('Nilai retur melebihi sisa tagihan Invoice SI-202611-0001.');
    expect(alert.closest('[role="alert"]')).toHaveTextContent('Retur ini akan ditolak');
    expect(saveButton()).toBeDisabled();
  });

  it('does not ask the server while a quantity is above the remaining one', async () => {
    renderModal();
    fireEvent.change(await screen.findByLabelText('Qty retur Beras Premium'), { target: { value: '1001' } });
    expect(await screen.findByText('Maksimal 1000 kg.')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 600));
    expect(previewCalls()).toHaveLength(0);
    expect(saveButton()).toBeDisabled();
  });

  it('a quantity-only return (Rp 0) says so and can be saved', async () => {
    lines = [line({ rate: 0, taxPct: 0 })];
    previewResult = async () => ({
      data: previewBody({ grossAmount: '0.00', subtotal: '0.00', taxAmount: '0.00', totalReturn: '0.00', arReduce: '0.00' }),
    });
    const onClose = renderModal();
    fireEvent.change(await screen.findByLabelText('Qty retur Beras Premium'), { target: { value: '3' } });

    expect(await screen.findByText(/Retur qty-only/)).toBeInTheDocument();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith('/sales-returns', {
      salesInvoiceId: 'si-1', date: '2026-11-20', reason: null, items: [{ salesInvoiceItemId: 'sii-1', quantity: 3, restock: true }],
    }, { idempotencyKey: expect.any(String) });
  });

  it('submits the same lines the preview priced', async () => {
    const onClose = renderModal();
    fireEvent.change(await screen.findByLabelText('Qty retur Beras Premium'), { target: { value: '250' } });
    await panel();
    await waitFor(() => expect(previewCalls()).toHaveLength(1));

    fireEvent.click(saveButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const submit = post.mock.calls.find(([url]) => url === '/sales-returns')!;
    expect(submit[1].items).toEqual(previewCalls()[0][1].items);
    expect(toast.success).toHaveBeenCalledWith('Retur penjualan dibuat.');
    // PR-8.C4: the posting carries the form's Idempotency-Key; the preview never does (the server
    // would tie the key to the preview and refuse the commit with 422).
    expect(submit[2]).toEqual({ idempotencyKey: expect.stringMatching(/^[A-Za-z0-9:._-]{1,200}$/) });
    for (const call of previewCalls()) expect(call[2]?.idempotencyKey).toBeUndefined();
  });
});

// Audit #15 and #16: the invoice is searched on the server, through a list the return right opens.
describe('SalesReturnModal invoice picker', () => {
  const sources = [
    { id: 'si-old', number: 'SI-202501-0003', date: '2026-01-05', status: 'Paid', party: { id: 'c1', name: 'Toko Lama' } },
    { id: 'si-new', number: 'SI-202611-0001', date: '2026-11-05', status: 'Submitted', party: { id: 'c2', name: 'Toko Baru' } },
  ];
  let list: (search?: string) => Promise<unknown>;
  beforeEach(() => {
    list = async (search) => {
      const data = sources.filter((r) => !search || `${r.number} ${r.party.name}`.toLowerCase().includes(search.toLowerCase()));
      return { data: { data: search ? data : data.slice(1), total: search ? data.length : 812 } };
    };
    get.mockImplementation(async (url: string, config?: { params?: { search?: string } }) => {
      if (url === '/sales-returns/invoices') return list(config?.params?.search);
      if (url.startsWith('/sales-returns/eligible/')) return { data: { invoice: { id: 'si-old', invoiceNumber: 'SI-202501-0003', outstanding: 0, grandTotal: 5 }, lines } };
      throw Object.assign(new Error('403'), { response: { status: 403 } });
    });
  });
  const openPicker = async () => {
    fireEvent.click(await screen.findByRole('combobox', { name: 'Invoice Penjualan' }));
    return screen.findByPlaceholderText('Cari…');
  };

  it('finds an old invoice by Customer and keeps showing it once chosen', async () => {
    renderModal(vi.fn(), null);
    expect(await screen.findByText(/1 dari 812/)).toBeInTheDocument();
    fireEvent.change(await openPicker(), { target: { value: 'toko lama' } });
    fireEvent.click(await screen.findByRole('option', { name: /SI-202501-0003/ }));

    expect(await screen.findByLabelText('Qty retur Beras Premium')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Invoice Penjualan' })).toHaveTextContent('SI-202501-0003 · Toko Lama'));
    expect(get.mock.calls.some(([url]) => String(url).startsWith('/sales/invoices'))).toBe(false);
  });

  it('says so when no invoice matches', async () => {
    renderModal(vi.fn(), null);
    fireEvent.change(await openPicker(), { target: { value: 'SI-9999' } });
    expect(await screen.findByText('Tidak ditemukan.')).toBeInTheDocument();
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
  });

  it('says when the list did not load, and loads it again on request', async () => {
    const works = list;
    list = async () => { throw new Error('Network Error'); };
    renderModal(vi.fn(), null);
    expect(await screen.findByText(/Daftar dokumen gagal dimuat/)).toBeInTheDocument();
    list = works;
    fireEvent.click(screen.getByRole('button', { name: 'Coba lagi' }));
    expect(await screen.findByText(/1 dari 812/)).toBeInTheDocument();
    expect(screen.queryByText(/Daftar dokumen gagal dimuat/)).not.toBeInTheDocument();
  });

  it('names an invoice opened from its own page even though the list does not hold it', async () => {
    renderModal(vi.fn(), 'si-old');
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Invoice Penjualan' })).toHaveTextContent('SI-202501-0003'));
  });
});

describe('SalesReturnModal from a Surat Jalan that is not billed yet', () => {
  const noteLine = { deliveryOrderItemId: 'doi-1', itemName: 'Beras Premium', isInventory: true, warehouseName: 'Gudang A', unit: 'kg', quantity: 100, billed: 60, alreadyReturned: 5, closed: 0, remaining: 35 };
  beforeEach(() => {
    get.mockImplementation(async (url: string, config?: { params?: { source?: string } }) => {
      if (url === '/sales-returns/invoices') {
        const data = config?.params?.source === 'delivery'
          ? [{ id: 'do-1', number: 'SJ-202611-0004', date: '2026-11-10', status: null, noteType: 'SAMPLE', party: { id: 'c1', name: 'Toko Lama' } }]
          : [{ id: 'si-1', number: 'SI-202611-0001', date: '2026-11-05', status: 'Submitted', party: { id: 'c2', name: 'Toko Baru' } }];
        return { data: { data, total: 1 } };
      }
      if (url === '/sales-returns/eligible-delivery/do-1') {
        return { data: { deliveryOrder: { id: 'do-1', doNumber: 'SJ-202611-0004', date: '2026-11-10', noteType: 'SAMPLE', customer: { id: 'c1', name: 'Toko Lama' } }, lines: [noteLine] } };
      }
      throw new Error(`unexpected ${url}`);
    });
    previewResult = async () => ({ data: { freeGoods: true, stockValue: '20000.00', taxAmount: '2200.00' } as never });
  });

  it('chooses the note, shows its rest and value, and sends note lines with the buyer note number', async () => {
    const onClose = renderModal(vi.fn(), null);
    fireEvent.click(screen.getByRole('radio', { name: /Dari Surat Jalan/ }));
    fireEvent.click(await screen.findByRole('combobox', { name: 'Surat Jalan' }));
    fireEvent.click(await screen.findByRole('option', { name: /SJ-202611-0004.*Sampel/ }));
    expect(await screen.findByText(/ditagih 60 kg · diretur 5 kg/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Qty retur Beras Premium'), { target: { value: '36' } });
    expect(await screen.findByText('Maksimal 35 kg.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Qty retur Beras Premium'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/Nomor nota retur Customer/), { target: { value: ' NR-7 ' } });
    const region = await screen.findByRole('region', { name: 'Nilai retur Surat Jalan' });
    await waitFor(() => expect(row(region, 'PPN Keluaran yang dibalik')).toHaveTextContent(/2\.200/));
    expect(row(region, 'Nilai barang kembali ke persediaan')).toHaveTextContent(/20\.000/);

    fireEvent.click(saveButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith('/sales-returns', {
      deliveryOrderId: 'do-1', date: '2026-11-20', reason: null, buyerNoteNumber: 'NR-7', items: [{ deliveryOrderItemId: 'doi-1', quantity: 10, restock: true }],
    }, { idempotencyKey: expect.any(String) });
  });

  it('shows the refusal of the server', async () => {
    previewResult = async () => {
      throw Object.assign(new Error('x'), { response: { status: 400, data: { error: 'Tanggal retur tidak boleh sebelum barang keluar.' } } });
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><SalesReturnModal open prefillDeliveryOrderId="do-1" onClose={vi.fn()} /></QueryClientProvider>);
    fireEvent.change(await screen.findByLabelText('Qty retur Beras Premium'), { target: { value: '1' } });
    expect(await screen.findByText('Tanggal retur tidak boleh sebelum barang keluar.')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });
});
