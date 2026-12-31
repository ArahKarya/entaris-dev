import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { get, put, post: vi.fn() } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { InventoryItemModal } from './InventoryItemModal';

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  get.mockResolvedValue({ data: [] });
  put.mockReset().mockResolvedValue({ data: {} });
});

describe('InventoryItemModal: VAT status', () => {
  it('shows the stored status and saves another one', async () => {
    const item = { id: 'i1', code: 'GKP', name: 'Gabah', unit: 'Kg', currentStock: '0', minimumStock: '0', vatStatus: 'EXEMPT' };
    render(<QueryClientProvider client={new QueryClient()}><InventoryItemModal isOpen onClose={vi.fn()} editItem={item} /></QueryClientProvider>);
    const field = await screen.findByRole('combobox', { name: 'Status PPN' });
    expect(field).toHaveTextContent('Dibebaskan');
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    expect(await screen.findByRole('option', { name: 'Belum diisi' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('option', { name: 'Kena PPN' }));
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Item' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/inventory/items/i1', expect.objectContaining({ vatStatus: 'TAXABLE' })));
  });
});
