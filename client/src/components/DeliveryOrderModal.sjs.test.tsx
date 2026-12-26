import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put: vi.fn() } }));
vi.mock('@/lib/permissions', () => ({ cap: () => false }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import DeliveryOrderModal from './DeliveryOrderModal';

// jsdom tidak punya ResizeObserver / scrollIntoView yang dipakai komponen picker (cmdk, Radix).
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;

const CUSTOMER = { id: 'p-1', name: 'PT Contoh Demo', partyType: 'Customer' };
const INV = [
  { id: 'inv-1', code: 'BRS', name: 'Beras Uji', unit: 'Kg', isActive: true, currentStock: 5000 },
  { id: 'inv-2', code: 'DDK', name: 'Dedak Uji', unit: 'Kg', isActive: true, currentStock: 5000 },
];
const NOTE = {
  id: 'sjs-1',
  number: 'SJS-202610-0001',
  date: '2026-10-14T00:00:00.000Z',
  nomorMobil: 'e9240qa',
  driverName: 'Andreas',
  recipientName: 'Pak Penerima',
  items: [
    { itemName: 'Beras Uji', quantity: 1500.5, unit: 'Kg', inventoryItemId: 'inv-1' },
    { itemName: 'Dedak Uji', quantity: 200, unit: 'Kg', inventoryItemId: 'inv-2' },
  ],
};

function serve() {
  get.mockImplementation(async (url: string) => {
    if (url === '/parties') return { data: { data: [CUSTOMER], total: 1 } };
    if (url.startsWith('/parties/')) return { data: CUSTOMER };
    if (url === '/inventory/items') return { data: { data: INV } };
    if (url.startsWith('/warehouses')) return { data: { data: [{ id: 'w-1', name: 'Gudang 1' }] } };
    if (url === '/sales-orders') return { data: { data: [] } };
    if (url === '/temporary-delivery-notes/linkable') return { data: [NOTE] };
    return { data: [] };
  });
}

function renderModal() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <DeliveryOrderModal onClose={() => undefined} />
    </QueryClientProvider>,
  );
}

async function pickCustomer() {
  const combo = await screen.findAllByRole('combobox');
  const customer = combo.find((c) => /pelanggan|customer/i.test(c.getAttribute('aria-label') ?? '')) ?? combo[1];
  fireEvent.click(customer);
  fireEvent.click(await screen.findByText(CUSTOMER.name));
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  serve();
});

