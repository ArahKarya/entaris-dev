import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';

const { get, post, put, remove } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), remove: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put, delete: remove } }));

import ApprovalsPage from './ApprovalsPage';

// E7-R2 on the rules tab: it follows approval.manage_rules (not approval.decide), the approver roles
// come from /roles/assignable (custom roles included, no hardcoded list) and the document types are
// the ones a rule can target (owner decision #27).

function stubUser(user: Record<string, unknown>) {
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify(user) : null), setItem: vi.fn(), removeItem: vi.fn() });
}

function renderPage(path = '/approvals?tab=rules') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <ApprovalsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const approvals = { approvals: { view: true, edit: true } };

beforeEach(() => {
  // Radix Select scrolls the chosen option into view; jsdom has no layout.
  Element.prototype.scrollIntoView = vi.fn();
  get.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === '/approvals/rules') return { data: [{ id: 'r1', documentType: 'JournalEntry', minAmount: 0, requiredRole: 'Admin', isActive: true }] };
    if (url === '/roles/assignable') return { data: [{ key: 'Admin', name: 'Admin' }, { key: 'Direktur', name: 'Direktur Utama' }] };
    return { data: [] };
  });
  post.mockReset();
  post.mockResolvedValue({ data: {} });
});

describe('ApprovalsPage rules tab', () => {
  it('is hidden from a decider without approval.manage_rules', async () => {
    stubUser({ id: 'u1', role: 'Accountant', permissions: approvals, caps: ['approval.decide'] });
    renderPage();
    expect(screen.queryByRole('tab', { name: 'Aturan' })).not.toBeInTheDocument();
    expect(get).not.toHaveBeenCalledWith('/approvals/rules');
  });

  it('shows for approval.manage_rules and marks a rule on a type no request uses', async () => {
    stubUser({ id: 'u1', role: 'RuleKeeper', permissions: approvals, caps: ['approval.manage_rules'] });
    renderPage();
    expect(screen.getByRole('tab', { name: 'Aturan' })).toBeInTheDocument();
    expect(await screen.findByText('Tidak dipakai: tipe ini tidak pernah membuat pengajuan.')).toBeInTheDocument();
  });

  it('offers the roles from /roles/assignable and only the rule document types', async () => {
    stubUser({ id: 'u1', role: 'RuleKeeper', permissions: approvals, caps: ['approval.manage_rules'] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Tambah Aturan/ }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByRole('combobox', { name: /Tipe Dokumen/ }));
    const docTypes = (await screen.findAllByRole('option')).map((o) => o.textContent);
    expect(docTypes).toEqual([
      'Purchase Order', 'Pengajuan Pembayaran (tahap Direktur)', 'Invoice Pembelian', 'Revisi Harga Invoice Pembelian',
      'Retur Pembelian', 'Data Produksi', 'Edit Data Produksi', 'Surat Jalan', 'Retur Penjualan', 'Permintaan AIRA',
    ]);
    fireEvent.click(screen.getByRole('option', { name: 'Purchase Order' }));

    fireEvent.change(within(dialog).getByPlaceholderText('Mis: 10000000'), { target: { value: '50000000' } });
    fireEvent.click(within(dialog).getByRole('combobox', { name: /Role yang Dibutuhkan/ }));
    const roles = (await screen.findAllByRole('option')).map((o) => o.textContent);
    expect(roles).toEqual(['Admin', 'Direktur Utama (Direktur)']);
    fireEvent.click(screen.getByRole('option', { name: 'Direktur Utama (Direktur)' }));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan' }));
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledWith('/approvals/rules', { documentType: 'PurchaseOrder', minAmount: 50_000_000, requiredRole: 'Direktur' }),
    );
  }, 20_000);

  it('makes a rule for requests of AIRA and says what it covers', async () => {
    stubUser({ id: 'u1', role: 'RuleKeeper', permissions: approvals, caps: ['approval.manage_rules'] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Tambah Aturan/ }));
    const dialog = await screen.findByRole('dialog');
    const hint = /seperti pada level Langsung, tidak menunggu dan tidak terkena aturan ini.*Bila nilainya tidak diketahui, dipakai aturan dengan batas tertinggi/;
    expect(within(dialog).queryByText(hint)).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('combobox', { name: /Tipe Dokumen/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Permintaan AIRA' }));
    expect(within(dialog).getByText(hint)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByPlaceholderText('Mis: 10000000'), { target: { value: '0' } });
    fireEvent.click(within(dialog).getByRole('combobox', { name: /Role yang Dibutuhkan/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Direktur Utama (Direktur)' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan' }));
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledWith('/approvals/rules', { documentType: 'AiraRequest', minAmount: 0, requiredRole: 'Direktur' }),
    );
  }, 20_000);

  it('does not save without a role', async () => {
    stubUser({ id: 'u1', role: 'RuleKeeper', permissions: approvals, caps: ['approval.manage_rules'] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Tambah Aturan/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText('Mis: 10000000'), { target: { value: '1000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan' }));
    expect(await within(dialog).findByText('Pilih role penyetuju.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('a request sent back for revision (42)', () => {
  const sentBack = (id: string, documentType: string) => ({
    id, documentType, documentId: null, documentNumber: null, status: 'NeedsRevision', amount: 1000, payload: {}, notes: 'perbaiki', requestedBy: 'u1',
    requester: { fullName: 'Staf', role: 'Accountant' }, decidedAt: null, createdAt: '2026-11-20T01:00:00.000Z',
  });
  const Where = () => { const { pathname, search } = useLocation(); return <output>{pathname + search}</output>; };
  const show = (permissions: object) => {
    stubUser({ id: 'u1', role: 'Staf', permissions: { ...approvals, ...permissions }, caps: [] });
    get.mockImplementation(async (url: string) => ({ data: url === '/approvals/requests' ? [sentBack('pi', 'PurchaseInvoice'), sentBack('run', 'ProductionRun'), sentBack('ret', 'PurchaseReturn')] : [] }));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/approvals']}><ApprovalsPage /><Where /></MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('goes to the approval tab of its module, opened on the request', async () => {
    show({ purchase_invoice: { view: true }, inventory: { view: true } });
    const buttons = await screen.findAllByRole('button', { name: 'Edit & Ajukan Ulang' });
    expect(buttons).toHaveLength(3);
    fireEvent.click(buttons[0]);
    expect(screen.getByText('/purchase?tab=approval&request=pi')).toBeInTheDocument();
  });

  it('is offered only for modules the requester may open', async () => {
    show({});
    expect(await screen.findAllByRole('button', { name: 'Edit & Ajukan Ulang' })).toHaveLength(1);
  });
});

describe('ApprovalsPage: an approver who cannot approve, and changing a rule (104)', { timeout: 30_000 }, () => {
  const WAIT = { timeout: 10_000 };
  const answerWith = (rule: object) => get.mockImplementation(async (url: string) => {
    if (url === '/approvals/rules') return { data: [{ id: 'r1', documentType: 'PurchaseOrder', minAmount: '50000000', requiredRole: 'Direktur', isActive: true, ...rule }] };
    if (url === '/roles/assignable') return { data: [{ key: 'Admin', name: 'Admin', canDecide: true }, { key: 'Direktur', name: 'Direktur', canDecide: true }, { key: 'Viewer', name: 'Viewer', canDecide: false }] };
    return { data: [] };
  });
  const openMenu = async (item: string) => {
    fireEvent.keyDown(await screen.findByRole('button', { name: /Purchase Order/ }, WAIT), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: item }, WAIT));
  };
  const options = async (dialog: HTMLElement) => {
    const roles = within(dialog).getByRole('combobox', { name: /Role yang Dibutuhkan/ });
    await vi.waitFor(() => expect(roles).toBeEnabled(), WAIT);
    fireEvent.click(roles);
    return (await screen.findAllByRole('option', {}, WAIT)).map((option) => option.textContent);
  };
  beforeEach(() => {
    stubUser({ id: 'u1', role: 'RuleKeeper', permissions: approvals, caps: ['approval.manage_rules'] });
    put.mockReset().mockResolvedValue({ data: {} });
    remove.mockReset().mockResolvedValue({ data: {} });
  });

  it('offers only roles that can decide', async () => {
    answerWith({});
    renderPage();
    await openMenu('Ubah aturan');
    expect(await options(await screen.findByRole('dialog'))).toEqual(['Admin', 'Direktur']);
  });

  it('offers every role for payment requests, which the role itself decides', async () => {
    answerWith({ documentType: 'PaymentRequest' });
    renderPage();
    fireEvent.keyDown(await screen.findByRole('button', { name: /Pengajuan Pembayaran/ }, WAIT), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Ubah aturan' }, WAIT));
    expect(await options(await screen.findByRole('dialog'))).toEqual(['Admin', 'Direktur', 'Viewer']);
  });

  it('sends only what changed', async () => {
    answerWith({});
    renderPage();
    await openMenu('Ubah aturan');
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText('Mis: 10000000'), { target: { value: '75000000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan' }));
    await vi.waitFor(() => expect(put).toHaveBeenCalledWith('/approvals/rules/r1', { minAmount: 75_000_000 }), WAIT);
    expect(post).not.toHaveBeenCalled();
  });

  it('says that the role of an older rule cannot decide; the rule can still be switched off', async () => {
    answerWith({ requiredRole: 'Viewer' });
    renderPage();
    await openMenu('Ubah aturan');
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Peran Viewer tidak berhak memutus pengajuan. Pilih peran lain.', {}, WAIT)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan' }));
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Aturan aktif' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan' }));
    await vi.waitFor(() => expect(put).toHaveBeenCalledWith('/approvals/rules/r1', { isActive: false }), WAIT);
  });

  it('names the rule before deleting it', async () => {
    answerWith({});
    renderPage();
    await openMenu('Hapus aturan');
    expect(await screen.findByText(/^Hapus aturan Purchase Order mulai Rp\s?50\.000\.000 oleh peran Direktur\?/, {}, WAIT)).toBeInTheDocument();
  });
});
