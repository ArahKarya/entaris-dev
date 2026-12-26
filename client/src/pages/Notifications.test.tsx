import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, patch: vi.fn() } }));
vi.mock('../lib/api', () => ({ default: { get, patch: vi.fn() } }));

import { NotificationBell } from '@/components/NotificationBell';
import * as page from './Notifications';

const Page = ((page as { default?: unknown }).default ?? (page as { Notifications?: unknown }).Notifications) as () => React.ReactElement;
const TYPES = ['pending', 'approved', 'rejected', 'revision', 'paid', 'cancelled', 'settlement_due'].map((kind) => `payment_request_${kind}`);
const row = (type: string, i: number) => ({
  id: `n${i}`, type, title: `🔔 Judul ${i}`, message: `Isi ${i}\n\n🔗 Buka & proses: https://uji.contoh.id/approvals?request=${i}`, isRead: false, metadata: {}, createdAt: '2026-12-01T03:00:00Z',
});

beforeEach(() => { get.mockImplementation(async (url: string) => {
  if (url.endsWith('/unread-count')) return { data: { count: 12 } };
  if (url.endsWith('/types')) return { data: TYPES.map((type) => ({ type, count: 1 })) };
  return { data: { data: TYPES.map(row), total: TYPES.length, unreadCount: 7, page: 1, limit: 25 } };
}); });
const show = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>);

describe('notifications in the app (85)', { timeout: 30_000 }, () => {
  it('the page names payment request notices and shows no address or bell sign', async () => {
    const { container } = show(<Page />);
    expect(await screen.findByText('Isi 0', {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(container).toHaveTextContent('Pengajuan Pembayaran Dibayar');
    expect(container).not.toHaveTextContent(/https?:|🔔|🔗|payment request/);
  });

  it('the bell shows the same texts', async () => {
    show(<NotificationBell />);
    fireEvent.click(await screen.findByRole('button'));
    expect(await screen.findByText('Isi 0', {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/https?:|🔔|🔗/);
  });
});
