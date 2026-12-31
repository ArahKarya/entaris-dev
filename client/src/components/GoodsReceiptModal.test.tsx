import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('../lib/api', () => ({ default: { get, post } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
const caps = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({ cap: (name: string) => caps.has(name) }));

const company = vi.hoisted(() => ({ value: null as Record<string, unknown> | null }));
vi.mock('@/contexts/CompanySettingsContext', () => ({ useCompanySettings: () => company.value }));

import GoodsReceiptModal, { type GoodsReceiptSourcePO } from './GoodsReceiptModal';

const NEW_ITEM = { id: 'item-new', code: 'BRS-HJT IR', name: 'Beras IR ', unit: 'Kg', averageCost: '0.00' };
const OLD_ITEM = { id: 'item-old', code: 'BRS-HJT', name: 'Beras Hajat', unit: 'Kg', averageCost: '12508.21' };

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  caps.clear();
  company.value = null;
  get.mockReset();
  post.mockReset();
  post.mockResolvedValue({ data: {} });
  get.mockImplementation(async (url: string) => {
    if (url.startsWith('/inventory/items')) return { data: { data: [NEW_ITEM, OLD_ITEM] } };
    if (url.startsWith('/warehouses')) return { data: [{ id: 'wh-1', name: 'Gudang Utama', isActive: true }] };
    if (url.startsWith('/purchase-orders')) return { data: { data: [] } };
    if (url.startsWith('/parties')) return { data: { data: [{ id: 'sup-1', name: 'Supplier A', partyType: 'Supplier', isActive: true }], hasMore: false } };
    return { data: {} };
  });
});

const poFor = (
  item: typeof NEW_ITEM,
  estimatedRate: number,
  extra: { discount?: number; unit?: string; receiptQtyLimit?: number } = {},
): GoodsReceiptSourcePO => ({
  id: 'po-1',
  partyId: 'sup-1',
  warehouseId: 'wh-1',
  items: [{
    id: 'poi-1', inventoryItemId: item.id, itemName: item.name, unit: extra.unit ?? 'Kg', quantity: 1000, qtyReceived: 0, estimatedRate,
    discount: extra.discount ?? 0, receiptQtyLimit: extra.receiptQtyLimit,
  }],
});

function renderModal(po: GoodsReceiptSourcePO) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <GoodsReceiptModal onClose={vi.fn()} initialPurchaseOrder={po} />
    </QueryClientProvider>,
  );
}

const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Simpan STT' }));
const sentLine = () => post.mock.calls[0][1].items[0];

