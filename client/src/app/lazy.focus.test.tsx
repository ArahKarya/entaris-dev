/** Audit 35: a form whose texts arrive late still gives focus back to the button that opened it. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { use, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { lazyPage } from './lazy';

let arrive: (text: string) => void;
const texts = new Promise<string>((resolve) => { arrive = resolve; });

function LateForm({ onClose }: { onClose: () => void }) {
  const title = use(texts);
  return (
    <Sheet open onOpenChange={onClose}>
      <SheetContent>
        <SheetTitle>{title}</SheetTitle>
        <SheetDescription>form</SheetDescription>
      </SheetContent>
    </Sheet>
  );
}

function AssetsPage() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Tambah Aset</button>
      {open && <LateForm onClose={() => setOpen(false)} />}
    </>
  );
}

const Page = lazyPage(async () => ({ default: AssetsPage }));

it('returns focus to the button after the first form on the page', async () => {
  render(<MemoryRouter><Page /></MemoryRouter>);
  const button = await screen.findByRole('button', { name: 'Tambah Aset' });
  button.focus();
  await act(async () => { fireEvent.click(button); });
  expect(button).not.toBeVisible();
  // A browser takes focus away from a hidden element; jsdom does not.
  button.blur();
  expect(document.body).toHaveFocus();

  await act(async () => { arrive('Aset baru'); });
  await screen.findByRole('dialog', { name: 'Aset baru' });
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(button).toHaveFocus());
});
