import { describe, it, expect, vi, beforeAll } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { InvoiceLineRow, type InvoiceItem } from './InvoiceLineRow';
import { InvoiceDOPicker, type PendingDO } from './InvoiceDOPicker';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  get.mockResolvedValue({ data: { data: [] } });
});

const base: InvoiceItem = {
  id: 'row', itemName: 'Beras', itemType: 'product', inventoryItemId: 'beras', warehouseId: 'wh-1', serviceItemId: '',
  accountId: '', description: '', quantity: 600, unit: 'kg', rate: 12000, discount: 0, taxPct: 0, pphPct: 0,
};

function renderRows(items: InvoiceItem[], removeItemAt = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <table>
        <tbody>
          {items.map((item, idx) => (
            <InvoiceLineRow
              key={item.id}
              item={item}
              idx={idx}
              items={items}
              canRemove={items.length > 1}
              lineAmount={0}
              inventoryOptions={[]}
              serviceOptions={[]}
              updateItem={vi.fn()}
              toggleItemType={vi.fn()}
              selectInventoryItem={vi.fn()}
              selectServiceItem={vi.fn()}
              removeItemAt={removeItemAt}
            />
          ))}
        </tbody>
      </table>
    </QueryClientProvider>,
  );
  return removeItemAt;
}

describe('InvoiceLineRow: a Surat Jalan is billed whole', () => {
  it('a line from a Surat Jalan has no remove button and a read-only qty; a free line keeps its remove button', () => {
    const remove = renderRows([
      { ...base, id: 'do-1', deliveryOrderItemId: 'doi-1', deliveryOrderNumber: 'DO-202612-0001' },
      { ...base, id: 'do-2', itemName: 'Karung', inventoryItemId: '', deliveryOrderItemId: 'doi-2', deliveryOrderNumber: 'DO-202612-0001' },
      { ...base, id: 'free', itemType: 'service', inventoryItemId: '', itemName: 'Ongkir' },
    ]);
    expect(screen.queryByRole('button', { name: 'Hapus baris 1' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hapus baris 2' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Qty baris 1')).toHaveAttribute('readonly');

    fireEvent.click(screen.getByRole('button', { name: 'Hapus baris 3' }));
    expect(remove).toHaveBeenCalledWith(2);
  });
});

describe('InvoiceDOPicker', () => {
  const pending: PendingDO[] = [{
    id: 'do-1', doNumber: 'DO-202612-0001', date: '2026-12-01T00:00:00.000Z',
    items: [{ id: 'doi-1', deliveryOrderId: 'do-1', inventoryItemId: null, warehouseId: null, itemName: 'Karung', quantity: 4, unit: 'pcs', description: null }],
  }];

  it('says a note is billed whole and picks it as one', () => {
    const onToggleSelect = vi.fn();
    render(
      <InvoiceDOPicker
        fromDOMode
        onToggleMode={vi.fn()}
        pendingDOs={pending}
        selectedDOIds={[]}
        expandedDOIds={[]}
        onToggleSelect={onToggleSelect}
        onToggleExpand={vi.fn()}
      />,
    );
    expect(screen.getByText(/Surat Jalan ditagih utuh/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Pilih surat jalan DO-202612-0001' }));
    expect(onToggleSelect).toHaveBeenCalledWith('do-1');
  });
});

// UI audit 38: below the desktop width a line is a card, where the headers are hidden.
it('every field cell names itself on a card', () => {
  renderRows([base]);
  const labels = [...document.querySelectorAll('td[data-label]')].map((td) => td.getAttribute('data-label'));
  expect(labels).toEqual(['Nama Barang / Jasa', 'Qty', 'Satuan', 'Harga Satuan', 'Diskon %', 'PPN %', 'PPh %', 'Jumlah']);
});
