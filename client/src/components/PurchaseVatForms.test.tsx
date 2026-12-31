/** "PPN masukan" in the purchase forms (step 12, rule 2): asked for only at a PKP company, never prefilled, sent per line. */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, put, company } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), company: { value: null as Record<string, unknown> | null },
}));
vi.mock('@/lib/api', () => ({ default: { get, post, put } }));
vi.mock('../lib/api', () => ({ default: { get, post, put } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/contexts/CompanySettingsContext', () => ({ useCompanySettings: () => company.value }));

import PurchaseInvoiceModal from './PurchaseInvoiceModal';
import PurchaseOrderModal, { type PurchaseOrderSource } from './PurchaseOrderModal';
import { InvoiceRevisePriceDialog } from './invoice-detail/InvoiceRevisePriceDialog';
import { InvoiceItemsSection } from './invoice-detail/InvoiceItemsSection';
import { InvoiceRevisionHistory } from './invoice-detail/InvoiceRevisionHistory';
import { InvoiceSummary } from './invoice-detail/InvoiceSummary';
import { useInvoiceRevise } from './invoice-detail/useInvoiceRevise';
import { defaultItem, type InvoiceItem } from './purchase/invoice-item';
import { todayLocal } from '@/lib/date';

const PKP = { taxStatus: 'PKP', pkpSince: '2026-01-01', pkpUntil: null, defaultVatPct: '11', sharedVatCreditPct: '60' };
const NON_PKP = { ...PKP, taxStatus: 'NON_PKP', pkpSince: null };
const MISSING = 'Baris 1: pilih PPN dikreditkan, tidak dikreditkan, atau dipakai bersama.';
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  company.value = PKP;
  for (const fn of [get, post, put]) fn.mockReset();
  put.mockResolvedValue({ data: {} });
  post.mockImplementation(async (url: string) => (url.endsWith('match-preview')
    ? { data: { status: 'ok', lines: [], summary: { qtyVariance: 0, priceVariance: 0 } } }
    : { data: { id: 'pi-1', poNumber: 'PO-1' } }));
  get.mockImplementation(async (url: string) => {
    if (url.startsWith('/inventory/items')) return { data: { data: [{ id: 'sekam', code: 'S', name: 'Sekam', unit: 'Kg', vatStatus: 'TAXABLE' }] } };
    if (url.startsWith('/parties')) return { data: { data: [{ id: 'sup-1', name: 'Supplier A', partyType: 'Supplier', isActive: true }], hasMore: false } };
    if (url.startsWith('/coa/flat')) return { data: [] };
    if (url.startsWith('/approvals/check')) return { data: { required: false } };
    return { data: { data: [] } };
  });
});

const choose = async (field: string, option: RegExp) => {
  fireEvent.keyDown(screen.getByRole('combobox', { name: field }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: option }));
};
const sekam = (over: Partial<InvoiceItem> = {}): InvoiceItem => ({
  ...defaultItem(), id: 'l1', itemName: 'Sekam', inventoryItemId: 'sekam', warehouseId: 'wh-1', goodsReceiptItemId: 'gri-1',
  timbanganDiterima: 1000, rate: 10_000, taxPct: 11, ...over,
});
const renderInvoice = (items: InvoiceItem[], props: { resubmitRequestId?: string; date?: string; biayaLain?: number } = {}) => {
  const { resubmitRequestId, ...prefill } = props;
  render(
    <QueryClientProvider client={client()}>
      <PurchaseInvoiceModal isOpen onClose={vi.fn()} prefill={{ partyId: 'sup-1', items, ...prefill }} resubmitRequestId={resubmitRequestId} />
    </QueryClientProvider>,
  );
};
const saveInvoice = () => screen.getByRole('button', { name: 'Simpan Invoice' });
const sentInvoice = () => post.mock.calls.find(([url]) => url === '/purchase/invoices')?.[1];

