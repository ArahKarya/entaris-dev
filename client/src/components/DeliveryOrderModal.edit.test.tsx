import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, put, patch } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put, patch } }));
vi.mock('@/lib/permissions', () => ({ cap: () => false }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import DeliveryOrderModal from './DeliveryOrderModal';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;

const CUSTOMER = { id: 'p-1', name: 'PT Contoh Demo', partyType: 'Customer' };
const INV = [{ id: 'inv-1', code: 'BRS', name: 'Beras Uji', unit: 'Kg', isActive: true, currentStock: 30 }];
const EDIT_DO = {
  id: 'do-1',
  doNumber: 'DO-211504-0001',
  date: '2115-04-07T00:00:00.000Z',
  partyId: CUSTOMER.id,
  nomorMobil: 'B 1 AB',
  driverName: 'Andreas',
  recipientName: null,
  notes: null,
  items: [{ id: 'l-1', inventoryItemId: 'inv-1', warehouseId: 'w-1', itemName: 'Beras Uji', quantity: 100, unit: 'Kg', description: null }],
};

function serve() {
  get.mockImplementation(async (url: string) => {
    if (url === '/parties') return { data: { data: [CUSTOMER], total: 1 } };
    if (url.startsWith('/parties/')) return { data: CUSTOMER };
    // Only 30 kg left in the warehouse: the note's own 100 kg already went out of it.
    if (url === '/inventory/items') return { data: { data: INV } };
    if (url.startsWith('/warehouses')) return { data: { data: [{ id: 'w-1', name: 'Gudang 1' }] } };
    return { data: [] };
  });
}

// A note made from a Sales Order with two lines of the same rice (1.000 and 100 kg).
const EDIT_SO_DO = {
  ...EDIT_DO,
  salesOrderId: 'so-1',
  items: [
    { ...EDIT_DO.items[0]!, id: 'l-1', quantity: 1000, salesOrderItemId: 'soi-1' },
    { ...EDIT_DO.items[0]!, id: 'l-2', quantity: 100, salesOrderItemId: 'soi-2' },
  ],
};

function renderEdit(editDO: ComponentProps<typeof DeliveryOrderModal>['editDO'] = EDIT_DO) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <DeliveryOrderModal onClose={() => undefined} editDO={editDO} />
    </QueryClientProvider>,
  );
}

const submit = async () => {
  const button = await screen.findByRole('button', { name: /simpan surat jalan/i });
  await waitFor(() => expect(button).not.toBeDisabled());
  fireEvent.click(button);
};

beforeEach(() => {
  for (const f of [get, post, put, patch]) f.mockReset();
  put.mockResolvedValue({ data: {} });
  patch.mockResolvedValue({ data: {} });
  serve();
});

