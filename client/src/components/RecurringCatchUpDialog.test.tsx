import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post, toast } = vi.hoisted(() => ({ post: vi.fn(), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/api', () => ({ default: { post } }));
vi.mock('sonner', () => ({ toast }));

import RecurringCatchUpDialog from './RecurringCatchUpDialog';

const row = (dueDay: string, over: object = {}) => ({ dueDay, postingDay: dueDay, moved: false, code: null, error: null, ...over });
const preview = {
  dryRun: true, until: '2457-04-30', total: 4, truncated: false,
  rows: [row('2457-01-31'), row('2457-02-28', { postingDay: '2457-03-01', moved: true }), row('2457-03-31'), row('2457-04-30')],
};

const onClose = vi.fn();
function open() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecurringCatchUpDialog template={{ id: 'tpl-1', name: 'Sewa gudang' }} onClose={onClose} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('RecurringCatchUpDialog', () => {
  it('lists the waiting due days first, then posts exactly up to the last one listed', async () => {
    post.mockResolvedValueOnce({ data: preview }).mockResolvedValueOnce({ data: { posted: preview.rows, failed: null, remaining: 0 } });
    open();
    const list = await screen.findByRole('list', { name: 'Jatuh tempo yang belum diposting' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    expect(within(list).getAllByText(/Periodenya dikunci atau ditutup/)).toHaveLength(1);
    expect(post.mock.calls).toEqual([['/recurring/tpl-1/catch-up', { dryRun: true }]]);

    fireEvent.click(screen.getByRole('button', { name: 'Posting 4 jurnal' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post.mock.calls[1]).toEqual(['/recurring/tpl-1/catch-up', { until: '2457-04-30' }, { idempotencyKey: expect.any(String) }]);
    expect(toast.success).toHaveBeenCalledWith('4 jurnal susulan diposting.');
  });

  it('says where a run stopped, and keeps the dialog open when nothing posted', async () => {
    post.mockResolvedValueOnce({ data: preview })
      .mockRejectedValueOnce({ response: { data: { error: 'Akun tidak aktif.' } } })
      .mockResolvedValueOnce({ data: { posted: [preview.rows[0]], failed: { dueDay: '2457-02-28', error: 'Belum ada tahun buku.' }, remaining: 3 } });
    open();
    const confirm = await screen.findByRole('button', { name: 'Posting 4 jurnal' });
    fireEvent.click(confirm);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Akun tidak aktif.'));
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(/^1 jurnal diposting, lalu berhenti di jatuh tempo .*: Belum ada tahun buku\.$/)));
  });
});
