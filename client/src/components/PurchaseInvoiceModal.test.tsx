import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('../lib/api', () => ({ default: { get, post } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import PurchaseInvoiceModal from './PurchaseInvoiceModal';
import { defaultItem, type InvoiceItem } from './purchase/invoice-item';

const ACCOUNTS = [
  { id: 'acc-6', accountNumber: '6.1.4', name: 'Beban Pemeliharaan Mesin' },
  { id: 'acc-prepaid', accountNumber: '1.5.1', name: 'Biaya Dibayar Dimuka' },
];

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  post.mockImplementation(async (url: string) =>
    url === '/purchase/invoices/match-preview' ? { data: { status: 'ok', lines: [], summary: { qtyVariance: 0, priceVariance: 0 } } } : { data: { id: 'pi-1' } },
  );
  get.mockImplementation(async (url: string) => {
    if (url.startsWith('/coa/flat')) return { data: ACCOUNTS };
    if (url.startsWith('/inventory/items')) return { data: { data: [{ id: 'gabah', name: 'Gabah', unit: 'Kg' }] } };
    if (url.startsWith('/goods-receipts/pending')) return { data: { data: [] } };
    if (url.startsWith('/warehouses')) return { data: [{ id: 'wh-1', name: 'Gudang Utama', isActive: true }] };
    if (url.startsWith('/parties')) return { data: { data: [{ id: 'sup-1', name: 'Supplier A', partyType: 'Supplier', isActive: true }], hasMore: false } };
    return { data: {} };
  });
});

function renderModal(items: InvoiceItem[], extra: { biayaLain?: number; biayaLainAccountId?: string } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <PurchaseInvoiceModal isOpen onClose={vi.fn()} prefill={{ partyId: 'sup-1', items, ...extra }} />
    </QueryClientProvider>,
  );
}

const saveButton = () => screen.getByRole('button', { name: 'Simpan Invoice' });
const sentInvoice = () => post.mock.calls.find(([url]) => url === '/purchase/invoices')![1];

const gabahFromStt = (): InvoiceItem => ({
  ...defaultItem(), id: 'l1', itemName: 'Gabah', inventoryItemId: 'gabah', warehouseId: 'wh-1', goodsReceiptItemId: 'gri-1', timbanganDiterima: 10_000, rate: 5000,
});
const service = (over: Partial<InvoiceItem>): InvoiceItem => ({ ...defaultItem('service'), id: 's1', itemName: 'Servis mesin', rate: 5_000_000, ...over });

describe('PurchaseInvoiceModal — akun baris jasa (E5-R10)', () => {
  it('PI servis tanpa STT: simpan terkunci sampai akun dipilih, lalu payload memuat accountId', async () => {
    renderModal([service({})]);
    expect(await screen.findByText('Pilih akun untuk setiap baris tanpa barang dan untuk biaya lain.')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();

    fireEvent.click(screen.getByLabelText('Akun baris 1'));
    fireEvent.click(await screen.findByRole('option', { name: /6\.1\.4 · Beban Pemeliharaan Mesin/ }));
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());

    await waitFor(() => expect(sentInvoice()).toBeDefined());
    expect(sentInvoice().items[0]).toMatchObject({ itemName: 'Servis mesin', accountId: 'acc-6', isLandedCost: false });
    expect(sentInvoice().biayaLainAccountId).toBeNull();
    expect(get).toHaveBeenCalledWith('/coa/flat', { params: { rule: 'purchase_line' } });
  });

  it('baris biaya perolehan bersama baris STT: dikirim isLandedCost tanpa akun; baris STT tanpa akun', async () => {
    renderModal([gabahFromStt(), service({ itemName: 'Angkut', rate: 3_000_000, isLandedCost: true, accountId: 'acc-6' })]);
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());

    await waitFor(() => expect(sentInvoice()).toBeDefined());
    expect(sentInvoice().items[0]).toMatchObject({ goodsReceiptItemId: 'gri-1', accountId: null, isLandedCost: false });
    expect(sentInvoice().items[1]).toMatchObject({ itemName: 'Angkut', accountId: null, isLandedCost: true });
  });

  it('biaya lain tanpa STT wajib akun dan dikirim sebagai biayaLainAccountId', async () => {
    renderModal([service({ accountId: 'acc-6' })], { biayaLain: 25_000 });
    expect(await screen.findByText('Pilih akun untuk setiap baris tanpa barang dan untuk biaya lain.')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Akun biaya lain *'));
    fireEvent.click(await screen.findByRole('option', { name: /1\.5\.1 · Biaya Dibayar Dimuka/ }));
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());

    await waitFor(() => expect(sentInvoice()).toBeDefined());
    expect(sentInvoice()).toMatchObject({ biayaLain: 25_000, biayaLainAccountId: 'acc-prepaid' });
  });

  it('biaya lain dengan baris STT dibagi sebagai biaya perolehan: tanpa akun', async () => {
    renderModal([gabahFromStt()], { biayaLain: 25_000, biayaLainAccountId: 'acc-6' });
    expect(await screen.findByText('Biaya lain dibagi ke baris dari STT sebagai biaya perolehan.')).toBeInTheDocument();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());

    await waitFor(() => expect(sentInvoice()).toBeDefined());
    expect(sentInvoice()).toMatchObject({ biayaLain: 25_000, biayaLainAccountId: null });
  });
});
