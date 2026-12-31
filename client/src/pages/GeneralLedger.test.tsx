/** The journal list: filter on control accounts, the reason in the row (and so in the print), and the Excel export (rule 40). */
import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, downloadExcel } = vi.hoisted(() => ({ get: vi.fn(), downloadExcel: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('@/lib/exportExcel', () => ({ downloadExcel }));

import { GeneralLedger } from './GeneralLedger';

const journal = {
  id: 'je-1', entryNumber: 'JV-1', date: '2027-05-03T03:00:00.000Z', status: 'Submitted', narration: 'Tagihan lama', items: [], user: { fullName: 'Ani' },
  controlReason: 'Tagihan 2026 baru datang', originFiscalYear: { id: 'y1', name: '2026' },
};

vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => {
  get.mockReset();
  get.mockImplementation(async (url: string) => ({ data: url === '/journals' ? { data: [journal], total: 1, page: 1, limit: 25 } : url === '/period-lock' ? { lockDate: null, logs: [] } : [] }));
});

it('filters, shows the reason and exports what is filtered', async () => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><GeneralLedger /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect((await screen.findAllByText('Alasan: Tagihan 2026 baru datang · Koreksi tahun 2026')).length).toBeGreaterThan(0);
  const filter = screen.getByRole('button', { name: 'Jurnal ke akun kontrol' });
  expect(filter).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(filter);
  await waitFor(() => expect(get).toHaveBeenCalledWith('/journals', expect.objectContaining({ params: expect.objectContaining({ controlOnly: 'true' }) })));
  fireEvent.click(screen.getByRole('button', { name: /Excel/ }));
  await waitFor(() => expect(downloadExcel).toHaveBeenCalledWith('/journals/export', expect.objectContaining({ controlOnly: 'true' }), expect.stringMatching(/^jurnal-umum-/)));
});
