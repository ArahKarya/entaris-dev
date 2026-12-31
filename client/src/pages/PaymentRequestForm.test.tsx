import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put, delete: vi.fn(), defaults: {} } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import { PaymentRequestForm } from './PaymentRequestForm';
import { PaymentRequestDetailPage } from './PaymentRequestDetail';
import { PaymentRequestSettlementPage } from './PaymentRequestSettlement';
import { advanceDetail, duplicateVendorBill } from '@/components/payment-requests/testFixtures';
import type { PaymentRequestDetail } from '@/components/payment-requests/payment-request';

const LIST = '/payment-requests';
const OWN = { bankName: 'BCA', bankAccountNo: '1112223334', bankAccountHolder: 'Staff Keuangan', department: 'Keuangan' };
const META = {
  me: { id: 'u-1', fullName: 'Staff Keuangan', supervisor: null }, lastPayee: OWN,
  openAdvances: { count: 0, amount: 0, overdueCount: 0, overdueAmount: 0, oldestDays: 0 }, overdueDays: 14,
};
const VENDOR = duplicateVendorBill.type!;
const REIMBURSEMENT = { ...VENDOR, id: 't-rb', code: 'RB', name: 'Penggantian Biaya', kind: 'REIMBURSEMENT' as const };
const SUPPLIERS = ['CV Angkut Jaya', 'UD Gabah Lestari'].map((name, i) => ({ id: `p-${i + 1}`, name, partyType: 'Supplier', isActive: true }));
const SLOW = 30_000;

const draft = (over: Partial<PaymentRequestDetail> = {}) => advanceDetail({
  ...duplicateVendorBill, duplicateBills: [], status: 'DRAFT', submittedAt: null,
  bankName: 'BNI', bankAccountNo: '999', bankAccountHolder: 'CV Angkut Jaya',
  actions: { ...advanceDetail().actions, edit: true, submit: true }, ...over,
});
const sent = () => draft({ status: 'PENDING_FINANCE', submittedAt: '2026-12-25T03:00:00.000Z', actions: advanceDetail().actions });

/** Answers of GET by address; a function is called on every request. */
let answers: Record<string, () => unknown>;
const refuse = (status: number, error: string) => () => Promise.reject(Object.assign(new Error(error), { response: { status, data: { error } } }));
const reads = (url: string) => get.mock.calls.filter(([u]) => u === url).length;

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  [get, post, put].forEach((m) => m.mockReset());
  answers = {
    [`${LIST}/meta`]: () => META,
    [`${LIST}/pr-1`]: () => draft(),
    '/payment-request-types': () => [VENDOR, REIMBURSEMENT],
  };
  get.mockImplementation(async (url: string) => {
    if (answers[url]) return { data: await answers[url]() };
    if (url.startsWith('/parties')) return { data: { data: SUPPLIERS, total: SUPPLIERS.length } };
    return { data: [] };
  });
  post.mockResolvedValue({ data: { id: 'pr-1' } });
  put.mockResolvedValue({ data: { id: 'pr-1' } });
});

