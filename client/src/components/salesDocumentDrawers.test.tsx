/**
 * Quotation and proforma detail (UI audit): marking as sent says nothing is sent and offers the PDF (56),
 * the totals show PPN and PPh (57), stock goods get a way that works instead of a refused conversion
 * (78), and a line at Rp 0 is asked about before it is billed (59).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import '@/i18n';

const { get, post, patch } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, patch } }));

// The download buttons hand their document to this; the engine and the templates are not under test.
const { renderPdfBlob } = vi.hoisted(() => ({ renderPdfBlob: vi.fn() }));
vi.mock('@/lib/pdf/renderPdf', () => ({ renderPdfBlob, downloadBlob: vi.fn() }));
vi.mock('../lib/pdf/QuotationPDF', () => ({ default: () => null }));
vi.mock('../lib/pdf/ProformaInvoicePDF', () => ({ default: () => null }));

import QuotationDetailDrawer from './QuotationDetailDrawer';
import ProformaDetailDrawer from './ProformaDetailDrawer';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const line = (over = {}) => ({ id: 'l1', itemName: 'Beras curah', quantity: '10', unit: 'Kg', rate: '1350000', amount: '13500000', taxPct: '11', pphPct: '2', inventoryItemId: null, ...over });
const doc = {
  id: 'd1', date: '2026-04-01T00:00:00.000Z', validUntil: '2026-04-30T00:00:00.000Z', customer: { id: 'p1', name: 'PT A' },
  subtotal: '13500000', potongan: '0', biayaLain: '0', grandTotal: '14715000',
};

function open(kind: 'quotation' | 'proforma', over: object) {
  const data = { ...doc, quotationNumber: 'QO-1', proformaNumber: 'PRO-1', items: [line()], ...over };
  get.mockImplementation(async (url: string) => ({ data: /^\/(quotations|proforma-invoices)\/d1$/.test(url) ? data : { ...data, items: data.items } }));
  const Drawer = kind === 'quotation' ? <QuotationDetailDrawer quotationId="d1" onClose={vi.fn()} /> : <ProformaDetailDrawer proformaId="d1" onClose={vi.fn()} />;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{Drawer}</MemoryRouter>
    </QueryClientProvider>,
  );
}
const button = (name: string | RegExp) => screen.queryByRole('button', { name });

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'u', role: 'Admin', isSuperAdmin: true }) : null), setItem: vi.fn(), removeItem: vi.fn() });
  [get, post, patch, renderPdfBlob].forEach((m) => m.mockReset());
  patch.mockResolvedValue({ data: {} });
  post.mockResolvedValue({ data: { id: 'si-1', invoiceNumber: 'SI-1' } });
});

describe.each(['quotation', 'proforma'] as const)('%s detail', (kind) => {
  it('56: marks as sent, says the app sends nothing and offers the PDF', async () => {
    open(kind, { status: 'Draft' });
    fireEvent.click(await screen.findByRole('button', { name: 'Tandai terkirim' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Aplikasi tidak mengirim apa pun');
    expect(within(dialog).getByRole('button', { name: 'Unduh PDF untuk dikirim' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tandai terkirim' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  });

  it('56: the PDF for the Customer says Sent, the one of the draft still says Draft', async () => {
    open(kind, { status: 'Draft', displayStatus: 'Draft' });
    const statusOfPdf = async () => {
      const { props } = await renderPdfBlob.mock.calls.at(-1)![0]();
      return (props.quotation ?? props.proforma).status;
    };
    fireEvent.click(await screen.findByRole('button', { name: 'PDF' }));
    await waitFor(() => expect(renderPdfBlob).toHaveBeenCalledTimes(1));
    expect(await statusOfPdf()).toBe('Draft');

    fireEvent.click(screen.getByRole('button', { name: 'Tandai terkirim' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Unduh PDF untuk dikirim' }));
    await waitFor(() => expect(renderPdfBlob).toHaveBeenCalledTimes(2));
    expect(await statusOfPdf()).toBe('Sent');
  });

  it('57: shows PPN and PPh between the subtotal and the total', async () => {
    open(kind, { status: 'Draft' });
    expect((await screen.findByText('PPN')).parentElement).toHaveTextContent(/1\.485\.000/);
    expect(screen.getByText('PPh').parentElement).toHaveTextContent(/−.*270\.000/);
  });

  it('78: stock goods have no direct conversion, and the drawer says how to go on', async () => {
    open(kind, { status: kind === 'quotation' ? 'Accepted' : 'Sent', items: [line({ inventoryItemId: 'inv' })] });
    expect(await screen.findByText(/Barang stok ditagih dari Surat Jalan/)).toBeInTheDocument();
    expect(button(/^Konversi ke/)).not.toBeInTheDocument();
  });

  it('59: asks before a line at Rp 0 is billed', async () => {
    open(kind, { status: kind === 'quotation' ? 'Accepted' : 'Sent', items: [line({ rate: '0', amount: '0' })] });
    fireEvent.click(await screen.findByRole('button', { name: /^Konversi ke/ }));
    expect(await screen.findByText('Harga masih Rp 0. Simpan sebagai barang gratis?')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });
});

it('78: services still convert straight to an Invoice', async () => {
  open('quotation', { status: 'Accepted' });
  fireEvent.click(await screen.findByRole('button', { name: /^Konversi ke/ }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/sales/invoices', expect.anything(), expect.anything()));
});
