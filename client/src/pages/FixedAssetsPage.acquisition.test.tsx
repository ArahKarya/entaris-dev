import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, user } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), user: { caps: [] as string[], edit: true } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({
  can: (_module: string, action = 'view') => action === 'view' || user.edit,
  canImport: () => user.edit,
  cap: (name: string) => user.caps.includes(name),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import FixedAssetsPage from './FixedAssetsPage';
import { stubRadixDom } from '@/components/fixed-assets/testing';

const account = { id: 'a-1', accountNumber: '1.6.4', name: 'Mesin' };
const entry = (isPosted: boolean) => ({ id: 'e-1', periodDate: '2097-04-01T00:00:00.000Z', amount: '1000000', isPosted, journalEntryId: null });
const asset = (id: string, over: object = {}) => ({
  id, assetNumber: `FA-${id}`, name: `Mesin ${id}`, category: 'Mesin', description: null, status: 'Active',
  acquisitionDate: '2097-03-15T00:00:00.000Z', acquisitionCost: '12000000', usefulLifeMonths: 12, salvageValue: '0', depreciationMethod: 'straight_line',
  accumulatedDepreciation: '0', bookValue: '12000000', assetAccount: account, depreciationAccount: account, accumulatedDepAccount: account,
  acquisitionSource: 'NEW_JOURNAL', acquisitionJournalEntry: { id: 'je-1', entryNumber: 'JV-209703-0001', date: '2097-03-15T00:00:00.000Z', status: 'Submitted' },
  depreciationEntries: [entry(false)], ...over,
});
const old = asset('lama', { acquisitionSource: 'LEGACY', acquisitionJournalEntry: null });
const fresh = asset('baru');

function open(path: string, shown: ReturnType<typeof asset>, caps: string[], edit = true) {
  Object.assign(user, { caps, edit });
  get.mockImplementation((url: string, config?: { params?: { acquisitionSource?: string } }) => {
    if (url === `/fixed-assets/${shown.id}`) return Promise.resolve({ data: shown });
    if (url === '/fixed-assets') return Promise.resolve({ data: config?.params?.acquisitionSource ? { data: [old], total: 1 } : { data: [old, fresh], total: 2 } });
    if (url === '/settings/company') return Promise.resolve({ data: null });
    return Promise.resolve({ data: [] });
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}><FixedAssetsPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}
const button = (name: string) => screen.queryByRole('button', { name });

vi.setConfig({ testTimeout: 60_000 });
beforeAll(stubRadixDom);
beforeEach(() => {
  get.mockReset();
  post.mockReset();
  post.mockResolvedValue({ data: {} });
});

describe('FixedAssetsPage: aset lama', () => {
  it('asks to confirm an old asset instead of offering its disposal', async () => {
    open('/fixed-assets?asset=lama', old, ['journal.control']);
    fireEvent.click(await screen.findByRole('button', { name: 'Pastikan aset lama' }));
    expect(button('Lepas aset')).toBeNull();
    expect(await screen.findByRole('dialog', { name: 'Pastikan aset lama' })).toBeInTheDocument();
  });

  it('without the right it only says who can confirm it', async () => {
    open('/fixed-assets?asset=lama', old, ['doc.cancel']);
    expect(await screen.findByText(/Minta pemegang hak/)).toBeInTheDocument();
    expect(button('Pastikan aset lama')).toBeNull();
    expect(button('Lepas aset')).toBeNull();
  });

  it('the register marks it, offers the CSV, and its row menu confirms instead of disposing', async () => {
    open('/fixed-assets', old, ['journal.control']);
    expect(await screen.findByText('Perlu dipastikan')).toBeInTheDocument();
    const notice = await screen.findByRole('region', { name: 'Aset lama yang belum dipastikan' });
    expect(within(notice).getByRole('button', { name: 'Pastikan lewat CSV' })).toBeInTheDocument();

    const items = async (number: string) => {
      fireEvent.keyDown(screen.getByRole('button', { name: `Aksi untuk ${number}` }), { key: 'Enter' });
      const names = (await screen.findAllByRole('menuitem')).map((i) => i.textContent);
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      return names;
    };
    expect(await items('FA-lama')).toEqual(['Lihat detail & jadwal', 'Ubah data', 'Pastikan aset lama']);
    expect(await items('FA-baru')).toEqual(['Lihat detail & jadwal', 'Ubah data', 'Lepas aset']);
  });
});

describe('FixedAssetsPage: batal pendaftaran', () => {
  it('cancels with a reason and says that the journal is voided', async () => {
    open('/fixed-assets?asset=baru', fresh, ['doc.cancel']);
    expect(await screen.findByText('Buat jurnal perolehan')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Batalkan pendaftaran' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/Jurnal JV-209703-0001 dibatalkan/)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/Alasan/), { target: { value: 'Salah harga' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Batalkan pendaftaran' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/fixed-assets/baru/cancel-registration', { reason: 'Salah harga' }));
  });

  it.each([
    ['once a month is posted', { depreciationEntries: [entry(true)] }, ['doc.cancel'], true],
    ['on a cancelled registration', { status: 'Cancelled' }, ['doc.cancel'], true],
    ['without doc.cancel', {}, ['journal.control'], true],
    ['to a viewer', {}, ['doc.cancel'], false],
  ])('is not offered %s', async (_name, over, caps, edit) => {
    open('/fixed-assets?asset=baru', asset('baru', over), caps, edit);
    expect(await screen.findByText(/[01] dari 1/)).toBeInTheDocument();
    expect(button('Batalkan pendaftaran')).toBeNull();
  });
});
