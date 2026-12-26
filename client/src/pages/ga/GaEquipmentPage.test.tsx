// Data Peralatan keeps what is typed when the equipment is loaded again after a new calibration log (S14 #10).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, post, put, patch, remove } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), remove: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put, patch, delete: remove, defaults: {} } }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/components/AssetPhotoSection', () => ({ AssetPhotoSection: () => null }));
vi.mock('@/components/GaAssetQRModal', () => ({ default: () => null }));

import { GaEquipmentPage } from './GaEquipmentPage';

/** The first render of the page takes over a second on a busy machine. */
const SLOW = { timeout: 10_000 };
const URL = '/ga/equipment/assets/a-1';
const afterLog = {
  assetId: 'a-1', maxCapacity: null, unit: null, accuracy: null, classLabel: null, defaultCalibrator: null, intervalMonths: 12, notes: null,
  lastCalibratedAt: '2026-11-10T00:00:00.000Z', nextCalibrationDue: '2027-11-10T00:00:00.000Z', lastCalibrationResult: 'PASS',
};
let equipment: object | null;
let logs: object[];

function renderPage() {
  const asset = { id: 'a-1', code: 'ALT-1', name: 'Timbangan 1' };
  get.mockImplementation(async (url: string) => {
    if (url === '/ga/assets') return { data: [asset] };
    if (url === URL) return { data: equipment };
    return { data: url.endsWith('/calibration-logs') ? logs : asset };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><GaEquipmentPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const saveButton = () => screen.getByRole('button', { name: 'Simpan' });

async function addLog() {
  fireEvent.click(screen.getByRole('button', { name: 'Tambah Log' }));
  const sheet = within(await screen.findByRole('dialog'));
  const fill = (label: RegExp, value: string) => fireEvent.change(sheet.getByLabelText(label), { target: { value } });
  fill(/Tanggal kalibrasi/, '10112026');
  fill(/Berlaku s\/d/, '10112027');
  fill(/Lembaga/, 'Metrologi');
  fill(/No\. sertifikat/, 'S-1');
  post.mockImplementation(async () => {
    equipment = afterLog;
    return { data: {} };
  });
  fireEvent.click(sheet.getByRole('button', { name: 'Simpan log' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument(), SLOW);
}

beforeEach(() => {
  [get, post, put, patch, remove].forEach((fn) => fn.mockReset());
  equipment = null;
  logs = [];
});

describe('GaEquipmentPage: Data Peralatan and a new calibration log', { timeout: 20_000 }, () => {
  it('keeps the typed values and takes over the calibration date', async () => {
    renderPage();
    await screen.findByLabelText('Kelas', {}, SLOW);
    type('Kapasitas maks', '5000');
    type('Kelas', 'III');
    await addLog();

    await waitFor(() => expect(screen.getByLabelText('Terakhir dikalibrasi')).toHaveValue('10/11/2026'), SLOW);
    expect(screen.getByLabelText('Kelas')).toHaveValue('III');
    expect(screen.getByLabelText('Kapasitas maks')).toHaveValue('5.000');
    expect(saveButton()).toBeEnabled();

    put.mockResolvedValue({ data: { ...afterLog, maxCapacity: '5000', classLabel: 'III' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(put).toHaveBeenCalledWith(URL, expect.objectContaining({ maxCapacity: 5000, classLabel: 'III', lastCalibratedAt: '2026-11-10' })));
  });

  it('keeps a calibration date that was typed', async () => {
    renderPage();
    await screen.findByLabelText('Kelas', {}, SLOW);
    type('Terakhir dikalibrasi', '01122026');
    await addLog();
    await screen.findByText('Kalibrasi berikutnya', { exact: false }, SLOW);
    expect(screen.getByLabelText('Terakhir dikalibrasi')).toHaveValue('01/12/2026');
    expect(saveButton()).toBeEnabled();
  });

  it('shows what the server stored after a save, and has nothing left to save', async () => {
    equipment = afterLog;
    renderPage();
    await waitFor(() => expect(screen.getByLabelText('Terakhir dikalibrasi')).toHaveValue('10/11/2026'), SLOW);
    type('Terakhir dikalibrasi', '01012026');
    // The log is newer than the typed date, so the server keeps the date of the log.
    put.mockResolvedValue({ data: afterLog });
    fireEvent.click(saveButton());
    await waitFor(() => expect(screen.getByLabelText('Terakhir dikalibrasi')).toHaveValue('10/11/2026'), SLOW);
    expect(saveButton()).toBeDisabled();
  });
});

describe('GaEquipmentPage: a wrong calibration log (14.69)', { timeout: 30_000 }, () => {
  const log = { id: 'l-1', tanggal: '2026-11-10T00:00:00.000Z', validUntil: '2027-11-10T00:00:00.000Z', lembaga: 'Metrologi', noSertifikat: 'S-1', mode: 'SHIPPED', biaya: '250000', hasil: 'PASS', deviasi: null, rangeTested: null };
  const act = async (name: string) => {
    fireEvent.keyDown(await screen.findByRole('button', { name: /Aksi untuk kalibrasi/ }, SLOW), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name }));
  };

  it('can be edited, starting from what was entered', async () => {
    logs = [log];
    patch.mockResolvedValue({ data: {} });
    renderPage();
    await act('Ubah');
    const sheet = within(await screen.findByRole('dialog', { name: 'Ubah log kalibrasi' }));
    expect(sheet.getByLabelText(/Tanggal kalibrasi/)).toHaveValue('10/11/2026');
    fireEvent.change(sheet.getByLabelText(/No\. sertifikat/), { target: { value: 'S-2' } });
    fireEvent.click(sheet.getByRole('button', { name: 'Simpan log' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith(`${URL}/calibration-logs/l-1`, expect.objectContaining({ noSertifikat: 'S-2', mode: 'SHIPPED', biaya: 250000, tanggal: '2026-11-10' })));
    expect(post).not.toHaveBeenCalled();
  });

  it('can be deleted after a question', async () => {
    logs = [log];
    remove.mockResolvedValue({});
    renderPage();
    await act('Hapus');
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText(/sertifikat S-1/)).toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: /hapus/i }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(`${URL}/calibration-logs/l-1`));
  });
});
