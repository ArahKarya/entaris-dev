// Audit 27: a double click sent two requests. Audit 26: a refused save showed nothing on a long form.
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Button } from './button';

const scrolled: Element[] = [];
beforeEach(() => {
  scrolled.length = 0;
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this); });
});

describe('a button that saves ignores the second press (27)', () => {
  it('sends a form once, and again after the person typed', () => {
    const send = vi.fn();
    render(
      <form onSubmit={(e) => { e.preventDefault(); send(); }}>
        <input aria-label="Nama" />
        <Button type="submit">Simpan</Button>
      </form>,
    );
    const save = screen.getByRole('button');
    fireEvent.click(save);
    fireEvent.click(save);
    expect(send).toHaveBeenCalledTimes(1);
    fireEvent.input(screen.getByLabelText('Nama'), { target: { value: 'x' } });
    fireEvent.click(save);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('runs a click handler with a loading state once; an ordinary button runs every time', () => {
    const save = vi.fn();
    const add = vi.fn();
    render(<><Button loading={false} onClick={save}>Simpan</Button><Button onClick={add}>Tambah baris</Button></>);
    for (const name of ['Simpan', 'Simpan', 'Tambah baris', 'Tambah baris']) fireEvent.click(screen.getByRole('button', { name }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(2);
  });

  it('accepts a new press as soon as the run is over', () => {
    const save = vi.fn();
    const view = render(<Button loading={false} onClick={save}>Simpan</Button>);
    fireEvent.click(screen.getByRole('button'));
    view.rerender(<Button loading onClick={save}>Simpan</Button>);
    view.rerender(<Button loading={false} onClick={save}>Simpan</Button>);
    fireEvent.click(screen.getByRole('button'));
    expect(save).toHaveBeenCalledTimes(2);
  });
});

function LongForm({ refuse }: { refuse: 'field' | 'server' }) {
  const [state, setState] = useState<'field' | 'server' | null>(null);
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (refuse === 'field') setState('field'); else setTimeout(() => setState('server'), 20); }}>
      <p role="alert">Sudah ada sebelumnya</p>
      <input aria-label="Tujuan" aria-invalid={state === 'field' || undefined} />
      {state === 'server' && <p role="alert">Stok tidak cukup</p>}
      <Button type="submit">Simpan</Button>
    </form>
  );
}

describe('a refused save shows its reason (26)', () => {
  it('goes to the first marked field', async () => {
    render(<LongForm refuse="field" />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.getByLabelText('Tujuan')).toHaveFocus());
    expect(scrolled).toEqual([screen.getByLabelText('Tujuan')]);
  });

  it('brings the answer of the server into view, not a message that was there before', async () => {
    render(<LongForm refuse="server" />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(scrolled).toEqual([screen.getByText('Stok tidak cukup')]));
  });

  it('does not move the page once the person is typing again', async () => {
    render(<LongForm refuse="server" />);
    fireEvent.click(screen.getByRole('button'));
    fireEvent.input(screen.getByLabelText('Tujuan'), { target: { value: 'x' } });
    await screen.findByText('Stok tidak cukup');
    await act(() => new Promise((r) => setTimeout(r, 10)));
    expect(scrolled).toEqual([]);
  });

  /** Like PaymentModal: the old message stays until the next answer, in the same element. */
  function RefusedAgain({ answers, check }: { answers: string[]; check?: string }) {
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [run, setRun] = useState(0);
    const save = () => {
      if (check) return setError(check);
      setBusy(true);
      setTimeout(() => { setError(answers[run]); setRun(run + 1); setBusy(false); }, 20);
    };
    return (
      <form onSubmit={(e) => { e.preventDefault(); save(); }}>
        <p role="alert">Peringatan tetap</p>
        <input aria-label="Jumlah" />
        {error && <p role="alert" data-testid="error">{error}</p>}
        <Button type="submit" loading={busy}>Simpan</Button>
      </form>
    );
  }

  it.each([
    ['the same reason', ['Periode ditutup', 'Periode ditutup']],
    ['another reason', ['Periode ditutup', 'Saldo kurang']],
  ])('shows a second refusal with %s', async (_name, answers) => {
    render(<RefusedAgain answers={answers} />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(scrolled).toEqual([screen.getByTestId('error')]));
    fireEvent.input(screen.getByLabelText('Jumlah'), { target: { value: '5' } });
    scrolled.length = 0;
    fireEvent.click(screen.getByRole('button'));
    expect(scrolled).toEqual([]);
    await waitFor(() => expect(scrolled).toEqual([screen.getByTestId('error')]));
    expect(screen.getByTestId('error')).toHaveTextContent(answers[1]);
  });

  it('shows the same refusal of the form itself again', async () => {
    render(<RefusedAgain answers={[]} check="Akun sama" />);
    for (let i = 0; i < 2; i++) {
      scrolled.length = 0;
      fireEvent.click(screen.getByRole('button'));
      await waitFor(() => expect(scrolled).toEqual([screen.getByTestId('error')]));
      fireEvent.input(screen.getByLabelText('Jumlah'), { target: { value: String(i) } });
    }
  });
});
