/**
 * A field in a dialog above a drawer or dialog keeps the focus after content below it was still loading
 * (UI audit finding 14). Loading a translation file or a lazy part suspends; when that reached the page's
 * Suspense boundary, the focus trap of the lower overlay was registered twice and never paused again.
 */
import { Suspense, use, useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/i18n';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './dialog';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from './sheet';

function Part({ file }: { file: Promise<string> }) {
  return <p>{use(file)}</p>;
}

type Lower = (props: { children: ReactNode }) => ReactNode;

const Drawer: Lower = ({ children }) => (
  <Sheet open>
    <SheetContent><SheetTitle>Invoice</SheetTitle><SheetDescription>Invoice</SheetDescription>{children}</SheetContent>
  </Sheet>
);
const LowerDialog: Lower = ({ children }) => (
  <Dialog open>
    <DialogContent><DialogTitle>Invoice</DialogTitle><DialogDescription>Invoice</DialogDescription>{children}</DialogContent>
  </Dialog>
);

function Page({ lower: Lower, file }: { lower: Lower; file: Promise<string> }) {
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Lower>
        <button type="button" onClick={() => setLoaded(true)}>Muat</button>
        <button type="button" onClick={() => setOpen(true)}>Revisi Harga</button>
        {loaded && <Part file={file} />}
      </Lower>
      {open && (
        <Dialog open>
          <DialogContent>
            <DialogTitle>Revisi</DialogTitle><DialogDescription>Revisi</DialogDescription>
            <input aria-label="Harga" />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

const tick = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 50); }));

describe.each([['drawer', Drawer], ['dialog', LowerDialog]])('a dialog above a %s whose content was loading', (_name, lower) => {
  it('keeps the focus in its field', async () => {
    let finish: (text: string) => void = () => undefined;
    const file = new Promise<string>((resolve) => { finish = resolve; });
    render(<Suspense fallback={<p>Halaman dimuat</p>}><Page lower={lower} file={file} /></Suspense>);
    await tick();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Muat' })); });
    await tick();
    // First: without the boundary the two focus traps below would call each other without end.
    expect(screen.queryByText('Halaman dimuat')).not.toBeInTheDocument();
    await act(async () => { finish('Rincian'); await file; });
    await screen.findByText('Rincian');
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Revisi Harga' }));
    await tick();
    const field = screen.getByRole('textbox', { name: 'Harga' });
    act(() => field.focus());
    expect(field).toHaveFocus();
  });
});

describe('content that is still loading when its overlay opens', () => {
  it('gets the focus when it arrives, as if it had been there', async () => {
    let finish: (text: string) => void = () => undefined;
    const file = new Promise<string>((resolve) => { finish = resolve; });
    await act(async () => { render(<Drawer><Part file={file} /><input aria-label="Catatan" /></Drawer>); });
    await tick();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    await act(async () => { finish('Rincian'); await file; });
    await screen.findByText('Rincian');
    expect(screen.getByRole('textbox', { name: 'Catatan' })).toHaveFocus();
  });
});
