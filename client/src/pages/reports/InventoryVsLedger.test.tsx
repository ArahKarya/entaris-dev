import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import InventoryVsLedger from './InventoryVsLedger';

const account = (accountNumber: string, name: string, over: object = {}) => ({
  accountId: accountNumber, accountNumber, name, gl: 0, bookValue: 0, notJournaled: 0, leftOut: 0, other: 0, ...over,
});
const LEDGER = {
  asOf: '2405-12-31',
  accounts: [
    account('1.4.0', 'Persediaan', { gl: 114_777, bookValue: 100_000, notJournaled: 14_000, leftOut: 4000, other: 777 }),
    account('1.4.1', 'Persediaan Beras', { gl: 50_000, bookValue: 50_000 }),
  ],
  total: { ...account('TOTAL', 'Total', { gl: 164_777, bookValue: 150_000, notJournaled: 14_000, leftOut: 4000, other: 777 }), accountId: null },
};
const note = (id: string, over: object = {}) => ({
  id, doNumber: `SJ-${id}`, deliveryDay: '2405-12-01', customerName: 'Toko Maju', ageDays: 30, net: 15_000, cost: 10_000, problem: null, accrual: 'WAITING', accruedMonth: null,
  lines: [{ deliveryOrderItemId: `${id}-1`, itemName: 'Beras', unit: 'kg', open: 10, priceSource: 'SALES_ORDER' }], ...over,
});
const UNBILLED = {
  asOf: '2405-12-31',
  rows: [
    note('1', { accrual: 'ACCRUED', accruedMonth: '2405-12' }),
    note('2', { net: 0, cost: 4000, problem: 'DO_PRICE_MISSING', accrual: 'PROBLEM', lines: [{ deliveryOrderItemId: '2-1', itemName: 'Dedak', unit: 'kg', open: 4, priceSource: null }] }),
  ],
  totals: { count: 2, net: 15_000, cost: 14_000 },
};

beforeEach(() => {
  get.mockReset().mockImplementation(async (url: string) => ({ data: url === '/reports/inventory-vs-ledger' ? LEDGER : UNBILLED }));
});

const open = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={['/reports/inventory-vs-ledger?date=2405-12-31']}><InventoryVsLedger /></MemoryRouter>
  </QueryClientProvider>,
);

describe('Laporan Persediaan vs Buku Besar', () => {
  it('shows per account the cost without a journal apart from other differences, on the day asked', async () => {
    open();
    const table = within(await screen.findByRole('table', { name: 'Persediaan vs Buku Besar per akun' }));
    expect(get).toHaveBeenCalledWith('/reports/inventory-vs-ledger', { params: { asOf: '2405-12-31' } });
    expect(get).toHaveBeenCalledWith('/reports/unbilled-deliveries', { params: { asOf: '2405-12-31' } });
    const cells = within(table.getByRole('row', { name: /^1\.4\.0/ })).getAllByRole('cell').map((c) => c.textContent);
    expect(cells).toEqual(['114.777', '100.000', '14.000termasuk 4.000 sisa dari Invoice lama', '777']);
    expect(within(table.getByRole('row', { name: /^Total/ })).getAllByRole('cell').map((c) => c.textContent)).toEqual(['164.777', '150.000', '14.000', '777']);
  });

  it('lists the unbilled Surat Jalan with rest, price source, value, cost, age and accrual', async () => {
    open();
    const table = within(await screen.findByRole('table', { name: 'Surat Jalan Belum Ditagih' }));
    const cells = (name: RegExp) => within(table.getByRole('row', { name })).getAllByRole('cell').map((c) => c.textContent);
    expect(cells(/^SJ-1/).slice(1)).toEqual(['Toko Maju', '10 kg BerasHarga dari Sales Order', '15.000', '10.000', '30 hari', 'Sudah diakru, bulan 2405-12']);
    expect(cells(/^SJ-2/).slice(2)).toEqual(['4 kg DedakHarga belum ada', '0', '4.000', '30 hari', 'Belum bisa diakruHarga belum diisi']);
    expect(within(table.getByRole('row', { name: /^Total/ })).getByText('14.000')).toBeInTheDocument();
  });
});
