import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put: vi.fn() } }));

import ApprovalPanel, { type ApprovalRequest } from './ApprovalPanel';

// The inbox lists every type, but only some can be reopened from it: a NeedsRevision request of
// another type must not show a resubmit button that does nothing.

const request = (id: string, documentType: string): ApprovalRequest => ({
  id,
  documentType,
  documentId: null,
  documentNumber: null,
  status: 'NeedsRevision',
  amount: 1000,
  payload: {},
  notes: 'perbaiki qty',
  requestedBy: 'u1',
  requester: { fullName: 'Staf Gudang', role: 'Accountant' },
  decidedAt: null,
  createdAt: '2026-11-20T01:00:00.000Z',
});

/** The confirm button of the question opens inactive (second tap of a double tap). */
const confirmReady = (confirm: HTMLElement) => waitFor(() => expect(confirm).toBeEnabled(), { timeout: 3000 });

async function confirmApprove() {
  const confirm = within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Setuju' });
  await confirmReady(confirm);
  fireEvent.click(confirm);
}

beforeEach(() => {
  // The panel reads the current user id from localStorage, which this test environment does not provide.
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'u1' }) : null), setItem: vi.fn(), removeItem: vi.fn() });
  get.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === '/approvals/requests') return { data: [request('req-ret', 'PurchaseReturn'), request('req-pi', 'PurchaseInvoice')] };
    return { data: [] };
  });
});

describe('ApprovalPanel resubmitTypes', () => {
  it('shows the resubmit action only on the types the page can reopen', async () => {
    const onResubmit = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ApprovalPanel onResubmit={onResubmit} resubmitTypes={['PurchaseReturn']} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Perlu Revisi' }));

    const buttons = await screen.findAllByRole('button', { name: /Ubah & Ajukan Ulang/ });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(onResubmit).toHaveBeenCalledWith(expect.objectContaining({ id: 'req-ret' }));
  });
});

