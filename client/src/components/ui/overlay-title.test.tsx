/**
 * Screen check L8: a dialog whose content is still loading (a translation file, a lazy part) mounts without its
 * title, and Radix warns "DialogContent requires a DialogTitle". While loading it has a hidden one.
 */
import { use } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/i18n';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './dialog';

function Form({ file }: { file: Promise<string> }) {
  const text = use(file);
  return <><DialogTitle>{text}</DialogTitle><DialogDescription>{text}</DialogDescription></>;
}

afterEach(() => vi.restoreAllMocks());

describe('a dialog whose content is still loading', () => {
  it('has a title for screen readers at once, and its own once it arrived', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let finish: (text: string) => void = () => undefined;
    const file = new Promise<string>((resolve) => { finish = resolve; });
    await act(async () => { render(<Dialog open><DialogContent><Form file={file} /></DialogContent></Dialog>); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByRole('dialog', { name: 'Memuat…' })).toBeInTheDocument();
    await act(async () => { finish('Retur Penjualan Baru'); await new Promise((r) => setTimeout(r, 50)); });
    await screen.findByRole('heading', { name: 'Retur Penjualan Baru' });
    expect(screen.getByRole('dialog', { name: 'Retur Penjualan Baru' })).toBeInTheDocument();
    const messages = [...error.mock.calls, ...warn.mock.calls].map((c) => String(c[0]));
    expect(messages.filter((m) => /DialogTitle|Description/.test(m))).toEqual([]);
  });
});
