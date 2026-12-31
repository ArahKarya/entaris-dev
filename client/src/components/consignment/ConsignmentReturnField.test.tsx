/** The sales Invoice names the return of consigned goods whose processing fee it bills (step 12, rule 21). */
import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import SalesInvoiceModal from '../SalesInvoiceModal';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;

const customer = { id: 'p-1', name: 'PT Contoh Demo', partyType: 'Customer', isWapu: false };
const row = (id: string, noteType: string, invoices: string[] = []) => ({
  id, doNumber: `DO-${id}`, date: '2026-12-02T00:00:00.000Z', noteType, consignmentFeeInvoices: invoices.map((invoiceNumber) => ({ invoiceNumber })),
});
const toBill = {
  id: 'a', doNumber: 'DO-a', date: '2026-01-02T00:00:00.000Z', salesOrder: null,
  items: [{ id: 'l-a', deliveryOrderId: 'a', inventoryItemId: 'inv', warehouseId: 'w', itemName: 'Beras', quantity: 1, unit: 'Kg', description: null, salesOrderItem: null, price: '1000' }],
};
const FIELD = /Jasa maklon untuk Surat Jalan titipan/;

function open(rows: object[]) {
  get.mockImplementation(async (url: string) => {
    if (url === '/parties') return { data: { data: [customer], total: 1 } };
    if (url.startsWith('/parties/')) return { data: customer };
    if (url.startsWith('/delivery-orders/pending')) return { data: [toBill] };
    if (url.startsWith('/delivery-orders?')) return { data: { data: rows, total: rows.length } };
    return { data: { data: [] } };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SalesInvoiceModal isOpen onClose={() => undefined} prefillFromDO={{ doId: 'a', partyId: 'p-1' }} />
    </QueryClientProvider>,
  );
}

beforeEach(() => { get.mockReset(); post.mockReset(); post.mockResolvedValue({ data: { id: 'si-1' } }); });

it('offers the returns of consigned goods, says which are billed, and sends the chosen one', async () => {
  open([row('r1', 'CONSIGNMENT_RETURN'), row('r2', 'CONSIGNMENT_RETURN', ['INV-7']), row('s1', 'SAMPLE')]);
  fireEvent.click(await screen.findByRole('combobox', { name: FIELD }));
  expect(await screen.findByRole('option', { name: /DO-r2 .*sudah di INV-7/ })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /DO-s1/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('option', { name: /DO-r1/ }));
  await screen.findByText('Beras');
  fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post.mock.calls[0]![1]).toMatchObject({ consignmentReturnId: 'r1' });
});

it('is not there for a Customer without such returns', async () => {
  open([row('s1', 'SAMPLE')]);
  await screen.findByText('Beras');
  expect(screen.queryByRole('combobox', { name: FIELD })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Simpan Invoice' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post.mock.calls[0]![1]).toMatchObject({ consignmentReturnId: null });
});
