/** Stock count: normal limits with a reason, approval of a count, and the section per warehouse (step 12). */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import i18n from '@/i18n';

const { api, toast, rights } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() },
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  rights: { bypass: true },
}));
vi.mock('@/lib/api', () => ({ default: api }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: (name: string) => name !== 'approval.bypass' || rights.bypass }));
vi.mock('@/hooks/useSettled', () => ({ useSettled: () => true }));

import { StockOpnamePage } from './StockOpnamePage';

const GKG = { itemId: 'gkg', code: 'GKG', name: 'Gabah Kering Giling', unit: 'kg', systemStock: 10_000 };
const SAK = { itemId: 'sak', code: 'SAK', name: 'Karung', unit: 'lembar', systemStock: 100 };
const REASON = 'Karung rusak karena bocor atap';
const WAREHOUSES = [
  { warehouseId: 'wh-1', code: 'GA', name: 'Gudang A', itemsNeverCounted: 0, lastCount: { id: 'so-1', opnameNumber: 'SO-1', date: '2626-03-31' }, openDraft: { id: 'd1', draftNumber: 'DSO-1' } },
  { warehouseId: 'wh-2', code: 'GB', name: 'Gudang B', itemsNeverCounted: 3, lastCount: null, openDraft: null },
];
const LINE = { ...GKG, actualStock: 9_100, expectedSystemStock: 10_000, recheckedAt: null, notes: null, reason: null as string | null, diubahOleh: 'Andi' };
const DRAFT = {
  id: 'd1', draftNumber: 'DSO-1', date: '2626-03-31', status: 'Draft', versi: 1, notes: null, lastError: null, postedOpnameId: null, warehouse: { id: 'wh-1', code: 'GA', name: 'Gudang A' },
  createdBy: 'Andi', updatedBy: null, updatedAt: '2626-03-31T03:00:00.000Z', lewatAira: false, pengajuan: null as object | null, items: [LINE],
};
let draft = DRAFT;

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(async () => {
  await i18n.changeLanguage('id');
  vi.clearAllMocks();
  rights.bypass = true;
  draft = DRAFT;
  api.get.mockImplementation(async (url: string) => {
    if (url === '/stock-opname/system-stock') return { data: { items: [GKG, SAK] } };
    if (url === '/stock-opname/shrinkage') return { data: { months: 12, reasonMin: 10, items: [{ itemId: 'gkg', ratePct: 6, basis: 'ITEM', runCount: 14, takenQty: 0, limitQty: 600 }] } };
    if (url === '/stock-opname/by-warehouse') return { data: { data: WAREHOUSES } };
    if (url === '/stock-opname/drafts/d1') return { data: draft };
    if (url === '/stock-opname/so-9') {
      return { data: { id: 'so-9', opnameNumber: 'SO-9', date: '2626-03-31', status: 'Submitted', notes: null, items: [{
        id: 'l1', systemStock: '10000', actualStock: '9100', difference: '-900', unitCost: '500', totalValue: '450000', normalQty: '-600', aboveQty: '-300', normalValue: '-300000', aboveValue: '-150000', reason: REASON,
        item: { id: 'gkg', code: 'GKG', name: GKG.name, unit: 'kg' },
      }] } };
    }
    if (url.startsWith('/warehouses')) return { data: { data: WAREHOUSES.map(({ warehouseId, code, name }, i) => ({ id: warehouseId, code, name, isDefault: i === 0 })) } };
    return { data: { data: [], total: 0, page: 1, limit: 25 } };
  });
  api.post.mockResolvedValue({ data: { id: 'so-2' } });
});
afterEach(cleanup);

function open(path: string) {
  const router = createMemoryRouter([{ path: '/stock-opname', element: <StockOpnamePage /> }], { initialEntries: [path] });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><RouterProvider router={router} /></QueryClientProvider>);
  return router;
}
const type = async (label: string, value: string) => fireEvent.change(await screen.findByLabelText(label), { target: { value } });
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));

