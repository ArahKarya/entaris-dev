import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { PaymentRequests } from './PaymentRequests';

const badges = { approvals: 1, payable: 2, advances: 0 };
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/meta')) return { data: { isFinance: true, canViewAll: true, badges, overdueDays: 14, me: { id: 'u1' } } };
    if (url.endsWith('/eam/summary')) return { data: { pendingCount: 0 } };
    if (url.endsWith('/advances/summary')) return { data: { count: 0, amount: 0, overdueCount: 0, overdueAmount: 0, overdueDays: 14, byEmployee: [] } };
    if (url.endsWith('/summary')) return { data: { byStatus: { SUBMITTED: { count: 1, amount: 5 } }, badges } };
    if (url.endsWith('payment-request-types')) return { data: [] };
    return { data: { data: [], total: 0 } };
  });
});

describe('PaymentRequests cards (82)', { timeout: 30_000 }, () => {
  it.each([
    ['approvals', 'Perlu Persetujuan', ['Dalam Persetujuan', 'Pertanggungjawaban Menunggu']],
    ['payable', 'Siap Dibayar', ['Siap Dibayar']],
    ['mine', 'Pengajuan Saya', ['Dalam Persetujuan', 'Siap Dibayar', 'Sudah Dibayar', 'Draft & Perlu Revisi']],
  ])('on tab %s shows what can occur there and says what it counts', async (tab, name, cards) => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[`/payment-requests?tab=${tab}`]}><PaymentRequests /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(`Dihitung dari tab ${name} sesuai saringan.`, {}, { timeout: 10_000 })).toBeInTheDocument();
    const box = within(screen.getByRole('region', { name: 'Ringkasan pengajuan sesuai filter' }));
    for (const label of ['Dalam Persetujuan', 'Siap Dibayar', 'Sudah Dibayar', 'Draft & Perlu Revisi', 'Pertanggungjawaban Menunggu']) {
      expect(box.queryAllByText(label), label).toHaveLength(cards.includes(label) ? 1 : 0);
    }
  });
});