describe('PurchaseInvoiceModal', () => {
  it('asks for the treatment, shows where the VAT goes and sends the choice', async () => {
    renderInvoice([sekam()]);
    expect(await screen.findByText(MISSING)).toBeInTheDocument();
    expect(saveInvoice()).toBeDisabled();
    await choose('PPN masukan baris 1', /Dipakai bersama \(60%\)/);
    expect(screen.getByText('PPN dikreditkan (1.5.3)').nextSibling).toHaveTextContent(/660\.000/);
    expect(screen.getByText('PPN masuk harga barang').nextSibling).toHaveTextContent(/440\.000/);
    await waitFor(() => expect(saveInvoice()).toBeEnabled());
    fireEvent.click(saveInvoice());
    await waitFor(() => expect(sentInvoice()).toBeDefined());
    expect(sentInvoice().items[0]).toMatchObject({ taxPct: 11, vatTreatment: 'SHARED' });
  });

  it('does not ask on a line without VAT', async () => {
    renderInvoice([sekam({ taxPct: 0 })]);
    await waitFor(() => expect(saveInvoice()).toBeEnabled());
    expect(screen.queryByRole('combobox', { name: 'PPN masukan baris 1' })).toBeNull();
  });

  it('tells a Non PKP company that the VAT is part of the cost, and sends no treatment', async () => {
    company.value = NON_PKP;
    renderInvoice([sekam({ vatTreatment: 'CREDITABLE' })]);
    expect(screen.getByText('Perusahaan Non PKP: PPN masuk harga barang.')).toBeInTheDocument();
    await waitFor(() => expect(saveInvoice()).toBeEnabled());
    fireEvent.click(saveInvoice());
    await waitFor(() => expect(sentInvoice()).toBeDefined());
    expect(sentInvoice().items[0].vatTreatment).toBeNull();
  });

  it('looks as before while the VAT status is not set', async () => {
    company.value = { ...PKP, taxStatus: null };
    renderInvoice([sekam()]);
    await waitFor(() => expect(saveInvoice()).toBeEnabled());
    expect(screen.queryByText(/Non PKP/)).toBeNull();
    expect(screen.queryByText('PPN dikreditkan (1.5.3)')).toBeNull();
  });

  it('says that freight with VAT belongs on a line when other costs are filled in', () => {
    renderInvoice([sekam()], { biayaLain: 50_000 });
    expect(screen.getByText(/Biaya Lain tidak punya PPN/)).toBeInTheDocument();
  });

  it.each([['2025-12-20', false], ['2026-01-20', true]])('an STT of a PO of %s: the treatment of the PO is taken over = %s', async (poDate, taken) => {
    const answer = get.getMockImplementation()!;
    const poTerms = { poNumber: 'PO-1', poDate, unitPrice: 10_000, taxPct: 11, vatTreatment: 'NON_CREDITABLE', paymentTermDays: null };
    get.mockImplementation(async (url: string) => (url.startsWith('/goods-receipts/pending')
      ? { data: { data: [{ id: 'stt-1', sttNumber: 'STT-1', date: '2026-02-10', items: [{ id: 'gri-1', itemName: 'Sekam', inventoryItemId: 'sekam', warehouseId: 'wh-1', unit: 'Kg', quantity: 1000, poTerms }] }] } }
      : answer(url)));
    renderInvoice([]);
    fireEvent.click(screen.getByRole('checkbox', { name: /STT/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /STT-1/ }));
    await screen.findByRole('combobox', { name: 'PPN masukan baris 1' });
    expect(screen.queryAllByText(MISSING).length > 0).toBe(!taken);
    if (!taken) expect(saveInvoice()).toBeDisabled();
  });

  it('asks again on an Invoice made anew from one of a Non PKP day', async () => {
    renderInvoice([sekam({ vatTreatment: 'NON_CREDITABLE' })], { date: '2025-12-20' });
    expect(screen.getByText('Perusahaan Non PKP: PPN masuk harga barang.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Tanggal Invoice/i), { target: { value: '20/01/2026' } });
    expect(await screen.findByText(MISSING)).toBeInTheDocument();
  });

  it('fills the missing choice of a queued request and sends it again', async () => {
    renderInvoice([sekam({ vatTreatment: null })], { resubmitRequestId: 'req-1' });
    await choose('PPN masukan baris 1', /^Dikreditkan$/);
    await waitFor(() => expect(saveInvoice()).toBeEnabled());
    fireEvent.click(saveInvoice());
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0]![0]).toBe('/approvals/requests/req-1/resubmit');
    expect(put.mock.calls[0]![1].payload.items[0].vatTreatment).toBe('CREDITABLE');
  });
});

