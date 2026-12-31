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

function renderRows(items: InvoiceItem[], removeItemAt = vi.fn(), showVat = true) {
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
              showVat={showVat}
              vatHint={null}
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

describe('InvoiceLineRow: a line of a Surat Jalan', () => {
  const line = { ...base, deliveryOrderItemId: 'doi-1', deliveryOrderNumber: 'DO-202612-0001', openQty: 600 };

  it('can bill less than what is left, and can be removed even as the only row', () => {
    const remove = renderRows([line]);
    expect(screen.getByLabelText('Qty baris 1')).not.toHaveAttribute('readonly');
    expect(screen.getByLabelText('Qty baris 1')).not.toHaveAttribute('aria-invalid');
    expect(screen.getByText('Sisa 600 kg')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus baris 1' }));
    expect(remove).toHaveBeenCalledWith(0);
  });

  it('marks a quantity above what is left, and zero', () => {
    renderRows([{ ...line, quantity: 601 }, { ...line, id: 'zero', quantity: 0 }]);
    expect(screen.getByLabelText('Qty baris 1')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Qty baris 2')).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('InvoiceDOPicker', () => {
  const pending: PendingDO[] = [{
    id: 'do-1', doNumber: 'DO-202612-0001', date: '2026-12-01T00:00:00.000Z',
    items: [{ id: 'doi-1', deliveryOrderId: 'do-1', inventoryItemId: null, warehouseId: null, itemName: 'Karung', quantity: 4, openQty: 3, unit: 'pcs', description: null }],
  }];

  it('says that a note can be billed in parts, shows what is left, and picks it', () => {
    const onToggleSelect = vi.fn();
    render(
      <InvoiceDOPicker
        fromDOMode
        onToggleMode={vi.fn()}
        pendingDOs={pending}
        selectedDOIds={[]}
        expandedDOIds={['do-1']}
        onToggleSelect={onToggleSelect}
        onToggleExpand={vi.fn()}
      />,
    );
    expect(screen.getByText(/sisa yang belum ditagih/)).toBeInTheDocument();
    expect(screen.getByText(/Sisa 3 pcs/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Pilih Surat Jalan DO-202612-0001' }));
    expect(onToggleSelect).toHaveBeenCalledWith('do-1');
  });
});

// UI audit 38: below the desktop width a line is a card, where the headers are hidden.
it('every field cell names itself on a card', () => {
  renderRows([base]);
  const labels = [...document.querySelectorAll('td[data-label]')].map((td) => td.getAttribute('data-label'));
  expect(labels).toEqual(['Nama Barang / Jasa', 'Qty', 'Satuan', 'Harga Satuan', 'Diskon %', 'PPN %', 'PPh %', 'Jumlah']);
});

it('has no VAT cell at a Non PKP company', () => {
  renderRows([base], vi.fn(), false);
  expect(screen.queryByLabelText('PPN persen baris 1')).not.toBeInTheDocument();
  expect(document.querySelector('td[data-label="PPN %"]')).toBeNull();
});
