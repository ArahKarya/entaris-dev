// What a stock movement still needs is named on its own field, and only usable accounts are offered (77).
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));

import { StockMovementModal } from './StockMovementModal';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockImplementation(async (url: string) => ({ data: url.startsWith('/warehouses') ? { data: [{ id: 'w1', code: 'GD', name: 'Gudang', isDefault: false }] } : [] }));
});

describe('StockMovementModal', () => {
  it('marks a missing item and warehouse, and asks the server for the accounts a movement accepts', async () => {
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><StockMovementModal isOpen onClose={vi.fn()} /></QueryClientProvider>);
    expect(await screen.findByText('Pilih gudang')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Gerakan' }));
    expect(screen.getByText('Pilih item.')).toBeInTheDocument();
    expect(screen.getByText('Pilih gudang.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    await waitFor(() => expect(get).toHaveBeenCalledWith('/coa/flat', { params: { rule: 'stock_offset' } }));
  });
});
