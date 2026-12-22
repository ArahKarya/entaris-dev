import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post, toast } = vi.hoisted(() => ({ post: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/api', () => ({ default: { post } }));
vi.mock('sonner', () => ({ toast }));

import RecurringRerunDialog from './RecurringRerunDialog';

const onClose = vi.fn();
function open(cancelledDueDays: string[] = ['2457-02-28']) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecurringRerunDialog template={{ id: 'tpl-1', name: 'Sewa gudang', cancelledDueDays }} onClose={onClose} />
    </QueryClientProvider>,
  );
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const refusal = (code: string, error: string) => ({ response: { data: { code, error } } });
const DOUBT = 'Jurnal JV-1 (2457-02-20) mungkin sudah mencatat periode itu.';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('RecurringRerunDialog', () => {
  it('posts a cancelled due day picked from the list', async () => {
    post.mockResolvedValue({ data: { success: true, result: { entryNumber: 'JV-9' } } });
    open();
    click('28 Feb 2457');
    expect(screen.getByLabelText(/^Tanggal jatuh tempo/)).toHaveValue('28/02/2457');
    click('Posting jurnal');
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post.mock.calls).toEqual([['/recurring/tpl-1/execute', { occurrenceDate: '2457-02-28' }, { idempotencyKey: expect.any(String) }]]);
    expect(toast.success).toHaveBeenCalledWith('Jurnal JV-9 diposting untuk jatuh tempo 28 Feb 2457.');
  });

  it('asks for a due day before anything is sent', async () => {
    open([]);
    click('Posting jurnal');
    expect(await screen.findByText('Isi tanggal jatuh tempo.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the journals that may cover the day, and posts only after a second confirmation with its own key', async () => {
    post.mockRejectedValueOnce(refusal('RECURRING_OCCURRENCE_DOUBTFUL', DOUBT)).mockResolvedValueOnce({ data: { success: true, result: { entryNumber: 'JV-9' } } });
    open();
    click('28 Feb 2457');
    click('Posting jurnal');
    expect(await screen.findByRole('alert')).toHaveTextContent(DOUBT);
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Belum tercatat, tetap posting' })).toBeEnabled());
    click('Belum tercatat, tetap posting');
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post.mock.calls[1][1]).toEqual({ occurrenceDate: '2457-02-28', confirmDoubtful: true });
    expect(post.mock.calls[1][2].idempotencyKey).not.toBe(post.mock.calls[0][2].idempotencyKey);
  });

  it('a doubt holds for its own day only', async () => {
    post.mockRejectedValueOnce(refusal('RECURRING_OCCURRENCE_DOUBTFUL', DOUBT)).mockRejectedValueOnce(refusal('RECURRING_OCCURRENCE_INVALID', 'Bukan jatuh tempo.'));
    open(['2457-02-28', '2457-01-31']);
    click('28 Feb 2457');
    click('Posting jurnal');
    await screen.findByRole('alert');
    await waitFor(() => expect(screen.getByRole('button', { name: '31 Jan 2457' })).toBeEnabled());
    click('31 Jan 2457');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    click('Posting jurnal');
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Bukan jatuh tempo.'));
    expect(post.mock.calls[1][1]).toEqual({ occurrenceDate: '2457-01-31' });
  });
});
