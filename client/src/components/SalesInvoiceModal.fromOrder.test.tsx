/** The invoice of a Surat Jalan takes over PPN, discount and charges of its Sales Order (UI audit finding 5). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));

const { success } = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success, error: vi.fn() } }));

import SalesInvoiceModal from './SalesInvoiceModal';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;

const customer = { id: 'p-1', name: 'PT Contoh Demo', partyType: 'Customer', isWapu: false };
const salesOrder = {
  id: 'so-1', soNumber: 'PSN-1', customerRefNo: null, subtotal: 10_000_000, taxPct: 11, potongan: 1_000_000, biayaLain: 300_000,
  grandTotal: 10_400_000, billedAmount: 0, billedPotongan: 0, billedBiayaLain: 0,
};
const note = (id: string, quantity: number) => ({
  id, doNumber: `DO-${id}`, date: '2026-01-02T00:00:00.000Z', salesOrder,
  items: [{ id: `l-${id}`, deliveryOrderId: id, inventoryItemId: 'inv', warehouseId: 'w', itemName: 'Beras', quantity, unit: 'Kg', description: null, salesOrderItem: { rate: '100000', discount: '0' } }],
});

function open(isWapu = false, notes = [note('a', 60), note('b', 40)]) {
  const party = { ...customer, isWapu };
  get.mockImplementation(async (url: string) => {
    if (url === '/parties') return { data: { data: [party], total: 1 } };
    if (url.startsWith('/parties/')) return { data: party };
    if (url.startsWith('/delivery-orders/pending')) return { data: notes };
    return { data: { data: [] } };
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const prefill = { doId: 'a', partyId: 'p-1' };
  const form = (isOpen: boolean) => (
    <QueryClientProvider client={qc}>
      <SalesInvoiceModal isOpen={isOpen} onClose={() => undefined} prefillFromDO={prefill} />
    </QueryClientProvider>
  );
  const { rerender } = render(form(true));
  return { reopen: () => { rerender(form(false)); rerender(form(true)); } };
}

const discount = () => screen.getByRole('textbox', { name: 'Nilai potongan' });
const charges = () => screen.getByRole('textbox', { name: 'Nilai biaya lain' });
const digits = (el: HTMLElement) => (el.textContent ?? '').replace(/\D/g, '');

beforeEach(() => { get.mockReset(); post.mockReset(); post.mockResolvedValue({ data: { id: 'si-1' } }); });

describe('SalesInvoiceModal from a Surat Jalan of a Sales Order', () => {
  it('fills PPN and the part of the discount and charges, and shows the order total next to it', async () => {
    open();
    await waitFor(() => expect(discount()).toHaveValue('600.000'));
    expect(charges()).toHaveValue('180.000');
    const sources = screen.getByTestId('source-totals');
    expect(digits(within(sources).getByText('Total Sales Order PSN-1').parentElement!)).toContain('10400000');
    expect(digits(within(sources).getByText('Bagian yang ditagih di sini').parentElement!)).toBe('6240000');
    expect(within(sources).queryByRole('status')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: /DO-b/ }));
    expect(discount()).toHaveValue('1.000.000');
    expect(charges()).toHaveValue('300.000');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ potongan: 1_000_000, biayaLain: 300_000, items: [{ taxPct: 11 }, { taxPct: 11 }] });
  });

  it('takes over the PPh of each order line', async () => {
    const withPph = (id: string, qty: number, pphPct: string) => {
      const n = note(id, qty);
      return { ...n, items: [{ ...n.items[0]!, salesOrderItem: { rate: '100000', discount: '0', pphPct } }] };
    };
    open(false, [withPph('a', 60, '2'), withPph('b', 40, '0')]);
    await waitFor(() => expect(discount()).toHaveValue('600.000'));
    const sources = screen.getByTestId('source-totals');
    expect(digits(within(sources).getByText('Bagian yang ditagih di sini').parentElement!)).toBe('6120000');
    expect(within(sources).queryByRole('status')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /DO-b/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ items: [{ pphPct: 2 }, { pphPct: 0 }] });
  });

  it('keeps an amount the user typed, and says how the total differs from the order', async () => {
    open();
    await waitFor(() => expect(discount()).toHaveValue('600.000'));
    fireEvent.change(discount(), { target: { value: '500000' } });
    expect(within(screen.getByTestId('source-totals')).getByRole('status')).toHaveTextContent(/Lebih tinggi .*100\.000/);
    fireEvent.click(screen.getByRole('checkbox', { name: /DO-b/ }));
    expect(discount()).toHaveValue('500.000');
    expect(charges()).toHaveValue('300.000');
  });

  it('rounds a total that ends in half a rupiah like the part of the order next to it', async () => {
    const order = { ...salesOrder, subtotal: 1_350_000, potongan: 50_000, biayaLain: 20_000, grandTotal: 1_468_500 };
    const delivery = note('a', 33.3);
    open(false, [{ ...delivery, salesOrder: order, items: [{ ...delivery.items[0]!, salesOrderItem: { rate: '13500', discount: '0' } }] }]);
    await waitFor(() => expect(discount()).toHaveValue('16.650'));
    expect(charges()).toHaveValue('6.660');
    expect(digits(screen.getByText('Bagian yang ditagih di sini').parentElement!)).toBe('489011');
    expect(screen.queryByText(/489\.010/)).not.toBeInTheDocument();
  });

  it('bills a WAPU Customer at the 11% its Sales Order states, as the server keeps it', async () => {
    open(true);
    await waitFor(() => expect(discount()).toHaveValue('600.000'));
    await waitFor(() => expect(digits(screen.getByText('Bagian yang ditagih di sini').parentElement!)).toBe('6240000'));
    expect(within(screen.getByTestId('source-totals')).queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText(/Wajib Pungut/)).toHaveTextContent('kecuali tarif yang tertulis di Sales Order atau Surat Jalannya');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ items: [{ taxPct: 11 }] });
  });

  it('bills a WAPU Customer without PPN when neither the order nor the note states a rate', async () => {
    const unrated = (id: string, quantity: number) => ({ ...note(id, quantity), salesOrder: { ...salesOrder, taxPct: 0 } });
    open(true, [unrated('a', 60), unrated('b', 40)]);
    await waitFor(() => expect(discount()).toHaveValue('600.000'));
    await waitFor(() => expect(digits(screen.getByText('Bagian yang ditagih di sini').parentElement!)).toBe('5580000'));
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ items: [{ taxPct: 0 }] });
  });

  it('59: a form opened again does not mark an empty price before the user could type it', async () => {
    const { reopen } = open(false, [{ ...note('a', 60), salesOrder: null, items: [{ ...note('a', 60).items[0]!, salesOrderItem: null }] }] as never);
    await screen.findByText('Beras');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    const rate = () => screen.findByRole('textbox', { name: 'Harga satuan baris 1' });
    expect(await rate()).toHaveAttribute('aria-invalid', 'true');
    reopen();
    expect(await rate()).not.toHaveAttribute('aria-invalid', 'true');
  });

  it('goods of a Surat Jalan are not saved at Rp 0: the row is named, with the note types for gifts', async () => {
    const delivery = { ...note('a', 60), salesOrder: null };
    open(false, [{ ...delivery, items: [{ ...delivery.items[0]!, salesOrderItem: null }] }] as never);
    await screen.findByText('Beras');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Harga baris 1 tidak boleh Rp 0.*Sampel, Sumbangan, atau Pengganti barang/);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Harga satuan baris 1' }), { target: { value: '5000' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  });

  it('59 and 51: asks before a line its Sales Order gave at Rp 0 is saved, marks the price on the way back, and names the saved Invoice', async () => {
    const delivery = { ...note('a', 60), salesOrder: null };
    open(false, [{ ...delivery, items: [{ ...delivery.items[0]!, salesOrderItem: { rate: '0', discount: '0' } }] }] as never);
    await screen.findByText('Beras');
    const rate = screen.getByRole('textbox', { name: 'Harga satuan baris 1' });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Harga masih Rp 0. Simpan sebagai barang gratis?');
    expect(dialog).toHaveTextContent('Beras');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kembali' }));
    expect(post).not.toHaveBeenCalled();
    expect(rate).toHaveAttribute('aria-invalid', 'true');

    fireEvent.click(await screen.findByRole('button', { name: 'Simpan Invoice' }));
    post.mockResolvedValue({ data: { id: 'si-1', invoiceNumber: 'SI-1' } });
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Ya, simpan gratis' }));
    await waitFor(() => expect(success).toHaveBeenCalledWith('Invoice SI-1 tersimpan.'));
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('billing part of a Surat Jalan (step 12)', () => {
  const partly = { ...note('a', 100), items: [{ ...note('a', 100).items[0]!, openQty: 60 }] };
  const qty = () => screen.getByRole('textbox', { name: 'Qty baris 1' });

  it('starts at what is left, and the part of the discount and charges follows the quantity', async () => {
    open(false, [partly]);
    await waitFor(() => expect(discount()).toHaveValue('600.000'));
    expect(qty()).toHaveValue('60');
    expect(screen.getByText('Sisa 60 Kg')).toBeInTheDocument();
    fireEvent.change(qty(), { target: { value: '40' } });
    expect(discount()).toHaveValue('400.000');
    expect(charges()).toHaveValue('120.000');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ items: [{ deliveryOrderItemId: 'l-a', quantity: 40 }] });
  });

  it('refuses more than what is left', async () => {
    open(false, [partly]);
    await waitFor(() => expect(discount()).toHaveValue('600.000'));
    fireEvent.change(qty(), { target: { value: '61' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Qty baris 1 harus lebih dari 0 dan tidak melebihi sisa Surat Jalan.');
    expect(screen.getByRole('button', { name: 'Simpan Invoice' })).toBeDisabled();
  });

  it('a removed line stays for the next Invoice, and the last one takes the tick off the note', async () => {
    const two = { ...note('a', 60), items: [note('a', 60).items[0]!, { ...note('a', 40).items[0]!, id: 'l-a2', itemName: 'Bekatul' }] };
    open(false, [two]);
    await screen.findByText('Bekatul');
    fireEvent.click(screen.getByRole('button', { name: 'Hapus baris 2' }));
    expect(discount()).toHaveValue('600.000');
    expect(screen.getByRole('checkbox', { name: /DO-a/ })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus baris 1' }));
    expect(screen.getByRole('checkbox', { name: /DO-a/ })).not.toBeChecked();
  });

  it('takes the price typed on a note without a Sales Order', async () => {
    const typed = { ...note('a', 60), salesOrder: null, items: [{ ...note('a', 60).items[0]!, salesOrderItem: null, price: '15000', priceDiscount: '5', priceTaxPct: '11' }] };
    open(false, [typed] as never);
    await screen.findByText('Beras');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ items: [{ rate: 15000, discount: 5, taxPct: 11 }] });
  });
});

describe('due date (28)', () => {
  const setDate = (label: string, value: string) => {
    const field = screen.getByLabelText(label);
    fireEvent.change(field, { target: { value } });
    fireEvent.blur(field);
  };
  it('is not before the Invoice date, and the term follows a date typed by hand', async () => {
    post.mockClear();
    open();
    await waitFor(() => expect(discount()).toHaveValue('600.000'));
    setDate('Tanggal Invoice', '10/02/2020');
    setDate('Jatuh Tempo', '09/02/2020');
    expect(screen.getAllByText('Jatuh tempo tidak boleh sebelum tanggal Invoice.').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Simpan Invoice' })).toBeDisabled();
    setDate('Jatuh Tempo', '20/02/2020');
    expect(screen.getByRole('combobox', { name: 'Termin Pembayaran' })).toHaveTextContent('Net 10');
  });
});
