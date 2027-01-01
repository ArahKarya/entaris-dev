/** PPN on the sales forms (step 12, rule 1): filled from the item at a PKP company, no column at a Non PKP one. */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get, post, put, company } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), company: { value: null as Record<string, unknown> | null },
}));
vi.mock('@/lib/api', () => ({ default: { get, post, put } }));
vi.mock('../lib/api', () => ({ default: { get, post, put } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/CompanySettingsContext', () => ({ useCompanySettings: () => company.value }));

import ProformaModal from './ProformaModal';
import QuotationModal from './QuotationModal';
import SalesInvoiceModal from './SalesInvoiceModal';
import SalesOrderModal from './SalesOrderModal';

const PKP = { taxStatus: 'PKP', pkpSince: '2020-01-01', pkpUntil: null, defaultVatPct: '11' };
const NON_PKP = { taxStatus: 'NON_PKP', pkpSince: null, pkpUntil: null, defaultVatPct: null };
const stock = [
  { id: 'i-tax', code: 'TX', name: 'Pakan', unit: 'Kg', isActive: true, vatStatus: 'TAXABLE' },
  { id: 'i-ex', code: 'EX', name: 'Beras', unit: 'Kg', isActive: true, vatStatus: 'EXEMPT' },
  { id: 'i-no', code: 'NO', name: 'Sekam', unit: 'Kg', isActive: true, vatStatus: null },
];
let party = { id: 'p-1', name: 'CV Maju', partyType: 'Customer', isWapu: false };
let notes: unknown[] = [];
/** Goods a Customer consigned are refused on these documents, so the forms do not offer them. */
const ownItems = { params: expect.objectContaining({ ownerId: 'own' }) };

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  company.value = PKP;
  party = { ...party, isWapu: false };
  notes = [];
  for (const fn of [get, post, put]) fn.mockReset();
  post.mockResolvedValue({ data: { id: 'new' } });
  put.mockResolvedValue({ data: { id: 'old' } });
  get.mockImplementation(async (url: string) => {
    if (url === '/inventory/items') return { data: { data: stock } };
    if (url === '/parties') return { data: { data: [party], total: 1 } };
    if (url.startsWith('/parties/')) return { data: party };
    if (url.startsWith('/delivery-orders/pending')) return { data: notes };
    return { data: { data: [] } };
  });
});

const show = (form: React.ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{form}</QueryClientProvider>);
const lineOf = (id: string, taxPct: string | null) => ({ id: `l-${id}`, inventoryItemId: id, itemName: stock.find((i) => i.id === id)!.name, itemType: 'product', quantity: '1', unit: 'Kg', rate: '1000', discount: '0', taxPct, pphPct: '0' });
const pick = async (field: string, option: RegExp) => {
  fireEvent.click(screen.getByRole('combobox', { name: field }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
};

const forms = [
  ['Sales Order', (target: object | null) => <SalesOrderModal isOpen onClose={vi.fn()} editTarget={target} />, 'Item baris 1', 'PPN persen baris 1'],
  ['Penawaran', (target: object | null) => <QuotationModal isOpen onClose={vi.fn()} editTarget={target} />, /baris 1|item 1/i, /PPN/],
  ['Proforma', (target: object | null) => <ProformaModal isOpen onClose={vi.fn()} editTarget={target} />, /baris 1|item 1/i, /PPN/],
] as const;

describe.each(forms)('%s', (_name, form, itemField, vatField) => {
  const vat = () => screen.queryByRole('textbox', { name: vatField });
  const pickItem = async (option: RegExp) => {
    const field = screen.getAllByRole('combobox', { name: itemField }).find((el) => !/satuan/i.test(el.getAttribute('aria-label') ?? ''))!;
    fireEvent.click(field);
    fireEvent.click(await screen.findByRole('option', { name: option }));
  };

  it('fills the rate of the picked item, and marks what a PKP company should look at', async () => {
    show(form(null));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/inventory/items', ownItems));
    await pickItem(/Pakan/);
    expect(vat()).toHaveValue('11');
    fireEvent.change(vat()!, { target: { value: '0' } });
    expect(screen.getByText('Kena PPN, tarif 0%')).toBeInTheDocument();
    await pickItem(/Beras/);
    expect(vat()).toHaveValue('0');
    expect(screen.queryByText('Kena PPN, tarif 0%')).not.toBeInTheDocument();
    await pickItem(/Sekam/);
    expect(screen.getByText('Status PPN belum diisi')).toBeInTheDocument();
  });

  it('has no PPN at a Non PKP company, and leaves the rate alone without a status', async () => {
    company.value = NON_PKP;
    show(form(null));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/inventory/items', ownItems));
    await pickItem(/Pakan/);
    expect(vat()).toBeNull();
    expect(screen.queryByText(/PPN/)).not.toBeInTheDocument();
    cleanup();
    company.value = null;
    show(form(null));
    await pickItem(/Pakan/);
    expect(vat()).toHaveValue('');
  });

  it('charges a WAPU Customer nothing on a new document, and keeps the rates of a stored one', async () => {
    party = { ...party, isWapu: true };
    const target = { partyId: 'p-1', items: [lineOf('i-tax', '11')] };
    show(form({ ...target, sourceKey: 'x', inquiry: { id: 'q', number: 'INQ-1' } }));
    await waitFor(() => expect(vat()).toHaveValue(''));
    cleanup();
    show(form({ ...target, id: 'old' }));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/inventory/items', ownItems));
    expect(vat()).toHaveValue('11');
  });
});

describe('Sales Order', () => {
  it('sends the rate of every line and no rate of the order', async () => {
    show(<SalesOrderModal isOpen onClose={vi.fn()} editTarget={{ id: 'old', partyId: 'p-1', taxPct: '0', items: [lineOf('i-tax', '11'), lineOf('i-ex', '0')] }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Simpan Perubahan' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const body = put.mock.calls[0]![1];
    expect(body).toMatchObject({ items: [{ taxPct: 11 }, { taxPct: 0 }] });
    expect(body).not.toHaveProperty('taxPct');
  });

  it('shows the rate of an order from before PPN per line on each of its lines', async () => {
    company.value = null;
    show(<SalesOrderModal isOpen onClose={vi.fn()} editTarget={{ id: 'old', partyId: 'p-1', taxPct: '11', items: [lineOf('i-tax', null)] }} />);
    expect(await screen.findByRole('textbox', { name: 'PPN persen baris 1' })).toHaveValue('11');
    fireEvent.click(screen.getByRole('button', { name: /Tambah/ }));
    expect(screen.getByRole('textbox', { name: 'PPN persen baris 2' })).toHaveValue('11');
  });
});

describe('a document made from one of before the PKP start', () => {
  const old = { quotationId: 'q-1', partyId: 'p-1', sourceDate: '2019-12-31T00:00:00.000Z', source: { kind: 'quotation', number: 'QO-1', total: 1000 }, items: [{ ...lineOf('i-tax', '0'), vatStatus: 'TAXABLE' }, { ...lineOf('i-ex', '0'), vatStatus: 'EXEMPT' }] };
  it.each([
    ['Sales Order', (target: object) => <SalesOrderModal isOpen onClose={vi.fn()} editTarget={target} />],
    ['Proforma', (target: object) => <ProformaModal isOpen onClose={vi.fn()} editTarget={target} />],
  ])('%s charges the taxable line, and keeps a 0 agreed while PKP', async (_name, form) => {
    const rates = () => screen.getAllByRole('textbox', { name: /PPN/ }).map((el) => (el as HTMLInputElement).value || '0');
    show(form(old));
    await waitFor(() => expect(rates()).toEqual(['11', '0']));
    cleanup();
    show(form({ ...old, sourceDate: '2020-01-01' }));
    await waitFor(() => expect(rates()).toEqual(['0', '0']));
  });
});

describe('Invoice', () => {
  const noteOf = (id: string, date: string, lines: object[]) => ({ id, doNumber: `DO-${id}`, date, salesOrder: null, items: lines.map((l, i) => ({ id: `${id}-${i}`, deliveryOrderId: id, warehouseId: 'w', quantity: 1, unit: 'Kg', description: null, price: '1000', ...l })) });
  const invoice = () => show(<SalesInvoiceModal isOpen onClose={vi.fn()} prefillFromDO={{ doId: 'a', partyId: 'p-1' }} />);

  it('takes the rate of each order line, and of the item where the note has none', async () => {
    notes = [noteOf('a', '2026-01-02', [
      { inventoryItemId: 'i-tax', itemName: 'Pakan', salesOrderItem: { rate: '1000', discount: '0', taxPct: '5' } },
      { inventoryItemId: 'i-ex', itemName: 'Beras', salesOrderItem: { rate: '1000', discount: '0', taxPct: '0' } },
      { inventoryItemId: 'i-tax', itemName: 'Pakan', salesOrderItem: null },
    ])];
    invoice();
    await screen.findByText('Beras');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ items: [{ taxPct: 5 }, { taxPct: 0 }, { taxPct: 11 }] });
  });

  it('says that Surat Jalan of two months need two Faktur Pajak, only at a PKP company', async () => {
    notes = [noteOf('a', '2026-01-02', [{ inventoryItemId: 'i-tax', itemName: 'Pakan' }]), noteOf('b', '2026-02-02', [{ inventoryItemId: 'i-tax', itemName: 'Pakan' }])];
    invoice();
    await screen.findByText('Pakan');
    expect(screen.queryByText(/Faktur Pajak dibuat terpisah/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /DO-b/ }));
    expect(screen.getByText('Invoice ini memuat Surat Jalan dari Jan 2026, Feb 2026. Faktur Pajak dibuat terpisah per bulan.')).toBeInTheDocument();
    cleanup();
    company.value = NON_PKP;
    invoice();
    await screen.findByText('Pakan');
    fireEvent.click(screen.getByRole('checkbox', { name: /DO-b/ }));
    expect(screen.queryByText(/Faktur Pajak/)).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'PPN %' })).not.toBeInTheDocument();
  });

  it('names PPN per line in the reference hint only at a PKP company (screen check M1)', async () => {
    show(<SalesInvoiceModal isOpen onClose={vi.fn()} />);
    expect(await screen.findByText(/PPN & PPh diatur per baris item/)).toBeInTheDocument();
    cleanup();
    company.value = NON_PKP;
    show(<SalesInvoiceModal isOpen onClose={vi.fn()} />);
    expect(await screen.findByText('Akan dicetak di Invoice sebagai referensi pembeli. PPh diatur per baris item.')).toBeInTheDocument();
    expect(screen.queryByText(/PPN & PPh/)).not.toBeInTheDocument();
  });

  it('fills the rate of a picked product', async () => {
    show(<SalesInvoiceModal isOpen onClose={vi.fn()} />);
    await waitFor(() => expect(get).toHaveBeenCalledWith('/inventory/items', ownItems));
    await pick('Barang baris 1', /Pakan/);
    expect(screen.getByRole('textbox', { name: 'PPN persen baris 1' })).toHaveValue('11');
  });
});
