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
const ASSET_ACCOUNTS = [{ id: 'acc-mesin', accountNumber: '1.6.4', name: 'Mesin' }];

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
  get.mockImplementation(async (url: string, config?: { params?: { rule?: string } }) => {
    if (url.startsWith('/coa/flat')) return { data: config?.params?.rule === 'purchase_asset_line' ? ASSET_ACCOUNTS : ACCOUNTS };
    if (url.startsWith('/inventory/items')) return { data: { data: [{ id: 'gabah', name: 'Gabah', unit: 'Kg' }] } };
    if (url.startsWith('/goods-receipts/pending')) return { data: { data: [] } };
    if (url.startsWith('/warehouses')) return { data: [{ id: 'wh-1', name: 'Gudang Utama', isActive: true }] };
    if (url.startsWith('/parties')) return { data: { data: [{ id: 'sup-1', name: 'Supplier A', partyType: 'Supplier', isActive: true }], hasMore: false } };
    return { data: {} };
  });
});

function renderModal(items: InvoiceItem[], extra: { biayaLain?: number; biayaLainAccountId?: string } = {}, onAssetsBought?: (id: string) => void) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <PurchaseInvoiceModal isOpen onClose={vi.fn()} prefill={{ partyId: 'sup-1', items, ...extra }} onAssetsBought={onAssetsBought} />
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

  it('baris bisa membeli aset tetap, biaya lain tidak; sesudah tersimpan pemanggil diberi tahu (E8-R4)', async () => {
    const onAssetsBought = vi.fn();
    post.mockImplementation(async (url: string) => (url === '/purchase/invoices'
      ? { data: { id: 'pi-1', items: [{ accountId: 'acc-mesin' }] } }
      : { data: { status: 'ok', lines: [], summary: { qtyVariance: 0, priceVariance: 0 } } }));
    renderModal([service({ itemName: 'Mesin giling' })], { biayaLain: 25_000, biayaLainAccountId: 'acc-6' }, onAssetsBought);
    fireEvent.click(await screen.findByLabelText('Akun biaya lain *'));
    await screen.findByRole('option', { name: /1\.5\.1/ });
    expect(screen.queryByRole('option', { name: /1\.6\.4/ })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /6\.1\.4/ }));

    fireEvent.click(screen.getByLabelText('Akun baris 1'));
    fireEvent.click(await screen.findByRole('option', { name: /1\.6\.4 · Mesin/ }));
    expect(await screen.findByText(/daftarkan asetnya dari detail Invoice/)).toBeInTheDocument();
    expect(screen.getByLabelText('PPN %')).toBeDisabled();
    expect(screen.getByLabelText('PPh %')).toBeDisabled();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());
    await waitFor(() => expect(onAssetsBought).toHaveBeenCalledWith('pi-1'));
    expect(sentInvoice().items[0]).toMatchObject({ accountId: 'acc-mesin' });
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

describe('PurchaseInvoiceModal — tagihan bertahap (E5-R12)', () => {
  // STT 1.000 kg, 600 kg already billed partially: 400 kg left to bill.
  const pending = [
    {
      id: 'gr-1',
      sttNumber: 'STT-202611-0001',
      date: '2026-11-02',
      billingStatus: 'Partial',
      items: [{ id: 'gri-1', itemName: 'Gabah', inventoryItemId: 'gabah', warehouseId: 'wh-1', unit: 'Kg', quantity: '1000', unbilledQty: '400', billingStatus: 'Partial' }],
    },
  ];

  beforeEach(() => {
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (url: string, ...rest: unknown[]) =>
      url.startsWith('/goods-receipts/pending') ? { data: { data: pending } } : base(url, ...rest),
    );
  });

  async function pickReceipt() {
    renderModal([defaultItem()]);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Buat dari STT/ }));
    const option = await screen.findByRole('checkbox', { name: /STT-202611-0001/ });
    expect(screen.getByText('Gabah: sisa 400 dari 1.000 Kg')).toBeInTheDocument();
    expect(screen.getByText('Ditagih Sebagian')).toBeInTheDocument();
    fireEvent.click(option);
    fireEvent.change(screen.getByLabelText('Harga per unit baris 1'), { target: { value: '5000' } });
  }

  it('memuat sisa sebagai qty dan mengirim tagihan penutup secara default', async () => {
    await pickReceipt();
    expect(screen.getByLabelText('Diterima (kg) *')).toHaveValue('400');
    expect(screen.getByText('Sisa belum ditagih: 400 Kg')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Tagihan penutup/ })).toBeChecked();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());

    await waitFor(() => expect(sentInvoice()).toBeDefined());
    expect(sentInvoice().items[0]).toMatchObject({ goodsReceiptItemId: 'gri-1', quantity: 400, billingMode: 'final' });
  });

  it('tagihan bertahap: mengirim mode partial dengan qty sebagian', async () => {
    await pickReceipt();
    fireEvent.click(screen.getByRole('radio', { name: /Tagihan bertahap/ }));
    fireEvent.change(screen.getByLabelText('Diterima (kg) *'), { target: { value: '150' } });
    // The debounced match preview passes the mode on, so a partial billing is not a quantity variance.
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/purchase/invoices/match-preview', {
        items: [expect.objectContaining({ goodsReceiptItemId: 'gri-1', quantity: 150, billingMode: 'partial' })],
      }),
    );
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());

    await waitFor(() => expect(sentInvoice()).toBeDefined());
    expect(sentInvoice().items[0]).toMatchObject({ goodsReceiptItemId: 'gri-1', quantity: 150, billingMode: 'partial', refaksi: null });
  });

  it('qty di atas sisa mengunci simpan', async () => {
    await pickReceipt();
    fireEvent.change(screen.getByLabelText('Diterima (kg) *'), { target: { value: '450' } });
    expect(await screen.findByText('Qty melebihi sisa belum ditagih (400 Kg).')).toBeInTheDocument();
    expect(screen.getByText('Periksa qty dan jenis tagihan baris dari STT.')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('beralih ke bertahap menghapus refaksi; refaksi hanya di tagihan penutup', async () => {
    await pickReceipt();
    fireEvent.change(screen.getByLabelText('Refaksi (kg)'), { target: { value: '20' } });
    expect(screen.getByLabelText('Diterima (kg) *')).toHaveValue('400');
    fireEvent.click(screen.getByRole('radio', { name: /Tagihan bertahap/ }));
    expect(screen.getByLabelText('Refaksi (kg)')).toHaveValue('');
    expect(screen.getByLabelText('Refaksi (kg)')).toBeDisabled();
  });
});
