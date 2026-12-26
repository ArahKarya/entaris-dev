/** Movement form (14.65, 14.110): shows the system stock, and stops a short stock or a transfer to the same place. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/i18n';

const m = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get: m.get, post: m.post } }));

import { GaMovementFormSheet } from './GaMovementFormSheet';

const LOCATIONS = [{ id: 'l1', code: 'A', name: 'Rak A' }, { id: 'l2', code: 'B', name: 'Rak B' }];

async function pick(field: RegExp, option: RegExp) {
  fireEvent.keyDown(await screen.findByRole('combobox', { name: field }), { key: 'Enter' });
  fireEvent.keyDown(await screen.findByRole('option', { name: option }), { key: 'Enter' });
}

// jsdom does not implement what the select and the menu use.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn(() => false);

describe('GaMovementFormSheet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.post.mockResolvedValue({ data: { id: 'mv' } });
    m.get.mockImplementation((url: string) => {
      if (url.endsWith('/locations')) return Promise.resolve({ data: LOCATIONS });
      if (url.endsWith('/i1')) return Promise.resolve({ data: { stocks: [{ quantity: 7, location: LOCATIONS[0] }] } });
      return Promise.resolve({ data: [{ id: 'i1', sku: 'OLI', name: 'Oli', uom: 'Liter' }] });
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <GaMovementFormSheet open itemId="i1" onClose={() => {}} />
      </QueryClientProvider>,
    );
  });

  it('shows the system stock and refuses more than it before sending', async () => {
    await pick(/Tipe/, /Keluar/);
    await pick(/Lokasi asal/, /Rak A/);
    expect(await screen.findByText('Stok sistem: 7 Liter')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: /Qty/ }), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Pergerakan' }));
    expect(await screen.findByText('Stok di lokasi ini hanya 7 Liter.')).toBeInTheDocument();
    expect(m.post).not.toHaveBeenCalled();
  });

  it('refuses a transfer to the same location, sends one to another', async () => {
    await pick(/Tipe/, /Transfer/);
    await pick(/Lokasi asal/, /Rak A/);
    await pick(/Lokasi tujuan/, /Rak A/);
    fireEvent.change(screen.getByRole('textbox', { name: /Qty/ }), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Pergerakan' }));
    expect(await screen.findByText('Pilih lokasi tujuan yang berbeda dari lokasi asal.')).toBeInTheDocument();
    expect(m.post).not.toHaveBeenCalled();
    await pick(/Lokasi tujuan/, /Rak B/);
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Pergerakan' }));
    await waitFor(() => expect(m.post).toHaveBeenCalledWith('/ga/inventory/movements', expect.objectContaining({ fromLocationId: 'l1', toLocationId: 'l2', quantity: 2 }), { idempotencyKey: expect.any(String) }));
  });
});
