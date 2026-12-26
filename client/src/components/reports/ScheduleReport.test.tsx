import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, downloadExcel } = vi.hoisted(() => ({ get: vi.fn(), downloadExcel: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('@/lib/exportExcel', () => ({ downloadExcel }));

import ReceivableSchedule from '@/pages/reports/ReceivableSchedule';

vi.setConfig({ testTimeout: 60_000 });

const invoice = (n: number) => ({
  id: `i${n}`, invoiceNumber: `SI-${n}`, customerName: `Customer ${n}`, date: '2026-01-01', dueDate: '2026-01-31', outstanding: 1000 * n, daysUntilDue: -3, status: 'overdue',
});

beforeEach(() => {
  get.mockReset();
  downloadExcel.mockReset();
  get.mockResolvedValue({ data: {
    invoices: Array.from({ length: 25 }, (_, i) => invoice(i + 1)), total: 1980,
    summary: { totalOutstanding: 9_000_000, overdueAmount: 4_000_000, dueSoonAmount: 0, totalInvoices: 1980 },
  } });
});

const open = async (search = '') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/reports/receivable-schedule${search}`]}><ReceivableSchedule /></MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText('SI-25');
};
const lastParams = () => get.mock.calls.at(-1)?.[1].params;

describe('due-date schedule (finding 74)', () => {
  it('loads one page and says how many invoices there are', async () => {
    await open();
    expect(lastParams()).toEqual({ page: 1, limit: 25, sort: 'dueDate' });
    expect(screen.getAllByText(/1\.980/).length).toBeGreaterThan(0);
  });

  it('searches on the server', async () => {
    await open();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'maju' } });
    await waitFor(() => expect(lastParams()).toMatchObject({ page: 1, search: 'maju' }));
  });

  it('exports every invoice the filters match, not the page', async () => {
    await open('?status=overdue&page=2');
    fireEvent.click(screen.getByRole('button', { name: /Ekspor Excel/ }));
    await waitFor(() => expect(downloadExcel).toHaveBeenCalledWith(
      '/reports/receivable-schedule/export', { status: 'overdue', sort: 'dueDate' }, expect.stringMatching(/^jadwal-piutang-\d{4}-\d\d-\d\d$/),
    ));
  });
});