describe('stock count: normal limit and reason', () => {
  it('shows the limit and where the rest goes, and is not posted without a reason', async () => {
    open('/stock-opname?opname=new');
    await type(`Stok aktual ${GKG.name}`, '9100');
    expect(await screen.findByText('Batas wajar 6% dari 12 bulan produksi (14 proses): 600 kg. Selisih 900 kg, 300 kg di atas batas masuk Kehilangan Persediaan.')).toBeInTheDocument();
    await press('Simpan & Proses');
    expect(toast.error).toHaveBeenCalledWith(`Isi alasan selisih di atas batas wajar: ${GKG.name}.`);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

    await type(`Alasan selisih ${GKG.name}`, REASON);
    await press('Simpan & Proses');
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('300 kg di atas batas wajar');
    await press('Ya, posting');
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
    expect(api.post.mock.calls[0][1].items).toEqual([{ itemId: 'gkg', actualStock: 9_100, expectedSystemStock: 10_000, reason: REASON }]);
  });

  it('within the limit no reason is asked; without production data the whole shortage needs one', async () => {
    open('/stock-opname?opname=new');
    await type(`Stok aktual ${GKG.name}`, '9500');
    expect(await screen.findByText(/Selisih 500 kg masuk HPP\./)).toBeInTheDocument();
    expect(screen.queryByLabelText(`Alasan selisih ${GKG.name}`)).not.toBeInTheDocument();
    await type('Stok aktual Karung', '98');
    expect(await screen.findByText(/^Belum ada data susut produksi untuk barang ini, jadi seluruh kekurangan/)).toBeInTheDocument();
    expect(screen.getByLabelText('Alasan selisih Karung')).toBeInTheDocument();
  });

  it('the detail shows both parts, their accounts and the reason', async () => {
    open('/stock-opname?opname=so-9');
    expect(await screen.findByText(/Dalam batas wajar 600 kg \(Rp\s?300\.000\): HPP/)).toBeInTheDocument();
    expect(screen.getByText(/Di atas batas 300 kg \(Rp\s?150\.000\): Kehilangan Persediaan/)).toBeInTheDocument();
    expect(screen.getByText(`Alasan: ${REASON}`)).toBeInTheDocument();
  });
});

describe('stock count: approval', () => {
  it('says before and after that the count waits, for a user without the right to post at once', async () => {
    rights.bypass = false;
    api.post.mockResolvedValue({ data: { pendingApproval: true, request: { id: 'r1' } } });
    open('/stock-opname?opname=new');
    await type(`Stok aktual ${GKG.name}`, '9999');
    await press('Simpan & Proses');
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Stok dan jurnal baru berubah setelah disetujui.');
    await press('Ya, ajukan');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Stok opname menunggu persetujuan. Stok belum berubah.'));
  });

  it('a posted draft stays open, shows that it waits and cannot be posted twice', async () => {
    draft = { ...DRAFT, items: [{ ...LINE, reason: REASON }] };
    api.post.mockImplementation(async () => {
      draft = { ...draft, pengajuan: { id: 'r1', status: 'Pending', versi: 1, notes: null, createdAt: '2626-04-01T03:00:00.000Z' } };
      return { data: { pendingApproval: true, request: { id: 'r1' } } };
    });
    const router = open('/stock-opname?tab=drafts&draft=d1');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Posting' })).toBeEnabled());
    await press('Posting');
    await press('Ya, posting');
    expect(await screen.findByText(/^Menunggu persetujuan sejak/)).toBeInTheDocument();
    expect(router.state.location.search).toBe('?tab=drafts&draft=d1');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Simpan Draft' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Posting' })).toBeDisabled();
    await type(`Alasan selisih ${GKG.name}`, `${REASON} dan hujan`);
    expect(screen.getByRole('button', { name: 'Posting' })).toBeEnabled();
  });

  it('a rejected request shows why', async () => {
    draft = { ...DRAFT, pengajuan: { id: 'r1', status: 'Rejected', versi: 1, notes: 'Hitung ulang rak 3', createdAt: '2626-04-01T03:00:00.000Z' } };
    open('/stock-opname?tab=drafts&draft=d1');
    expect(await screen.findByText('Pengajuan ditolak: Hitung ulang rak 3')).toBeInTheDocument();
  });
});

describe('stock count: differences by warehouse', () => {
  it.each([
    ['id', 'Selisih per Gudang', '3 barang berstok belum pernah dihitung.', 'Mulai opname Gudang B', 'Lanjutkan draft Gudang A'],
    ['en', 'Differences by Warehouse', '3 items in stock were never counted.', 'Start a count of Gudang B', 'Continue the draft of Gudang A'],
  ])('lists every warehouse and starts a count of the chosen one (%s)', async (language, title, never, start, proceed) => {
    await i18n.changeLanguage(language);
    const router = open('/stock-opname');
    const section = (await screen.findByRole('heading', { name: title })).closest('section')!;
    expect(within(section).getByText('SO-1')).toBeInTheDocument();
    expect(within(section).getByText(never)).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: proceed })).toBeInTheDocument();
    fireEvent.click(within(section).getByRole('button', { name: start }));
    await waitFor(() => expect(router.state.location.search).toBe('?opname=new&warehouse=wh-2'));
    await waitFor(() => expect(api.get.mock.calls.filter(([url]) => url === '/stock-opname/system-stock').map(([, c]) => c.params.warehouseId)).toEqual(['wh-2']));
  });
});
