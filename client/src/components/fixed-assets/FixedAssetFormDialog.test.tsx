import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, user } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), user: { caps: [] as string[], company: null as object | null } }));
vi.mock('@/contexts/CompanySettingsContext', () => ({ useCompanySettings: () => user.company }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: (name: string) => user.caps.includes(name) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import type { PurchaseInvoiceSource } from './acquisition';
import { FixedAssetFormDialog } from './FixedAssetFormDialog';
import { chooseOption, pick, stubRadixDom, type } from './testing';

const mapped = (id: string, accountNumber: string, accountName: string) => ({ accountId: id, accountNumber, accountName });
const MAPPINGS = {
  FIXED_ASSET: [mapped('a-asset', '1.6.4', 'Mesin')],
  ACCUM_DEPRECIATION: [mapped('a-accum', '1.7.3', 'Akumulasi Mesin')],
  DEPRECIATION_EXPENSE: [mapped('a-exp', '6.22', 'Beban Penyusutan')],
};
const journal = (id: string, over: object = {}) => ({
  id, entryNumber: `JV-${id}`, date: '2097-03-10T00:00:00.000Z', narration: 'Beli mesin', sourceType: 'MANUAL', reversedBy: null,
  items: [{ accountId: 'a-asset', debit: '120000000', credit: '0' }, { accountId: 'a-cash', debit: '0', credit: '120000000' }], ...over,
});
const question = (code: string, error: string) => ({ response: { status: 409, data: { code, error } } });

function open(purchase?: PurchaseInvoiceSource) {
  const onOpenChange = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FixedAssetFormDialog open onOpenChange={onOpenChange} purchase={purchase} />
    </QueryClientProvider>,
  );
  return onOpenChange;
}
async function fillMachine() {
  type(/Nama aset/, 'Mesin');
  type(/^Kategori/, 'Mesin');
  type(/Tanggal perolehan/, '10/03/2097');
  type(/Harga perolehan/, '120000000');
  type(/Masa manfaat/, '60');
  await pick(/^Akun aset/, /1\.6\.4/);
  await pick(/^Akun beban/, /6\.22/);
  await pick(/^Akun akumulasi/, /1\.7\.3/);
}
const save = () => screen.getByRole('button', { name: 'Simpan aset' });
const sent = (n = 0) => post.mock.calls[n][1];

vi.setConfig({ testTimeout: 60_000 });
beforeAll(stubRadixDom);
// The fixtures are dated in 2097; a date in the future would be asked about.
beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2097-12-01T05:00:00Z') }); });
afterAll(() => { vi.useRealTimers(); });

beforeEach(() => {
  user.caps = [];
  user.company = null;
  post.mockReset();
  post.mockResolvedValue({ data: {} });
  get.mockReset();
  get.mockImplementation((url: string) => {
    if (url === '/system-accounts') return Promise.resolve({ data: { mappings: MAPPINGS } });
    if (url === '/coa/flat') return Promise.resolve({ data: [{ id: 'a-cash', accountNumber: '1.1.1', name: 'Kas' }] });
    if (url === '/journals') {
      return Promise.resolve({ data: { total: 3, data: [
        journal('1'), journal('2', { sourceType: 'DEPRECIATION' }), journal('3', { reversedBy: { id: 'x', entryNumber: 'JV-x' } }),
      ] } });
    }
    return Promise.resolve({ data: [] });
  });
});

describe('FixedAssetFormDialog', () => {
  it('asks for the source, then posts a new journal against the counter account', async () => {
    const onOpenChange = open();
    await fillMachine();
    fireEvent.click(save());
    expect(await screen.findByText('Pilih sumber perolehan.')).toBeInTheDocument();
    await chooseOption(/Sumber perolehan/, 'Buat jurnal perolehan');
    expect(screen.getByLabelText(/^Harga beli tanpa PPN/)).toHaveValue('120.000.000');
    fireEvent.click(save());
    expect(await screen.findByText('Pilih akun lawan.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    await pick(/^Akun lawan/, /1\.1\.1/);
    fireEvent.click(save());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(get).toHaveBeenCalledWith('/coa/flat', { params: { rule: 'asset_acquisition_counter' } });
    expect(post).toHaveBeenCalledWith('/fixed-assets', expect.anything(), { idempotencyKey: expect.any(String) });
    expect(sent()).toMatchObject({ acquisitionSource: 'NEW_JOURNAL', counterAccountId: 'a-cash', assetAccountId: 'a-asset', depreciationAccountId: 'a-exp', accumulatedDepAccountId: 'a-accum', usefulLifeMonths: 60 });
    for (const field of ['openingAccumulated', 'remainingMonths', 'alreadyInGl', 'closedMonths']) expect(sent()).not.toHaveProperty(field);
  });

  it('PPN of a PKP company: the treatment is asked, the cost follows it, the price and PPN are sent (step 12, number 34)', async () => {
    user.company = { taxStatus: 'PKP', pkpSince: '2090-01-01', defaultVatPct: '11', sharedVatCreditPct: '60' };
    const onOpenChange = open();
    await fillMachine();
    await chooseOption(/Sumber perolehan/, 'Buat jurnal perolehan');
    await pick(/^Akun lawan/, /1\.1\.1/);
    type(/^PPN \(%\)/, '11');
    expect(screen.getByLabelText(/^PPN \(Rp\)/)).toHaveValue('13.200.000');
    expect(screen.queryByText(/^Harga perolehan Rp/)).toBeNull();
    fireEvent.click(save());
    expect(await screen.findByText('Pilih perlakuan PPN aset ini.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    await chooseOption(/Perlakuan PPN/, 'Dipakai bersama (60%)');
    expect(screen.getByText(/^Harga perolehan Rp.125\.280\.000, PPN Masukan \(1\.5\.3\) Rp.7\.920\.000/)).toBeInTheDocument();
    expect(screen.getByText(/2\.088\.000 per bulan/)).toBeInTheDocument();
    fireEvent.click(save());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(sent()).toMatchObject({ purchasePrice: 120_000_000, vatPct: 11, vatTreatment: 'SHARED' });
    for (const field of ['acquisitionCost', 'vatAmount']) expect(sent()).not.toHaveProperty(field);
  });

  it('a company that is not PKP: the PPN joins the cost without a question; a typed amount is sent as it is', async () => {
    user.company = { taxStatus: 'NON_PKP' };
    const onOpenChange = open();
    await fillMachine();
    await chooseOption(/Sumber perolehan/, 'Buat jurnal perolehan');
    await pick(/^Akun lawan/, /1\.1\.1/);
    type(/^PPN \(Rp\)/, '13199999');
    expect(screen.queryByRole('combobox', { name: /Perlakuan PPN/ })).toBeNull();
    expect(screen.getByText(/^Harga perolehan Rp.133\.199\.999/)).toHaveTextContent('tidak berstatus PKP');
    fireEvent.click(save());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(sent()).toMatchObject({ purchasePrice: 120_000_000, vatAmount: 13_199_999 });
    for (const field of ['acquisitionCost', 'vatPct', 'vatTreatment']) expect(sent()).not.toHaveProperty(field);
  });

  it('without a VAT status PPN is refused with the reason, and never called not PKP; without PPN the asset is saved', async () => {
    user.company = { taxStatus: null };
    const onOpenChange = open();
    await fillMachine();
    await chooseOption(/Sumber perolehan/, 'Buat jurnal perolehan');
    await pick(/^Akun lawan/, /1\.1\.1/);
    type(/^PPN \(Rp\)/, '13200000');
    expect(screen.getByRole('alert')).toHaveTextContent(/Status PKP perusahaan belum diisi di Pengaturan > Perusahaan/);
    expect(screen.queryByText(/tidak berstatus PKP/)).toBeNull();
    fireEvent.click(save());
    await waitFor(() => expect(save()).toBeEnabled());
    expect(post).not.toHaveBeenCalled();

    type(/^PPN \(Rp\)/, '');
    fireEvent.click(save());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(sent()).toMatchObject({ acquisitionCost: 120_000_000 });
  });

  it('links a purchase journal and answers the question about closed months; other figures ask again', async () => {
    post.mockRejectedValueOnce(question('CLOSED_MONTHS_UNDECIDED', '9 bulan ada di tahun buku tertutup.'));
    user.caps = ['journal.control'];
    const onOpenChange = open();
    await fillMachine();
    await chooseOption(/Sumber perolehan/, 'Tautkan jurnal yang sudah ada');
    fireEvent.click(screen.getByRole('combobox', { name: /Jurnal pembelian/ }));
    expect(await screen.findByRole('option', { name: /JV-1 .*120\.000\.000/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /JV-[23]/ })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /JV-1/ }));
    fireEvent.click(save());
    expect(await screen.findByText('9 bulan ada di tahun buku tertutup.')).toBeInTheDocument();
    expect(save()).toBeDisabled();

    await chooseOption(/Penyusutan bulan-bulan itu/, 'Belum dibebankan, susulkan sekarang');
    expect(save()).toBeEnabled();
    type(/Masa manfaat/, '48');
    expect(screen.queryByText('9 bulan ada di tahun buku tertutup.')).toBeNull();
    type(/Masa manfaat/, '60');
    fireEvent.click(save());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(sent(0)).not.toHaveProperty('closedMonths');
    expect(sent(1)).toMatchObject({ acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: '1', closedMonths: 'ARREARS' });
  });

  it('offers catching up only to a holder of journal.control', async () => {
    post.mockRejectedValueOnce(question('CLOSED_MONTHS_UNDECIDED', '9 bulan ada di tahun buku tertutup.'));
    open();
    await fillMachine();
    await chooseOption(/Sumber perolehan/, 'Tautkan jurnal yang sudah ada');
    await pick(/Jurnal pembelian/, /JV-1/);
    fireEvent.click(save());
    await screen.findByText('9 bulan ada di tahun buku tertutup.');
    fireEvent.keyDown(screen.getByRole('combobox', { name: /Penyusutan bulan-bulan itu/ }), { key: 'Enter' });
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Sudah dibebankan di buku besar']);
  });

  it('opening balance: figures and the state of the ledger are required, a possible duplicate must be confirmed', async () => {
    post.mockRejectedValueOnce(question('OPENING_MAY_DUPLICATE', 'Akun aset ini sudah memuat Rp 120.000.000.'));
    const onOpenChange = open();
    await fillMachine();
    await chooseOption(/Sumber perolehan/, 'Saldo awal');
    fireEvent.click(save());
    expect(await screen.findByText('Isi akumulasi penyusutan awal, 0 bila belum ada.')).toBeInTheDocument();
    expect(screen.getByText('Pilih apakah saldo awalnya sudah ada di buku besar.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    type(/Akumulasi penyusutan awal/, '48000000');
    type(/Sisa umur/, '36');
    await chooseOption(/Saldo awal di buku besar/, 'Belum ada, posting jurnal saldo awal');
    fireEvent.click(save());
    expect(await screen.findByText('Akun aset ini sudah memuat Rp 120.000.000.')).toBeInTheDocument();
    expect(save()).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /Sudah saya periksa/ }));
    fireEvent.click(save());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(sent(1)).toMatchObject({ acquisitionSource: 'OPENING', openingAccumulated: 48_000_000, remainingMonths: 36, alreadyInGl: false, confirmNotInGl: true });
  });

  it('from a Purchase Invoice: the invoice is the source, its account, date and amount are filled in', async () => {
    const onOpenChange = open({ invoiceId: 'pi-1', invoiceNumber: 'PI-209703-0001', day: '2097-03-05', assetAccountId: 'a-asset', left: 60_000_000, itemName: 'Mesin giling' });
    expect(screen.getByLabelText('Invoice Pembelian')).toHaveValue('PI-209703-0001');
    expect(screen.queryByRole('combobox', { name: /Sumber perolehan/ })).toBeNull();
    type(/^Kategori/, 'Mesin');
    type(/Masa manfaat/, '60');
    await pick(/^Akun beban/, /6\.22/);
    await pick(/^Akun akumulasi/, /1\.7\.3/);
    fireEvent.click(save());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(sent()).toMatchObject({
      name: 'Mesin giling', acquisitionSource: 'LINK_PI', acquisitionPurchaseInvoiceId: 'pi-1', acquisitionDate: '2097-03-05', acquisitionCost: 60_000_000, assetAccountId: 'a-asset',
    });
    expect(sent()).not.toHaveProperty('acquisitionJournalEntryId');
  });

  it('land: no useful life, depreciation accounts or opening accumulated depreciation', async () => {
    const onOpenChange = open();
    type(/Nama aset/, 'Kavling');
    type(/^Kategori/, 'Tanah');
    type(/Tanggal perolehan/, '10/03/2090');
    type(/Harga perolehan/, '500000000');
    await pick(/^Akun aset/, /1\.6\.4/);
    await chooseOption(/Metode penyusutan/, 'Tanpa penyusutan');
    expect(screen.queryByLabelText(/Masa manfaat/)).toBeNull();
    await chooseOption(/Sumber perolehan/, 'Saldo awal');
    expect(screen.queryByLabelText(/Akumulasi penyusutan awal/)).toBeNull();
    await chooseOption(/Saldo awal di buku besar/, 'Sudah ada, tanpa jurnal baru');
    fireEvent.click(save());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(sent()).toMatchObject({ depreciationMethod: 'none', acquisitionSource: 'OPENING', alreadyInGl: true });
    for (const field of ['usefulLifeMonths', 'depreciationAccountId', 'openingAccumulated']) expect(sent()).not.toHaveProperty(field);
  });

  it('asks about an acquisition date in the future (28)', async () => {
    open();
    await fillMachine();
    const date = screen.getByLabelText(/^Tanggal perolehan/);
    fireEvent.change(date, { target: { value: '01/03/2098' } });
    fireEvent.blur(date);
    await chooseOption(/Sumber perolehan/, 'Buat jurnal perolehan');
    await pick(/^Akun lawan/, /1\.1\.1/);
    fireEvent.click(save());
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/01 Mar 2098/);
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sudah benar, simpan' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
  });
});
