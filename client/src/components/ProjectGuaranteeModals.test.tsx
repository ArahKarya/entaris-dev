import type { ReactElement } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, user } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), user: { caps: [] as string[] } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({ cap: (name: string) => user.caps.includes(name) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/date', async (orig) => ({ ...(await orig<typeof import('@/lib/date')>()), todayLocal: () => '2026-03-31' }));
vi.mock('@/hooks/usePartyPicker', () => ({ usePartyPicker: () => ({ pickerProps: { options: [{ value: 'p1', label: 'PT Pemberi' }] } }) }));
vi.mock('./overlays/ComboboxField', () => ({
  ComboboxField: ({ label, onChange }: { label: string; onChange: (v: string) => void }) => (
    <button type="button" onClick={() => onChange('p1')}>{label}</button>
  ),
}));

import ProjectGuaranteeModal from './ProjectGuaranteeModal';
import SettleGuaranteeModal from './SettleGuaranteeModal';

vi.setConfig({ testTimeout: 30_000 });

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  user.caps = [];
  get.mockReset();
  post.mockReset();
  post.mockResolvedValue({ data: {} });
  get.mockImplementation(async (url: string) => (url === '/settings/company'
    ? { data: { openingCutover: { day: '2026-01-01' } } }
    : { data: [{ id: 'cash', accountNumber: '1.1.1', name: 'Kas', isGroup: false, rootType: 'ASSET' }] }));
});

function show(ui: ReactElement) {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
}
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const round = () => screen.queryByRole('checkbox', { name: /Bulatkan sisa/ });

describe('SettleGuaranteeModal', () => {
  const submit = () => screen.getByRole('button', { name: 'Proses' });
  const open = (outstanding: number, earliestDay = '2026-02-20') => show(
    <SettleGuaranteeModal isOpen onClose={vi.fn()} guarantee={{
      id: 'g1', guaranteeNumber: 'UJ-202602-0001', projectName: 'Proyek Uji', amount: outstanding, outstanding, earliestDay,
    }} />,
  );

  it('refuses a day before the deposit or the last settlement', () => {
    open(50_000_000);
    type(/Hangus/, '1000');
    expect(submit()).toBeEnabled();
    type(/^Tanggal/, '31/01/2026');
    expect(screen.getByText('Tanggal penyelesaian paling awal 20 Feb 2026.')).toBeInTheDocument();
    expect(submit()).toBeDisabled();
    type(/^Tanggal/, '20/02/2026');
    expect(submit()).toBeEnabled();
  });

  it('starts on the earliest day when that is after today', () => {
    open(50_000_000, '2026-04-10');
    expect(screen.getByLabelText(/^Tanggal/)).toHaveValue('10/04/2026');
  });

  it('refuses one cent above the remainder', () => {
    open(100_000_000);
    type(/Hangus/, '100000000.01');
    expect(screen.getByText(/≤ sisa jaminan/)).toBeInTheDocument();
    expect(submit()).toBeDisabled();
  });

  it('offers to round off a remainder of at most Rp 1 and sends it only when ticked', async () => {
    open(100_000_000);
    type(/Hangus/, '99999998');
    expect(round()).toBeNull();
    type(/Hangus/, '99999999.99');
    expect(round()).not.toBeChecked();
    fireEvent.click(submit());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).not.toHaveProperty('roundRemainder');

    fireEvent.click(round()!);
    await waitFor(() => expect(submit()).toBeEnabled());
    fireEvent.click(submit());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const [url, body] = post.mock.calls[1];
    expect(url).toBe('/project-guarantees/g1/settle');
    expect(body).toMatchObject({ date: '2026-03-31', forfeitAmount: 99_999_999.99, roundRemainder: true });
  });

  it('does not send a tick left over from an earlier amount', async () => {
    open(100_000_000);
    type(/Hangus/, '99999999.99');
    fireEvent.click(round()!);
    type(/Hangus/, '5000');
    fireEvent.click(submit());
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).not.toHaveProperty('roundRemainder');
  });

  it('settles a remainder of Rp 0,01 by rounding alone', async () => {
    open(0.01);
    expect(submit()).toBeDisabled();
    fireEvent.click(round()!);
    fireEvent.click(submit());
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toMatchObject({ returnAmount: 0, forfeitAmount: 0, roundRemainder: true });
  });
});

describe('ProjectGuaranteeModal', () => {
  const inLedger = () => screen.queryByRole('checkbox', { name: /Sudah ada di buku besar/ });
  const open = () => show(<ProjectGuaranteeModal isOpen onClose={vi.fn()} />);

  it('does not offer "already in the General Ledger" without journal.control', () => {
    open();
    expect(inLedger()).toBeNull();
    expect(screen.getByLabelText(/Akun Sumber Dana/)).toBeInTheDocument();
    expect(get).not.toHaveBeenCalledWith('/settings/company');
  });

  it('registers an old guarantee without a cash account, dated before the cut-over date', async () => {
    user.caps = ['journal.control'];
    open();
    fireEvent.click(inLedger()!);
    expect(screen.queryByLabelText(/Akun Sumber Dana/)).toBeNull();
    expect(screen.getByLabelText(/Tanggal Setor/)).toHaveValue('');
    expect(await screen.findByText('Sebelum tanggal saldo awal 01 Jan 2026.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pemberi Proyek' }));
    type(/Nama Proyek/, 'Proyek Lama');
    type(/Jumlah/, '200000000');
    const submit = screen.getByRole('button', { name: 'Daftarkan Jaminan' });
    expect(submit).toBeDisabled();
    type(/Tanggal Setor/, '01/01/2026');
    expect(screen.getByText('Tanggal setor harus sebelum tanggal saldo awal 01 Jan 2026.')).toBeInTheDocument();
    expect(submit).toBeDisabled();

    type(/Tanggal Setor/, '15/06/2025');
    fireEvent.click(submit);
    await waitFor(() => expect(post).toHaveBeenCalled());
    const [url, body] = post.mock.calls[0];
    expect(url).toBe('/project-guarantees');
    expect(body).toMatchObject({ registerOnly: true, date: '2025-06-15', amount: 200_000_000, partyId: 'p1' });
    expect(body).not.toHaveProperty('accountId');
  });

  it('goes back to a normal deposit of today when unticked', () => {
    user.caps = ['journal.control'];
    open();
    fireEvent.click(inLedger()!);
    fireEvent.click(inLedger()!);
    expect(screen.getByLabelText(/Tanggal Setor/)).toHaveValue('31/03/2026');
    expect(screen.getByLabelText(/Akun Sumber Dana/)).toBeInTheDocument();
  });
});
