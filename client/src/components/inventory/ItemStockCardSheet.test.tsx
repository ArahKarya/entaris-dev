import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../lib/api', () => ({ default: { get } }));

import { ItemStockCardSheet } from './ItemStockCardSheet';
import { defaultStockCardRange, type StockCardResponse } from './stock-card';

const item = { id: 'i1', code: 'GKP', name: 'Gabah Kering Panen', unit: 'kg' };

const card = (over: Partial<StockCardResponse> = {}): StockCardResponse => ({
  item, warehouseId: null, from: '2127-06-01', to: '2127-07-31', valueAvailableFrom: null,
  opening: { qty: 0, value: 0 },
  closing: { qty: 200_000, value: 2_400_000_000 },
  rows: [
    {
      id: 'm1', date: '2127-06-10T00:00:00.000Z', movementNumber: 'SM-1', movementType: 'In', warehouse: { id: 'A', code: 'A', name: 'Gudang A' },
      referenceType: 'GoodsReceipt', referenceId: 'g1', referenceNumber: 'STT-1', notes: null,
      qty: 100_000, valueDelta: 1_000_000_000, unitCost: 10_000, balanceQty: 100_000, balanceValue: 1_000_000_000,
    },
    {
      id: 'm2', date: '2127-07-01T00:00:00.000Z', movementNumber: 'SM-2', movementType: 'In', warehouse: { id: 'A', code: 'A', name: 'Gudang A' },
      referenceType: 'GoodsReceipt', referenceId: 'g2', referenceNumber: 'STT-2', notes: null,
      qty: 100_000, valueDelta: 1_400_000_000, unitCost: 14_000, balanceQty: 200_000, balanceValue: 2_400_000_000,
    },
  ],
  ...over,
});

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => get.mockReset());

function renderSheet() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ItemStockCardSheet item={item} onClose={vi.fn()} />
    </QueryClientProvider>,
  );
}

const cardCall = () => get.mock.calls.find(([url]) => String(url).includes('/stock-card'));

describe('ItemStockCardSheet', () => {
  it('asks the item card for the default range and shows each row with its balances', async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve({ data: String(url).includes('/stock-card') ? card() : { data: [] } }));
    renderSheet();
    await screen.findByText('SM-2');
    const [url, opts] = cardCall()!;
    expect(url).toBe('/inventory/items/i1/stock-card');
    expect(opts.params).toEqual(defaultStockCardRange());
    const row = screen.getByText('SM-2').closest('tr')!;
    expect(within(row).getAllByText(/2\.400\.000\.000|2,400,000,000/)).toBeTruthy();
    expect(within(row).getAllByText(/200\.000|200,000/)).toBeTruthy();
  });

  it('on a phone each movement still says how much, its value and the balances after it (37)', async () => {
    get.mockImplementation((url: string) => Promise.resolve({ data: String(url).includes('/stock-card') ? card() : { data: [] } }));
    renderSheet();
    const row = (await screen.findByText('SM-2')).closest('tr')!;
    const phone = within(row).getAllByRole('cell').filter((c) => !/(^| )hidden( |$)/.test(c.className));
    expect(phone).toHaveLength(2);
    expect(phone[1]).toHaveTextContent('+100.000 kg');
    expect(phone[1]).toHaveTextContent('1.400.000.000');
    expect(phone[1]).toHaveTextContent('Saldo 200.000 kg');
    expect(phone[1]).toHaveTextContent('2.400.000.000');
  });

  it('shows no value balance before the opening value and says from when values exist', async () => {
    get.mockImplementation((url: string) => Promise.resolve({
      data: String(url).includes('/stock-card')
        ? card({
          valueAvailableFrom: '2127-03-01',
          opening: { qty: 0, value: null },
          rows: [{ ...card().rows[0], balanceValue: null }],
        })
        : { data: [] },
    }));
    renderSheet();
    await screen.findByText('SM-1');
    const row = screen.getByText('SM-1').closest('tr')!;
    expect(within(row).getAllByText('—').length).toBeGreaterThan(0);
    expect(screen.getByText(/2127|Mar/, { selector: 'p' })).toBeTruthy();
  });

  it('shows the server refusal of a too long range', async () => {
    get.mockImplementation((url: string) => (String(url).includes('/stock-card')
      ? Promise.reject({ response: { status: 400, data: { error: 'Rentang kartu stok paling lama 366 hari.' } } })
      : Promise.resolve({ data: { data: [] } })));
    renderSheet();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('366'));
  });
});

describe('defaultStockCardRange', () => {
  it('runs from the 1st of the month to today', () => {
    expect(defaultStockCardRange(new Date(2127, 6, 9))).toEqual({ from: '2127-07-01', to: '2127-07-09' });
  });
});
