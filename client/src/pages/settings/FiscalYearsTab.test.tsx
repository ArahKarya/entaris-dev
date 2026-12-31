/** Reopening a year for corrections (rule 27) and the accepted differences in the close dialog (rule 30). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, user } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), user: { role: '' } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({ isSuperAdmin: () => user.role === 'Super Admin', can: () => true, cap: () => true }));
vi.mock('../../components/settings/PeriodLockCard', () => ({ PeriodLockCard: () => null }));

import { FiscalYearsTab } from './FiscalYearsTab';

const closed = {
  id: 'y26', name: '2026', startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-12-31T00:00:00.000Z', isClosed: true, closedAt: '2027-02-01T03:00:00.000Z',
  lastReopenDay: '2027-04-30', reopenedFrom: null, reopenedUntilDay: null, reopenDeadline: null,
};
const item = (over: object) => ({
  checkId: 'ar-subledger', key: 'c1', kind: 'Party', label: 'Customer Uji', amount: '4.00', covered: true,
  accepted: { amount: '10.00', initialAmount: '10.00', reason: 'Selisih lama, dilacak', memoNumber: 'M-3', settleBefore: '2027-04-30' }, ...over,
});

function show(year: object, role = 'Super Admin', items: object[] = []) {
  user.role = role;
  get.mockImplementation(async (path: string) => {
    if (path === '/fiscal-years') return { data: [year] };
    if (path.endsWith('/baseline')) return { data: { fiscalYear: { id: 'y26', name: '2026', isClosed: false }, items } };
    if (path.endsWith('/close-checklist')) return { data: { fiscalYear: { id: 'y26', name: '2026' }, checks: [], blocking: 0, warnings: 0, canClose: true } };
    throw new Error(`unexpected ${path}`);
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><FiscalYearsTab /></QueryClientProvider>);
}
const onDay = (iso: string) => vi.useFakeTimers({ now: new Date(iso), toFake: ['Date'] });

vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => {
  get.mockReset();
  post.mockReset();
  post.mockResolvedValue({ data: {} });
});
afterEach(() => vi.useRealTimers());

describe('reopening a year', () => {
  it('until its last day: asks for the days and a reason, and says the lock date stays', async () => {
    onDay('2027-04-30T12:00:00');
    show(closed);
    expect(await screen.findByText('Bisa dibuka kembali sampai 30 Apr 2027')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Buka Kembali' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/Tanggal kunci periode tidak berubah/)).toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText(/Alasan/), { target: { value: 'pendek' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Buka Kembali' }));
    expect(await dialog.findByText('Alasan minimal 10 karakter.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(dialog.getByLabelText(/Alasan/), { target: { value: 'Tagihan Desember terlambat' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Buka Kembali' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/fiscal-years/y26/reopen', { reason: 'Tagihan Desember terlambat', fromDay: '2026-01-01', untilDay: '2026-12-31' }));
  });

  it('a year that is still running opens as a whole: no days are asked or sent', async () => {
    onDay('2026-12-21T12:00:00');
    show(closed);
    fireEvent.click(await screen.findByRole('button', { name: 'Buka Kembali' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/masih berjalan/)).toBeInTheDocument();
    expect(dialog.queryByText('Dibuka dari')).toBeNull();
    fireEvent.change(dialog.getByLabelText(/Alasan/), { target: { value: 'Salah klik tutup buku' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Buka Kembali' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/fiscal-years/y26/reopen', { reason: 'Salah klik tutup buku' }));
  });

  it('after its last day the button is off and tells where corrections go', async () => {
    onDay('2027-05-01T12:00:00');
    show(closed);
    expect(await screen.findByText(/sudah lewat.*Laba Ditahan/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buka Kembali' })).toBeDisabled();
  });

  it('an Accountant has no reopen button', async () => {
    onDay('2027-03-01T12:00:00');
    show(closed, 'Accountant');
    await screen.findByText(/2026/, { selector: 'h4' });
    expect(screen.queryByRole('button', { name: 'Buka Kembali' })).toBeNull();
  });

  it('a reopened year shows until when it can be corrected', async () => {
    onDay('2027-03-01T12:00:00');
    show({ ...closed, isClosed: false, reopenedFrom: '2026-12-01T00:00:00.000Z', reopenedUntilDay: '2026-12-31T00:00:00.000Z', reopenDeadline: '2027-04-30T00:00:00.000Z' });
    expect(await screen.findByText('Dibuka untuk koreksi s.d. 30 Apr 2027')).toBeInTheDocument();
    expect(screen.getByText('Hari yang dibuka: 01 Des 2026 s.d. 31 Des 2026')).toBeInTheDocument();
  });
});

describe('accepted differences in the close dialog', () => {
  const openClose = async () => fireEvent.click(await screen.findByRole('button', { name: /Tutup/ }));
  const text = () => document.body.textContent!.replace(/\u00a0/g, ' ');

  it('shows what was accepted, that it goes down, reason, memo and until when', async () => {
    onDay('2027-03-01T12:00:00');
    show({ ...closed, isClosed: false }, 'Super Admin', [item({})]);
    await openClose();
    await screen.findByText('Customer Uji');
    expect(text()).toContain('Diterima Rp 10, sekarang Rp 4, akan turun menjadi Rp 4');
    expect(text()).toContain('Memo M-3 · Selisih lama, dilacak');
    expect(text()).toContain('Selesaikan sebelum 30 Apr 2027');
  });

  it('a Super Admin accepts a new difference with a memo and a reason', async () => {
    onDay('2027-03-01T12:00:00');
    post.mockResolvedValue({ data: { items: [] } });
    show({ ...closed, isClosed: false }, 'Super Admin', [item({ covered: false, accepted: null, amount: '7.00' })]);
    await openClose();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Terima selisih Customer Uji' }));
    expect(screen.getByRole('button', { name: 'Terima 1 selisih' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Alasan menerima Customer Uji'), { target: { value: 'Saldo awal lama' } });
    fireEvent.change(screen.getByLabelText(/Nomor memo/), { target: { value: 'M-9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Terima 1 selisih' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/fiscal-years/y26/baseline', {
      memoNumber: 'M-9', rows: [{ checkId: 'ar-subledger', key: 'c1', amount: '7.00', reason: 'Saldo awal lama' }],
    }));
  });

  it('an Accountant does not see the form', async () => {
    onDay('2027-03-01T12:00:00');
    show({ ...closed, isClosed: false }, 'Accountant', [item({}), item({ key: 'c2', label: 'Customer Dua', covered: false, accepted: null })]);
    await openClose();
    await screen.findByText('Customer Uji');
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
