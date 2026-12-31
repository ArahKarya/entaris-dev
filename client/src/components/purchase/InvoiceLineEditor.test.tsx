import { describe, it, expect, vi, beforeAll } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, company } = vi.hoisted(() => ({ get: vi.fn(), company: { settings: null as object | null } }));
vi.mock('@/contexts/CompanySettingsContext', () => ({ useCompanySettings: () => company.settings }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { InvoiceLineEditor } from './InvoiceLineEditor';
import { computeLine, defaultItem, type InvoiceItem } from './invoice-item';
import { planLandedCost } from './invoice-line-accounts';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  get.mockImplementation(async (url: string) => (url === '/goods-receipts/landed-targets'
    ? { data: { data: [TARGET] } }
    : { data: { data: [{ id: 'wh-1', code: 'G1', name: 'Gudang Utama', isActive: true, isDefault: true }] } }));
});

const TARGET = {
  goodsReceiptItemId: 'gri-farmer', goodsReceiptId: 'stt-farmer', sttNumber: 'STT-202611-0007', date: '2026-11-10T00:00:00.000Z',
  supplier: { id: 'farmer-a', name: 'Petani A' }, itemName: 'Gabah', quantity: '10000', unit: 'Kg', lockedUnitCost: '5000', priceBeforeVat: '5000',
  value: '50000000.00', landedCarried: '0.00',
};

const INVENTORY = [{ id: 'gabah', code: 'GBH', name: 'Gabah' }, { id: 'beras', code: 'BRS', name: 'Beras' }];

const ACCOUNTS = [{ value: 'acc-6', label: '6.1.4 · Beban Pemeliharaan Mesin' }];

function renderLines(items: InvoiceItem[], onUpdate = vi.fn(), onPatch = vi.fn(), assetAccountIds?: ReadonlySet<string>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <InvoiceLineEditor
        items={items}
        lineCalcs={items.map(computeLine)}
        inventoryItems={INVENTORY}
        onUpdate={onUpdate}
        onPatch={onPatch}
        invoiceDate="2026-11-30"
        onSelectInventory={vi.fn()}
        onRemove={vi.fn()}
        onAddMaterial={vi.fn()}
        onAddService={vi.fn()}
        accountOptions={ACCOUNTS}
        assetAccountIds={assetAccountIds}
        landed={planLandedCost(items, 0)}
      />
    </QueryClientProvider>,
  );
}

