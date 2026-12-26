// Audit 25: Esc, a click outside, the close button, Cancel, a link, Back or another tab threw typed input away
// without a question. Audit 35: focus after a dialog closes.
import { useState } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Command } from 'cmdk';
import { Link, Route, Routes, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { discardChangesThen, useUnsavedChanges } from '@/lib/unsavedChanges';
import { AppRouter } from './UnsavedChangesGate';

const QUESTION = 'Buang perubahan?';
const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
});
beforeEach(() => window.history.replaceState(null, '', '/form'));

function FormDialog({ late }: { late?: string }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  return (
    <main id="main-content" tabIndex={-1}>
      <button type="button" onClick={() => setOpen(true)}>Buka</button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Formulir</DialogTitle>
          <DialogDescription>Isi data</DialogDescription>
          <input aria-label="Nama" value={name || late || ''} onChange={(e) => setName(e.target.value)} />
          <input aria-label="Cari" type="search" />
          <DialogClose asChild><Button variant="outline">Batal</Button></DialogClose>
          <Button onClick={() => setOpen(false)}>Simpan</Button>
        </DialogContent>
      </Dialog>
    </main>
  );
}

const openForm = async () => {
  const opener = screen.getByRole('button', { name: 'Buka' });
  opener.focus();
  fireEvent.click(opener);
  await screen.findByRole('dialog');
  return opener;
};
const type = async (label: string, value: string) => {
  const input = screen.getByLabelText(label);
  input.focus();
  fireEvent.change(input, { target: { value } });
  await settle();
};
const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

