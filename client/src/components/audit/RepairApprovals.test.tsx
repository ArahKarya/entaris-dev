/** Requests to repair data: the list, and the decision a Super Admin takes on one. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, user } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), user: { role: '' } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({ isSuperAdmin: () => user.role === 'Super Admin', can: () => true, cap: () => true }));

import i18n from '@/i18n';
import RepairApprovals from './RepairApprovals';

const request = {
  id: 'r1', script: 'e11-uji', action: 'run', status: 'Pending', source: 'cli', summary: 'Tiga jurnal koreksi', rowCount: 3, totalAmount: '150000.00',
  requestedBy: 'Operator Uji', requestedAt: '2026-12-20T03:00:00.000Z', memoNumber: null, note: null, approvedBy: null, approvedAt: null, expiresAt: null,
};
const manifest = {
  rows: [{ key: 'k1', action: 'create-journal', document: 'SJ-7', amount: '150000.00', decision: 'post' }], omitted: 2,
  accounts: [{ account: '1.4.1', name: 'Persediaan', debit: '150000.00', credit: '0.00' }],
};

function show(over: object, role = 'Super Admin') {
  user.role = role;
  const row = { ...request, ...over };
  get.mockImplementation(async (path: string) => ({ data: path.endsWith('/r1') ? { ...row, manifest } : { data: [row], total: 1, page: 1, limit: 100 } }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><RepairApprovals /></QueryClientProvider>);
}
const openRow = async () => fireEvent.click((await screen.findAllByText('e11-uji'))[0]!);
const button = (name: string) => screen.queryByRole('button', { name });

vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => {
  get.mockReset();
  post.mockReset();
  post.mockResolvedValue({ data: {} });
});

describe('repair approvals', () => {
  it('shows the list to approve and approves only with a memo number', async () => {
    show({});
    await openRow();
    expect(await screen.findByText('SJ-7')).toBeInTheDocument();
    expect(screen.getByText('1.4.1 Persediaan')).toBeInTheDocument();
    expect(screen.getByText('2 baris lain tidak ditampilkan, tetapi ikut dalam daftar.')).toBeInTheDocument();
    fireEvent.click(button('Setujui')!);
    expect(await screen.findByText('Nomor memo wajib diisi untuk menyetujui.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Nomor memo/), { target: { value: ' M-12 ' } });
    fireEvent.click(button('Setujui')!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/audit-logs/repair-runs/approvals/r1/approve', { memoNumber: 'M-12' }));
  });

  it('rejects only with a reason', async () => {
    show({});
    await openRow();
    await screen.findByText('SJ-7');
    fireEvent.click(button('Tolak')!);
    expect(await screen.findByText('Alasan wajib diisi.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Catatan/), { target: { value: 'Angkanya salah' } });
    fireEvent.click(button('Tolak')!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/audit-logs/repair-runs/approvals/r1/reject', { note: 'Angkanya salah' }));
  });

  it('a repair of the upgrade is confirmed, not approved', async () => {
    show({ source: 'upgrade', memoNumber: 'M-1' });
    expect((await screen.findAllByText('Perlu dikonfirmasi')).length).toBeGreaterThan(0);
    await openRow();
    await screen.findByText('SJ-7');
    expect(button('Setujui')).toBeNull();
    fireEvent.click(button('Konfirmasi')!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/audit-logs/repair-runs/approvals/r1/confirm', {}));
  });

  it('a used request cannot be decided', async () => {
    show({ status: 'Used' });
    await openRow();
    await screen.findByText('SJ-7');
    for (const name of ['Setujui', 'Tolak', 'Cabut persetujuan', 'Konfirmasi']) expect(button(name)).toBeNull();
  });

  it.each([['id', 'Dicabut'], ['en', 'Revoked']])('a revoked request says so in %s', async (language, label) => {
    await i18n.changeLanguage(language);
    try {
      show({ status: 'Revoked', memoNumber: 'M-1', note: 'Ditunda' });
      expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
      expect(document.body.textContent).not.toContain('approvals.status');
    } finally {
      await i18n.changeLanguage('id');
    }
  });

  it('an Accountant sees the request but cannot decide', async () => {
    show({}, 'Accountant');
    await openRow();
    expect(await screen.findByText('Hanya Super Admin sendiri yang dapat memutuskan.')).toBeInTheDocument();
    expect(button('Setujui')).toBeNull();
  });
});
