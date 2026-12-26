/** Sales returns (UI audit 58): waiting requests are listed, a return has a detail view and a credit note. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn() } }));

import SalesReturnsPage from './SalesReturnsPage';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const waiting = {
  id: 'req-1', returnNumber: null, status: 'PendingApproval', requestStatus: 'Pending', requestedAt: '2026-04-03T03:00:00.000Z',
  requestedBy: 'Sari', viaAira: true, date: '2026-04-02', reason: 'Rusak', totalReturn: 250000, customer: { id: 'c1', name: 'CV Tunggu' },
  salesInvoice: { id: 'i1', invoiceNumber: 'INV-9' }, items: [{ itemName: 'Beras', quantity: 5, unit: 'Kg' }],
};
const posted = {
  id: 'r1', returnNumber: 'RN-1', date: '2026-04-01T00:00:00.000Z', status: 'Submitted', reason: 'Salah kirim', notes: null,
  subtotal: '900000', taxAmount: '99000', pphAmount: '0', totalReturn: '999000', arReducedAmount: '600000', creditCreatedAmount: '399000',
  customer: { id: 'c1', name: 'CV Maju' }, salesInvoice: { id: 'i2', invoiceNumber: 'INV-2', date: '2026-03-01T00:00:00.000Z' },
  items: [{ id: 'l1', itemName: 'Beras premium', quantity: '10', unit: 'Kg', rate: '100000', discount: '0', amount: '1000000', restock: true }],
  journal: { entryNumber: 'JV-RN-1', items: [{ id: 'j1', debit: '999000', credit: '0', account: { accountNumber: '4.2', name: 'Retur Penjualan' } }] },
};

function open(user: object) {
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify(user) : null), setItem: vi.fn(), removeItem: vi.fn() });
  get.mockImplementation(async (url: string, cfg?: { params?: { status?: string } }) => {
    if (url === '/sales-returns/r1') return { data: posted };
    if (url === '/sales-returns') {
      const rows = cfg?.params?.status === 'PendingApproval' ? [waiting] : [posted];
      return { data: { data: rows, total: rows.length, page: 1, limit: 20 } };
    }
    return { data: { data: [], total: 0 } };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><SalesReturnsPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}
const admin = { id: 'u', role: 'Admin', isSuperAdmin: true };

beforeEach(() => get.mockReset());

describe('SalesReturnsPage', () => {
  it('lists returns that wait for approval, with who asked and a way to the request', async () => {
    open(admin);
    const section = await screen.findByRole('region', { name: '1 retur menunggu persetujuan' });
    expect(section).toHaveTextContent('CV Tunggu');
    expect(section).toHaveTextContent('INV-9');
    expect(section).toHaveTextContent('Beras 5 Kg');
    expect(section).toHaveTextContent('Diajukan Sari lewat AIRA');
    expect(within(section).getByRole('link', { name: 'Buka pengajuan' })).toHaveAttribute('href', '/approvals?request=req-1');
  });

  it('shows no link to a user who may not open the approvals', async () => {
    open({ id: 'u', role: 'X', permissions: { sales_return: 'view' }, capabilities: [] });
    const section = await screen.findByRole('region', { name: '1 retur menunggu persetujuan' });
    expect(within(section).queryByRole('link')).not.toBeInTheDocument();
  });

  it('opens a detail with lines, settlement, journal and the credit note', async () => {
    open(admin);
    fireEvent.click(await screen.findByRole('button', { name: 'RN-1' }));
    const drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByText('Beras premium')).toBeInTheDocument();
    const row = (label: string) => within(drawer).getByText(label).parentElement;
    expect(row('Porsi potongan/biaya lain Invoice')).toHaveTextContent(/−.*100\.000/);
    expect(row('Mengurangi piutang Invoice')).toHaveTextContent(/600\.000/);
    expect(row('Menjadi kredit Customer')).toHaveTextContent(/399\.000/);
    expect(drawer).toHaveTextContent('JV-RN-1');
    expect(within(drawer).getByRole('button', { name: /Nota Kredit PDF/ })).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Batalkan retur' }));
    expect(await screen.findByRole('alertdialog', { name: 'Batalkan retur RN-1?' })).toBeInTheDocument();
  });
});
