/** The empty-price mark of one Invoice must not stay for the next one: the form stays mounted (59). */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import '@/i18n';
import { useFreeItemsConfirm } from './useFreeItemsConfirm';

const save = vi.fn();

function Form({ isOpen }: { isOpen: boolean }) {
  const { confirmFree, asked, dialog } = useFreeItemsConfirm(isOpen);
  return (
    <>
      <output>{asked ? 'marked' : 'clean'}</output>
      <button onClick={() => confirmFree([{ itemName: 'Beras', rate: 0 }], save)}>save</button>
      {dialog}
    </>
  );
}

describe('useFreeItemsConfirm', () => {
  it('marks the prices on the way back and starts clean when the form opens again', async () => {
    const { rerender } = render(<Form isOpen />);
    fireEvent.click(screen.getByText('save'));
    fireEvent.click(await screen.findByRole('button', { name: 'Kembali' }));
    expect(screen.getByRole('status')).toHaveTextContent('marked');
    rerender(<Form isOpen={false} />);
    rerender(<Form isOpen />);
    expect(screen.getByRole('status')).toHaveTextContent('clean');
  });

  it('takes the mark away once the user says the goods are free', async () => {
    render(<Form isOpen />);
    fireEvent.click(screen.getByText('save'));
    fireEvent.click(await screen.findByRole('button', { name: 'Ya, simpan gratis' }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(screen.getByText('clean')).toBeInTheDocument());
  });
});
