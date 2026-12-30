import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, toastSuccess, user } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), toastSuccess: vi.fn(), user: { caps: [] as string[] } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: (name: string) => user.caps.includes(name) }));
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));

import { DisposeAssetDialog } from './DisposeAssetDialog';
import type { DisposalPreview } from './disposal';
import type { FixedAssetRow } from './types';

const asset = {
  id: 'fa-1', assetNumber: 'FA-209701-0001', name: 'Mesin Uji', category: 'Mesin', status: 'Active',
  assetAccount: { accountNumber: '1.6.4', name: 'Mesin' },
  depreciationAccount: { accountNumber: '6.9', name: 'Beban Penyusutan' },
  accumulatedDepAccount: { accountNumber: '1.7.3', name: 'Akumulasi Mesin' },
} as unknown as FixedAssetRow;
const CASH = { id: 'a-cash', accountNumber: '1.1.1', name: 'Kas' };
const VAT = 'Nilai jual diisi tanpa PPN. Dr akun hasil pelepasan, Cr PPN Keluaran.';
const PREVIEW_URL = '/fixed-assets/fa-1/dispose/preview';
const DISPOSE_URL = '/fixed-assets/fa-1/dispose';
const month = (id: string, day: string) => ({ entryId: id, periodDate: `${day}T00:00:00.000Z`, amount: 1_000_000 });

type Params = { disposalAmount: number; proceedsAccountId?: string };

/** The server's answer for a machine of 100 million with 60 million accumulated depreciation. */
function answer({ disposalAmount, proceedsAccountId }: Params, over: Partial<DisposalPreview> = {}): DisposalPreview {
  const gainLoss = disposalAmount - 40_000_000;
  return {
    acquisitionCost: 100_000_000, accumulatedDepreciation: 60_000_000, bookValue: 40_000_000, gainLoss, neverChargedAmount: 0,
    lines: [
      ...(disposalAmount > 0
        ? [{ accountId: proceedsAccountId ?? null, accountNumber: proceedsAccountId ? '1.1.1' : null, accountName: proceedsAccountId ? 'Kas' : null, debit: disposalAmount, credit: 0 }]
        : []),
      { accountId: 'a-accum', accountNumber: '1.7.3', accountName: 'Akumulasi Mesin', debit: 60_000_000, credit: 0 },
      { accountId: 'a-asset', accountNumber: '1.6.4', accountName: 'Mesin', debit: 0, credit: 100_000_000 },
      { accountId: 'a-gl', accountNumber: '8.6', accountName: 'Laba/Rugi Disposisi Aset', debit: Math.max(-gainLoss, 0), credit: Math.max(gainLoss, 0) },
    ],
    items: [{ ...month('e-jan', '2097-01-01'), journalDate: '2097-02-01' }, { ...month('e-feb', '2097-02-01'), journalDate: '2097-02-01' }],
    skippedItems: [], needsAcknowledge: false, warnings: disposalAmount > 0 ? [VAT] : [], ...over,
  };
}

const withArrears: Partial<DisposalPreview> = {
  needsAcknowledge: true,
  neverChargedAmount: 2_000_000,
  skippedItems: ['2096-11-01', '2096-12-01'].map((d) => ({ ...month(d, d), code: 'DEPRECIATION_PERIOD_CLOSED', message: '' })),
};

let preview: (params: Params) => Promise<{ data: DisposalPreview }>;

function open() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DisposeAssetDialog asset={asset} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

const submitButton = () => screen.getByRole('button', { name: 'Lepas aset' });
const ready = () => waitFor(() => expect(submitButton()).toBeEnabled(), { timeout: 3000 });
/** Radix Select: opened and chosen from the keyboard (jsdom has no pointer events). */
async function chooseKind(name: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: /Jenis pelepasan/ }), { key: 'Enter' });
  fireEvent.keyDown(await screen.findByRole('option', { name }), { key: 'Enter' });
}
async function chooseAccount(name: RegExp) {
  fireEvent.click(screen.getByRole('combobox', { name: /Akun penerima hasil/ }));
  fireEvent.click(await screen.findByRole('option', { name }));
}
const typeAmount = (value: string) => fireEvent.change(screen.getByLabelText(/Nilai jual tanpa PPN/), { target: { value } });

