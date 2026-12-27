import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { PaymentRequests } from './PaymentRequests';

const long = 'Penggantian pembelian ATK dan materai untuk dokumen kontrak';
const paid = {
  id: 'p1', number: 'PB-1', status: 'PAID', settlementStatus: 'OPEN', purpose: long, payeeName: 'Rina', totalAmount: '3000000', createdAt: '2026-12-01T00:00:00.000Z',
  neededBy: null, paymentDate: '2026-12-02T00:00:00.000Z', requester: { id: 'u2', fullName: 'Rina Kartikasari Wulandari' }, type: { id: 't', name: 'Uang muka' },
};
const badges = { approvals: 1, payable: 2, advances: 0 };
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/meta')) return { data: { isFinance: true, canViewAll: true, badges, overdueDays: 14, me: { id: 'u1' } } };
    if (url.endsWith('/eam/summary')) return { data: { pendingCount: 0 } };
    if (url.endsWith('/advances/summary')) return { data: { count: 0, amount: 0, overdueCount: 0, overdueAmount: 0, overdueDays: 14, byEmployee: [] } };
    if (url.endsWith('/summary')) return { data: { byStatus: { SUBMITTED: { count: 1, amount: 5 } }, badges } };
    if (url.endsWith('payment-request-types')) return { data: [] };
    return { data: { data: [paid], total: 1 } };
  });
});

const open = (tab: string) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[`/payment-requests?tab=${tab}`]}><PaymentRequests /></MemoryRouter>
  </QueryClientProvider>,
);

describe('PaymentRequests cards (82)', { timeout: 30_000 }, () => {
  it.each([
    ['approvals', 'Perlu Persetujuan', ['Dalam Persetujuan', 'Pertanggungjawaban Menunggu']],
    ['payable', 'Siap Dibayar', ['Siap Dibayar']],
    ['mine', 'Pengajuan Saya', ['Dalam Persetujuan', 'Siap Dibayar', 'Sudah Dibayar', 'Draft & Perlu Revisi']],
  ])('on tab %s shows what can occur there and says what it counts', async (tab, name, cards) => {
    open(tab);
    expect(await screen.findByText(`Dihitung dari tab ${name} sesuai saringan.`, {}, { timeout: 10_000 })).toBeInTheDocument();
    const box = within(screen.getByRole('region', { name: 'Ringkasan pengajuan sesuai filter' }));
    for (const label of ['Dalam Persetujuan', 'Siap Dibayar', 'Sudah Dibayar', 'Draft & Perlu Revisi', 'Pertanggungjawaban Menunggu']) {
      expect(box.queryAllByText(label), label).toHaveLength(cards.includes(label) ? 1 : 0);
    }
  });
});

describe('PaymentRequests on a laptop (36)', { timeout: 30_000 }, () => {
  it.each(['mine', 'approvals', 'payable', 'advances', 'all'])('on tab %s a long purpose or name leaves room for the status', async (tab) => {
    open(tab);
    const purpose = (await screen.findByTitle(long, {}, { timeout: 10_000 })).closest('td');
    expect(purpose).toHaveClass('max-w-52', '2xl:max-w-72');
    if (tab !== 'mine') expect(screen.getByRole('cell', { name: 'Rina Kartikasari Wulandari' })).not.toHaveClass('whitespace-nowrap');
  });
});
