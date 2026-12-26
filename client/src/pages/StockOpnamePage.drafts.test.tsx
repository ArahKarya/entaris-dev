/**
 * Stock count drafts on the screen (plan step 13, PR-13.B3c): save, close, open and continue keeps every
 * entry; a line whose stock moved cannot be posted before the user chose; in both languages.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import axe from 'axe-core';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import i18n from '@/i18n';

const { api, toast, rights } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() },
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  rights: { edit: true, draftOnly: false },
}));
vi.mock('@/lib/api', () => ({ default: api }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/permissions', () => ({ can: (module: string) => (rights.draftOnly ? module === 'stock_opname_draft' : rights.edit), cap: () => true }));

vi.mock('@/hooks/useSettled', () => ({ useSettled: () => true }));

import { StockOpnamePage } from './StockOpnamePage';

const ITEMS = [
  { itemId: 'gkp', code: 'GKP', name: 'Gabah Kering Panen', unit: 'Kg' },
  { itemId: 'brs', code: 'BRS', name: 'Beras', unit: 'Kg' },
];
const WAREHOUSE = { id: 'wh-1', code: 'GU', name: 'Gudang Utama', isDefault: true };

interface Line { itemId: string; actualStock: number; expectedSystemStock: number; recheckedAt?: string; diubahOleh?: string }
interface Stored { status: string; versi: number; date: string; notes: string | null; lewatAira: boolean; lines: Line[]; postedOpnameId: string | null }

/** The draft routes of the server, for one draft. */
let stored: Stored | null;
let stock: Record<string, number>;

const conflict = (code: string, error: string) => Promise.reject({ response: { status: 409, data: { code, error } } });
const moved = (l: Line) => l.expectedSystemStock !== stock[l.itemId];
const view = (d: Stored) => ({
  ...d, id: 'd1', draftNumber: 'DSO-262603-0001', date: `${d.date}T00:00:00.000Z`, lastError: null, warehouse: WAREHOUSE, createdBy: 'Andi', updatedBy: null, updatedAt: '2626-03-31T03:00:00.000Z',
  jumlahBaris: d.lines.length, items: d.lines.map((l) => ({ recheckedAt: null, notes: null, diubahOleh: 'Andi', ...l, ...ITEMS.find((i) => i.itemId === l.itemId), systemStock: stock[l.itemId], berubah: moved(l) })),
});
const put = (lines: Line[], sent: Line[] = [], gone: string[] = []) =>
  [...lines.filter((l) => !gone.includes(l.itemId) && !sent.some((s) => s.itemId === l.itemId)), ...sent];

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(async () => {
  await i18n.changeLanguage('id');
  vi.clearAllMocks();
  rights.edit = true;
  rights.draftOnly = false;
  stored = null;
  stock = { gkp: 10000, brs: 500 };
  api.get.mockImplementation(async (url: string) => {
    if (url === '/stock-opname/drafts/d1') return { data: view(stored!) };
    if (url === '/stock-opname/drafts') return { data: { data: stored?.status === 'Draft' ? [view(stored)] : [], total: stored ? 1 : 0, page: 1, limit: 25 } };
    if (url === '/stock-opname/system-stock') return { data: { items: ITEMS.map((i) => ({ ...i, systemStock: stock[i.itemId] })) } };
    if (url.startsWith('/warehouses')) return { data: { data: [WAREHOUSE] } };
    return { data: { data: [], total: 0, page: 1, limit: 25 } };
  });
  api.post.mockImplementation(async (url: string, body: { date: string; notes: string | null; versi: number; items: (Line & { systemStock: number })[] }) => {
    if (url === '/stock-opname/drafts') {
      stored = { status: 'Draft', versi: 1, date: body.date, notes: body.notes, lewatAira: false, lines: body.items, postedOpnameId: null };
      return { data: view(stored) };
    }
    if (body.versi !== stored!.versi) return conflict('OPNAME_DRAFT_CHANGED', 'berubah');
    if (url.endsWith('/recheck')) {
      const lines = body.items.map((i) => ({ ...stored!.lines.find((l) => l.itemId === i.itemId)!, expectedSystemStock: i.systemStock, recheckedAt: '2626-04-01T00:00:00.000Z' }));
      stored = { ...stored!, versi: stored!.versi + 1, lines: put(stored!.lines, lines) };
      return { data: view(stored) };
    }
    if (stored!.lines.some(moved)) return conflict('OPNAME_DRAFT_RECHECK_REQUIRED', 'Stok sistem 1 item berubah sejak dihitung.');
    stored = { ...stored!, status: 'Posted', versi: stored!.versi + 1, postedOpnameId: 'so-1' };
    return { data: { id: 'so-1' } };
  });
  api.patch.mockImplementation(async (_url: string, body: { versi: number; date?: string; notes?: string; items?: Line[]; hapusItemIds?: string[] }) => {
    if (body.versi !== stored!.versi) return conflict('OPNAME_DRAFT_CHANGED', 'berubah');
    stored = { ...stored!, versi: stored!.versi + 1, date: body.date ?? stored!.date, notes: body.notes ?? stored!.notes, lines: put(stored!.lines, body.items, body.hapusItemIds) };
    return { data: view(stored) };
  });
});
afterEach(cleanup);