// Role queries over the whole dialog are slow in jsdom on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
});

beforeEach(() => {
  user.caps = [];
  toastSuccess.mockReset();
  post.mockReset();
  post.mockResolvedValue({ data: { entryNumber: 'JV-209703-0001' } });
  preview = async (params) => ({ data: answer(params) });
  get.mockReset();
  get.mockImplementation((url: string, config?: { params: Params }) => {
    if (url === PREVIEW_URL) return preview(config!.params);
    if (url === '/coa/flat') return Promise.resolve({ data: [CASH] });
    return Promise.resolve({ data: { data: [], total: 0 } });
  });
});

describe('DisposeAssetDialog', () => {
  it('shows the journal, the depreciation posted with it and the VAT warning', async () => {
    open();
    await ready();
    typeAmount('50.000.000');
    const panel = screen.getByRole('region', { name: 'Pratinjau pelepasan' });
    expect(await within(panel).findByText('Laba pelepasan')).toBeInTheDocument();
    expect(within(panel).getByText('Pilih akun penerima hasil')).toBeInTheDocument();
    expect(within(panel).getByText(VAT)).toBeInTheDocument();
    expect(within(panel).getByText('8.6 Laba/Rugi Disposisi Aset')).toBeInTheDocument();
    const [january, february] = within(within(panel).getByRole('list', { name: 'Penyusutan yang ikut diposting' })).getAllByRole('listitem');
    expect(january).toHaveTextContent('Januari 2097');
    expect(january).toHaveTextContent('Dijurnal 01 Feb 2097');
    expect(february).not.toHaveTextContent('Dijurnal');
  });

  it('does not send proceeds without the account that receives them', async () => {
    const onClose = open();
    await ready();
    await chooseKind('Dijual');
    typeAmount('50.000.000');
    await ready();
    fireEvent.click(submitButton());
    expect(await screen.findByText('Pilih akun penerima hasil.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    await chooseAccount(/1\.1\.1 · Kas/);
    fireEvent.change(screen.getByLabelText(/Bukti pelepasan/), { target: { value: ' INV-77 ' } });
    await ready();
    fireEvent.click(submitButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith(
      DISPOSE_URL,
      expect.objectContaining({ kind: 'SALE', disposalAmount: 50_000_000, disposalProof: 'INV-77', proceedsAccountId: 'a-cash', acknowledgeUnposted: false }),
      { idempotencyKey: expect.any(String) },
    );
    expect(toastSuccess).toHaveBeenCalledWith(expect.stringContaining('JV-209703-0001'));
  });

  it('needs a type, proceeds for a sale, and notes for a scrapped asset', async () => {
    open();
    await ready();
    fireEvent.click(submitButton());
    expect(await screen.findByText('Pilih jenis pelepasan.')).toBeInTheDocument();
    await chooseKind('Dijual');
    expect(await screen.findByText(/Isi nilai jual/)).toBeInTheDocument();
    await chooseKind('Dibuang');
    expect(await screen.findByText('Isi keterangan.')).toBeInTheDocument();
    fireEvent.click(submitButton());
    expect(post).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Keterangan/), { target: { value: 'Rusak total' } });
    fireEvent.click(submitButton());
    await waitFor(() => expect(post).toHaveBeenCalledWith(DISPOSE_URL, expect.objectContaining({ kind: 'SCRAP', disposalAmount: 0, proceedsAccountId: null, notes: 'Rusak total' }), expect.anything()));
  });

  it('blocks the disposal until the preview answers the form on screen', async () => {
    open();
    await ready();
    let arrive: () => void = () => undefined;
    preview = (params) => new Promise((resolve) => { arrive = () => resolve({ data: answer(params) }); });
    typeAmount('30.000.000');
    expect(submitButton()).toBeDisabled();
    await waitFor(() => expect(get).toHaveBeenLastCalledWith(PREVIEW_URL, { params: expect.objectContaining({ disposalAmount: 30_000_000 }) }));
    expect(submitButton()).toBeDisabled();
    arrive();
    await ready();
    expect(screen.getByText('Rugi pelepasan')).toBeInTheDocument();
  });

  it('shows why the server refuses the disposal', async () => {
    const refusal = 'Aset lama ini belum dipastikan. Pastikan aset ini dulu, baru lepas.';
    preview = () => Promise.reject({ response: { status: 400, data: { error: refusal, code: 'ASSET_LEGACY_UNCONFIRMED' } } });
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(refusal);
    expect(submitButton()).toBeDisabled();
  });

  it('drops the refusal of a disposal once the form asks something else', async () => {
    const locked = 'Periode terkunci sampai 31 Mar 2097.';
    const tooEarly = 'Tanggal pelepasan sebelum aset diakui.';
    post.mockRejectedValue({ response: { status: 400, data: { error: locked, code: 'PERIOD_LOCKED' } } });
    open();
    await ready();
    await chooseKind('Dibuang');
    fireEvent.change(screen.getByLabelText(/Keterangan/), { target: { value: 'Rusak total' } });
    fireEvent.click(submitButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(locked);

    typeAmount('10.000.000');
    await ready();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(submitButton());
    await chooseAccount(/1\.1\.1 · Kas/);
    await ready();
    fireEvent.click(submitButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(locked);
    preview = () => Promise.reject({ response: { status: 400, data: { error: tooEarly, code: 'DISPOSAL_DATE_INVALID' } } });
    typeAmount('20.000.000');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(tooEarly), { timeout: 3000 });
    expect(screen.getByRole('alert')).not.toHaveTextContent(locked);
    expect(submitButton()).toBeDisabled();
  });

  it('lists the months never charged and needs them accepted', async () => {
    preview = async (params) => ({ data: answer(params, withArrears) });
    open();
    await ready();
    const arrears = screen.getByRole('region', { name: 'Bulan yang tidak pernah dibebankan' });
    expect(within(arrears).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      expect.stringContaining('November 2096'), expect.stringContaining('Desember 2096'),
    ]);
    expect(within(arrears).queryByRole('button', { name: 'Susulkan ke Laba Ditahan' })).toBeNull();
    expect(within(arrears).getByText(/minta pemegang hak/)).toBeInTheDocument();

    await chooseKind('Hilang');
    fireEvent.change(screen.getByLabelText(/Keterangan/), { target: { value: 'Hilang saat opname' } });
    fireEvent.click(submitButton());
    expect(await within(arrears).findByText(/Susulkan bulan ini dulu/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(within(arrears).getByRole('checkbox'));
    fireEvent.click(submitButton());
    await waitFor(() => expect(post).toHaveBeenCalledWith(DISPOSE_URL, expect.objectContaining({ kind: 'LOST', acknowledgeUnposted: true }), expect.anything()));
  });

  it('lets a holder of journal.control catch the months up, then asks for a new preview', async () => {
    user.caps = ['journal.control'];
    preview = async (params) => ({ data: answer(params, withArrears) });
    open();
    await ready();
    const refusal = 'Ada 2 bulan penyusutan yang tidak pernah dibebankan.';
    post.mockRejectedValueOnce({ response: { status: 409, data: { error: refusal, code: 'DISPOSAL_HAS_ARREARS' } } });
    await chooseKind('Hilang');
    fireEvent.change(screen.getByLabelText(/Keterangan/), { target: { value: 'Hilang saat opname' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(submitButton());
    expect(await screen.findByText(refusal)).toBeInTheDocument();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Susulkan ke Laba Ditahan' }));
    fireEvent.change(await screen.findByLabelText(/Alasan/), { target: { value: 'Belum pernah disusutkan' } });
    preview = async (params) => ({ data: answer(params) });
    post.mockResolvedValue({ data: { posted: 2 } });
    fireEvent.click(screen.getByRole('button', { name: 'Posting susulan' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(
      '/fixed-assets/fa-1/depreciation/arrears',
      { entryIds: ['2096-11-01', '2096-12-01'], counter: 'RETAINED_EARNINGS', reason: 'Belum pernah disusutkan', confirmNotInOpening: false },
      { idempotencyKey: expect.any(String) },
    ));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Bulan yang tidak pernah dibebankan' })).toBeNull());
    await ready();
    expect(screen.queryByText(refusal)).toBeNull();
  });
});