// E7-R2: a decider never sees decision buttons on their own request nor on one that waits for another
// role; a super-admin's own request asks for a reason of >= 10 characters, sent as the note.
describe('ApprovalPanel decision buttons', () => {
  const pending = (id: string, requestedBy: string, requiredRole: string | null = null): ApprovalRequest => ({
    ...request(id, 'PurchaseOrder'),
    status: 'Pending',
    notes: null,
    requestedBy,
    requiredRole,
  });

  function stubUser(user: Record<string, unknown>) {
    vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify(user) : null), setItem: vi.fn(), removeItem: vi.fn() });
  }

  function renderPanel(rows: ApprovalRequest[], context: Record<string, unknown> = {}) {
    get.mockImplementation(async (url: string) => ({ data: url === '/approvals/requests' ? [...rows] : url.endsWith('/context') ? context : [] }));
    post.mockReset();
    post.mockResolvedValue({ data: {} });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ApprovalPanel />
      </QueryClientProvider>,
    );
  }

  const decider = { id: 'u-acc', role: 'Accountant', permissions: { approvals: { view: true, edit: true } }, caps: ['approval.decide'] };

  it('hides the buttons on the decider\'s own request and on one waiting for another role', async () => {
    stubUser(decider);
    renderPanel([pending('own', 'u-acc'), pending('dir', 'u-staff', 'Direktur'), pending('mine', 'u-staff', 'Accountant')]);
    await screen.findByText('Pengajuan Anda: diputus oleh orang lain.');
    expect(screen.getByText('Menunggu keputusan peran Direktur.')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Setuju/ })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /Tolak/ })).toHaveLength(1);
  });

  it('lets the requester withdraw an own waiting request after a confirmation, and nobody else', async () => {
    stubUser(decider);
    renderPanel([pending('own', 'u-acc'), pending('other', 'u-staff'), { ...pending('done', 'u-acc'), status: 'Approved' }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Tarik' }));
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Tarik' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/approvals/requests/own/withdraw', {}));
  });

  it('58: a decision makes the sales return and Invoice pages read their lists again', async () => {
    stubUser(decider);
    get.mockImplementation(async (url: string) => ({ data: url === '/approvals/requests' ? [{ ...pending('ret', 'u-staff'), documentType: 'SalesReturn' }] : [] }));
    post.mockReset();
    post.mockResolvedValue({ data: {} });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const keys = [['sales-returns', 'waiting'], ['sales-returns', 'list', {}], ['sales-invoices', 'list', {}], ['sales-invoice-detail', 'si-1'], ['delivery-orders', 'list', {}], ['delivery-orders-pending', 'p-1']];
    keys.forEach((key) => qc.setQueryData(key, {}));
    render(<QueryClientProvider client={qc}><ApprovalPanel /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /Setuju/ }));
    await confirmApprove();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(keys.filter((key) => !qc.getQueryState(key)?.isInvalidated)).toEqual([]));
  });

  it('taking back an AIRA request that already ran shows what the server says about it', async () => {
    stubUser(decider);
    renderPanel([{ ...pending('own', 'u-acc'), documentType: 'ai_tool:pay_record' }]);
    const message = 'Permintaan ini sudah dijalankan dan tercatat (PAY-9). Jangan mengajukannya lagi.';
    post.mockResolvedValue({ data: { ok: true, status: 'Withdrawn', alreadyRan: true, message } });
    const warned = vi.spyOn(toast, 'warning');
    fireEvent.click(await screen.findByRole('button', { name: 'Tarik' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Tarik' }));
    await waitFor(() => expect(warned).toHaveBeenCalledWith(expect.stringContaining(message)));
    warned.mockRestore();
  });

  it('shows no buttons without the approvals edit right', async () => {
    stubUser({ ...decider, permissions: { approvals: { view: true, edit: false } } });
    renderPanel([pending('a', 'u-staff')]);
    await screen.findByText('Purchase Order');
    expect(screen.queryByRole('button', { name: /Setuju/ })).not.toBeInTheDocument();
  });

  it('shows no amount, not Rp 0, on a request whose document its requester may not open', async () => {
    stubUser(decider);
    renderPanel([{ ...pending('hidden', 'u-acc'), documentId: 'po-1', payload: null, amount: null }]);
    expect(await screen.findByText('-')).toBeInTheDocument();
    expect(screen.queryByText('Rp 0')).not.toBeInTheDocument();
  });

  // PR-13.C1b: the approver reads that an agent submitted it, and what changed since.
  it('tells where a request of an agent comes from, and approves it unless an option holds it', async () => {
    stubUser(decider);
    renderPanel([
      { ...pending('warned', 'u-staff'), via: 'mcp', originWarnings: [{ code: 'token_dicabut' }], originHeld: false },
      { ...pending('held', 'u-staff'), via: 'mcp', originWarnings: [{ code: 'aira_mati' }], originHeld: true },
      { ...pending('screen', 'u-staff'), via: null, originWarnings: [], originHeld: false },
    ]);
    expect(await screen.findAllByText('Diajukan lewat AIRA')).toHaveLength(2);
    expect(screen.getByText('Token AIRA yang mengajukan ini sudah dicabut.')).toBeInTheDocument();
    expect(screen.getByText(/Belum bisa disetujui karena pengaman/)).toBeInTheDocument();
    const [warned, held, fromScreen] = screen.getAllByRole('button', { name: /Setuju/ });
    expect([warned, held, fromScreen].map((b) => (b as HTMLButtonElement).disabled)).toEqual([false, true, false]);
    expect(screen.getAllByRole('button', { name: /Tolak/ }).every((b) => !(b as HTMLButtonElement).disabled)).toBe(true);
    fireEvent.click(warned);
    await confirmApprove();
    await waitFor(() => expect(post).toHaveBeenCalledWith('/approvals/requests/warned/approve', { notes: '' }));
  });

  // Audit #13: a click in the list approved at once, and a second click landed on the row that moved up.
  it('asks first, with the kind, the party and the amount', async () => {
    stubUser(decider);
    renderPanel([{ ...pending('po-1', 'u-staff'), documentNumber: 'PO-2026-001', amount: 1_250_000.5 }], { partyName: 'CV Sekam Jaya' });
    // Screen check L1: the card shows the amount as the question does, with 2 decimals.
    expect(await screen.findByText('Rp 1.250.000,50')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Setuju/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText('CV Sekam Jaya')).toBeInTheDocument();
    expect(within(dialog).getByText('Purchase Order')).toBeInTheDocument();
    expect(within(dialog).getByText('PO-2026-001')).toBeInTheDocument();
    expect(within(dialog).getByText(/1\.250\.000,50/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Batal' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(post).not.toHaveBeenCalled();
  });

  it('a second click approves nothing else, also when the next request moved up', async () => {
    stubUser(decider);
    const rows = [pending('first', 'u-staff'), pending('second', 'u-staff')];
    renderPanel(rows);
    let finish = () => {};
    post.mockImplementation(() => new Promise((resolve) => { finish = () => { rows.shift(); resolve({ data: {} }); }; }));
    fireEvent.click((await screen.findAllByRole('button', { name: /Setuju/ }))[0]);
    const dialog = await screen.findByRole('alertdialog');
    const confirm = within(dialog).getByRole('button', { name: 'Setuju' });
    await confirmReady(confirm);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toBeDisabled());
    finish();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Setuju/ })).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: /Setuju/ }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(post.mock.calls.map(([url]) => url)).toEqual(['/approvals/requests/first/approve']);
  });

  // On a phone the dialog can open with its button right over the pressed one.
  it('a second tap on the spot of the list button does not approve, each time the question opens', async () => {
    stubUser(decider);
    renderPanel([pending('po-1', 'u-staff')]);
    for (let round = 0; round < 2; round += 1) {
      fireEvent.click(await screen.findByRole('button', { name: /Setuju/ }));
      const dialog = await screen.findByRole('alertdialog');
      await within(dialog).findByText('Pihak tidak diketahui');
      const confirm = within(dialog).getByRole('button', { name: 'Setuju' });
      await new Promise((r) => setTimeout(r, 700));
      fireEvent.click(confirm);
      expect(post).not.toHaveBeenCalled();
      await confirmReady(confirm);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Batal' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    }
  });

  it('says plainly that an amount or a party is not known, and when there is no amount', async () => {
    stubUser(decider);
    renderPanel([
      { ...pending('unknown', 'u-staff'), documentType: 'ai_tool:pay_record', amount: null, amountState: 'tidak_diketahui', payload: { confirm: 'Catat pembayaran' } },
      { ...pending('sj', 'u-staff'), documentType: 'DeliveryOrder', amount: 0, documentNumber: 'Surat Jalan (menunggu approval, stok minus)' },
    ]);
    const [unknown, note] = await screen.findAllByRole('button', { name: /Setuju/ });
    fireEvent.click(unknown);
    let dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Catat pembayaran')).toBeInTheDocument();
    expect(within(dialog).getByText('Nilai tidak diketahui')).toBeInTheDocument();
    expect(await within(dialog).findByText('Pihak tidak diketahui')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Batal' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    fireEvent.click(note);
    dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Tanpa nilai rupiah')).toBeInTheDocument();
    expect(within(dialog).queryByText(/Rp/)).not.toBeInTheDocument();
    expect(within(dialog).getByText('Stok minus')).toBeInTheDocument();
    expect(within(dialog).queryByText(/menunggu approval/)).not.toBeInTheDocument();
  });

  it('a stock count has no party row, not "party unknown" (screen check L6)', async () => {
    stubUser(decider);
    renderPanel([{ ...pending('so', 'u-staff'), documentType: 'StockOpname', amount: 5_938_754.06 }]);
    fireEvent.click(await screen.findByRole('button', { name: /Setuju/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Rp 5.938.754,06')).toBeInTheDocument();
    expect(within(dialog).queryByText('Pihak tidak diketahui')).toBeNull();
    expect(within(dialog).queryByText('Pihak')).toBeNull();
  });

  it('keeps the question open with a refusal, and reads the list again', async () => {
    stubUser(decider);
    renderPanel([pending('po-1', 'u-staff')]);
    post.mockRejectedValue(Object.assign(new Error('400'), { response: { data: { error: 'Stok tidak cukup.' } } }));
    const failed = vi.spyOn(toast, 'error');
    fireEvent.click(await screen.findByRole('button', { name: /Setuju/ }));
    await confirmApprove();
    await waitFor(() => expect(failed).toHaveBeenCalledWith('Stok tidak cukup.'));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    await waitFor(() => expect(get.mock.calls.filter(([url]) => url === '/approvals/requests').length).toBeGreaterThan(1));
    failed.mockRestore();
  });

  // PR-13.A2: asking for an edit always leads somewhere. A type that cannot be sent in again is closed.
  it.each([
    ['PurchaseInvoice', /Pengajuan dikembalikan agar staf/, {}, 'Dikembalikan ke staf untuk revisi.'],
    ...['ai_tool:pay_record', 'SalesReturn', 'DeliveryOrder', 'ProductionRunEdit', 'PurchaseInvoiceRevisePrice', 'SalesInvoiceCloseRemainder'].map(
      (type) => [type, /ditutup sebagai Ditolak dengan alasan Anda/, { newRequestNeeded: true }, 'Pengajuan ditutup sebagai Ditolak. Pengaju diberi tahu alasannya untuk mengajukan yang baru.'] as const,
    ),
  ] as const)('Minta Revisi on %s says what will happen', async (documentType, description, answer, told) => {
    stubUser(decider);
    renderPanel([{ ...pending('r1', 'u-staff'), documentType }]);
    post.mockResolvedValue({ data: { ok: true, ...answer } });
    const toasted = vi.spyOn(toast, 'success');
    fireEvent.click(await screen.findByRole('button', { name: /Minta Revisi/ }));
    expect(await screen.findByText(description)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Alasan/), { target: { value: 'Alamat keliru' } });
    fireEvent.click(screen.getAllByRole('button', { name: /Minta Revisi/ }).at(-1)!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/approvals/requests/r1/request-revision', { notes: 'Alamat keliru' }));
    await waitFor(() => expect(toasted).toHaveBeenCalledWith(told));
    toasted.mockRestore();
  });

  it('a rejection of an AIRA request that already ran shows what the server says about it', async () => {
    stubUser(decider);
    renderPanel([{ ...pending('r1', 'u-staff'), documentType: 'ai_tool:pay_record' }]);
    const message = 'Permintaan ini sudah dijalankan dan tercatat (PAY-9). Jangan mengajukannya lagi.';
    post.mockResolvedValue({ data: { ok: true, status: 'Rejected', alreadyRan: true, message } });
    const warned = vi.spyOn(toast, 'warning');
    fireEvent.click(await screen.findByRole('button', { name: /Tolak/ }));
    fireEvent.change(await screen.findByLabelText(/Alasan/), { target: { value: 'Tidak jadi' } });
    fireEvent.click(screen.getAllByRole('button', { name: /Tolak/ }).at(-1)!);
    await waitFor(() => expect(warned).toHaveBeenCalledWith(`Pengajuan ditolak. ${message}`));
    warned.mockRestore();
  });

  it('shows the value of an AIRA request in the list, or that it is unknown, and one passed on as such', async () => {
    stubUser(decider);
    const ai = (id: string, over: Partial<ApprovalRequest>) => ({ ...pending(id, 'u-staff'), documentType: 'ai_tool:pay_record', ...over });
    renderPanel([
      ai('known', { amountState: 'rupiah', payload: { confirm: 'Catat pembayaran', summary: { total: '90000.50', peringatan: [{ code: 'saldo_awal', message: '' }] } } }),
      ai('unknown', { amountState: 'tidak_diketahui', payload: { confirm: 'Buat Invoice' } }),
      ai('passed', { status: 'Approved', payload: { confirm: 'Buat Surat Jalan', result: { status: 202, approvalId: 'r9' } } }),
    ]);
    expect(await screen.findByText(/90\.000,50/)).toBeInTheDocument();
    expect(screen.getByText(/1 peringatan di Detail/)).toBeInTheDocument();
    expect(screen.getByText('Nilai tidak diketahui. Buka Detail sebelum memutus.')).toBeInTheDocument();
    expect(screen.getByText('Diteruskan ke persetujuan dokumen')).toBeInTheDocument();
  });

  it('a request held because its cloud connection ended does not blame an option of the Admin', async () => {
    stubUser(decider);
    renderPanel([{ ...pending('awan', 'u-staff'), via: 'mcp', channel: 'cloud', originWarnings: [{ code: 'sambungan_dicabut' }], originHeld: true }]);
    expect(await screen.findByText('Sambungan klien AI di cloud yang mengajukan ini sudah dicabut.')).toBeInTheDocument();
    expect(screen.getByText(/hanya dijalankan selama sambungannya berlaku/)).toBeInTheDocument();
    expect(screen.queryByText(/pengaman yang dinyalakan Admin/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Setuju/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Tolak/ })).toBeEnabled();
  });

  it('asks a super-admin for a reason before approving their own request', async () => {
    stubUser({ id: 'u-admin', role: 'Admin', isSuperAdmin: true });
    renderPanel([pending('own-po', 'u-admin')]);
    fireEvent.click(await screen.findByRole('button', { name: /Setuju/ }));
    expect(post).not.toHaveBeenCalled();
    const reason = await screen.findByLabelText(/Alasan memutus pengajuan sendiri/);
    fireEvent.change(reason, { target: { value: 'Belum ada penyetuju kedua' } });
    // The confirm dialog renders last (portal), after the list button of the same name.
    fireEvent.click(screen.getAllByRole('button', { name: /Setuju/ }).at(-1)!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/approvals/requests/own-po/approve', { notes: 'Belum ada penyetuju kedua' }));
  });
});

// PR-13.C2a: a request that waits for its requester's own press on Jalankan.
describe('ApprovalPanel: a request its requester runs', () => {
  const own = (id: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    ...request(id, 'ai_tool:pay_record'), status: 'Pending', notes: null, via: 'mcp', confirmMode: 'self', expiresAt: '2605-03-11T03:00:00Z', ...over,
  });
  function show(user: Record<string, unknown>, rows: ApprovalRequest[]) {
    vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify(user) : null), setItem: vi.fn(), removeItem: vi.fn() });
    get.mockImplementation(async (url: string) => ({ data: url === '/approvals/requests' ? rows : [] }));
    post.mockReset();
    post.mockResolvedValue({ data: { ok: true, status: 'Approved', docNumber: 'PAY-1' } });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ApprovalPanel /></QueryClientProvider>);
  }
  const staff = { id: 'u1', role: 'Kasir', permissions: { approvals: { view: true, edit: true } }, caps: [] };

  it('one press runs it, from the list or the details; expired it cannot be run', async () => {
    show(staff, [own('siap'), own('lewat', { expiresAt: '2026-01-05T00:00:00Z' })]);
    const [run, ...rest] = await screen.findAllByRole('button', { name: 'Jalankan' });
    expect(rest).toEqual([]);
    expect(screen.getByText(/^Kedaluwarsa .*tidak bisa dijalankan lagi/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Setuju|Tolak/ })).not.toBeInTheDocument();
    const ran = vi.spyOn(toast, 'success');
    fireEvent.click(run);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/approvals/requests/siap/confirm'));
    await waitFor(() => expect(ran).toHaveBeenCalledWith('Dijalankan. PAY-1 dibuat.'));
    ran.mockRestore();

    fireEvent.click(screen.getAllByRole('button', { name: /Detail pengajuan/ })[0]);
    await screen.findByRole('dialog');
    expect(screen.getByText(/Saat Anda menekan Jalankan/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  });

  it('a second press does not run the request that moved up', async () => {
    const rows = [own('satu'), own('dua')];
    show(staff, rows);
    get.mockImplementation(async (url: string) => ({ data: url === '/approvals/requests' ? [...rows] : [] }));
    post.mockImplementation(async () => { rows.shift(); return { data: { ok: true, docNumber: 'PAY-1' } }; });
    fireEvent.click((await screen.findAllByRole('button', { name: 'Jalankan' }))[0]);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Jalankan' })).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Jalankan' })).toBeEnabled(), { timeout: 3000 });
    expect(post.mock.calls.map(([url]) => url)).toEqual(['/approvals/requests/satu/confirm']);
  });

  it('one that ran before and expired asks to check the data first', async () => {
    show(staff, [own('dicoba', { expiresAt: '2026-01-05T00:00:00Z', payload: { lastErrorAt: '2026-01-04T00:00:00Z' } })]);
    expect(await screen.findByText(/pastikan datanya belum tercatat/)).toBeInTheDocument();
    expect(screen.queryByText(/tidak dijalankan/)).not.toBeInTheDocument();
  });

  it('a refused press reads the list again: the request may be over', async () => {
    const rows = [own('beralih')];
    show(staff, rows);
    const refusal = 'Pengajuan ini harus diputus oleh peran Direktur. Minta AIRA mengajukannya lagi.';
    post.mockImplementation(async () => {
      rows[0] = own('beralih', { expiresAt: '2026-01-05T00:00:00Z' });
      throw Object.assign(new Error('403'), { response: { data: { error: refusal, code: 'APPROVAL_ROLE_REQUIRED' } } });
    });
    const failed = vi.spyOn(toast, 'error');
    fireEvent.click(await screen.findByRole('button', { name: 'Jalankan' }));
    expect(await screen.findByText(/^Kedaluwarsa .*tidak bisa dijalankan lagi/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Jalankan' })).not.toBeInTheDocument();
    expect(failed).toHaveBeenCalledWith(refusal);
    failed.mockRestore();
  });

  it('tells whoever presses about an identical request, and still lets them press', async () => {
    const same = (status: string, documentNumber: string | null = null) => ({ sameRequest: { id: 'lain', status, at: '2605-03-10T03:00:00Z', documentNumber } });
    show(staff, [own('a', same('Pending')), own('b', same('Approved', 'PAY-9')), own('c', same('NeedsCheck')), own('d')]);
    expect(await screen.findByText(/sama persis, dibuat .* yang juga masih menunggu/)).toBeInTheDocument();
    expect(screen.getByText(/sudah dijalankan .*\(PAY-9\)/)).toBeInTheDocument();
    expect(screen.getAllByText(/sama persis/)).toHaveLength(3);
    expect(screen.getByText(/mungkin sudah tercatat/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Jalankan' }).every((b) => !(b as HTMLButtonElement).disabled)).toBe(true);
  });

  it('a decider rejects one of somebody else, waiting or expired, from the list or the details, and cannot run it', async () => {
    const boss = { id: 'boss', role: 'Accountant', permissions: { approvals: { view: true, edit: true } }, caps: ['approval.decide'] };
    show(boss, [own('siap'), own('lewat', { expiresAt: '2026-01-05T00:00:00Z' })]);
    expect(await screen.findByText(/^Menunggu Staf Gudang menekan Jalankan sendiri/)).toBeInTheDocument();
    expect(screen.getByText(/^Kedaluwarsa .*Staf Gudang tidak bisa menjalankannya lagi/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Setuju|Minta Revisi|^Jalankan/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Tolak/ })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole('button', { name: /Detail pengajuan/ })[1]);
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: /Tolak/ }));
    fireEvent.change(await screen.findByLabelText(/Alasan/), { target: { value: 'Salah pihak' } });
    fireEvent.click(screen.getAllByRole('button', { name: /Tolak/ }).at(-1)!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/approvals/requests/lewat/reject', { notes: 'Salah pihak' }));
  });

  it('somebody without the right to decide sees whom it waits for and no button', async () => {
    show({ ...staff, id: 'u3' }, [own('siap')]);
    expect(await screen.findByText(/^Menunggu Staf Gudang menekan Jalankan sendiri/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Jalankan$|Setuju|Tolak/ })).not.toBeInTheDocument();
  });

  it('a super-admin can reject their own with a reason', async () => {
    show({ id: 'u1', role: 'Admin', isSuperAdmin: true }, [own('milik-saya')]);
    expect(await screen.findByRole('button', { name: 'Jalankan' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Tolak/ }));
    expect(await screen.findByLabelText(/Alasan memutus pengajuan sendiri/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('a super-admin gives the reason the server asks for when closing their own Perlu Cek', async () => {
    show({ id: 'u1', role: 'Admin', isSuperAdmin: true }, [own('cek', { status: 'NeedsCheck' })]);
    fireEvent.click(await screen.findByRole('button', { name: /Belum Tercatat/ }));
    fireEvent.change(await screen.findByLabelText(/Alasan memutus pengajuan sendiri/), { target: { value: 'Tidak ada di daftar' } });
    fireEvent.click(screen.getAllByRole('button', { name: /Belum Tercatat/ }).at(-1)!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/approvals/requests/cek/resolve-check', { outcome: 'belum_tercatat', notes: 'Tidak ada di daftar' }));
  });
});

describe('ApprovalPanel: a Perlu Cek request answered with "sudah tercatat"', () => {
  it.each([
    [{ ok: true, status: 'Approved', forwardedTo: 'r2' }, 'warning', /setujui juga pengajuan dokumennya/],
    [{ ok: true, status: 'Approved' }, 'success', /sudah tercatat/],
  ] as const)('%o', async (answer, kind, text) => {
    vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'boss', role: 'Admin', isSuperAdmin: true }) : null), setItem: vi.fn(), removeItem: vi.fn() });
    get.mockImplementation(async (url: string) => ({ data: url === '/approvals/requests' ? [{ ...request('r1', 'ai_tool:do_create'), status: 'NeedsCheck' }] : [] }));
    post.mockReset();
    post.mockResolvedValue({ data: answer });
    const shown = vi.spyOn(toast, kind);
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ApprovalPanel /></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Perlu Cek' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sudah Tercatat/i }));
    await waitFor(() => expect(shown).toHaveBeenCalledWith(expect.stringMatching(text)));
    shown.mockRestore();
  });
});

describe('ApprovalPanel opened on one request (?request=)', () => {
  it('opens the same request again after it was closed, with its status of now', async () => {
    let status: ApprovalRequest['status'] = 'Pending';
    get.mockImplementation(async (url: string) => ({ data: url === '/approvals/requests/r1' ? { ...request('r1', 'PurchaseOrder'), status } : [] }));
    function Page() {
      const [focus, setFocus] = useState<string | undefined>();
      return <><button type="button" onClick={() => setFocus('r1')}>tautan</button><ApprovalPanel focusRequestId={focus} onFocusHandled={() => setFocus(undefined)} /></>;
    }
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Page /></QueryClientProvider>);
    const link = screen.getByText('tautan');
    const statusTab = (name: string) => screen.getByRole('button', { name, hidden: true });

    fireEvent.click(link);
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    status = 'Approved';
    fireEvent.click(link);
    await screen.findByRole('dialog');
    expect(statusTab('Disetujui').className).not.toBe(statusTab('Menunggu').className);
    expect(get.mock.calls.filter(([url]) => url === '/approvals/requests/r1')).toHaveLength(2);
  });
});
