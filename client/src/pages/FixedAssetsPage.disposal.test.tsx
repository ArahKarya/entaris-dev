import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, downloadExcel, user } = vi.hoisted(() => ({ downloadExcel: vi.fn(), get: vi.fn(), post: vi.fn(), user: { caps: [] as string[], edit: true } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/exportExcel', () => ({ downloadExcel }));
vi.mock('@/lib/permissions', () => ({
  can: (_module: string, action = 'view') => action === 'view' || user.edit,
  canImport: () => user.edit,
  cap: (name: string) => user.caps.includes(name),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/fixed-assets/FixedAssetRegister', () => ({ FixedAssetRegister: () => null }));

import FixedAssetsPage from './FixedAssetsPage';

const account = { accountNumber: '1.7.3', name: 'Akumulasi Mesin' };
const active = {
  id: 'fa-1', assetNumber: 'FA-1', name: 'Mesin Uji', category: 'Mesin', description: null, status: 'Active',
  acquisitionDate: '2020-11-15T00:00:00.000Z', acquisitionCost: '12000000', usefulLifeMonths: 12, salvageValue: '0',
  depreciationMethod: 'straight_line', accumulatedDepreciation: '0', bookValue: '12000000',
  assetAccount: account, depreciationAccount: account, accumulatedDepAccount: account,
  depreciationEntries: ['2020-12-01', '2021-01-01'].map((d) => ({ id: d, periodDate: `${d}T00:00:00.000Z`, amount: '1000000', isPosted: false, journalEntryId: null })),
};
const disposed = {
  ...active, status: 'Disposed', disposalDate: '2021-03-10T00:00:00.000Z', disposalAmount: '5000000', disposalKind: 'SALE', disposalNotes: null,
  disposalJournalEntry: { id: 'je-1', entryNumber: 'JV-202103-0001', date: '2021-03-10T00:00:00.000Z', status: 'Submitted' },
  proceedsAccount: { accountNumber: '1.1.1', name: 'Kas' }, buyerParty: { id: 'p-1', name: 'CV Pembeli' },
};
const years = [
  { id: 'fy-20', name: '2020', startDate: '2020-01-01T00:00:00.000Z', endDate: '2020-12-31T00:00:00.000Z', isClosed: true },
  { id: 'fy-21', name: '2021', startDate: '2021-01-01T00:00:00.000Z', endDate: '2021-12-31T00:00:00.000Z', isClosed: false },
];

function open(asset: object, caps: string[], edit = true, params = '') {
  Object.assign(user, { caps, edit });
  get.mockImplementation((url: string) => {
    if (url === '/fixed-assets/fa-1') return Promise.resolve({ data: asset });
    if (url === '/fiscal-years') return Promise.resolve({ data: years });
    return Promise.resolve({ data: { openingCutover: null } });
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/fixed-assets?asset=fa-1${params}`]}>
        <FixedAssetsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.findByText(/0 dari 2/);
}
const catchUp = () => screen.queryByRole('button', { name: 'Susulkan ke Laba Ditahan' });
const cancelDisposal = () => screen.queryByRole('button', { name: 'Batalkan pelepasan' });

vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});

describe('FixedAssetsPage: susulan', () => {
  it('offers the month of the closed year to a holder of journal.control', async () => {
    await open(active, ['journal.control']);
    fireEvent.click(await screen.findByRole('button', { name: 'Susulkan ke Laba Ditahan' }));
    expect(await screen.findByRole('checkbox', { name: /Desember 2020/ })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /Januari 2021/ })).toBeNull();

    post.mockResolvedValue({ data: { posted: 1 } });
    fireEvent.change(screen.getByLabelText(/Alasan/), { target: { value: 'Terlambat didaftarkan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Posting susulan' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/fixed-assets/fa-1/depreciation/arrears', expect.objectContaining({ entryIds: ['2020-12-01'] }), expect.anything()));
  });

  it('does not offer it without the right', async () => {
    await open(active, ['doc.cancel']);
    expect(catchUp()).toBeNull();
    expect(get).not.toHaveBeenCalledWith('/fiscal-years');
  });

  it('does not offer it to a viewer', async () => {
    await open(active, ['journal.control', 'doc.cancel'], false);
    expect(catchUp()).toBeNull();
    expect(get).not.toHaveBeenCalledWith('/fiscal-years');
  });
});

describe('FixedAssetsPage: pelepasan', () => {
  it('shows the disposal with its journal and cancels it with a reason', async () => {
    post.mockResolvedValue({ data: {} });
    await open(disposed, ['doc.cancel']);
    expect(screen.getByRole('link', { name: /JV-202103-0001/ })).toHaveAttribute('href', '/gl?q=JV-202103-0001');
    for (const text of ['Dijual', '1.1.1 · Kas', 'CV Pembeli']) expect(screen.getByText(text)).toBeInTheDocument();

    fireEvent.click(cancelDisposal()!);
    fireEvent.change(await screen.findByLabelText(/Alasan/), { target: { value: 'Salah nilai jual' } });
    fireEvent.click(cancelDisposal()!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/fixed-assets/fa-1/dispose/cancel', { reason: 'Salah nilai jual' }));
  });

  it('hides the cancellation without doc.cancel', async () => {
    await open(disposed, ['journal.control']);
    expect(cancelDisposal()).toBeNull();
  });

  it('says when an old disposal has no journal, and does not offer to cancel it', async () => {
    await open({ ...disposed, disposalJournalEntry: null }, ['doc.cancel']);
    expect(screen.getByText(/dilepas tanpa jurnal/)).toBeInTheDocument();
    expect(cancelDisposal()).toBeNull();
  });
});

describe('FixedAssetsPage: ekspor', () => {
  it('asks the server for the file with the filters and the order of the list (73)', async () => {
    await open(active, [], true, '&category=Mesin&sort=-bookValue');
    fireEvent.click(screen.getByRole('button', { name: 'Ekspor Excel', hidden: true }));
    await waitFor(() => expect(downloadExcel).toHaveBeenCalledWith(
      '/fixed-assets/export', { category: 'Mesin', sort: '-bookValue' }, expect.stringMatching(/^fixed-assets-\d{4}-\d\d-\d\d$/),
    ));
    expect(get).not.toHaveBeenCalledWith('/fixed-assets', expect.anything());
  });
});
