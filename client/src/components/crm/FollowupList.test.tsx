import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn() } }));
vi.mock('@/components/InquiryDetailDrawer', () => ({ default: () => null }));
vi.mock('@/components/QuotationDetailDrawer', () => ({ default: () => null }));

import { FollowupList } from './FollowupList';

vi.setConfig({ testTimeout: 60_000 });
const WAIT = { timeout: 10_000 };

const item = (n: number) => ({
  kind: n % 2 ? 'reorder' : 'quotation', id: `f${n}`, partyId: `p${n}`, partyName: `Toko ${n}`, title: '', documentNumber: n % 2 ? null : `SQ-${n}`,
  dueOn: '2026-01-01', referenceDate: '2025-12-01', overdueDays: n, ownerId: null, ownerName: null, phone: null, note: null,
});

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({ data: { today: '2026-01-31', items: Array.from({ length: 178 }, (_, i) => item(i + 1)), counts: { inquiry: 0, party: 0, quotation: 89, reorder: 89 } } });
});

const open = async (search = '') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/crm${search}`]}><FollowupList ownerParam="all" /></MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.findByRole('list', { name: /tindak lanjut/i });
};
const names = (list: HTMLElement) => within(list).getAllByRole('button', { name: /^Toko \d+$/ }).map((b) => b.textContent);

describe('FollowupList (finding 74)', () => {
  it('shows 25 at a time, the most overdue first', async () => {
    const list = await open();
    expect(names(list)).toHaveLength(25);
    expect(names(list)[0]).toBe('Toko 178');
    expect(names(await openPage2())[0]).toBe('Toko 153');
  });
  const openPage2 = async () => {
    fireEvent.click(screen.getByRole('button', { name: /berikut/i }));
    await screen.findByText('Toko 153');
    return screen.getByRole('list', { name: /tindak lanjut/i });
  };

  it('finds a customer or document number, and the counts follow', async () => {
    await open();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'sq-17' } });
    // The search waits for the typing to stop, and a query by role over 25 rows is slow beside other tests.
    await waitFor(() => expect(screen.queryByText('Toko 169')).toBeNull(), WAIT);
    expect(names(screen.getByRole('list', { name: /tindak lanjut/i }))).toHaveLength(5);
    expect(screen.getByRole('button', { name: /^Semua\s*5$/ })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'tidak ada' } });
    expect(await screen.findByText('Tidak ada hasil', {}, WAIT)).toBeInTheDocument();
  });

  it('keeps page and kind in the address, so going back shows the same rows', async () => {
    const list = await open('?kind=reorder&page=2');
    expect(names(list)[0]).toBe('Toko 127');
  });
});