describe('a line that buys a fixed asset (step 12, number 34)', () => {
  const machine: InvoiceItem = { ...defaultItem(), id: 'fa', itemType: 'service', itemName: 'Mesin', accountId: 'acc-6', timbanganDiterima: 1, rate: 100_000_000 };
  const show = (over: Partial<InvoiceItem> = {}) => renderLines([{ ...machine, ...over }], vi.fn(), vi.fn(), new Set(['acc-6']));

  it('takes PPN with its treatment once the VAT status is known, and no PPh', () => {
    company.settings = { taxStatus: 'PKP', pkpSince: '2020-01-01', sharedVatCreditPct: '60' };
    const { container } = show({ taxPct: 11 });
    expect(container.querySelector('#pi-ppn-fa')).toBeEnabled();
    expect(container.querySelector('#pi-pph-fa')).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'PPN masukan baris 1' })).toBeInTheDocument();
    expect(screen.getByText(/PPN yang tidak dikreditkan masuk harga asetnya/)).toBeInTheDocument();
    company.settings = null;
  });

  it('takes no PPN while the VAT status is not set, and says why', () => {
    company.settings = null;
    const { container } = show();
    expect(container.querySelector('#pi-ppn-fa')).toBeDisabled();
    show({ taxPct: 11 });
    expect(screen.getByText(/Status PKP perusahaan belum diisi/)).toBeInTheDocument();
  });
});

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
  it('baris jasa tanpa STT: pilih akun wajib; centang biaya perolehan memilih STT tujuan (E5-R14)', () => {
    const svc: InvoiceItem = { ...defaultItem('service'), id: 's1', itemName: 'Servis mesin', rate: 5_000_000 };
    const onPatch = vi.fn();
    renderLines([svc], vi.fn(), onPatch);
    expect(screen.getByLabelText('Akun baris 1')).toBeInTheDocument();
    const box = screen.getByRole('checkbox', { name: 'Biaya perolehan' });
    expect(box).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/Tanpa baris dari STT di Invoice ini, biaya perolehan dibagi ke STT yang dipilih/)).toBeInTheDocument();
    fireEvent.click(box);
    expect(onPatch).toHaveBeenCalledWith(0, { isLandedCost: true, landedTargets: [] });
  });

  it('dengan baris STT: centang aktif; baris biaya perolehan tanpa pilihan akun dan porsinya tampil di baris STT', () => {
    const fromStt: InvoiceItem = { ...defaultItem(), id: 'l1', itemName: 'Gabah', inventoryItemId: 'gabah', warehouseId: 'wh-1', goodsReceiptItemId: 'gri-1', timbanganDiterima: 10_000, rate: 5000 };
    const haul: InvoiceItem = { ...defaultItem('service'), id: 's1', itemName: 'Angkut', rate: 3_000_000, isLandedCost: true };
    const onPatch = vi.fn();
    renderLines([fromStt, haul], vi.fn(), onPatch);
    const box = screen.getByRole('checkbox', { name: 'Biaya perolehan' });
    expect(box).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByLabelText('Akun baris 2')).not.toBeInTheDocument();
    expect(screen.getByText(/Biaya perolehan dari baris lain: Rp\s?3\.000\.000/)).toBeInTheDocument();
    // With STT lines on the invoice the line may still pick another Supplier's STT (E5-R14).
    fireEvent.click(screen.getByRole('radio', { name: /STT pilihan/ }));
    expect(onPatch).toHaveBeenCalledWith(1, { landedTargets: [] });
    fireEvent.click(box);
    expect(onPatch).toHaveBeenCalledWith(1, { isLandedCost: false, landedTargets: null, landedBasis: null });
  });

  it('akun lama di luar aturan (mis. Persediaan) ditandai tidak valid', () => {
    const svc: InvoiceItem = { ...defaultItem('service'), id: 's1', itemName: 'Servis', rate: 1000, accountId: 'acc-1-4-0' };
    renderLines([svc]);
    expect(screen.getByText(/Akun ini tidak bisa dipakai baris Invoice pembelian/)).toBeInTheDocument();
  });
});

describe('InvoiceLineEditor — voucher biaya perolehan lintas Supplier (E5-R14)', () => {
  const haul = (over: Partial<InvoiceItem>): InvoiceItem => ({
    ...defaultItem('service'), id: 'h1', itemName: 'Angkut gabah', rate: 3_000_000, isLandedCost: true, landedTargets: [], ...over,
  });

  it('lists STTs of any Supplier up to the invoice date; picking one patches the line', async () => {
    const onPatch = vi.fn();
    renderLines([haul({})], vi.fn(), onPatch);
    expect(screen.getByText('Pilih minimal satu STT tujuan.')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'STT tujuan baris 1' });
    expect(await within(list).findByText(/STT-202611-0007 · .* · Petani A/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/goods-receipts/landed-targets', { params: { date: '2026-11-30', limit: 50 } });
    fireEvent.click(within(list).getByRole('checkbox'));
    expect(onPatch).toHaveBeenCalledWith(0, { landedTargets: [TARGET] });
    fireEvent.click(screen.getByRole('radio', { name: /Qty/ }));
    expect(onPatch).toHaveBeenCalledWith(0, { landedBasis: 'QTY' });
  });

  it('previews the share of each picked target', async () => {
    renderLines([haul({ landedTargets: [TARGET] })]);
    expect(await screen.findByText('Pratinjau pembagian baris 1')).toBeInTheDocument();
    const preview = screen.getByRole('button', { name: 'Hapus STT tujuan STT-202611-0007' }).closest('li')!;
    expect(within(preview).getAllByText(/Rp\s?50\.000\.000|Rp\s?3\.000\.000/)).toHaveLength(2);
  });
});