function open(path: string) {
  const router = createMemoryRouter([{ path: '/stock-opname', element: <StockOpnamePage /> }], { initialEntries: [path] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
  return { router, container };
}
const openDraft = (over: Partial<Stored> = {}) => {
  stored = { status: 'Draft', versi: 4, date: '2626-03-31', notes: null, lewatAira: true, postedOpnameId: null, lines: [{ itemId: 'gkp', actualStock: 9990, expectedSystemStock: 10000 }], ...over };
  return open('/stock-opname?tab=drafts&draft=d1');
};
const cell = (name: string) => screen.findByLabelText<HTMLInputElement>(`Stok aktual ${name}`);
const type = async (name: string, value: string) => fireEvent.change(await cell(name), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const postAndConfirm = async () => {
  press('Posting');
  fireEvent.click(await screen.findByRole('button', { name: 'Ya, posting' }));
};
const saved = () => waitFor(() => expect(toast.success).toHaveBeenLastCalledWith('Draft opname disimpan.'));
const posts = () => api.post.mock.calls.filter(([url]) => url.endsWith('/post'));

describe('stock count drafts', () => {
  it('save, close, open and continue: every entry is still there', async () => {
    const { router } = open('/stock-opname?opname=new');
    await type('Gabah Kering Panen', '9990.5');
    fireEvent.change(screen.getByLabelText(/Catatan/), { target: { value: 'rak depan' } });
    press('Simpan Draft');
    await waitFor(() => expect(router.state.location.search).toBe('?tab=drafts&draft=d1'));

    await screen.findByRole('heading', { name: 'Draft Opname DSO-262603-0001' });
    await type('Beras', '0');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Simpan Draft' })).toBeEnabled());
    press('Simpan Draft');
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch.mock.calls[0][1]).toEqual({ versi: 1, items: [{ itemId: 'brs', actualStock: 0, expectedSystemStock: 500 }] });
    await saved();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kembali' })).toBeEnabled());
    press('Kembali');

    fireEvent.click(await screen.findByRole('button', { name: 'DSO-262603-0001' }));
    expect((await cell('Gabah Kering Panen')).value).toBe('9.990,5');
    expect((await cell('Beras')).value).toBe('0');
    expect(screen.getByLabelText(/Catatan/)).toHaveValue('rak depan');

    await postAndConfirm();
    await waitFor(() => expect(router.state.location.search).toBe('?opname=so-1'));
    expect(posts()).toEqual([['/stock-opname/drafts/d1/post', { versi: 2 }]]);
  });

  it('a role with only the draft right saves a count as a draft and never sees posting or the posted counts (32)', async () => {
    rights.draftOnly = true;
    const { router } = open('/stock-opname');
    expect(await screen.findByRole('tab', { name: 'Draft' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    fireEvent.click(screen.getAllByRole('button', { name: /Buat|Opname Baru|Mulai/ })[0]);
    await type('Gabah Kering Panen', '9990');
    expect(screen.queryByRole('button', { name: /Posting/ })).toBeNull();
    expect(screen.getByText(/disimpan sebagai draf/)).toBeInTheDocument();
    press('Simpan Draft');
    await waitFor(() => expect(router.state.location.search).toBe('?tab=drafts&draft=d1'));
    await screen.findByRole('heading', { name: 'Draft Opname DSO-262603-0001' });
    expect(screen.queryByRole('button', { name: /Posting/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Simpan Draft' })).toBeInTheDocument();
    expect(api.get.mock.calls.map(([url]) => url)).not.toContain('/stock-opname');
  });

  it('a moved line shows both stocks and cannot be posted before the user chose', async () => {
    stock = { gkp: 9000, brs: 500 };
    openDraft();
    expect(await screen.findByText('Dihitung 9.990 saat stok sistem 10.000. Stok sistem sekarang 9.000.')).toBeInTheDocument();
    expect(screen.getByText('diisi lewat AIRA')).toBeInTheDocument();
    press('Posting');
    expect(toast.error).toHaveBeenCalledWith('Belum bisa diposting: 1 baris yang stoknya berubah belum dipilih.');
    expect(api.post).not.toHaveBeenCalled();
    // Only the lines to decide are left on the screen.
    expect(screen.queryByText('Beras')).not.toBeInTheDocument();

    press('Hitungan Gabah Kering Panen tetap benar');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/stock-opname/drafts/d1/recheck', { versi: 4, items: [{ itemId: 'gkp', systemStock: 9000 }] }));
    await waitFor(() => expect(screen.queryByText(/Dihitung 9.990 saat/)).not.toBeInTheDocument());
    expect(screen.getByText('Dihitung oleh Andi')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Posting' })).toBeEnabled());
    await postAndConfirm();
    await waitFor(() => expect(posts()).toEqual([['/stock-opname/drafts/d1/post', { versi: 5 }]]));
  });

  it('counting a moved line again: blocked until the new count is typed, then saved and posted', async () => {
    stock = { gkp: 9000, brs: 500 };
    openDraft();
    await screen.findByText(/Stok sistem sekarang 9.000/);
    press('Hitung ulang Gabah Kering Panen');
    expect(await cell('Gabah Kering Panen')).toHaveValue('');
    expect(await cell('Gabah Kering Panen')).toHaveFocus();
    press('Posting');
    expect(api.post).not.toHaveBeenCalled();
    await type('Gabah Kering Panen', '8995');
    await postAndConfirm();
    await waitFor(() => expect(posts()).toEqual([['/stock-opname/drafts/d1/post', { versi: 5 }]]));
    expect(api.patch.mock.calls[0][1]).toEqual({ versi: 4, items: [{ itemId: 'gkp', actualStock: 8995, expectedSystemStock: 9000 }] });
  });

  it('asks before posting, naming what changes (63)', async () => {
    openDraft();
    await type('Beras', '5');
    press('Posting');
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('500 → 5 Kg');
    expect(dialog).toHaveTextContent('-495 Kg');
    expect(api.patch).not.toHaveBeenCalled();
    expect(posts()).toEqual([]);
    expect((await axe.run(dialog, { rules: { 'color-contrast': { enabled: false } } })).violations).toEqual([]);
  });

  it('stock that moves while the draft is open stops the posting and marks the line', async () => {
    openDraft();
    await cell('Beras');
    stock = { gkp: 9000, brs: 500 };
    await postAndConfirm();
    expect(await screen.findByText(/Dihitung 9.990 saat stok sistem 10.000/)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('Stok sistem 1 item berubah sejak dihitung.');
    expect(stored!.status).toBe('Draft');
  });

  it('a draft someone else changed meanwhile: their lines come in, what was typed stays, nothing is posted', async () => {
    openDraft();
    await type('Gabah Kering Panen', '9980');
    stored = { ...stored!, versi: 5, lines: [{ itemId: 'gkp', actualStock: 9970, expectedSystemStock: 10000, diubahOleh: 'Budi' }, { itemId: 'brs', actualStock: 498, expectedSystemStock: 500 }] };
    await postAndConfirm();
    expect(await screen.findByText('Budi mengubah baris ini menjadi 9.970. Isian Anda menggantikannya saat disimpan.')).toBeInTheDocument();
    expect([(await cell('Gabah Kering Panen')).value, (await cell('Beras')).value]).toEqual(['9.980', '498']);
    expect(posts()).toEqual([]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Simpan Draft' })).toBeEnabled());
    press('Simpan Draft');
    await saved();
    expect(stored!.lines.map((l) => l.actualStock).sort()).toEqual([498, 9980]);
  });

  it('without the right to edit, and once posted, a draft is only read', async () => {
    rights.edit = false;
    openDraft();
    expect(await screen.findByText('Gabah Kering Panen')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Simpan Draft' })).not.toBeInTheDocument();
    cleanup();
    rights.edit = true;
    openDraft({ status: 'Posted', postedOpnameId: 'so-1' });
    expect(await screen.findByRole('link', { name: 'Buka stok opname' })).toHaveAttribute('href', '/stock-opname?opname=so-1');
    expect(screen.queryByLabelText('Stok aktual Gabah Kering Panen')).not.toBeInTheDocument();
  });

  it('discards a draft from the list only after a confirmation, naming the version on the screen', async () => {
    stored = { status: 'Draft', versi: 4, date: '2626-03-31', notes: null, lewatAira: true, postedOpnameId: null, lines: [] };
    const { container } = open('/stock-opname?tab=drafts');
    expect(await screen.findByText('diisi lewat AIRA')).toBeInTheDocument();
    expect((await axe.run(container, { rules: { 'color-contrast': { enabled: false } } })).violations).toEqual([]);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Aksi untuk DSO-262603-0001' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Buang draft' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(api.delete).not.toHaveBeenCalled();
    api.delete.mockResolvedValue({ data: {} });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Buang draft' }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/stock-opname/drafts/d1', { params: { versi: 4 } }));
  });

  it.each(['id', 'en'])('has a text for everything and no accessibility violations (%s)', async (language) => {
    await i18n.changeLanguage(language);
    stock = { gkp: 9000, brs: 500 };
    const { container } = openDraft();
    await screen.findByRole('button', { name: language === 'id' ? 'Hitung ulang Gabah Kering Panen' : 'Count Gabah Kering Panen again' });
    expect(container.textContent).not.toMatch(/opnameDraft\.|stockOpnameCountForm\.|\{\{/);
    expect((await axe.run(container, { rules: { 'color-contrast': { enabled: false } } })).violations).toEqual([]);
  });
});

describe('stock count drafts: a count that cannot be read (2)', () => {
  const stillThere = async () => {
    await new Promise((r) => setTimeout(r, 20));
    expect(api.patch).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
    expect(stored!.lines).toContainEqual(expect.objectContaining({ itemId: 'gkp', actualStock: 9990 }));
  };

  it('a saved count is not deleted when the search hides the item', async () => {
    openDraft();
    await type('Gabah Kering Panen', '1.190.5');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Beras' } });
    await type('Beras', '490');
    press('Simpan Draft');
    press('Posting');
    await stillThere();
    expect(await cell('Gabah Kering Panen')).toHaveValue('1.190.5');
  });

  it('keeps the row next to the changed items', async () => {
    stock = { gkp: 10000, brs: 480 };
    openDraft({ lines: [{ itemId: 'gkp', actualStock: 9990, expectedSystemStock: 10000 }, { itemId: 'brs', actualStock: 490, expectedSystemStock: 500 }] });
    await type('Gabah Kering Panen', '1.190.5');
    press('Tampilkan baris itu saja');
    expect(await cell('Gabah Kering Panen')).toHaveValue('1.190.5');
  });

  it.each([['id', /Gabah Kering Panen tidak terbaca/], ['en', /Gabah Kering Panen cannot be read/]])(
    '"the count still holds" on another item does not save it either, after the date changed (%s)',
    async (language, message) => {
      await i18n.changeLanguage(language);
      stock = { gkp: 10000, brs: 480 };
      openDraft({ lines: [{ itemId: 'gkp', actualStock: 9990, expectedSystemStock: 10000 }, { itemId: 'brs', actualStock: 490, expectedSystemStock: 500 }] });
      const keep = language === 'id' ? 'Hitungan Beras tetap benar' : 'Count of Beras is still right';
      await screen.findByRole('button', { name: keep });
      fireEvent.change(document.querySelector('input[type="date"]')!, { target: { value: '2626-03-30' } });
      await screen.findByRole('button', { name: keep });
      fireEvent.change(screen.getByLabelText(/Gabah Kering Panen/, { selector: 'input' }), { target: { value: language === 'id' ? '1.190.5' : '1,190,5' } });
      press(keep);
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(message)));
      await stillThere();
    },
  );
});
