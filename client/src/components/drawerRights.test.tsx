/** UI/UX 31: a detail panel offers only what the user's rights allow; the server refuses the rest anyway. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('@react-pdf/renderer', async (original) => ({ ...(await original<object>()), PDFDownloadLink: () => null }));

import DeliveryOrderDetailDrawer from './DeliveryOrderDetailDrawer';
import InquiryDetailDrawer from './InquiryDetailDrawer';
import InvoiceDetailDrawer from './InvoiceDetailDrawer';
import QuotationDetailDrawer from './QuotationDetailDrawer';
import SalesOrderDetailDrawer from './SalesOrderDetailDrawer';
import { stubRadixDom } from './fixed-assets/testing';
import { signInAs } from '@/test/asUser';

const party = { id: 'p-1', name: 'Toko Uji', address: null, phone: null };
const line = { id: 'l-1', itemId: 'i-1', itemName: 'Beras', item: { id: 'i-1', name: 'Beras', code: 'BRS', unit: 'Kg' }, quantity: '1', qty: '1', unit: 'Kg', rate: '1000', amount: '1000' };
const base = { id: 'd-1', date: '2626-03-01T00:00:00.000Z', createdAt: '2626-03-01T00:00:00.000Z', partyId: 'p-1', party, customer: party, items: [line], grandTotal: '1000', totalAmount: '1000', notes: null };
const invoice = {
  ...base, status: 'Submitted', invoiceNumber: 'INV-1', dueDate: '2626-04-01T00:00:00.000Z', outstanding: '1000', paymentAllocations: [], allocations: [],
};

/** Every `GET` answers the document, its lists are empty, and the party holds a deposit of 500. */
function open(ui: ReactElement, doc: object) {
  get.mockImplementation(async (url: string) => {
    if (/attachments|warehouses|coa/.test(url)) return { data: [] };
    if (/deposit/.test(url)) return { data: { data: [], balance: 500, total: 0, deposits: [] } };
    if (/settings/.test(url)) return { data: null };
    return { data: doc };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}
const names = () => screen.queryAllByRole('button').map((b) => b.textContent?.trim()).filter(Boolean);

const VIEW = ['quotation', 'sales_order', 'sales_invoice', 'purchase_invoice', 'delivery_order', 'crm', 'vendor_deposit'];
const noop = () => {};

vi.setConfig({ testTimeout: 60_000 });
beforeAll(stubRadixDom);
afterEach(() => { vi.unstubAllGlobals(); });

const cases: { name: string; ui: ReactElement; doc: object; module: string; caps?: string[]; actions: RegExp[] }[] = [
  { name: 'quotation, draft', ui: <QuotationDetailDrawer quotationId="d-1" onClose={noop} onEdit={noop} />, doc: { ...base, quotationNumber: 'QO-1', status: 'Draft', validUntil: base.date }, module: 'quotation', actions: [/^Ubah/, /^Tandai terkirim/, /^Hapus/] },
  { name: 'quotation, sent', ui: <QuotationDetailDrawer quotationId="d-1" onClose={noop} onEdit={noop} />, doc: { ...base, quotationNumber: 'QO-1', status: 'Sent', validUntil: base.date }, module: 'quotation', caps: ['doc.cancel'], actions: [/^Tolak|^Ditolak/, /^Setuju|^Diterima|^Terima/, /^Batalkan/] },
  { name: 'inquiry', ui: <InquiryDetailDrawer inquiryId="d-1" onClose={noop} onEdit={noop} />, doc: { ...base, inquiryNumber: 'INQ-1', status: 'Baru', contactName: 'Uji', items: [] }, module: 'quotation', actions: [/^Ubah/, /^Hapus/, /^Diproses/, /^Tutup/, /^Tandai Hilang/, /^Buat Penawaran/] },
  { name: 'sales order', ui: <SalesOrderDetailDrawer soId="d-1" onClose={noop} onEdit={noop} />, doc: { ...base, soNumber: 'SO-1', status: 'Draft', deliveryOrders: [], depositPayments: [] }, module: 'sales_order', actions: [/^Ubah/, /^Konfirmasi/, /^Batalkan/] },
  { name: 'sales invoice', ui: <InvoiceDetailDrawer type="sales" invoiceId="d-1" onClose={noop} />, doc: invoice, module: 'sales_invoice', caps: ['doc.cancel'], actions: [/^Ubah/, /^Batalkan/] },
];

describe('detail panels (31)', () => {
  it.each(cases)('$name: no action for a viewer, all for an editor', async ({ ui, doc, module, caps, actions }) => {
    signInAs({ view: VIEW, caps });
    open(ui, doc);
    await screen.findAllByText(/QO-1|INQ-1|SO-1|INV-1/);
    for (const action of actions) expect(names().filter((n) => action.test(n!) && !/^Tutup$/.test(n!)), String(action)).toEqual([]);
    expect(screen.queryByText(/Tambah File/)).toBeNull();
    expect(document.querySelector('input[type=file]')).toBeNull();
    cleanup();

    signInAs({ view: VIEW, edit: [module], caps });
    open(ui, doc);
    await screen.findAllByText(/QO-1|INQ-1|SO-1|INV-1/);
    for (const action of actions) expect(names().some((n) => action.test(n!)), String(action)).toBe(true);
  });

  it('the deposit button needs the edit right on deposits, not on invoices', async () => {
    signInAs({ view: VIEW, edit: ['purchase_invoice'] });
    open(<InvoiceDetailDrawer type="purchase" invoiceId="d-1" onClose={noop} />, invoice);
    await screen.findAllByText('INV-1');
    expect(names().some((n) => /^Ubah/.test(n!))).toBe(true);
    expect(names().some((n) => /Uang Muka/.test(n!))).toBe(false);
    cleanup();
    signInAs({ view: VIEW, edit: ['vendor_deposit'] });
    open(<InvoiceDetailDrawer type="purchase" invoiceId="d-1" onClose={noop} />, invoice);
    await screen.findAllByText('INV-1');
    expect(names().some((n) => /Uang Muka/.test(n!))).toBe(true);
  });

  it('a sales invoice without a delivery order offers one only to who may make it', async () => {
    const goods = { ...invoice, items: [{ ...line, inventoryItemId: 'i-1' }] };
    signInAs({ view: VIEW, edit: ['sales_invoice'] });
    open(<InvoiceDetailDrawer type="sales" invoiceId="d-1" onClose={noop} />, goods);
    expect(await screen.findByText('Invoice ini belum punya Surat Jalan.')).toBeInTheDocument();
    expect(names()).not.toContain('Buat Surat Jalan');
    cleanup();
    signInAs({ view: VIEW, edit: ['delivery_order'] });
    open(<InvoiceDetailDrawer type="sales" invoiceId="d-1" onClose={noop} />, goods);
    expect(await screen.findByRole('button', { name: 'Buat Surat Jalan' })).toBeInTheDocument();
  });

  it('a delivery order links to its invoice only for who may open invoices (32), and offers the upload box to editors', async () => {
    const doc = { ...base, doNumber: 'SJ-1', status: 'Submitted', invoice: { id: 's-1', invoiceNumber: 'INV-9' }, salesInvoice: { id: 's-1', invoiceNumber: 'INV-9' }, invoices: [{ id: 's-1', invoiceNumber: 'INV-9' }] };
    signInAs({ edit: ['delivery_order'] });
    open(<DeliveryOrderDetailDrawer doId="d-1" onClose={noop} />, doc);
    await screen.findAllByText(/SJ-1/);
    expect(names().some((n) => /Lihat Invoice|Buat Invoice/i.test(n!))).toBe(false);
    expect(document.querySelector('input[type=file]')).not.toBeNull();
    cleanup();
    signInAs({ view: ['delivery_order', 'sales_invoice'] });
    open(<DeliveryOrderDetailDrawer doId="d-1" onClose={noop} />, doc);
    await screen.findAllByText(/SJ-1/);
    expect(names().some((n) => /Lihat Invoice/i.test(n!))).toBe(true);
    expect(document.querySelector('input[type=file]')).toBeNull();
  });
});
