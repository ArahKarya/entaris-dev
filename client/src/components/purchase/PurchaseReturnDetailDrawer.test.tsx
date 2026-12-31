import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn() } }));

import { PurchaseReturnDetailDrawer, type PurchaseReturnDetail } from './PurchaseReturnDetailDrawer';

const detail = (over: Partial<PurchaseReturnDetail> = {}): PurchaseReturnDetail => ({
  id: 'ret-1', returnNumber: 'RB-202611-0001', date: '2026-11-20', status: 'Submitted',
  apReducedAmount: '2500000.00', accrualReducedAmount: '0', creditCreatedAmount: '0', inventoryCredit: '2600000.00', varianceAmount: '-100000.00',
  reason: 'basah', supplier: { id: 'sup-1', name: 'Supplier A' }, purchaseInvoice: { id: 'pi-1', invoiceNumber: 'PI-202611-0001' },
  goodsReceipt: null, vendorDeposit: null,
  items: [{ id: 'it-1', itemName: 'Gabah Kering', unit: 'kg', quantity: '500', apUnitValue: '5000', apAmount: '2500000', outValue: '2600000', warehouse: { name: 'Gudang Utama' } }],
  journal: {
    entryNumber: 'JV-RB-202611-0001', status: 'Submitted',
    items: [
      { id: 'j1', debit: '2500000', credit: '0', account: { accountNumber: '2.1.1', name: 'Hutang Usaha' } },
      { id: 'j2', debit: '100000', credit: '0', account: { accountNumber: '5.11', name: 'Selisih Harga Pembelian' } },
      { id: 'j3', debit: '0', credit: '2600000', account: { accountNumber: '1.4.0', name: 'Persediaan' } },
    ],
  },
  ...over,
});

function renderDrawer(onCancel?: (r: PurchaseReturnDetail) => void) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <PurchaseReturnDetailDrawer returnId="ret-1" onClose={vi.fn()} onCancel={onCancel} />
    </QueryClientProvider>,
  );
}

beforeEach(() => get.mockReset());

describe('PurchaseReturnDetailDrawer', () => {
  it('shows the source, the payable split, the variance and journal JV-<RB>', async () => {
    get.mockResolvedValue({ data: detail() });
    renderDrawer();
    expect(await screen.findByText('PI-202611-0001')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/purchase/returns/ret-1');
    expect(screen.getByText('Mengurangi hutang Invoice').nextSibling).toHaveTextContent(/2\.500\.000/);
    expect(screen.getByText('Nilai persediaan keluar').nextSibling).toHaveTextContent(/2\.600\.000/);
    expect(screen.getByText('Selisih Harga Pembelian').nextSibling).toHaveTextContent(/100\.000/);
    // Zero parts are not listed.
    expect(screen.queryByText('Kredit Supplier (Uang Muka Pembelian)')).not.toBeInTheDocument();
    expect(screen.getByText('Jurnal JV-RB-202611-0001')).toBeInTheDocument();
    expect(screen.getByText('2.1.1 · Hutang Usaha')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Batalkan Retur/ })).not.toBeInTheDocument();
  });

  it('shows the credited VAT it reversed', async () => {
    get.mockResolvedValue({ data: detail({ vatCredited: '275000.00' }) });
    renderDrawer();
    expect((await screen.findByText('PPN dikreditkan yang dibalik')).nextSibling).toHaveTextContent(/275\.000/);
  });

  it('offers cancel for a posted return only when allowed', async () => {
    get.mockResolvedValue({ data: detail() });
    const onCancel = vi.fn();
    renderDrawer(onCancel);
    fireEvent.click(await screen.findByRole('button', { name: /Batalkan Retur/ }));
    expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ id: 'ret-1' }));
  });

  it('a cancelled return shows the notice and no cancel action', async () => {
    get.mockResolvedValue({ data: detail({ status: 'Cancelled', cancelReason: 'salah qty' }) });
    renderDrawer(vi.fn());
    expect(await screen.findByText('Retur ini sudah dibatalkan. Alasan: salah qty')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Batalkan Retur/ })).not.toBeInTheDocument();
  });
});