describe('DeliveryOrderModal — edit', () => {
  it('sends a header-only change as PATCH, so stock and cost stay as they are', async () => {
    renderEdit();
    fireEvent.change(await screen.findByDisplayValue('Andreas'), { target: { value: 'Budi' } });
    await submit();
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenCalledWith('/delivery-orders/do-1', { nomorMobil: 'B 1 AB', driverName: 'Budi', recipientName: null, notes: null }, { idempotencyKey: expect.any(String) });
    expect(put).not.toHaveBeenCalled();
  });

  it('sends a quantity change as PUT with the lines', async () => {
    renderEdit();
    fireEvent.change(await screen.findByDisplayValue('100'), { target: { value: '120' } });
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const [endpoint, body] = put.mock.calls[0]!;
    expect(endpoint).toBe('/delivery-orders/do-1');
    expect(body.items).toEqual([expect.objectContaining({ inventoryItemId: 'inv-1', warehouseId: 'w-1', quantity: 120 })]);
    expect(patch).not.toHaveBeenCalled();
  });

  it('counts its own quantity as available, and names a shortage next to the button (77)', async () => {
    renderEdit();
    expect(await screen.findByText(/Stok di gudang ini: 130 Kg/)).toBeInTheDocument();
    fireEvent.change(await screen.findByDisplayValue('100'), { target: { value: '99999' } });
    expect(await screen.findByText('Stok tidak cukup. Lihat rincian kekurangan di atas.')).toBeInTheDocument();
    expect(screen.queryByText(/Lengkapi minimal 1 item/)).toBeNull();
  });

  it('sends no Sales Order line link for a standalone note', async () => {
    renderEdit();
    fireEvent.change(await screen.findByDisplayValue('100'), { target: { value: '120' } });
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]![1].items[0]).not.toHaveProperty('salesOrderItemId');
  });

  it('keeps each line of a note made from a Sales Order on its own SO line, and locks the customer', async () => {
    renderEdit(EDIT_SO_DO);
    expect(await screen.findByText(/mengikuti Sales Order asal/i)).toBeInTheDocument();
    fireEvent.change(await screen.findByDisplayValue('100'), { target: { value: '90' } });
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]![1].items).toEqual([
      expect.objectContaining({ quantity: 1000, salesOrderItemId: 'soi-1' }),
      expect.objectContaining({ quantity: 90, salesOrderItemId: 'soi-2' }),
    ]);
  });

  it('locks the unit of a stock line and offers the stock unit on an older line in another unit', async () => {
    renderEdit({ ...EDIT_DO, items: [{ ...EDIT_DO.items[0]!, quantity: 1, unit: 'Ton' }] });
    const unit = await screen.findByRole('textbox', { name: /satuan/i });
    expect(unit).toHaveValue('Ton');
    fireEvent.click(await screen.findByRole('button', { name: 'Pakai Kg' }));
    expect(unit).toHaveValue('Kg');
    expect(screen.queryByRole('combobox', { name: /satuan/i })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: /qty|jumlah/i }), { target: { value: '20' } });
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]![1].items[0]).toMatchObject({ quantity: 20, unit: 'Kg' });
  });

  const tonLine = (salesOrderUnit: string) => ({
    ...EDIT_SO_DO, items: [{ ...EDIT_DO.items[0]!, quantity: 2, unit: 'Ton', salesOrderItemId: 'soi-1', salesOrderUnit }],
  });

  it('a line of a Sales Order in another unit explains the way out and offers no stock unit', async () => {
    renderEdit(tonLine('Ton'));
    const unit = await screen.findByRole('textbox', { name: /satuan/i });
    await waitFor(() => expect(unit).toHaveAccessibleDescription(/batalkan surat jalan ini, lalu buat Sales Order baru dalam Kg/i));
    expect(unit).toHaveValue('Ton');
    expect(screen.queryByRole('button', { name: 'Pakai Kg' })).not.toBeInTheDocument();
  });

  it('a line in another unit than its Sales Order can still go to the stock unit', async () => {
    renderEdit(tonLine('Kg'));
    fireEvent.click(await screen.findByRole('button', { name: 'Pakai Kg' }));
    expect(screen.getByRole('textbox', { name: /satuan/i })).toHaveValue('Kg');
  });
});

describe('DeliveryOrderModal: prices of a sale without a Sales Order', () => {
  const PRICED = {
    ...EDIT_DO,
    items: [
      { ...EDIT_DO.items[0]!, id: 'l-1', price: '1000.00', priceDiscount: '5.00', priceTaxPct: null },
      { ...EDIT_DO.items[0]!, id: 'l-2', quantity: 40, price: '2000.00', priceDiscount: null, priceTaxPct: '11.00' },
    ],
  };
  it('sends the price of every line with an edit, so two lines of one item keep their own', async () => {
    renderEdit(PRICED);
    fireEvent.change(await screen.findByLabelText('Harga baris 2'), { target: { value: '2100' } });
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]![1].items.map((i: Record<string, unknown>) => [i.price, i.priceDiscount, i.priceTaxPct])).toEqual([[1000, 5, null], [2100, null, 11]]);
    expect(patch).not.toHaveBeenCalled();
  });

  it('a line of a Sales Order has no price of its own', async () => {
    renderEdit(EDIT_SO_DO);
    await screen.findByDisplayValue('Andreas');
    expect(screen.queryByLabelText('Harga baris 1')).toBeNull();
  });
});