describe('a form dialog', () => {
  it.each([
    ['Esc', escape],
    ['Batal', () => fireEvent.click(screen.getByRole('button', { name: 'Batal' }))],
    ['the close button', () => fireEvent.click(screen.getByRole('button', { name: 'Tutup' }))],
    ['a click outside', () => {
      const overlay = document.querySelector('[data-state="open"][aria-hidden="true"], .fixed.inset-0') ?? document.body;
      fireEvent.pointerDown(overlay, { button: 0, pointerType: 'mouse' });
      fireEvent.click(overlay);
    }],
  ])('asks on %s once something is typed, and keeps the input', async (_name, close) => {
    render(<AppRouter><FormDialog /></AppRouter>);
    await openForm();
    await settle();
    await type('Nama', 'Gabah');
    close();
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Kembali mengisi' }));
    await waitFor(() => expect(screen.queryByText(QUESTION)).not.toBeInTheDocument());
    expect(screen.getByLabelText('Nama')).toHaveValue('Gabah');
  });

  it('closes after "Buang perubahan"', async () => {
    render(<AppRouter><FormDialog /></AppRouter>);
    const opener = await openForm();
    await type('Nama', 'Gabah');
    escape();
    fireEvent.click(await screen.findByRole('button', { name: 'Buang perubahan' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('closes at once when nothing changed: untouched, put back, or only searched', async () => {
    render(<AppRouter><FormDialog /></AppRouter>);
    await openForm();
    escape();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await openForm();
    await type('Nama', 'Gabah');
    await type('Nama', '');
    await type('Cari', 'x');
    escape();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it('a default that arrives later is no change of the person', async () => {
    const view = render(<AppRouter><FormDialog /></AppRouter>);
    await openForm();
    view.rerender(<AppRouter><FormDialog late="SO-001" /></AppRouter>);
    escape();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('a select that fills in its text or its choices after the form opened is no change', async () => {
    function LateSelect() {
      const [open, setOpen] = useState(false);
      const [roles, setRoles] = useState<string[]>([]);
      return (
        <>
          <button type="button" onClick={() => { setOpen(true); setTimeout(() => setRoles(['Admin', 'Direktur']), 10); }}>Buka</button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent>
              <DialogTitle>Aturan</DialogTitle>
              <DialogDescription>Isi data</DialogDescription>
              <form>
                {[['Jenis', 'po', ['po', 'so']], ['Peran', '', roles]].map(([label, value, options]) => (
                  <Select key={label as string} value={value as string}>
                    <SelectTrigger aria-label={label as string}><SelectValue placeholder={roles.length ? 'Pilih' : 'Memuat'} /></SelectTrigger>
                    <SelectContent>{(options as string[]).map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}</SelectContent>
                  </Select>
                ))}
              </form>
              <DialogClose asChild><Button variant="outline">Batal</Button></DialogClose>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<AppRouter><LateSelect /></AppRouter>);
    await openForm();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Batal' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it('closing from code, as after a save, does not ask', async () => {
    render(<AppRouter><FormDialog /></AppRouter>);
    await openForm();
    await type('Nama', 'Gabah');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });
});

function PageForm() {
  const [text, setText] = useState('');
  const [params, setParams] = useSearchParams();
  const [role, setRole] = useState('A');
  const navigate = useNavigate();
  useUnsavedChanges(text !== '', { inQuery: params.has('tab') });
  return (
    <>
      <input aria-label="Isi" value={text} onChange={(e) => setText(e.target.value)} />
      <p>Peran {role}</p>
      <Link to="/lain">Ke halaman lain</Link>
      <button type="button" onClick={() => setParams({ tab: 'dua' })}>Tab dua</button>
      <button type="button" onClick={() => discardChangesThen(text !== '', () => setRole('B'))}>Peran B</button>
      <button type="button" onClick={() => void Promise.resolve().then(() => setTimeout(() => navigate('/lain'), 5))}>Simpan</button>
    </>
  );
}

const renderPage = (url = '/form') => {
  window.history.replaceState(null, '', url);
  render(
    <AppRouter>
      <Routes>
        <Route path="/form" element={<PageForm />} />
        <Route path="/lain" element={<><p>Halaman lain</p><Link to="/form">Ke formulir</Link></>} />
      </Routes>
    </AppRouter>,
  );
};
const fill = () => fireEvent.change(screen.getByLabelText('Isi'), { target: { value: 'abc' } });

describe('a page with unsaved input', () => {
  it('asks on a link and leaves only after "Buang perubahan"', async () => {
    renderPage();
    fill();
    fireEvent.click(screen.getByRole('link', { name: 'Ke halaman lain' }));
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    expect(screen.queryByText('Halaman lain')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Buang perubahan' }));
    expect(await screen.findByText('Halaman lain')).toBeInTheDocument();
  });

  it('does not ask when nothing was typed, nor on the navigation after a save', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('link', { name: 'Ke halaman lain' }));
    fireEvent.click(await screen.findByRole('link', { name: 'Ke formulir' }));
    await screen.findByLabelText('Isi');
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    expect(await screen.findByText('Halaman lain')).toBeInTheDocument();
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it('asks on the Back button and stays on the page until the answer', async () => {
    renderPage('/lain');
    fireEvent.click(screen.getByRole('link', { name: 'Ke formulir' }));
    await screen.findByLabelText('Isi');
    fill();
    act(() => window.history.back());
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    await waitFor(() => expect(window.location.pathname).toBe('/form'));
    expect(screen.getByLabelText('Isi')).toHaveValue('abc');
    fireEvent.click(screen.getByRole('button', { name: 'Buang perubahan' }));
    expect(await screen.findByText('Halaman lain')).toBeInTheDocument();
  });

  it('asks on another tab in the address only when the form lives in that tab', async () => {
    renderPage('/form?tab=satu');
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Tab dua' }));
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    expect(window.location.search).toBe('?tab=satu');
  });

  it('asks before a choice that empties the form', async () => {
    renderPage();
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Peran B' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Buang perubahan' }));
    expect(await screen.findByText('Peran B', { selector: 'p' })).toBeInTheDocument();
  });

  it('warns when the browser tab is closed, only with unsaved input', () => {
    renderPage();
    const close = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(close()).toBe(false);
    fill();
    expect(close()).toBe(true);
  });
});

/** An opened record in ?id=, with a form dialog inside it, like a vehicle and its fuel form. */
function RecordPage({ formInQuery = false }: { formInQuery?: boolean }) {
  const [params, setParams] = useSearchParams();
  const [local, setLocal] = useState(false);
  const open = formInQuery ? params.has('form') : local;
  const setOpen = (next: boolean) => (formInQuery ? setParams(next ? { id: '1', form: '1' } : { id: '1' }) : setLocal(next));
  if (!params.has('id')) return <button type="button" onClick={() => setParams({ id: '1' })}>Kendaraan 1</button>;
  return (
    <>
      <p>Detail kendaraan</p>
      <button type="button" onClick={() => setOpen(true)}>Isi BBM</button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>BBM</DialogTitle>
          <DialogDescription>Isi data</DialogDescription>
          <input aria-label="Liter" />
          <button type="button" onClick={() => setParams((prev) => { prev.set('satuan', 'l'); return prev; })}>Pakai liter</button>
        </DialogContent>
      </Dialog>
    </>
  );
}

describe('a form dialog inside a part that lives in the query', () => {
  const openRecordForm = async (formInQuery = false) => {
    render(<AppRouter><RecordPage formInQuery={formInQuery} /></AppRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Kendaraan 1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Isi BBM' }));
    await screen.findByRole('dialog', { name: 'BBM' });
  };

  it('asks on the Back button, and goes back after "Buang perubahan"', async () => {
    await openRecordForm();
    await type('Liter', '40');
    act(() => window.history.back());
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toBe('?id=1'));
    expect(screen.getByLabelText('Liter')).toHaveValue('40');
    fireEvent.click(screen.getByRole('button', { name: 'Buang perubahan' }));
    expect(await screen.findByRole('button', { name: 'Kendaraan 1' })).toBeInTheDocument();
  });

  it('goes back at once when nothing was typed', async () => {
    await openRecordForm();
    act(() => window.history.back());
    expect(await screen.findByRole('button', { name: 'Kendaraan 1' })).toBeInTheDocument();
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it('does not ask when the form itself changes the query', async () => {
    await openRecordForm();
    await type('Liter', '40');
    fireEvent.click(screen.getByRole('button', { name: 'Pakai liter' }));
    await waitFor(() => expect(window.location.search).toContain('satuan=l'));
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it('asks once when closing the form changes the query', async () => {
    await openRecordForm(true);
    await type('Liter', '40');
    escape();
    fireEvent.click(await screen.findByRole('button', { name: 'Buang perubahan' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    expect(window.location.search).toBe('?id=1');
  });
});

describe('a choice in a list that sends its own event', () => {
  function Choices() {
    const navigate = useNavigate();
    return (
      <>
        <Command>
          <Command.Input aria-label="Palet" />
          <Command.List><Command.Item onSelect={() => navigate('/lain')}>Invoice</Command.Item></Command.List>
        </Command>
        <DropdownMenu>
          <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
          <DropdownMenuContent><DropdownMenuItem onSelect={() => navigate('/lain')}>Ke lain</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
      </>
    );
  }
  const renderChoices = () => {
    window.history.replaceState(null, '', '/form');
    render(
      <AppRouter>
        <Routes>
          <Route path="/form" element={<><PageForm /><Choices /></>} />
          <Route path="/lain" element={<p>Halaman lain</p>} />
        </Routes>
      </AppRouter>,
    );
    fill();
  };

  it('asks when a palette item is picked with Enter', async () => {
    renderChoices();
    await waitFor(() => expect(screen.getByRole('option', { name: 'Invoice' })).toHaveAttribute('aria-selected', 'true'));
    fireEvent.keyDown(screen.getByLabelText('Palet'), { key: 'Enter' });
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    expect(screen.queryByText('Halaman lain')).not.toBeInTheDocument();
  });

  it('asks when a menu item is picked', async () => {
    renderChoices();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Menu' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Ke lain' }));
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    expect(screen.queryByText('Halaman lain')).not.toBeInTheDocument();
  });
});

function Detail({ removes = false }: { removes?: boolean }) {
  const [rows, setRows] = useState(true);
  const [sheet, setSheet] = useState(false);
  const [dialog, setDialog] = useState(false);
  return (
    <main id="main-content" tabIndex={-1}>
      {rows && <button type="button" onClick={() => setSheet(true)}>Baris 1</button>}
      <Sheet open={sheet} onOpenChange={setSheet}>
        <SheetContent>
          <SheetTitle>Detail</SheetTitle>
          <SheetDescription>Baris</SheetDescription>
          <button type="button" onClick={() => setDialog(true)}>Ubah</button>
          <button type="button" onClick={() => { if (removes) setRows(false); setSheet(false); }}>Hapus</button>
        </SheetContent>
      </Sheet>
      <Dialog open={dialog} onOpenChange={setDialog}>
        <DialogContent><DialogTitle>Ubah data</DialogTitle><DialogDescription>x</DialogDescription></DialogContent>
      </Dialog>
    </main>
  );
}

describe('focus after closing (35)', () => {
  const openRow = async () => {
    const row = screen.getByRole('button', { name: 'Baris 1' });
    row.focus();
    fireEvent.click(row);
    await screen.findByRole('dialog', { name: 'Detail' });
    return row;
  };

  it('goes back to the row, and from a dialog to the button in the detail', async () => {
    render(<Detail />);
    const row = await openRow();
    const edit = screen.getByRole('button', { name: 'Ubah' });
    edit.focus();
    fireEvent.click(edit);
    await screen.findByRole('dialog', { name: 'Ubah data' });
    escape();
    await waitFor(() => expect(edit).toHaveFocus());
    escape();
    await waitFor(() => expect(row).toHaveFocus());
  });

  it('goes to the page content when the row is gone', async () => {
    render(<Detail removes />);
    await openRow();
    fireEvent.click(screen.getByRole('button', { name: 'Hapus' }));
    await waitFor(() => expect(document.getElementById('main-content')).toHaveFocus());
  });
});
