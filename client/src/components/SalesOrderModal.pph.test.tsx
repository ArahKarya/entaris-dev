/** PPh per line on the Sales Order form: from a quotation, on an edit, and in what is saved. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import SalesOrderModal from './SalesOrderModal';
import { quotationToSalesOrderPrefill } from './sales/so-from-quotation';
import { SalesOrderLines, SalesOrderTotals } from './sales-a/SalesOrderLines';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const line = (itemName: string, rate: string, pphPct: string) => ({ id: itemName, inventoryItemId: null, itemName, quantity: '1', deliveredQty: '0', unit: 'Kg', rate, amount: rate, discount: '0', taxPct: '11', pphPct });
// 1.000.000 + 500.000, PPN 165.000, PPh 2% of 500.000
const items = [line('Beras', '1000000', '0'), line('Ongkos kirim', '500000', '2')];
const quotation = { id: 'q-1', quotationNumber: 'QO-1', partyId: 'p-1', status: 'Accepted', grandTotal: '1655000', items };

function open(editTarget: object) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SalesOrderModal isOpen onClose={() => undefined} editTarget={editTarget} />
    </QueryClientProvider>,
  );
}
const digits = (el: HTMLElement) => (el.textContent ?? '').replace(/\D/g, '');
const pphField = (row: number) => screen.getByRole('textbox', { name: `PPh persen baris ${row}` });

beforeEach(() => {
  get.mockReset(); post.mockReset(); put.mockReset();
  get.mockResolvedValue({ data: { data: [] } });
  post.mockResolvedValue({ data: { id: 'so-1' } });
  put.mockResolvedValue({ data: { id: 'so-1' } });
});

describe('SalesOrderModal PPh', () => {
  it('takes the PPh of the quotation, so the totals are equal, and saves it', async () => {
    open(quotationToSalesOrderPrefill(quotation));
    await waitFor(() => expect(pphField(2)).toHaveValue('2'));
    expect(digits(screen.getByText('PPh (per item)').parentElement!)).toBe('10000');
    expect(digits(screen.getByText('Grand Total').parentElement!)).toBe('1655000');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Simpan sebagai Draft' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ quotationId: 'q-1', items: [{ taxPct: 11, pphPct: 0 }, { taxPct: 11, pphPct: 2 }] });
  });

  it('keeps the PPh of an order being edited, and saves what is typed', async () => {
    open({ id: 'so-1', partyId: 'p-1', taxPct: '0', items });
    await waitFor(() => expect(pphField(2)).toHaveValue('2'));
    fireEvent.change(pphField(1), { target: { value: '1' } });
    expect(digits(screen.getByText('PPh (per item)').parentElement!)).toBe('20000');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Perubahan' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]![1]).toMatchObject({ items: [{ pphPct: 1 }, { pphPct: 2 }] });
  });
});

describe('PPh in the detail of a Sales Order', () => {
  const detail = (lines: typeof items, grandTotal: string) => {
    const so = { subtotal: '1500000', potongan: '0', biayaLain: '0', taxPct: '11', grandTotal, items: lines };
    render(<><SalesOrderLines so={so} /><SalesOrderTotals so={so} /></>);
  };

  it('names the rate of the line and the amount in the totals', () => {
    detail(items, '1655000');
    expect(screen.getByText('PPh 2%')).toBeInTheDocument();
    expect(digits(screen.getByText('PPh').parentElement!)).toBe('10000');
    expect(digits(screen.getByText('PPN 11%').parentElement!)).toBe('11165000');
  });

  it('shows nothing about PPh on an order without it', () => {
    detail([items[0]!], '1665000');
    expect(screen.queryByText(/PPh/)).not.toBeInTheDocument();
  });
});
