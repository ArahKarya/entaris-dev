import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { post, get: vi.fn(), defaults: {} } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { SettlementPostDialog } from './SettlementPostDialog';
import type { SettlementPreview, SettlementPreviewLine } from './payment-request';
import { advanceDetail, settledInTwoMonths } from './testFixtures';

const request = advanceDetail({ settlementStatus: 'PENDING_FINANCE', settlementLines: settledInTwoMonths.settlementLines });
const PREVIEW_URL = '/payment-requests/pr-1/settlement/preview';
const LATE = 'Belanja bulan 2026-11 dibebankan pada 2026-12-20, terlambat 1 bulan, karena akun sistem Hutang Reimburse Karyawan belum dipetakan.';

const legs = (amount: number): SettlementPreviewLine[] => [
  { side: 'DR', accountId: 'a-61', accountLabel: '6.1 · Perjalanan Dinas', amount, description: 'Belanja' },
  { side: 'CR', accountId: 'a-156', accountLabel: '1.5.6 · Uang Muka Karyawan', amount, description: 'Uang muka' },
];

function preview(over: Partial<SettlementPreview> = {}): SettlementPreview {
  return {
    realized: 5_000_000, advance: 5_000_000, difference: 0, mode: 'EXACT', cashRequired: false, lines: legs(5_000_000),
    journals: [
      { originDay: '2026-12-31', day: '2027-01-01', moved: true, lines: legs(3_000_000) },
      { originDay: '2027-01-10', day: '2027-01-10', moved: false, lines: legs(2_000_000) },
    ],
    problems: [], warnings: [LATE], ...over,
  };
}

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettlementPostDialog request={request} expenseAccounts={[]} cashAccounts={[]} onClose={vi.fn()} onPosted={vi.fn()} />
    </QueryClientProvider>,
  );
}

const journalItems = async () => {
  const list = await screen.findByRole('list', { name: 'Jurnal yang akan dibuat' });
  return within(list).getAllByRole('listitem');
};
const typeDate = (value: string) => fireEvent.change(screen.getByLabelText(/Tanggal pertanggungjawaban/), { target: { value } });
const postButton = () => screen.getByRole('button', { name: 'Posting' });
const previewDays = () => post.mock.calls.filter(([url]) => url === PREVIEW_URL).map(([, body]) => (body as { settlementDate: string }).settlementDate);

beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({ data: preview() });
});

describe('SettlementPostDialog', () => {
  it('previews one dated journal per month, marks the moved one and shows the late expense', async () => {
    open();
    const [december, january] = await journalItems();
    expect(within(december!).getByText(/Jurnal 1 dari 2 · 01 Jan 2027/)).toBeInTheDocument();
    expect(within(december!).getByText('Dipindah ke periode terbuka')).toBeInTheDocument();
    expect(within(december!).getByText('Tanggal asal 31 Des 2026.')).toBeInTheDocument();
    expect(within(december!).getAllByText(/3\.000\.000/)).toHaveLength(2);
    expect(within(january!).getByText(/Jurnal 2 dari 2 · 10 Jan 2027/)).toBeInTheDocument();
    expect(within(january!).queryByText('Dipindah ke periode terbuka')).toBeNull();
    expect(within(screen.getByRole('list', { name: 'Peringatan' })).getByText(LATE)).toBeInTheDocument();
    expect(postButton()).toBeEnabled();
  });

  it('asks for the journals of the chosen date and blocks posting until they arrive', async () => {
    open();
    await journalItems();
    let arrive: (v: { data: SettlementPreview }) => void = () => undefined;
    post.mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }));
    typeDate('10/01/2027');
    await waitFor(() => expect(previewDays().at(-1)).toBe('2027-01-10'));
    expect(postButton()).toBeDisabled();
    arrive({ data: preview() });
    await waitFor(() => expect(postButton()).toBeEnabled());

    fireEvent.click(postButton());
    await waitFor(() => expect(post).toHaveBeenLastCalledWith('/payment-requests/pr-1/settlement/post', expect.objectContaining({ settlementDate: '2027-01-10' }), expect.anything()));
  });

  it('needs a date, and does not ask for a preview without one', async () => {
    open();
    await journalItems();
    const calls = post.mock.calls.length;
    typeDate('10/01');
    expect(screen.getByText('Isi tanggal pertanggungjawaban.')).toBeInTheDocument();
    expect(postButton()).toBeDisabled();
    expect(post.mock.calls).toHaveLength(calls);
  });

  it('says which journal cannot be posted and why', async () => {
    post.mockResolvedValue({ data: preview({ journals: [{ originDay: '2026-12-31', day: null, moved: false, lines: legs(5_000_000) }], problems: ['Tahun buku belum ada.'], warnings: [] }) });
    open();
    const [journal] = await journalItems();
    expect(within(journal!).getByText(/31 Des 2026 · belum bisa diposting/)).toBeInTheDocument();
    expect(screen.getByText('Tahun buku belum ada.')).toBeInTheDocument();
    expect(postButton()).toBeDisabled();
  });

  it('shows why the preview failed', async () => {
    post.mockRejectedValue({ response: { data: { error: 'Pengajuan tidak ditemukan.' } } });
    open();
    expect(await screen.findByText('Pengajuan tidak ditemukan.')).toBeInTheDocument();
    expect(postButton()).toBeDisabled();
  });
});
