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

    const buttons = await screen.findAllByRole('button', { name: /Edit & Ajukan Ulang/ });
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

  function renderPanel(rows: ApprovalRequest[]) {
    get.mockImplementation(async (url: string) => ({ data: url === '/approvals/requests' ? rows : [] }));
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
    expect(screen.getByText('Menunggu keputusan role Direktur.')).toBeInTheDocument();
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
    await waitFor(() => expect(post).toHaveBeenCalledWith('/approvals/requests/warned/approve', { notes: '' }));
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
