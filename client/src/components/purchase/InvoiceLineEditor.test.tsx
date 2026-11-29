import { describe, it, expect, vi, beforeAll } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { InvoiceLineEditor } from './InvoiceLineEditor';
import { computeLine, defaultItem, type InvoiceItem } from './invoice-item';
import { planLandedCost } from './invoice-line-accounts';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  get.mockResolvedValue({ data: { data: [{ id: 'wh-1', code: 'G1', name: 'Gudang Utama', isActive: true, isDefault: true }] } });
});

const INVENTORY = [{ id: 'gabah', code: 'GBH', name: 'Gabah' }, { id: 'beras', code: 'BRS', name: 'Beras' }];

const ACCOUNTS = [{ value: 'acc-6', label: '6.1.4 · Beban Pemeliharaan Mesin' }];

function renderLines(items: InvoiceItem[], onUpdate = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <InvoiceLineEditor
        items={items}
        lineCalcs={items.map(computeLine)}
        inventoryItems={INVENTORY}
        onUpdate={onUpdate}
        onSelectInventory={vi.fn()}
        onRemove={vi.fn()}
        onAddMaterial={vi.fn()}
        onAddService={vi.fn()}
        accountOptions={ACCOUNTS}
        landed={planLandedCost(items, 0)}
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

describe('InvoiceLineEditor — akun baris dan biaya perolehan (E5-R10)', () => {
  it('baris jasa tanpa STT: pilih akun wajib, centang biaya perolehan nonaktif', () => {
    const svc: InvoiceItem = { ...defaultItem('service'), id: 's1', itemName: 'Servis mesin', rate: 5_000_000 };
    renderLines([svc]);
    expect(screen.getByLabelText('Akun baris 1')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Biaya perolehan' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/Hanya untuk Invoice yang memuat baris dari STT/)).toBeInTheDocument();
  });

  it('dengan baris STT: centang aktif; baris biaya perolehan tanpa pilihan akun dan porsinya tampil di baris STT', () => {
    const fromStt: InvoiceItem = { ...defaultItem(), id: 'l1', itemName: 'Gabah', inventoryItemId: 'gabah', warehouseId: 'wh-1', goodsReceiptItemId: 'gri-1', timbanganDiterima: 10_000, rate: 5000 };
    const haul: InvoiceItem = { ...defaultItem('service'), id: 's1', itemName: 'Angkut', rate: 3_000_000, isLandedCost: true };
    const onUpdate = vi.fn();
    renderLines([fromStt, haul], onUpdate);
    const box = screen.getByRole('checkbox', { name: 'Biaya perolehan' });
    expect(box).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByLabelText('Akun baris 2')).not.toBeInTheDocument();
    expect(screen.getByText(/Biaya perolehan dari baris lain: Rp\s?3\.000\.000/)).toBeInTheDocument();
    fireEvent.click(box);
    expect(onUpdate).toHaveBeenCalledWith(1, 'isLandedCost', false);
  });

  it('akun lama di luar aturan (mis. Persediaan) ditandai tidak valid', () => {
    const svc: InvoiceItem = { ...defaultItem('service'), id: 's1', itemName: 'Servis', rate: 1000, accountId: 'acc-1-4-0' };
    renderLines([svc]);
    expect(screen.getByText(/Akun ini tidak bisa dipakai baris Invoice pembelian/)).toBeInTheDocument();
  });
});