function open(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={LIST} element={<p>Daftar pengajuan</p>} />
          <Route path={`${LIST}/new`} element={<PaymentRequestForm />} />
          <Route path={`${LIST}/:id/edit`} element={<PaymentRequestForm />} />
          <Route path={`${LIST}/:id/settlement`} element={<PaymentRequestSettlementPage />} />
          <Route path={`${LIST}/:id`} element={<PaymentRequestDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function pick(combobox: RegExp, option: string) {
  fireEvent.click(await screen.findByRole('combobox', { name: combobox }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}
const box = (name: RegExp) => screen.getByRole('textbox', { name }) as HTMLInputElement;
const type = (name: RegExp, value: string) => fireEvent.change(box(name), { target: { value } });
const account = () => [box(/^Bank/).value, box(/Nomor rekening/).value, box(/Atas nama rekening/).value];
const EMPTY_ACCOUNT = ['', '', ''];
const OWN_ACCOUNT = [OWN.bankName, OWN.bankAccountNo, OWN.bankAccountHolder];

describe('the bank account follows the payee', () => {
  it('own account for the employee, empty for a Supplier, and own again when switched back', async () => {
    open(`${LIST}/new`);
    await screen.findByRole('textbox', { name: /Nomor rekening/ });
    expect(account()).toEqual(OWN_ACCOUNT);

    await pick(/Jenis/, VENDOR.name);
    expect(account()).toEqual(EMPTY_ACCOUNT);
    await pick(/^Supplier/, 'CV Angkut Jaya');
    expect(account()).toEqual(EMPTY_ACCOUNT);

    await pick(/Dibayarkan ke/, 'Karyawan (saya)');
    expect(account()).toEqual(OWN_ACCOUNT);
  }, SLOW);

  it('another Supplier empties the account typed for the first one', async () => {
    open(`${LIST}/new`);
    await pick(/Jenis/, VENDOR.name);
    type(/Nomor rekening/, '123');
    await pick(/^Supplier/, 'CV Angkut Jaya');
    expect(box(/Nomor rekening/).value).toBe('123');
    await pick(/^Supplier/, 'UD Gabah Lestari');
    expect(account()).toEqual(EMPTY_ACCOUNT);
  }, SLOW);

  it('a saved request keeps its account until the payee changes', async () => {
    open(`${LIST}/pr-1/edit`);
    await screen.findByRole('textbox', { name: /Nomor rekening/ });
    expect(account()).toEqual(['BNI', '999', 'CV Angkut Jaya']);
  }, SLOW);
});

describe('a form that cannot be loaded', () => {
  const settle = () => act(() => new Promise((resolve) => { setTimeout(resolve, 300); }));

  it.each([
    ['new', `${LIST}/new`, `${LIST}/meta`],
    ['edit', `${LIST}/pr-1/edit`, `${LIST}/pr-1`],
    ['settlement', `${LIST}/pr-1/settlement`, `${LIST}/pr-1`],
  ])('%s: says so, asks once, and opens after "Coba lagi"', async (_name, path, failing) => {
    const good = answers[failing]!;
    answers[failing] = refuse(500, 'Gagal memuat data pengajuan.');
    open(path);
    expect(await screen.findByRole('alert')).toHaveTextContent('Pengajuan gagal dimuat');
    await settle();
    expect(reads(failing)).toBe(1);

    answers[failing] = good;
    fireEvent.click(screen.getByRole('button', { name: 'Coba lagi' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(reads(failing)).toBe(2);
  }, SLOW);

  it.each(['edit', 'settlement'])('%s of a request that is not there or not visible: not found, with a way back', async (page) => {
    answers[`${LIST}/pr-1`] = refuse(404, 'Pengajuan tidak ditemukan.');
    open(`${LIST}/pr-1/${page}`);
    expect(await screen.findByRole('alert')).toHaveTextContent('Pengajuan tidak ditemukan');
    await settle();
    expect(reads(`${LIST}/pr-1`)).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Kembali ke daftar' }));
    expect(await screen.findByText('Daftar pengajuan')).toBeInTheDocument();
  }, SLOW);
});

describe('the page after "Ajukan"', () => {
  const submitButtons = () => screen.queryAllByRole('button', { name: 'Ajukan' });

  it('new request: a read of the draft that is still under way does not put "Draft" back', async () => {
    let release = () => {};
    const slowDraft = new Promise<void>((resolve) => { release = resolve; });
    let submitted = false;
    // Every read answers with the state at the time it was asked.
    answers[`${LIST}/pr-1`] = () => (submitted ? sent() : slowDraft.then(() => draft()));
    post.mockImplementation(async (url: string) => {
      if (url !== `${LIST}/pr-1/submit`) return { data: { id: 'pr-1' } };
      await waitFor(() => expect(reads(`${LIST}/pr-1`)).toBe(1));
      submitted = true;
      return { data: { id: 'pr-1', status: 'PENDING_FINANCE', submittedAt: '2026-12-25T03:00:00.000Z' } };
    });

    open(`${LIST}/new`);
    await pick(/Jenis/, REIMBURSEMENT.name);
    type(/Keperluan/, 'Bensin operasional');
    type(/Uraian baris 1/, 'Bensin');
    fireEvent.change(screen.getByLabelText('Nominal baris 1'), { target: { value: '50000' } });
    type(/Tanggal belanja baris 1/, '25/09/2026');
    // A reimbursement is not sent without its proof.
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['nota'], 'nota.pdf', { type: 'application/pdf' })] } });
    fireEvent.click(submitButtons()[0]!);
    await waitFor(() => expect(submitted).toBe(true));
    await act(async () => { release(); await slowDraft; });

    expect(await screen.findByRole('heading', { name: /PP-202612-0001/ })).toBeInTheDocument();
    await waitFor(() => expect(submitButtons()).toHaveLength(0));
    expect(screen.queryByText('Belum diajukan')).not.toBeInTheDocument();
  }, SLOW);

  it.each([
    ['the edit form', `${LIST}/pr-1/edit`],
    ['the detail page', `${LIST}/pr-1`],
  ])('%s: the status of the answer shows while the request is read again', async (_name, path) => {
    let first = true;
    answers[`${LIST}/pr-1`] = () => {
      if (!first) return new Promise(() => {});
      first = false;
      return draft();
    };
    post.mockResolvedValue({ data: { id: 'pr-1', status: 'PENDING_FINANCE', submittedAt: '2026-12-25T03:00:00.000Z' } });
    open(path);
    fireEvent.click(await screen.findByRole('button', { name: 'Ajukan' }));
    if (path === `${LIST}/pr-1`) {
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(dialog.querySelectorAll('button')[1]!);
    }
    await waitFor(() => expect(post).toHaveBeenCalledWith(...([`${LIST}/pr-1/submit`] as [string])));
    expect(await screen.findByText(/Diajukan/)).toBeInTheDocument();
    await waitFor(() => expect(submitButtons()).toHaveLength(0));
    expect(screen.queryByText('Belum diajukan')).not.toBeInTheDocument();
    expect(screen.queryByText('Draft')).not.toBeInTheDocument();
  }, SLOW);

  it('says whose request it is when it is not the user\'s own, and the status otherwise (89)', async () => {
    const store = new Map([['user', JSON.stringify({ id: 'u-2' })]]);
    vi.stubGlobal('localStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: vi.fn(), removeItem: vi.fn() });
    answers[`${LIST}/pr-1`] = () => draft({ requester: { id: 'u-1', fullName: 'Rina Uji', email: 'r@contoh.id' }, actions: advanceDetail().actions });
    open(`${LIST}/pr-1/edit`);
    expect(await screen.findByText('Pengajuan ini dibuat oleh Rina Uji. Hanya pengaju yang dapat mengubahnya.', {}, { timeout: 10_000 })).toBeInTheDocument();
    store.set('user', JSON.stringify({ id: 'u-1' }));
    answers[`${LIST}/pr-1`] = () => sent();
    cleanup();
    open(`${LIST}/pr-1/edit`);
    expect(await screen.findByText(/tidak bisa diubah lagi/, {}, { timeout: 10_000 })).toBeInTheDocument();
    vi.unstubAllGlobals();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  });
});

describe('the proof of a reimbursement', () => {
  it('is required also when the switch of its type is off, and nothing is sent without it', async () => {
    answers[`${LIST}/pr-1`] = () => draft({ type: REIMBURSEMENT, attachments: [] });
    answers['/payment-request-types'] = () => [VENDOR, { ...REIMBURSEMENT, requiresAttachment: false }];
    open(`${LIST}/pr-1/edit`);
    expect(await screen.findByText('Wajib lampiran', {}, { timeout: SLOW })).toBeInTheDocument();
    expect(screen.queryByText('Lampiran opsional')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ajukan' }));
    expect((await screen.findAllByText('Jenis pengajuan ini wajib melampirkan bukti.', {}, { timeout: SLOW })).length).toBeGreaterThan(0);
    expect([put.mock.calls, post.mock.calls]).toEqual([[], []]);
  }, SLOW);
});

describe('a refused save (audit 26)', () => {
  it('goes to the first field to fill in', async () => {
    open(`${LIST}/new`);
    await screen.findByRole('textbox', { name: /Nomor rekening/ });
    fireEvent.click(screen.getByRole('button', { name: /Simpan/ }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: /Jenis/ })).toHaveFocus());
    expect(post).not.toHaveBeenCalled();
  }, SLOW);
});
