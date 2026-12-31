import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, put, perms } = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  perms: { journalEdit: false, journalView: true, caps: [] as string[] },
}));
vi.mock('@/lib/api', () => ({ default: { get, put } }));
vi.mock('@/lib/permissions', () => ({
  can: (module: string, action = 'view') => (action === 'view' ? module !== 'journal' || perms.journalView : module === 'journal' && perms.journalEdit),
  getStoredUser: () => ({ id: 'u1' }),
  cap: (name: string) => perms.caps.includes(name),
}));
vi.mock('@/lib/date', () => ({ todayLocal: (add = 0) => (add === -1 ? '2096-04-24' : '2096-04-25') }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { PeriodLockCard } from './PeriodLockCard';
import { movesLockBack } from '@/lib/periodLock';
import type { AccrualPreview } from './lockAccruals';
import { monthsToLock } from './monthsToLock';

const state = {
  lockDate: '2096-03-31',
  updatedAt: '2096-04-02T03:00:00.000Z',
  updatedBy: { id: 'u1', fullName: 'Ani Admin' },
  logs: [
    { id: 'l1', oldDate: null, newDate: '2096-03-31', reason: null, createdAt: '2096-04-02T03:00:00.000Z', user: { id: 'u1', fullName: 'Ani Admin' } },
  ],
};

const draft = { key: 'CashBookDraft:d-9', kind: 'CashBookDraft', label: 'DKB-209604-0002', date: '2096-04-10' };
const monthCheck = (month: string, items = [draft]) => ({
  month, startDay: `${month}-01`, clean: items.length === 0, fiscalYear: { startDay: '2096-01-01' },
  checks: [{ id: 'drafts-other', severity: 'block', status: items.length ? 'fail' : 'ok', count: items.length, baselinedCount: 0, items }],
});
let accruals: AccrualPreview = { enabled: true, months: [] };
const lockNow = () => screen.getByRole('button', { name: /kunci periode|lock period/i });

function renderCard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter><PeriodLockCard /></MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The DD/MM/YYYY text box of the date input. */
const dateBox = () => screen.getByPlaceholderText(/hh\/bb\/tttt|dd\/mm\/yyyy/i);
const saveButton = () => screen.getByRole('button', { name: /simpan kunci|save lock/i });

beforeEach(() => {
  get.mockReset();
  put.mockReset();
  get.mockImplementation(async (url: string, config?: { params?: { month: string } }) =>
    ({ data: url === '/period-lock' ? state : url === '/period-lock/accruals' ? accruals : monthCheck(config?.params?.month ?? '') }));
  accruals = { enabled: true, months: [] };
  put.mockResolvedValue({ data: {} });
  perms.journalEdit = false;
  perms.journalView = true;
  perms.caps = [];
});

describe('movesLockBack', () => {
  it('is true for an earlier date or clearing, false for the first lock or moving forward', () => {
    expect(movesLockBack('2096-03-31', '2096-02-28')).toBe(true);
    expect(movesLockBack('2096-03-31', null)).toBe(true);
    expect(movesLockBack(null, '2096-03-31')).toBe(false);
    expect(movesLockBack('2096-02-28', '2096-03-31')).toBe(false);
  });
});

describe('monthsToLock', () => {
  it('goes back from the target to the lock or the start of the fiscal year', () => {
    expect(monthsToLock('2096-01-31', '2096-04-30', '2096-01-01')).toEqual(['2096-04', '2096-03', '2096-02']);
    expect(monthsToLock('2096-02-15', '2096-03-31', '2096-01-01')).toEqual(['2096-03', '2096-02']);
    expect(monthsToLock(null, '2096-02-29', '2096-01-01')).toEqual(['2096-02', '2096-01']);
    expect(monthsToLock('2095-10-31', '2096-01-31', '2096-01-01')).toEqual(['2096-01']);
  });
});

describe('PeriodLockCard', () => {
  it('shows the lock date and history read-only without period.lock', async () => {
    perms.journalEdit = true;
    renderCard();
    expect(await screen.findByTestId('period-lock-current')).toBeTruthy();
    expect(get).toHaveBeenCalledWith('/period-lock');
    expect(screen.getByText('Ani Admin', { selector: 'td' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /simpan kunci|save lock/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /buka kunci|remove lock/i })).toBeNull();
  });

  it('hides the form for period.lock without journal edit', async () => {
    perms.caps = ['period.lock'];
    renderCard();
    await screen.findByTestId('period-lock-current');
    expect(screen.queryByRole('button', { name: /simpan kunci|save lock/i })).toBeNull();
  });

  const askLock = async (typed: string) => {
    perms.journalEdit = true;
    perms.caps = ['period.lock'];
    renderCard();
    await screen.findByTestId('period-lock-current');
    fireEvent.change(dateBox(), { target: { value: typed } });
    fireEvent.click(saveButton());
    return screen.findByRole('alertdialog');
  };

  it('moving forward asks first and shows what is still open, then saves without a reason (finding 97)', async () => {
    const dialog = await askLock('20042096');
    const link = await within(dialog).findByRole('link', { name: 'DKB-209604-0002' });
    expect(link).toHaveAttribute('href', '/cash-book-drafts/d-9');
    // March is locked already, so only April is checked.
    expect(get.mock.calls.filter(([url]) => url === '/fiscal-years/month-check').map(([, c]) => c.params.month)).toEqual(['2096-04']);
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(lockNow());
    await waitFor(() => expect(put).toHaveBeenCalledWith('/period-lock', { lockDate: '2096-04-20', reason: null }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('does not link an open item to a page the user may not open', async () => {
    perms.journalView = false;
    const dialog = await askLock('20042096');
    expect(await within(dialog).findByText('DKB-209604-0002')).toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: 'DKB-209604-0002' })).toBeNull();
  });

  it('says which listed items a lock inside a month does not touch (finding 97)', async () => {
    get.mockImplementation(async (url: string, config?: { params?: { month: string } }) =>
      ({ data: url === '/period-lock' ? { ...state, lockDate: '2096-03-10' } : url === '/period-lock/accruals' ? accruals : monthCheck(config?.params?.month ?? '') }));
    const dialog = await askLock('20042096');
    await within(dialog).findAllByRole('link', { name: 'DKB-209604-0002' });
    const [april, march] = within(dialog).getAllByRole('region');
    expect(within(april).getByText(/(setelah|after) 20 Apr 2096/)).toBeInTheDocument();
    expect(within(march).getByText(/(sampai|up to) 10 Mar 2096/)).toBeInTheDocument();
    expect(within(march).queryByText(/setelah|after/)).toBeNull();
  });

  it('has no such note when whole months are locked', async () => {
    get.mockImplementation(async (url: string, config?: { params?: { month: string } }) =>
      ({ data: url === '/period-lock' ? { ...state, lockDate: '2096-01-31' } : url === '/period-lock/accruals' ? accruals : monthCheck(config?.params?.month ?? '') }));
    const dialog = await askLock('31032096');
    await within(dialog).findAllByRole('link', { name: 'DKB-209604-0002' });
    expect(within(dialog).queryByText(/sebulan penuh|whole month/i)).toBeNull();
  });

  it('shows count and totals of the accrual the lock records, and leaves its own checks out of the open list', async () => {
    accruals = { enabled: true, months: [{ month: '2096-04', notes: 3, net: '3600000.00', vat: '396000.00', refusals: [] }] };
    get.mockImplementation(async (url: string, config?: { params?: { month: string } }) => {
      if (url === '/period-lock') return { data: state };
      if (url === '/period-lock/accruals') return { data: accruals };
      const month = monthCheck(config?.params?.month ?? '');
      return { data: { ...month, checks: month.checks.map((c) => ({ ...c, id: 'delivery-accrual' })) } };
    });
    const dialog = await askLock('24042096');
    expect(await within(dialog).findByText(/April 2096: 3 .*3[.,]600[.,]000.*396[.,]000/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: 'DKB-209604-0002' })).toBeNull();
    await waitFor(() => expect(lockNow()).toBeEnabled());
  });

  it('a Surat Jalan without a price blocks the lock, with a link to it', async () => {
    const message = 'Harga Surat Jalan DO-7 belum diisi.';
    accruals = { enabled: true, months: [{ month: '2096-04', notes: 0, net: '0.00', vat: '0.00', refusals: [{ code: 'DO_PRICE_MISSING', deliveryOrderId: 'd-7', doNumber: 'DO-7', message }] }] };
    const dialog = await askLock('24042096');
    expect(await within(dialog).findByText(message)).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: /buka surat jalan|open delivery order/i })).toHaveAttribute('href', expect.stringContaining('/delivery-orders'));
    expect(lockNow()).toBeDisabled();
    expect(put).not.toHaveBeenCalled();
  });

  it('cancelling the question leaves the lock as it is', async () => {
    const dialog = await askLock('20042096');
    fireEvent.click(within(dialog).getByRole('button', { name: /batal|cancel/i }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(put).not.toHaveBeenCalled();
  });

  it('can still lock when the list of open items cannot be loaded', async () => {
    get.mockImplementation(async (url: string) => {
      if (url === '/period-lock') return { data: state };
      throw new Error('403');
    });
    const dialog = await askLock('20042096');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/tidak bisa dimuat|could not be loaded/i);
    fireEvent.click(lockNow());
    await waitFor(() => expect(put).toHaveBeenCalled());
  });

  it('asks for a reason before moving the lock back, then sends it', async () => {
    perms.journalEdit = true;
    perms.caps = ['period.lock'];
    renderCard();
    await screen.findByTestId('period-lock-current');
    fireEvent.change(dateBox(), { target: { value: '28022096' } });
    fireEvent.click(saveButton());
    expect(await screen.findByText(/alasan wajib diisi|reason \(at least 5 characters\) is required/i)).toBeTruthy();
    expect(put).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole('textbox', { name: /alasan|reason/i }), { target: { value: 'Koreksi biaya Maret' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(put).toHaveBeenCalledWith('/period-lock', { lockDate: '2096-02-28', reason: 'Koreksi biaya Maret' }));
  });

  it('removing the lock needs a reason too', async () => {
    perms.journalEdit = true;
    perms.caps = ['period.lock'];
    renderCard();
    await screen.findByTestId('period-lock-current');
    const clear = screen.getByRole('button', { name: /buka kunci|remove lock/i });
    fireEvent.click(clear);
    expect(put).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: /alasan|reason/i }), { target: { value: 'Audit ulang Q1' } });
    fireEvent.click(clear);
    await waitFor(() => expect(put).toHaveBeenCalledWith('/period-lock', { lockDate: null, reason: 'Audit ulang Q1' }));
  });

  it('refuses today or a later date on the client', async () => {
    perms.journalEdit = true;
    perms.caps = ['period.lock'];
    renderCard();
    await screen.findByTestId('period-lock-current');
    fireEvent.change(dateBox(), { target: { value: '25042096' } });
    fireEvent.click(saveButton());
    expect(await screen.findByText(/harus sebelum hari ini|must be before today/i)).toBeTruthy();
    expect(put).not.toHaveBeenCalled();
  });

  it('lists the history with the change and its author', async () => {
    renderCard();
    const table = await screen.findByRole('table', { name: /riwayat perubahan|change history/i });
    expect(within(table).getByText(/tanpa kunci|no lock/i)).toBeTruthy();
    expect(within(table).getByText('Ani Admin')).toBeTruthy();
  });
});