describe('PurchaseOrderModal', () => {
  const source = {
    id: 'po-1', poNumber: 'PO-1', status: 'Draft', date: todayLocal(), partyId: null, expectedDeliveryDate: null, notes: null, terms: null,
    items: [{ inventoryItemId: 'sekam', itemName: 'Sekam', quantity: 1000, unit: 'Kg', estimatedRate: 10_000, taxPct: 11, description: null }],
  } as unknown as PurchaseOrderSource;
  const renderOrder = (from = source) => render(
    <QueryClientProvider client={client()}><PurchaseOrderModal onClose={vi.fn()} mode="duplicate" source={from} /></QueryClientProvider>,
  );

  it('saves a draft without the choice but asks for it before ordering', async () => {
    renderOrder();
    fireEvent.click(screen.getByRole('button', { name: /Pesan|Ajukan/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(MISSING);
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Simpan Draf/ }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toMatchObject({ saveAs: 'draft', items: [{ taxPct: 11, vatTreatment: null }] });
  });

  it('a copy of a PO from a Non PKP day asks again, a copy of a PKP day keeps the choice', async () => {
    const withLine = (date: string) => ({ ...source, date, items: [{ ...source.items[0]!, vatTreatment: 'NON_CREDITABLE' }] }) as PurchaseOrderSource;
    renderOrder(withLine('2025-12-20'));
    fireEvent.click(screen.getByRole('button', { name: /Pesan|Ajukan/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(MISSING);
    cleanup();
    renderOrder(withLine('2026-01-20'));
    fireEvent.click(screen.getByRole('button', { name: /Pesan|Ajukan/ }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toMatchObject({ items: [{ vatTreatment: 'NON_CREDITABLE' }] });
  });

  it('sends the chosen treatment', async () => {
    renderOrder();
    await choose('PPN masukan baris 1', /^Dikreditkan$/);
    expect(screen.getByText('PPN dikreditkan (1.5.3)').nextSibling).toHaveTextContent(/1\.100\.000/);
    fireEvent.click(screen.getByRole('button', { name: /Pesan|Ajukan/ }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toMatchObject({ saveAs: 'submit', items: [{ vatTreatment: 'CREDITABLE' }] });
  });
});

describe('the posted documents', () => {
  const items = [{ id: 'l1', itemName: 'Sekam', quantity: 1000, unit: 'Kg', rate: 10_000, taxPct: 11, amount: 11_100_000, vatTreatment: 'SHARED', vatSharePct: '60', vatAmount: '1100000', vatCredited: '660000' }];

  it('show the treatment with its stored share and the split', () => {
    const none = { count: 0, total: 0, byAccount: [] } as never;
    render(<>
      <InvoiceItemsSection invoice={{}} items={items} isSales={false} hasPerItemPph={false} />
      <InvoiceSummary invoice={{ items }} totalQtyLabel="" subtotal={10_000_000} taxAmount={1_100_000} hasPerItemTax taxPct={0} pphAmount={0} potongan={0}
        biayaLain={0} grandTotal={11_100_000} deductions={none} netAfterDeductions={0} />
    </>);
    expect(screen.getByText(/Dipakai bersama \(60%\)/)).toBeInTheDocument();
    expect(screen.getByText('PPN dikreditkan (1.5.3)').nextSibling).toHaveTextContent(/660\.000/);
    expect(screen.getByText('PPN masuk harga barang').nextSibling).toHaveTextContent(/440\.000/);
  });

  it('name the change of PPN Masukan in the revision history', () => {
    render(<InvoiceRevisionHistory revisions={[{
      id: 'r1', seq: 1, reason: 'Faktur pajak menyusul', totalDelta: '0', vatCreditedDelta: '1100000', status: 'Active', isLegacy: false, createdAt: '2026-03-12T00:00:00.000Z',
    }]} />);
    expect(screen.getByText(/PPN Masukan \+.*1\.100\.000/)).toBeInTheDocument();
  });
});

describe('InvoiceRevisePriceDialog', () => {
  const line = { id: 'l1', itemName: 'Sekam', quantity: 1000, unit: 'Kg', rate: 10_000, discount: 0, taxPct: 11, pphPct: 0, potonganItem: 0 };
  const posted = { ...line, vatTreatment: 'NON_CREDITABLE' as const, vatSharePct: null, vatAmount: '1100000', vatCredited: '0' };
  function Harness({ items }: { items: (typeof posted | (typeof line & { vatAmount: null }))[] }) {
    const revise = useInvoiceRevise('pi1', items);
    return (
      <>
        <button type="button" onClick={revise.openRevise}>open</button>
        <InvoiceRevisePriceDialog invoice={{ invoiceNumber: 'PI-1' }} items={items} state={revise} />
      </>
    );
  }
  const open = (items: Parameters<typeof Harness>[0]['items'], date = '2026-03-10T00:00:00.000Z') => {
    const qc = client();
    qc.setQueryData(['purchase-invoice-detail', 'pi1'], { date });
    render(<QueryClientProvider client={qc}><Harness items={items} /></QueryClientProvider>);
    fireEvent.click(screen.getByText('open'));
  };

  it('previews a change of the treatment alone, with the change of PPN Masukan', async () => {
    const terms = { rate: '10000', discount: '0', taxPct: '11', pphPct: '0', potonganItem: '0', amount: '11100000' };
    post.mockResolvedValue({ data: {
      seq: 1, entryNumber: 'JV-PI-1-REV-1', totalDelta: '0', toInputVat: '1100000', toStock: '-1100000', toVariance: '0', toLineAccounts: '0',
      grandTotal: '11100000', outstanding: '11100000', lines: [{ itemId: 'l1', itemName: 'Sekam', old: terms, new: terms, delta: '-1100000' }],
    } });
    open([posted]);
    await choose('PPN masukan baris Sekam', /^Dikreditkan$/);
    expect((await screen.findByText('Ke PPN Masukan (1.5.3)')).nextSibling).toHaveTextContent(/\+.*1\.100\.000/);
    expect(post).toHaveBeenCalledWith('/purchase/invoices/pi1/revise-price/preview', { lines: [{ itemId: 'l1', newRate: 10_000, vatTreatment: 'CREDITABLE' }] });
  });

  it('offers no treatment on a line whose VAT is in the cost from before', () => {
    open([{ ...line, vatAmount: null }]);
    expect(screen.queryByRole('combobox', { name: 'PPN masukan baris Sekam' })).toBeNull();
    expect(screen.getByText(/tidak bisa dikreditkan lewat revisi/)).toBeInTheDocument();
  });

  it('offers no treatment on an Invoice dated before the company was PKP', () => {
    open([posted], '2025-12-31T00:00:00.000Z');
    expect(screen.queryByRole('combobox', { name: 'PPN masukan baris Sekam' })).toBeNull();
  });
});