describe('GoodsReceiptModal — Harga perkiraan untuk item baru', () => {
  it('item baru: menampilkan Harga perkiraan, wajib diisi, dan mengirimnya sebagai lockedUnitCost', async () => {
    renderModal(poFor(NEW_ITEM, 0));
    const price = await screen.findByLabelText(/Harga perkiraan \/ satuan/);
    expect(screen.getByText(/Item baru \(belum pernah ada stok masuk\)\. Harga per Kg/)).toBeInTheDocument();

    submit();
    expect(await screen.findByText(/Isi Harga perkiraan untuk 'Beras IR '/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    fireEvent.change(price, { target: { value: '12000' } });
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(sentLine()).toMatchObject({ inventoryItemId: 'item-new', quantity: 1000, lockedUnitCost: 12000, purchaseOrderItemId: 'poi-1' });
  });

  it('STT dari PO: Harga perkiraan terisi dari harga PO setelah diskon', async () => {
    renderModal(poFor(NEW_ITEM, 12000, { discount: 5 }));
    const price = await screen.findByLabelText(/Harga perkiraan \/ satuan/);
    expect(price).toHaveValue('11.400');
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(sentLine().lockedUnitCost).toBe(0); // the server prices it from the PO
  });

  it('item lama (sudah punya harga rata-rata): kolom tidak muncul, server memakai averageCost', async () => {
    renderModal(poFor(OLD_ITEM, 0));
    await screen.findByText('BRS-HJT · Beras Hajat');
    expect(screen.queryByLabelText(/Harga perkiraan \/ satuan/)).not.toBeInTheDocument();
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(sentLine().lockedUnitCost).toBe(0);
  });
});

describe('GoodsReceiptModal — harga PO bersih untuk baris PO (E5-R8)', () => {
  it('item lama dari PO berdiskon: kolom Harga PO terisi 5.700 (opsional); server yang menghitung harganya', async () => {
    renderModal(poFor(OLD_ITEM, 6000, { discount: 5 }));
    const price = await screen.findByLabelText(/Harga PO \/ satuan \(setelah diskon\)/);
    expect(price).toHaveValue('5.700');
    expect(price).not.toBeRequired();
    expect(screen.getByText(/Harga PO per Kg setelah diskon, sebelum PPN/)).toBeInTheDocument();
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(sentLine()).toMatchObject({ inventoryItemId: 'item-old', lockedUnitCost: 0, purchaseOrderItemId: 'poi-1' });
  });

  it('PO dalam satuan lain: menyebut jalan keluarnya, tanpa tombol satuan stok', async () => {
    renderModal(poFor(OLD_ITEM, 6_000_000, { discount: 5, unit: 'Ton' }));
    expect(await screen.findByLabelText(/Harga PO \/ satuan/)).toHaveValue('5.700.000');
    const unit = screen.getByRole('textbox', { name: 'Satuan' });
    await waitFor(() => expect(unit).toHaveAccessibleDescription(/PO ini memakai Ton.*tutup PO ini/));
    expect(unit).toHaveValue('Ton');
    expect(screen.queryByRole('button', { name: 'Pakai Kg' })).not.toBeInTheDocument();
  });

  it('PO dalam satuan stok: tanpa penjelasan satuan', async () => {
    renderModal(poFor(OLD_ITEM, 6000));
    await screen.findByText('Sisa PO: 1000 Kg');
    expect(screen.queryByText(/PO ini memakai/)).not.toBeInTheDocument();
  });
});

describe('GoodsReceiptModal: VAT of the order that is not credited', () => {
  const NON_PKP = { taxStatus: 'NON_PKP', pkpSince: null, pkpUntil: null };
  const PKP = { taxStatus: 'PKP', pkpSince: '2020-01-01', pkpUntil: null };
  const orderWithVat = (vat: object): GoodsReceiptSourcePO => {
    const po = poFor(OLD_ITEM, 10_000);
    return { ...po, items: po.items.map((it) => ({ ...it, taxPct: '11', ...vat })) };
  };

  it.each([
    ['Non PKP', NON_PKP, { vatTreatment: 'NON_CREDITABLE' }, '11.100'],
    ['PKP, shared 60%', PKP, { vatTreatment: 'SHARED', vatSharePct: '60' }, '10.440'],
    ['PKP, creditable', PKP, { vatTreatment: 'CREDITABLE' }, '10.000'],
  ])('%s: shows the price the server will use and leaves it to the server', async (_name, settings, vat, shown) => {
    company.value = settings;
    renderModal(orderWithVat(vat));
    expect(await screen.findByLabelText(/Harga PO \/ satuan/)).toHaveValue(shown);
    expect(screen.getByText(shown === '10.000' ? /setelah diskon, sebelum PPN\. Harga sementara/ : /ditambah PPN yang tidak dikreditkan\. Harga sementara/)).toBeInTheDocument();
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(sentLine().lockedUnitCost).toBe(0);
  });

  it('sends a price the user typed', async () => {
    company.value = NON_PKP;
    renderModal(orderWithVat({ vatTreatment: 'NON_CREDITABLE' }));
    fireEvent.change(await screen.findByLabelText(/Harga PO \/ satuan/), { target: { value: '10500' } });
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(sentLine().lockedUnitCost).toBe(10_500);
  });
});

describe('GoodsReceiptModal — qty di atas sisa PO (E5-R9)', () => {
  const qtyInput = () => screen.getByRole('textbox', { name: 'Qty' });

  it('menampilkan sisa PO; qty di atas sisa memberi peringatan tanpa kolom alasan untuk staf', async () => {
    renderModal(poFor(OLD_ITEM, 6000));
    expect(await screen.findByText('Sisa PO: 1000 Kg')).toBeInTheDocument();
    expect(screen.queryByText('Qty melebihi sisa PO')).not.toBeInTheDocument();

    fireEvent.change(qtyInput(), { target: { value: '1200' } });
    expect(await screen.findByText('Melebihi sisa PO (1000 Kg)')).toBeInTheDocument();
    expect(screen.getByText(/STT di atas sisa PO \(termasuk toleransi\) akan ditolak\. Minta PO diubah dulu/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Alasan menerima melebihi PO')).not.toBeInTheDocument();
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ overReceiptReason: null });
    expect(sentLine()).toMatchObject({ quantity: 1200, purchaseOrderItemId: 'poi-1' });
  });

  it('pemegang approval.bypass: alasan minimal 10 karakter, lalu dikirim sebagai overReceiptReason', async () => {
    caps.add('approval.bypass');
    renderModal(poFor(OLD_ITEM, 6000));
    await screen.findByText('Sisa PO: 1000 Kg');
    fireEvent.change(qtyInput(), { target: { value: '1200' } });
    const reason = await screen.findByLabelText('Alasan menerima melebihi PO');

    fireEvent.change(reason, { target: { value: 'susut' } });
    submit();
    expect(await screen.findByText('Alasan menerima melebihi PO minimal 10 karakter.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    fireEvent.change(reason, { target: { value: '  Timbangan Supplier lebih berat  ' } });
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ overReceiptReason: 'Timbangan Supplier lebih berat' });
  });

  it('sisa PO memakai batas server (termasuk toleransi): 1.020 dari 1.000 + 2% tidak diberi peringatan', async () => {
    renderModal(poFor(OLD_ITEM, 6000, { receiptQtyLimit: 1020 }));
    expect(await screen.findByText('Sisa PO: 1020 Kg')).toBeInTheDocument();
    fireEvent.change(qtyInput(), { target: { value: '1020' } });
    expect(screen.queryByText('Qty melebihi sisa PO')).not.toBeInTheDocument();
    fireEvent.change(qtyInput(), { target: { value: '1021' } });
    expect(await screen.findByText('Melebihi sisa PO (1020 Kg)')).toBeInTheDocument();
  });

  it('baris dengan barang di luar PO: ditandai dan tidak dikirim (server menolak GR_PO_LINE_REQUIRED)', async () => {
    renderModal(poFor(NEW_ITEM, 5000));
    await screen.findByText('Sisa PO: 1000 Kg');
    fireEvent.click(screen.getByRole('button', { name: 'Tambah baris' }));
    fireEvent.click(screen.getAllByRole('combobox', { name: 'Item' })[1]);
    fireEvent.click(await screen.findByRole('option', { name: /Beras Hajat/ }));
    expect(await screen.findByText('Tidak ada di PO')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('combobox', { name: 'Gudang' })[1]);
    fireEvent.click(await screen.findByRole('option', { name: 'Gudang Utama' }));
    fireEvent.change(screen.getAllByRole('textbox', { name: 'Qty' })[1], { target: { value: '500' } });
    submit();
    expect(await screen.findByText(/Baris 'Beras Hajat' tidak ada di PO yang dipilih\./)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('qty dalam sisa PO: alasan tidak dikirim walau pernah diisi', async () => {
    caps.add('approval.bypass');
    renderModal(poFor(OLD_ITEM, 6000));
    await screen.findByText('Sisa PO: 1000 Kg');
    fireEvent.change(qtyInput(), { target: { value: '1200' } });
    fireEvent.change(await screen.findByLabelText('Alasan menerima melebihi PO'), { target: { value: 'Timbangan Supplier lebih berat' } });
    fireEvent.change(qtyInput(), { target: { value: '900' } });
    await waitFor(() => expect(screen.queryByText('Qty melebihi sisa PO')).not.toBeInTheDocument());
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ overReceiptReason: null });
  });
});

// Audit #3: a line without a warehouse, item or quantity was left out while the message said "saved".
describe('GoodsReceiptModal: incomplete lines', () => {
  const row = (n: number) => within(screen.getByRole('group', { name: new RegExp(`${n}$`) }));
  const addLine = () => fireEvent.click(screen.getByRole('button', { name: /Tambah Baris/i }));

  it('a started line stops the save, is marked, and is sent once complete; a blank one is skipped', async () => {
    renderModal(poFor(OLD_ITEM, 12_000));
    await screen.findByText('Supplier A');
    addLine();
    addLine();
    fireEvent.change(row(2).getByLabelText(/Qty/i), { target: { value: '400' } });
    submit();
    expect(await screen.findByText(/^Baris 2: isi Item\.$/)).toBeInTheDocument();
    expect(screen.queryByText(/^Baris 3/)).not.toBeInTheDocument();
    expect(row(2).getByLabelText('Item')).toHaveAttribute('aria-invalid', 'true');
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(row(2).getByRole('button', { name: /Hapus/ }));
    expect(screen.queryByText(/^Baris 2/)).not.toBeInTheDocument();
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].items).toHaveLength(1);
  });

  it('a line without a warehouse says so; a new line starts with the warehouse of the PO', async () => {
    renderModal({ ...poFor(OLD_ITEM, 12_000), warehouseId: null });
    await screen.findByText('Supplier A');
    submit();
    expect(await screen.findByText(/^Baris 1: isi Gudang\.$/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    cleanup();
    renderModal(poFor(OLD_ITEM, 12_000));
    await screen.findByText('Supplier A');
    addLine();
    expect(row(2).getByLabelText('Gudang')).toHaveTextContent('Gudang Utama');
  });
});

describe('GoodsReceiptModal: an inactive item (64)', () => {
  it('stays on the PO line that has it, and is not offered on a new line', async () => {
    const answer = get.getMockImplementation()!;
    get.mockImplementation(async (url: string) =>
      url.startsWith('/inventory/items') ? { data: { data: [NEW_ITEM, { ...OLD_ITEM, isActive: false }] } } : answer(url));
    renderModal(poFor(OLD_ITEM, 6000));
    const first = within(screen.getByRole('group', { name: 'Item diterima 1' })).getAllByRole('combobox')[0];
    await waitFor(() => expect(first).toHaveTextContent('BRS-HJT · Beras Hajat'));
    fireEvent.click(screen.getByRole('button', { name: /Tambah/ }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Item diterima 2' })).getAllByRole('combobox')[0]);
    expect(await screen.findByRole('option', { name: /Beras IR/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Beras Hajat/ })).not.toBeInTheDocument();
  });
});

describe('GoodsReceiptModal: STT Titipan (step 12, rule 21)', () => {
  it('asks the Customer instead of the Supplier, asks the server for own items only and sends the receipt for that Customer', async () => {
    get.mockImplementation(async (url: string, config?: { params?: { type?: string } }) => {
      if (url.startsWith('/inventory/items')) return { data: { data: [OLD_ITEM] } };
      if (url.startsWith('/warehouses')) return { data: [{ id: 'wh-1', name: 'Gudang Utama', isActive: true }] };
      if (url === '/parties') {
        const party = config?.params?.type === 'Customer' ? { id: 'cust-x', name: 'Customer X', partyType: 'Customer' } : { id: 'sup-1', name: 'Supplier A', partyType: 'Supplier' };
        return { data: { data: [party], total: 1 } };
      }
      return { data: { data: [] } };
    });
    renderModal(poFor(OLD_ITEM, 0));
    await screen.findByText('Supplier A');
    fireEvent.click(screen.getByRole('checkbox'));
    expect(await screen.findByText('Customer (pemilik barang)')).toBeInTheDocument();
    expect(screen.queryByText('Supplier A')).not.toBeInTheDocument();
    submit();
    expect(await screen.findByText('Pilih Customer pemilik barang titipan.')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Pilih Customer'));
    fireEvent.click(await screen.findByText('Customer X'));
    fireEvent.click(screen.getByText('BRS-HJT · Beras Hajat'));
    const list = await screen.findByRole('listbox');
    expect(list).not.toHaveTextContent('Titipan: Customer X');
    fireEvent.click(within(list).getByText('BRS-HJT · Beras Hajat'));
    submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ partyId: 'cust-x', isCustomerOwned: true, purchaseOrderId: null, items: [{ inventoryItemId: 'item-old', lockedUnitCost: 0 }] });
  });
});

describe('GoodsReceiptModal — barang titipan (screen check L9)', () => {
  it('says that a Customer\'s goods add no inventory value and no Hutang', async () => {
    renderModal(poFor(NEW_ITEM, 0));
    expect(await screen.findByText('Penerimaan barang dari Supplier: stok bertambah dan hutang dicatat.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Barang Titipan Customer/ }));
    expect(await screen.findByText(/Penerimaan barang titipan Customer untuk diolah/)).toBeInTheDocument();
    expect(screen.queryByText(/stok bertambah dan hutang dicatat/)).toBeNull();
    expect(screen.getByText(/Dicatat sebagai barang titipan atas nama Customer itu/)).toBeInTheDocument();
  });
});