describe('DeliveryOrderModal — centang Surat Jalan Sementara', () => {
  it('mencentang SJS mengisi baris barang dan header yang masih kosong; melepas centang menariknya lagi', async () => {
    renderModal();
    await pickCustomer();

    const box = await screen.findByRole('checkbox', { name: /SJS-202610-0001/ });
    expect(screen.queryByDisplayValue('E9240QA')).not.toBeInTheDocument();

    fireEvent.click(box);
    await waitFor(() => expect(screen.getByDisplayValue('E9240QA')).toBeInTheDocument());
    expect(screen.getByDisplayValue('Andreas')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Pak Penerima')).toBeInTheDocument();
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row').length - 1).toBe(2); // header + 2 baris SJS
    expect(within(table).getByDisplayValue('1.500,5')).toBeInTheDocument();
    expect(within(table).getByDisplayValue('200')).toBeInTheDocument();

    fireEvent.click(box);
    await waitFor(() => expect(within(screen.getByRole('table')).queryByDisplayValue('1.500,5')).not.toBeInTheDocument());
    expect(within(screen.getByRole('table')).getAllByRole('row').length - 1).toBe(1); // satu baris kosong tersisa
  });

  it('tidak menimpa nomor mobil / sopir yang sudah diketik staf', async () => {
    renderModal();
    await pickCustomer();
    const plate = screen.getAllByRole('textbox').find((e) => /mobil|vehicle|plat/i.test((e as HTMLInputElement).placeholder + (e.getAttribute('aria-label') ?? '')));
    if (plate) fireEvent.change(plate, { target: { value: 'B 1234 XY' } });
    fireEvent.click(await screen.findByRole('checkbox', { name: /SJS-202610-0001/ }));
    await waitFor(() => expect(screen.getByDisplayValue('Andreas')).toBeInTheDocument());
    if (plate) expect((plate as HTMLInputElement).value).toBe('B 1234 XY');
  });
});

// Audit #3: a line that would not be saved was left out without a word.
describe('DeliveryOrderModal: lines that would be left out', () => {
  const nameOf = (n: number) => screen.getByLabelText(new RegExp(`^Nama .*${n}$`));
  const save = () => fireEvent.click(screen.getByRole('button', { name: /^Simpan/ }));
  const addRow = () => fireEvent.click(screen.getByRole('button', { name: 'Tambah Baris' }));

  it('a named line at 0 stops the save; a blank one is skipped', async () => {
    renderModal();
    await pickCustomer();
    fireEvent.change(nameOf(1), { target: { value: 'Palet' } });
    addRow();
    addRow();
    fireEvent.change(nameOf(2), { target: { value: 'Karung' } });
    fireEvent.change(screen.getByLabelText(/^Qty.*2$/i), { target: { value: '0' } });
    save();
    expect(await screen.findByText('Baris 2: isi Qty.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('a line with only a quantity or only a unit stops the save', async () => {
    renderModal();
    await pickCustomer();
    fireEvent.change(nameOf(1), { target: { value: 'Palet' } });
    addRow();
    fireEvent.change(screen.getByLabelText(/^Qty.*2$/i), { target: { value: '400' } });
    addRow();
    fireEvent.click(screen.getByRole('combobox', { name: /^Satuan.*3$/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Ton' }));
    save();
    expect(await screen.findByText(/^Baris 2: isi /)).toBeInTheDocument();
    expect(screen.getByText(/^Baris 3: isi /)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('a line that is not from the Sales Order is refused, one of the order at 0 is not', async () => {
    const order = { id: 'so-1', soNumber: 'SO-1', partyId: CUSTOMER.id, customer: CUSTOMER, status: 'Submitted', items: [
      { id: 'soi-1', itemName: 'Jasa Angkut', quantity: 5, deliveredQty: 0, unit: 'Unit' },
      { id: 'soi-2', itemName: 'Jasa Muat', quantity: 2, deliveredQty: 2, unit: 'Unit' },
    ] };
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (url: string, ...rest: unknown[]) => {
      if (url === '/sales-orders') return { data: { data: [order], total: 1 } };
      return url === '/sales-orders/so-1' ? { data: order } : base(url, ...rest);
    });
    post.mockResolvedValue({ data: {} });
    renderModal();
    fireEvent.click(await screen.findByRole('combobox', { name: /Sales Order/ }));
    fireEvent.click(await screen.findByText(/SO-1/));
    await waitFor(() => expect(nameOf(2)).toHaveValue('Jasa Muat'));
    addRow();
    fireEvent.change(nameOf(3), { target: { value: 'Bonus' } });
    save();
    expect(await screen.findByText(/^Baris 3 tidak berasal dari Sales Order ini/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Hapus.*3$/ }));
    save();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].items).toHaveLength(1);
  });
});

describe('DeliveryOrderModal — tarik dari Sales Order lama', () => {
  it('baris SO bersatuan lain menjelaskan jalan keluarnya, tanpa tombol satuan stok', async () => {
    const so = { id: 'so-1', soNumber: 'PSN-1', partyId: CUSTOMER.id, status: 'Submitted', customer: CUSTOMER };
    const other = get.getMockImplementation()!;
    get.mockImplementation(async (url: string) => {
      if (url === '/sales-orders') return { data: { data: [so] } };
      if (url === '/sales-orders/so-1') {
        return { data: { ...so, items: [{ id: 'soi-1', inventoryItemId: 'inv-1', itemName: 'Beras Uji', quantity: 2, deliveredQty: 0, unit: 'Ton' }] } };
      }
      return other(url);
    });
    renderModal();
    await pickCustomer();
    fireEvent.click(screen.getByRole('combobox', { name: /Sales Order/i }));
    fireEvent.click(await screen.findByText(/PSN-1/));
    const unit = await screen.findByRole('textbox', { name: /satuan/i });
    await waitFor(() => expect(unit).toHaveAccessibleDescription(/Buat Sales Order baru dalam Kg/));
    expect(screen.queryByRole('button', { name: 'Pakai Kg' })).not.toBeInTheDocument();
  });
});
