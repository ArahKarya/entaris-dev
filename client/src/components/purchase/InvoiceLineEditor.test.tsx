import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { InvoiceLineEditor } from './InvoiceLineEditor';
import { computeLine, defaultItem, type InvoiceItem } from './invoice-item';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  get.mockResolvedValue({ data: { data: [{ id: 'wh-1', code: 'G1', name: 'Gudang Utama', isActive: true, isDefault: true }] } });
});

const INVENTORY = [{ id: 'gabah', code: 'GBH', name: 'Gabah' }, { id: 'beras', code: 'BRS', name: 'Beras' }];

function renderLines(items: InvoiceItem[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <InvoiceLineEditor
        items={items}
        lineCalcs={items.map(computeLine)}
        inventoryItems={INVENTORY}
        onUpdate={vi.fn()}
        onSelectInventory={vi.fn()}
        onRemove={vi.fn()}
        onAddMaterial={vi.fn()}
        onAddService={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe('InvoiceLineEditor — baris dari STT (E5-R11)', () => {
  it('mengunci barang dan gudang baris dari STT; baris manual tetap bisa dipilih', () => {
    const fromStt: InvoiceItem = { ...defaultItem(), id: 'l1', itemName: 'Gabah', inventoryItemId: 'gabah', warehouseId: 'wh-1', goodsReceiptItemId: 'gri-1' };
    const manual: InvoiceItem = { ...defaultItem(), id: 'l2' };
    const { container } = renderLines([fromStt, manual]);

    expect(container.querySelector('#pi-inv-l1')).toBeDisabled();
    expect(container.querySelector('#pi-wh-l1')).toBeDisabled();
    expect(container.querySelector('#pi-inv-l2')).not.toBeDisabled();
    expect(container.querySelector('#pi-wh-l2')).not.toBeDisabled();
    expect(screen.getAllByText('Barang dan gudang mengikuti STT.')).toHaveLength(1);
  });
});
