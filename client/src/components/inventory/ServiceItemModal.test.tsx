import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, patch } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, patch } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { ServiceItemModal } from './ServiceItemModal';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockResolvedValue({ data: [{ id: 'acc-42', accountNumber: '4.2', name: 'Pendapatan Jasa' }] });
  post.mockResolvedValue({ data: { id: 'svc-1' } });
});

function renderModal() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ServiceItemModal editService={null} onClose={vi.fn()} />
    </QueryClientProvider>,
  );
}

describe('ServiceItemModal — akun pendapatan layanan (E4-R11)', () => {
  it('menawarkan akun dari aturan sales_line server dan mengirim akun yang dipilih', async () => {
    renderModal();
    await waitFor(() => expect(get).toHaveBeenCalledWith('/coa/flat', { params: { rule: 'sales_line' } }));

    fireEvent.change(screen.getByPlaceholderText('JSG-001'), { target: { value: 'JSG-9' } });
    fireEvent.change(screen.getByPlaceholderText('Jasa Maklon Produksi'), { target: { value: 'Jasa giling' } });
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Status PPN' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Dibebaskan' }));
    fireEvent.click(screen.getByRole('combobox', { name: /Akun/ }));
    fireEvent.click(await screen.findByRole('option', { name: '4.2 · Pendapatan Jasa' }));
    fireEvent.click(screen.getByRole('button', { name: 'Tambah Layanan' }));

    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith('/service-items', expect.objectContaining({ code: 'JSG-9', accountId: 'acc-42', vatStatus: 'EXEMPT' }), { idempotencyKey: expect.any(String) });
  });
});
