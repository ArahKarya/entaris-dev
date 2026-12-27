import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('../lib/api', () => ({ default: { get, post } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
import { toast } from 'sonner';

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
      ? { data: { id: 'pi-1', invoiceNumber: 'PI-209901-0001', items: [{ accountId: 'acc-mesin' }] } }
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
    expect(toast.success).toHaveBeenCalledWith('Invoice PI-209901-0001 tersimpan.');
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

describe('PurchaseInvoiceModal: dates, PO terms and a waiting request (S14 #28, #52, #75, #77)', () => {
  const poTerms = { poNumber: 'PO-7', unitPrice: 6800, taxPct: 11, paymentTermDays: 14 };
  const receipt = (over: object = {}) => ({
    id: 'gr-7', sttNumber: 'STT-7', date: '2026-01-02', billingStatus: 'Unbilled',
    items: [{ id: 'gri-7', itemName: 'Gabah', inventoryItemId: 'gabah', warehouseId: 'wh-1', unit: 'Kg', quantity: '600', unbilledQty: '600', poTerms, waitingRequest: null, ...over }],
  });
  const offer = (stt: object) => {
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (url: string, ...rest: unknown[]) =>
      url.startsWith('/goods-receipts/pending') ? { data: { data: [stt] } } : base(url, ...rest));
  };
  const pick = async () => {
    renderModal([defaultItem()]);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Buat dari STT/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /STT-7/ }));
  };
  const setDate = (label: string, value: string) => {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.blur(screen.getByLabelText(label));
  };

  it('takes price and PPN from the PO and says so', async () => {
    offer(receipt());
    await pick();
    expect(screen.getByLabelText('Harga per unit baris 1')).toHaveValue('6.800');
    expect(screen.getByLabelText('PPN %')).toHaveValue('11');
    expect(screen.getByText('Harga dan PPN diisi dari PO-7. Cocokkan dengan Invoice Supplier.')).toBeInTheDocument();
  });

  it('asks about a PPN that differs from the PO before it saves', async () => {
    offer(receipt());
    post.mockImplementation(async (url: string) => (url === '/purchase/invoices' ? { data: { id: 'pi-1' } } : { data: {
      status: 'variance', tolerance: { qtyPct: 0, pricePct: 2 }, summary: { qtyVariance: 0, priceVariance: 0, taxVariance: 1 },
      lines: [{ key: 'gri-7', itemName: 'Gabah', status: 'tax', invoiceTaxPct: 0, poTaxPct: 11, taxDiffPct: -11 }],
    } }));
    await pick();
    fireEvent.change(screen.getByLabelText('PPN %'), { target: { value: '' } });
    expect(await screen.findByText('PPN Invoice 0% vs PO 11%')).toBeInTheDocument();
    fireEvent.click(saveButton());
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('1 baris PPN-nya beda dari PO.');
    expect(post.mock.calls.some(([url]) => url === '/purchase/invoices')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Sudah benar, simpan' }));
    await waitFor(() => expect(sentInvoice().items[0]).toMatchObject({ rate: 6800, taxPct: 0 }));
  });

  it('marks an STT that already waits for approval, and asks before it is sent again', async () => {
    offer(receipt({ waitingRequest: { id: 'req-1', requestedBy: 'Sari', requestedAt: '2026-12-24T03:00:00Z' } }));
    await pick();
    expect(screen.getByText('Sudah diajukan: menunggu persetujuan (oleh Sari, 24 Des 2026)')).toBeInTheDocument();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('STT-7: sudah ada di pengajuan Invoice yang menunggu persetujuan (Sari).');
  });

  it('the due date follows the invoice date by the term of the PO until it is changed by hand', async () => {
    offer(receipt());
    await pick();
    setDate('Tanggal Invoice', '01/11/2026');
    expect(screen.getByLabelText('Jatuh Tempo')).toHaveValue('15/11/2026');
    setDate('Jatuh Tempo', '01/12/2026');
    setDate('Tanggal Invoice', '10/11/2026');
    expect(screen.getByLabelText('Jatuh Tempo')).toHaveValue('01/12/2026');
  });

  it('refuses a due date before the invoice date, and only asks about a date in the future', async () => {
    renderModal([service({ accountId: 'acc-6' })]);
    await waitFor(() => expect(saveButton()).toBeEnabled());
    setDate('Jatuh Tempo', '01/01/2020');
    expect(screen.getAllByText('Jatuh Tempo tidak boleh sebelum Tanggal Invoice.')).toHaveLength(2);
    expect(saveButton()).toBeDisabled();
    setDate('Tanggal Invoice', '01/01/2090');
    setDate('Jatuh Tempo', '31/01/2090');
    fireEvent.click(saveButton());
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Tanggal Invoice 01 Jan 2090 belum terjadi');
    fireEvent.click(screen.getByRole('button', { name: 'Sudah benar, simpan' }));
    await waitFor(() => expect(sentInvoice()).toMatchObject({ date: '2090-01-01', dueDate: '2090-01-31' }));
  });

  it('the footer names the line and the field that is missing', async () => {
    renderModal([{ ...gabahFromStt(), rate: 0 }]);
    expect(await screen.findByText('Baris 1: isi harga per unit.')).toBeInTheDocument();
  });
});
