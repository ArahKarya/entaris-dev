import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, toast } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: () => true }));

import { RecurringTransactions } from './RecurringTransactions';

const template = (over: object) => ({
  id: 'tpl-1', name: 'Sewa gudang', templateType: 'journal', frequency: 'monthly', dayOfMonth: 31, isActive: true, overdueCount: 0, cancelledDueDays: [],
  nextRunDate: '2457-05-31T00:00:00.000Z', endDate: null, templateData: {}, createdBy: 'u-1', createdAt: '2457-01-01T00:00:00.000Z', updatedAt: '2457-01-01T00:00:00.000Z', ...over,
});

async function renderPage(over: object = {}) {
  get.mockResolvedValue({ data: { data: [template(over)] } });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><RecurringTransactions /></MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText('Sewa gudang');
}

async function chooseAction(name: string) {
  fireEvent.keyDown(screen.getByRole('button', { name: 'Aksi untuk Sewa gudang' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name }));
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('RecurringTransactions', () => {
  it('shows how many periods wait and when the template ends', async () => {
    await renderPage({ overdueCount: 4, endDate: '2457-12-31T00:00:00.000Z' });
    expect(screen.getByText('4 periode tertinggal')).toBeInTheDocument();
    expect(screen.getByText('s.d. 31 Des 2457')).toBeInTheDocument();
  });

  it('shows neither for a template that is up to date and has no end', async () => {
    await renderPage();
    expect(screen.queryByText(/tertinggal/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^s\.d\./)).not.toBeInTheDocument();
  });

  it('a template that is not due: the message and how to run it earlier, not an error', async () => {
    const error = 'Template belum jatuh tempo; jatuh tempo berikutnya 2457-05-31.';
    post.mockRejectedValue({ response: { data: { code: 'RECURRING_NOT_DUE', error } } });
    await renderPage();
    await chooseAction('Jalankan sekarang');
    fireEvent.click(await screen.findByRole('button', { name: 'Ya, jalankan' }));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(error, { description: expect.stringContaining('Jadwal Berikutnya') }));
    expect(toast.error).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Ya, jalankan' })).not.toBeInTheDocument());
  });

  it('opens the rerun dialog with the cancelled due days', async () => {
    await renderPage({ cancelledDueDays: ['2457-02-28'] });
    await chooseAction('Jalankan ulang jatuh tempo');
    expect(await screen.findByRole('button', { name: '28 Feb 2457' })).toBeInTheDocument();
  });
});
