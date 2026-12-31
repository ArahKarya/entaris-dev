/** Tax status in Settings (step 12, rule 1): sent only when changed, confirmed with what changes from which day. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import '@/i18n';

const { api, toast, rights } = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn() }, toast: { success: vi.fn(), error: vi.fn() }, rights: { superAdmin: true },
}));
vi.mock('../../lib/api', () => ({ default: api }));
vi.mock('@/lib/api', () => ({ default: api }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: () => true, isSuperAdmin: () => rights.superAdmin }));
vi.mock('../../lib/permissions', () => ({ can: () => true, cap: () => true, isSuperAdmin: () => rights.superAdmin }));

import { CompanySettingsTab } from './CompanySettingsTab';

const stored = { companyName: 'PT Contoh', address: 'Jalan 1', email: '', fiscalYearStartMonth: 1, taxStatus: null as string | null, pkpSince: null as string | null, defaultVatPct: null as string | null };
const TAX_KEYS = ['taxStatus', 'pkpSince', 'pkpUntil', 'defaultVatPct', 'sharedVatCreditPct', 'deliveryAccrualFrom', 'purchaseMonthDepreciationFrom'];

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.clearAllMocks();
  rights.superAdmin = true;
  api.put.mockResolvedValue({ data: {} });
});

async function open(over: object = {}) {
  api.get.mockResolvedValue({ data: { ...stored, ...over } });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><CompanySettingsTab /></MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByDisplayValue('PT Contoh');
}
const choose = async (name: string) => {
  fireEvent.keyDown(screen.getByRole('combobox', { name: /Status pajak perusahaan/ }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name }));
};
const setDay = (label: RegExp, value: string) => {
  const field = screen.getByLabelText(label);
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
};
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Simpan Pengaturan' }));
const body = () => api.put.mock.calls[0]![1] as Record<string, unknown>;

describe('CompanySettingsTab: tax status', () => {
  it('leaves the tax fields out of a save that does not touch them', async () => {
    await open({ taxStatus: 'PKP', pkpSince: '2026-01-01T00:00:00.000Z', defaultVatPct: '11.00' });
    fireEvent.change(screen.getByDisplayValue('Jalan 1'), { target: { value: 'Jalan 2' } });
    save();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(body().address).toBe('Jalan 2');
    expect(Object.keys(body()).filter((k) => TAX_KEYS.includes(k))).toEqual([]);
  });

  it('says what a new status changes from which day before it is saved', async () => {
    rights.superAdmin = false;
    await open();
    await choose('PKP (memungut PPN)');
    save();
    expect(await screen.findByText('Isi tanggal mulai PKP.')).toBeInTheDocument();
    setDay(/PKP sejak tanggal/, '01/01/2026');
    save();
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/Mulai 01 Jan 2026 .* memungut PPN 11%/);
    expect(api.put).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(body()).toMatchObject({ taxStatus: 'PKP', pkpSince: '2026-01-01', defaultVatPct: 11 });
    expect(body()).not.toHaveProperty('deliveryAccrualFrom');
  });

  it('a Non PKP company can enter the days it was PKP', async () => {
    await open();
    await choose('Non PKP');
    setDay(/PKP sejak tanggal/, '01/01/2025');
    setDay(/PKP sampai tanggal/, '31/12/2025');
    save();
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/Sesudah 31 Des 2025/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(body()).toMatchObject({ taxStatus: 'NON_PKP', pkpSince: '2025-01-01', pkpUntil: '2025-12-31' });
  });

  it('only a Super Admin can type the two start dates; PKP does not fill them in', async () => {
    await open();
    await choose('PKP (memungut PPN)');
    expect(screen.getByLabelText(/Akrual pendapatan mulai/)).toHaveValue('');
    expect(screen.getByLabelText(/Akrual pendapatan mulai/)).toBeEnabled();
    expect(screen.getByLabelText(/Penyusutan dari bulan beli mulai/)).toBeEnabled();
  });

  it('shows the start dates read-only to others, and the reason when the server refuses', async () => {
    rights.superAdmin = false;
    api.put.mockRejectedValue({ response: { data: { error: 'Invoice SI-1 sudah memungut PPN.' } } });
    await open();
    expect(screen.getByLabelText(/Akrual pendapatan mulai/)).toBeDisabled();
    await choose('Non PKP');
    save();
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Invoice SI-1 sudah memungut PPN.'));
  });
});
