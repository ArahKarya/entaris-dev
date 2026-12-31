/** Prices, closing and reopening of a Surat Jalan from its drawer (step 12, lane L6). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get, post, put, toast } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/api', () => ({ default: { get, post, put } }));
vi.mock('@/lib/permissions', () => ({ cap: () => true, can: () => true }));
vi.mock('@/lib/date', async (original) => ({ ...(await original<object>()), todayLocal: () => '2026-12-10' }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../AttachmentPreview', () => ({ default: () => null }));
vi.mock('../AttachmentUpload', () => ({ default: () => null }));
vi.mock('../PDFDownloadButton', () => ({ default: () => null }));

import DeliveryOrderDetailDrawer from '../DeliveryOrderDetailDrawer';

const REASON = 'kesepakatan dengan Customer';
const line = { id: 'l-1', itemName: 'Beras', quantity: '40', unit: 'Sak', qtyInvoiced: '0', qtyReturnedUnbilled: '0', qtyClosed: '0', price: '90000.00', priceDiscount: null, priceTaxPct: null };
const open = { lines: [{ deliveryOrderItemId: 'l-1', open: '40', net: '3600000.00', vat: '396000.00', problem: null }], net: '3600000.00', vat: '396000.00', closures: [], accruals: [] };
const closure = {
  id: 'c-1', no: 1, kind: 'NOT_CHARGED', reason: REASON, closedDay: '2026-12-10', closedByName: 'Ani', vat: '396000.00',
  reopenedDay: null, reopenedByName: null, reopenReason: null, lines: [{ deliveryOrderItemId: 'l-1', quantity: '40' }],
};
const note = {
  id: 'do-1', doNumber: 'DO-1', date: '2026-11-20T00:00:00.000Z', status: 'Submitted', noteType: 'SALES', billingStatus: 'Unbilled',
  partyId: 'p-1', customer: { id: 'p-1', name: 'PT Contoh Demo' }, invoice: null, invoices: [], items: [line], rest: open,
};

async function show(more: Record<string, unknown> = {}, pending: object | null = null) {
  get.mockImplementation(async (url: string) => {
    if (url === '/delivery-orders/do-1') return { data: { ...note, ...more } };
    return { data: url === '/approvals/pending' ? { pending } : {} };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><DeliveryOrderDetailDrawer doId="do-1" onClose={() => undefined} /></MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole('heading', { name: 'DO-1' });
  await screen.findAllByText(/Beras/);
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const giveReason = (reason: string) => fireEvent.change(screen.getByLabelText(/^Alasan/), { target: { value: reason } });

beforeEach(() => {
  for (const f of [get, post, put, toast.success, toast.error]) f.mockReset();
  post.mockResolvedValue({ data: {} });
  put.mockResolvedValue({ data: {} });
});

describe('closing the rest', () => {
  it('tells the amounts of each kind before it is confirmed, then sends kind, day and reason', async () => {
    await show();
    press('Tutup Sisa');
    expect(await screen.findByText(/Sisa 40 Sak Beras tidak akan ditagih/)).toBeInTheDocument();
    expect(screen.getByText(/Pendapatan akrual Rp\s?3\.600\.000 tidak dicatat lagi/)).toBeInTheDocument();
    expect(screen.getByText(/PPN Rp\s?396\.000 tidak terutang lagi/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /Diterima, tidak ditagih/ }));
    expect(screen.getByText(/PPN Rp\s?396\.000 tetap terutang dan dijurnal/)).toBeInTheDocument();

    giveReason('singkat');
    press('Tutup sisa');
    expect(post).not.toHaveBeenCalled();
    giveReason(REASON);
    press('Tutup sisa');
    await waitFor(() => expect(post).toHaveBeenCalledWith('/delivery-orders/do-1/close-remainder', { kind: 'NOT_CHARGED', date: '2026-12-10', reason: REASON }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Sisa Surat Jalan ditutup.'));
  });

  it('says that a queued request waits, and a waiting one blocks the next', async () => {
    post.mockResolvedValue({ data: { pendingApproval: true } });
    await show();
    press('Tutup Sisa');
    giveReason(REASON);
    press('Tutup sisa');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Permintaan menunggu persetujuan pemegang hak persetujuan.'));
  });

  it('names the role of the approval rule in the queued toast (screen check M4)', async () => {
    post.mockResolvedValue({ data: { pendingApproval: true, request: { id: 'r-1', requiredRole: 'Direktur' } } });
    await show();
    press('Tutup Sisa');
    giveReason(REASON);
    press('Tutup sisa');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Permintaan menunggu persetujuan peran Direktur.'));
  });

  it('is disabled while a request waits', async () => {
    await show({}, { id: 'r-1', createdAt: '2026-12-10T00:00:00.000Z' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Menunggu persetujuan' })).toBeDisabled());
  });

  it('a rest without a price says what is missing instead of a value', async () => {
    await show({ rest: { ...open, net: '0.00', vat: '0.00', lines: [{ ...open.lines[0], net: '0.00', vat: '0.00', problem: 'DO_PRICE_MISSING' }] } });
    expect(screen.getByText(/Harga belum diisi/)).toBeInTheDocument();
    press('Tutup Sisa');
    expect(await screen.findByText(/nilainya belum bisa dihitung/)).toBeInTheDocument();
  });
});

describe('reopening', () => {
  it('shows who closed what and why, and sends the closing with a reason', async () => {
    await show({ billingStatus: 'Closed', items: [{ ...line, qtyClosed: '40' }], rest: { ...open, lines: [], net: '0.00', vat: '0.00', closures: [closure] } });
    expect(screen.getByText(/Ani · kesepakatan dengan Customer/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tutup Sisa' })).toBeNull();
    press('Buka lagi');
    giveReason(REASON);
    fireEvent.click(screen.getAllByRole('button', { name: 'Buka lagi' }).at(-1)!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/delivery-orders/do-1/reopen-remainder', { closureId: 'c-1', date: '2026-12-10', reason: REASON }));
  });
});

describe('prices', () => {
  it('saves price, discount and PPN of the lines without a Sales Order', async () => {
    await show({ items: [line, { ...line, id: 'l-2', itemName: 'Dedak', salesOrderItemId: 'so-1' }] });
    press('Isi Harga');
    expect(await screen.findByText('Harga mengikuti Sales Order.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Harga baris 1'), { target: { value: '95000' } });
    fireEvent.change(screen.getByLabelText('PPN baris 1'), { target: { value: '0' } });
    press('Simpan harga');
    await waitFor(() => expect(put).toHaveBeenCalledWith('/delivery-orders/do-1/prices', { items: [{ deliveryOrderItemId: 'l-1', price: 95000, discountPct: null, taxPct: 0 }] }));
  });
});

it('Retur opens the return form with this Surat Jalan already chosen', async () => {
  await show();
  press('Retur');
  expect(await screen.findByRole('dialog', { name: /Retur Penjualan/ })).toBeInTheDocument();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/sales-returns/eligible-delivery/do-1'));
});
