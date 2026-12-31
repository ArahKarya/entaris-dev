import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SETTLE_MS } from '@/components/approvals/approval-utils';
import { OpnamePostDialog } from './OpnamePostDialog';

const rows = [{ itemId: 'a', code: 'A', name: 'Beras', unit: 'Kg', systemStock: 905 }];

describe('OpnamePostDialog', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('a second tap right after it opens does not post', async () => {
    const onConfirm = vi.fn();
    render(<OpnamePostDialog open onOpenChange={vi.fn()} rows={rows} counts={{ a: '3' }} onConfirm={onConfirm} />);
    const button = screen.getByRole('button', { name: 'Ya, posting' });
    fireEvent.click(button);
    expect(onConfirm).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(SETTLE_MS));
    await act(async () => void fireEvent.click(button));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('a count equal to the system stock has nothing to list', () => {
    render(<OpnamePostDialog open onOpenChange={vi.fn()} rows={rows} counts={{ a: '905' }} onConfirm={vi.fn()} />);
    expect(screen.getByRole('alertdialog')).toHaveTextContent('1 baris dihitung: 0 lebih, 0 kurang, 1 sesuai.');
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  });

  it('a count that waits for approval asks to send it, not to post it (screen check L6)', () => {
    render(<OpnamePostDialog open onOpenChange={vi.fn()} rows={rows} counts={{ a: '3' }} waits onConfirm={vi.fn()} />);
    expect(screen.getByRole('alertdialog', { name: 'Ajukan stok opname ini untuk persetujuan?' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ya, ajukan' })).toBeInTheDocument();
  });
});
