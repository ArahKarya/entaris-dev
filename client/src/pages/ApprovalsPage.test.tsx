import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put: vi.fn(), delete: vi.fn() } }));

import { AppRouter } from '@/app/UnsavedChangesGate';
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

  it('asks on Batal once something is typed, and closes at once when nothing is (25)', async () => {
    stubUser({ id: 'u1', role: 'RuleKeeper', permissions: approvals, caps: ['approval.manage_rules'] });
    window.history.replaceState(null, '', '/approvals?tab=rules');
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AppRouter><ApprovalsPage /></AppRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Tambah Aturan/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Batal' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    fireEvent.click(await screen.findByRole('button', { name: /Tambah Aturan/ }));
    const dialog = await screen.findByRole('dialog');
    const amount = within(dialog).getByPlaceholderText('Mis: 10000000');
    amount.focus();
    fireEvent.change(amount, { target: { value: '1000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Batal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Kembali mengisi' }));
    await waitFor(() => expect(screen.queryByText('Buang perubahan?')).not.toBeInTheDocument());
    expect(amount).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Batal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Buang perubahan' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  }, 20_000);
});
