/** A rental contract entered wrong can be edited and deleted (14.69); the page has an add button (14.112). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, patch, remove, can } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), remove: vi.fn(), can: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, patch, delete: remove, defaults: {} } }));
vi.mock('@/lib/permissions', () => ({ can, cap: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/AssetPhotoSection', () => ({ AssetPhotoSection: () => null }));
vi.mock('@/components/GaAssetQRModal', () => ({ default: () => null }));

import { GaBuildingPage } from './GaBuildingPage';

const SLOW = { timeout: 10_000 };
const URL = '/ga/building/assets/b-1/rentals';
const rental = {
  id: 'r-1', arah: 'SEWA_KELUAR', pihak: 'Pak Budi', kontak: null, nilaiSewa: '5000000', periode: 'TAHUNAN',
  tanggalMulai: '2026-01-01T00:00:00.000Z', tanggalAkhir: '2026-12-31T00:00:00.000Z', status: 'BERAKHIR', notes: null,
};

function renderPage() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><GaBuildingPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}
async function act(name: string) {
  fireEvent.keyDown(await screen.findByRole('button', { name: /Aksi untuk sewa/ }, SLOW), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name }));
}

beforeEach(() => {
  [get, patch, remove].forEach((fn) => fn.mockReset());
  can.mockReturnValue(true);
  const asset = { id: 'b-1', code: 'GDG-1', name: 'Gudang' };
  get.mockImplementation(async (url: string) => {
    if (url === '/ga/assets') return { data: [asset] };
    if (url === URL) return { data: [rental] };
    return { data: url.startsWith('/ga/building') ? null : asset };
  });
});

describe('GaBuildingPage', { timeout: 30_000 }, () => {
  it('edits a contract, starting from what was entered', async () => {
    patch.mockResolvedValue({ data: {} });
    renderPage();
    await act('Ubah kontrak');
    const sheet = within(await screen.findByRole('dialog', { name: 'Ubah kontrak sewa' }));
    fireEvent.change(sheet.getByLabelText(/Penyewa/), { target: { value: 'Pak Budiman' } });
    fireEvent.click(sheet.getByRole('button', { name: 'Simpan kontrak' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith(`${URL}/r-1`, {
      arah: 'SEWA_KELUAR', pihak: 'Pak Budiman', kontak: null, nilaiSewa: 5000000, periode: 'TAHUNAN', tanggalMulai: '2026-01-01', tanggalAkhir: '2026-12-31', notes: null,
    }));
  });

  it('deletes a contract after a question', async () => {
    remove.mockResolvedValue({});
    renderPage();
    await act('Hapus kontrak');
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /hapus/i }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(`${URL}/r-1`));
  });

  it('links to the new asset form, only for who may add assets', async () => {
    renderPage();
    expect(await screen.findByRole('link', { name: 'Tambah Gedung' })).toHaveAttribute('href', '/ga/assets?new=1');
    can.mockReturnValue(false);
    renderPage();
    expect(screen.getAllByRole('link', { name: 'Tambah Gedung' })).toHaveLength(1);
  });
});
