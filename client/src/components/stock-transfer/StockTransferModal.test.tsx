import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
import { StockTransferModal } from './StockTransferModal';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({ data: {} });
  get.mockImplementation(async (url: string) => {
    if (url.startsWith('/warehouses')) return { data: { data: [{ id: 'w1', code: 'GU', name: 'Utama' }, { id: 'w2', code: 'GC', name: 'Cabang' }] } };
    if (url === '/inventory/items') return { data: { data: [{ id: 'i1', code: 'BRS', name: 'Beras', unit: 'Kg' }, { id: 'i2', code: 'SKM', name: 'Sekam', unit: 'Kg' }] } };
    return { data: { data: [] } };
  });
});

async function pick(name: RegExp, option: string) {
  fireEvent.click(await screen.findByRole('combobox', { name }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}

// Audit #3: the goods of an incomplete line went on the truck but not on the delivery note.
it('stops on an item without a quantity and names it; a blank line is skipped', async () => {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><StockTransferModal isOpen onClose={vi.fn()} /></QueryClientProvider>);
  const lines = () => screen.getAllByRole('listitem').filter((li) => within(li).queryByLabelText(/Qty/));
  const save = () => fireEvent.submit(document.querySelector('form')!);
  await pick(/Dari|Asal/i, 'GU · Utama');
  await pick(/Ke |Tujuan/i, 'GC · Cabang');
  await pick(/1$/, 'BRS · Beras');
  fireEvent.change(within(lines()[0]).getByLabelText(/Qty/), { target: { value: '600' } });
  const add = screen.getByRole('button', { name: /Tambah/ });
  fireEvent.click(add);
  fireEvent.click(add);
  await pick(/2$/, 'SKM · Sekam');
  save();
  expect(await screen.findByText(/^Baris 2: isi Qty\.$/)).toBeInTheDocument();
  expect(within(lines()[1]).getByLabelText(/Qty/)).toHaveAttribute('aria-invalid', 'true');
  expect(post).not.toHaveBeenCalled();
  fireEvent.change(within(lines()[1]).getByLabelText(/Qty/), { target: { value: '400' } });
  save();
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post.mock.calls[0][1].items.map((i: { itemId: string; quantity: number }) => [i.itemId, i.quantity])).toEqual([['i1', 600], ['i2', 400]]);
});
