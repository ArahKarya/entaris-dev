/** Type of a new Surat Jalan (step 12): sent with the note, and what a note that is not billed cannot do. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get, post, success } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({ cap: () => true, can: () => true }));
vi.mock('sonner', () => ({ toast: { success, error: vi.fn(), info: vi.fn() } }));

import DeliveryOrderModal from './DeliveryOrderModal';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;
Element.prototype.hasPointerCapture ??= () => false;

const typeField = () => screen.findByRole('combobox', { name: 'Jenis Surat Jalan' });
async function choose(type: string) {
  fireEvent.keyDown(await typeField(), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: type }));
}
function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><DeliveryOrderModal onClose={() => undefined} /></QueryClientProvider>);
}

beforeEach(() => {
  for (const f of [get, post, success]) f.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === '/parties') return { data: { data: [{ id: 'p-1', name: 'PT Contoh Demo', partyType: 'Customer' }], total: 1 } };
    if (url.startsWith('/parties/')) return { data: { id: 'p-1', name: 'PT Contoh Demo', partyType: 'Customer' } };
    if (url === '/inventory/items') return { data: { data: [{ id: 'inv-1', code: 'BRS', name: 'Beras Uji', unit: 'Kg', isActive: true, currentStock: 30 }] } };
    if (url.startsWith('/warehouses')) return { data: { data: [{ id: 'w-1', name: 'Gudang 1' }] } };
    return { data: [] };
  });
});

describe('DeliveryOrderModal type', () => {
  it('starts as a sale; a sample has no Sales Order and says that it is not billed', async () => {
    open();
    expect(await typeField()).toHaveTextContent('Penjualan');
    expect(screen.getByRole('combobox', { name: 'Tarik dari Sales Order' })).toBeInTheDocument();
    await choose('Sampel');
    expect(await typeField()).toHaveTextContent('Sampel');
    expect(screen.queryByRole('combobox', { name: 'Tarik dari Sales Order' })).toBeNull();
    expect(screen.getByText(/Biayanya masuk akun sampel/)).toBeInTheDocument();
  });

  it('sends the type, and names the reason when the note waits for approval', async () => {
    post.mockResolvedValue({ data: { pendingApproval: true } });
    open();
    await choose('Sumbangan');
    fireEvent.click(await screen.findByRole('combobox', { name: 'Customer' }));
    fireEvent.click(await screen.findByRole('option', { name: /PT Contoh Demo/ }));
    fireEvent.change(screen.getByPlaceholderText('Atau ketik nama barang manual...'), { target: { value: 'Karung' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Surat Jalan' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![0]).toBe('/delivery-orders');
    expect(post.mock.calls[0]![1]).toMatchObject({ noteType: 'DONATION', partyId: 'p-1' });
    await waitFor(() => expect(success).toHaveBeenCalledWith(expect.stringContaining('barangnya tidak ditagih')));
  });

  it('"Pindah gudang" opens the stock transfer', async () => {
    open();
    await choose('Pindah gudang');
    expect(await screen.findByRole('dialog', { name: /Transfer Stok/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Simpan Surat Jalan' })).toBeNull();
  });
});
