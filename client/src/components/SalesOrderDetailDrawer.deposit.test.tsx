/** Deposits a Sales Order got through a proforma (UI audit 54). */
import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), patch: vi.fn() } }));
import SalesOrderDetailDrawer from './SalesOrderDetailDrawer';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const payment = { id: 'p1', paymentNumber: 'PAY-7', date: '2026-04-02T00:00:00.000Z', amount: '500000', refundedAmount: '0', proformaInvoice: { id: 'pf', proformaNumber: 'PRO-3' } };
const so = {
  id: 's1', soNumber: 'SO-1', date: '2026-04-01T00:00:00.000Z', status: 'Submitted', customer: { id: 'c1', name: 'CV Maju' },
  subtotal: '1000000', potongan: '0', biayaLain: '0', taxPct: '0', grandTotal: '1000000', deliveryOrders: [], salesInvoices: [],
  items: [{ id: 'l1', itemName: 'Beras', quantity: '10', deliveredQty: '4', unit: 'Kg', rate: '100000', amount: '1000000' }],
};
const none = { pct: 0, received: 0, applied: 0, grandTotal: 1000000, remaining: 1000000 };
function open(over: object) {
  get.mockImplementation(async (url: string) => ({ data: url === '/sales-orders/s1' ? { ...so, ...over } : [] }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><SalesOrderDetailDrawer soId="s1" onClose={vi.fn()} onEdit={vi.fn()} /></MemoryRouter></QueryClientProvider>);
}
beforeEach(() => {
  get.mockReset();
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'u', role: 'Admin', isSuperAdmin: true }) : null), setItem: vi.fn(), removeItem: vi.fn() });
});

it('names the proforma a deposit was paid through', async () => {
  open({ depositPayments: [payment], depositSummary: { ...none, received: 500000 } });
  expect((await screen.findByText('PAY-7')).parentElement).toHaveTextContent('lewat PRO-3');
});

it('says when a proforma deposit is not counted because the quotation has more Sales Orders', async () => {
  open({ depositPayments: [], depositSummary: none, sharedProformaDeposits: { deposits: [payment], otherOrders: ['SO-2'] } });
  const note = await screen.findByText(/Uang muka PAY-7/);
  expect(note).toHaveTextContent('SO-2');
});
