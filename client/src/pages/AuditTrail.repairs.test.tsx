/** Tab "Perbaikan Data" of the audit page (PR-11.U1): the runs with their undo, the older scripts, and one run. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { AuditTrail } from './AuditTrail';

const run = {
  runId: 'run-1', script: 'e11-uji-riwayat', startedAt: '2026-12-20T03:00:00.000Z', endedAt: '2026-12-20T03:05:00.000Z', status: 'completed',
  operator: 'Operator Uji', approvedBy: 'Akuntan Uji', approvalRef: 'MEMO-UJI-1', planHash: 'planhash0001', approvalHash: 'abcdef123456rest',
  classes: { repair: 4, 'closed-year': 2 }, applied: 4, undo: null,
};
const undone = {
  ...run, runId: 'run-2', script: 'e11-uji-undo',
  undo: { at: '2026-12-21T03:00:00.000Z', operator: 'Operator Uji', approvedBy: 'Akuntan Uji', approvalRef: 'MEMO-UJI-2', items: 3, left: ['JE-9'] },
};
const undoneFully = { ...undone, runId: 'run-4', script: 'e11-uji-undo-penuh', undo: { ...undone.undo, left: [] } };
const stopped = { ...run, runId: 'run-3', script: 'e11-uji-putus', endedAt: null, status: 'interrupted', applied: null };
const legacy = [{ script: 'SKRIP_LAMA', action: 'AKSI_LAMA', rows: 7, firstAt: run.startedAt, lastAt: run.startedAt, approvedBy: ['Akuntan Uji'] }];
const row = (id: string, over: object) => ({
  id, action: 'fix-note', entityType: 'JournalEntry', entityId: `je-${id}`, oldValues: { note: 'catatan lama' }, newValues: { note: 'catatan baru' },
  createdAt: run.startedAt, part: 'item', rowKey: `JE-${id}`, undoKind: 'restore-columns', ...over,
});
const rows = [
  row('a', {}), row('b', { undoKind: null }),
  row('c', { part: 'decision', action: 'REPAIR_DECISION', oldValues: null, newValues: { decision: 'leave' }, undoKind: null }),
];
const page = (data: unknown[]) => ({ data, total: data.length, page: 1, limit: 25 });

const Location = () => <output data-testid="url">{useLocation().search}</output>;
const url = () => screen.getByTestId('url').textContent;

function open(search: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/audit${search}`]}>
        <AuditTrail />
        <Location />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  get.mockReset();
  get.mockImplementation(async (path: string) => {
    if (path === '/audit-logs/repair-runs') return { data: { ...page([run, undone, undoneFully, stopped]), legacy } };
    if (path === '/audit-logs/repair-runs/approvals') return { data: page([]) };
    if (path === '/audit-logs/repair-runs/run-2') return { data: { ...page(rows), run: undone } };
    if (path === '/audit-logs/repair-runs/run-3') return { data: { ...page([]), run: stopped } };
    if (path === '/audit-logs/a') return { data: rows[0] };
    if (path === '/audit-logs') return { data: page([]) };
    if (path === '/audit-logs/summary') return { data: { total: 0, byAction: {} } };
    if (path === '/audit-logs/facets') return { data: { actions: ['AKSI_LAMA'], entityTypes: [], users: [] } };
    throw Object.assign(new Error('not found'), { response: { status: 404 } });
  });
});

describe('list of repairs', () => {
  it('opens from the tab and shows result, undo and approval, with nothing to start or undo a repair', async () => {
    open('?action=LOGIN');
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Perbaikan Data' }), { button: 0 });
    fireEvent.click(screen.getByRole('tab', { name: 'Perbaikan Data' }));
    const table = await screen.findByRole('table', { name: 'Daftar perbaikan data' });
    expect(url()).toBe('?tab=repairs');

    const rowOf = async (script: string) => within((await within(table).findByText(script)).closest('tr')!);
    const done = await rowOf('e11-uji-riwayat');
    for (const text of ['Selesai', 'Akuntan Uji', 'MEMO-UJI-1', 'Operator Uji', 'Perbaikan 4 · Tahun tertutup 2']) expect(done.getByText(text)).toBeInTheDocument();
    expect(done.queryByText(/di-undo/i)).toBeNull();
    const partly = await rowOf('e11-uji-undo');
    expect(partly.getByText('Diurungkan sebagian')).toBeInTheDocument();
    expect(partly.queryByText('Sudah diurungkan')).toBeNull();
    const fully = await rowOf('e11-uji-undo-penuh');
    expect(fully.getByText('Sudah diurungkan')).toBeInTheDocument();
    expect(fully.queryByText('Diurungkan sebagian')).toBeNull();
    expect((await rowOf('e11-uji-putus')).getByText('Terputus')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /undo|setujui|jalankan|ekspor/i })).toBeNull();
  });

  it('calls the count rows processed, because rows kept as they are by decision are in it', async () => {
    open('?tab=repairs');
    expect(await screen.findByRole('columnheader', { name: 'Baris diproses' })).toBeInTheDocument();
    expect(screen.getByText(/Baris diproses mencakup baris yang diputuskan tetap apa adanya/)).toBeInTheDocument();
    expect(screen.queryByText('Baris diperbaiki')).toBeNull();
  });

  it('groups the older scripts and opens their audit entries', async () => {
    open('?tab=repairs');
    const table = await screen.findByRole('table', { name: 'Daftar perbaikan skrip lama' });
    expect(within(table).getByText('7')).toBeInTheDocument();
    expect(get).not.toHaveBeenCalledWith('/audit-logs', expect.anything());

    fireEvent.click(within(table).getByText('SKRIP_LAMA'));
    expect(url()).toBe('?action=AKSI_LAMA');
    await waitFor(() => expect(get).toHaveBeenCalledWith('/audit-logs', { params: expect.objectContaining({ action: 'AKSI_LAMA' }) }));
  });
});

describe('one repair', () => {
  it('shows the approval, the undo and the rows, and opens the values before and after', async () => {
    open('?tab=repairs');
    fireEvent.click(await screen.findByText('e11-uji-undo'));
    expect(url()).toBe('?tab=repairs&run=run-2');
    const table = await screen.findByRole('table', { name: 'Rincian perubahan' });
    for (const text of ['MEMO-UJI-1', 'MEMO-UJI-2', 'abcdef123456', 'planhash0001', 'JE-9', 'Diurungkan sebagian', 'Baris diproses']) expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText('Sudah diurungkan')).toBeNull();
    expect(within(table).getAllByText('Tidak bisa diurungkan')).toHaveLength(1);
    expect(within(within(table).getByText('JE-c').closest('tr')!).getByText('leave')).toBeInTheDocument();

    fireEvent.click(within(table).getByText('JE-a'));
    expect(await screen.findByText('catatan lama')).toBeInTheDocument();
    expect(screen.getByText('catatan baru')).toBeInTheDocument();
  });

  it('says when a run has no end, and goes back to the list', async () => {
    open('?tab=repairs&run=run-3');
    expect(await screen.findByText(/Belum ada catatan akhir/)).toBeInTheDocument();
    expect(screen.getByText('Tidak ada perubahan')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Kembali ke daftar' }));
    expect(url()).toBe('?tab=repairs');
    expect(await screen.findByRole('table', { name: 'Daftar perbaikan data' })).toBeInTheDocument();
  });

  it('says when the repair does not exist', async () => {
    open('?tab=repairs&run=tidak-ada');
    expect(await screen.findByText('Perbaikan data tidak ditemukan.')).toBeInTheDocument();
  });
});
