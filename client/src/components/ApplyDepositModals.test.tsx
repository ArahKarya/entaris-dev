import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('../lib/api', () => ({ default: { get, post } }));

import ApplyCustomerDepositModal from './ApplyCustomerDepositModal';
import ApplyDepositModal from './ApplyDepositModal';

const deposit = {
  id: 'dep-1', paymentNumber: 'UM-209503-0001', date: '2095-03-01T00:00:00.000Z',
  amount: 10_000_000, remaining: 10_000_000, account: { name: 'Bank BRI' },
};
const INVOICE_DATE = '2095-03-15T00:00:00.000Z';

type Side = 'customer' | 'vendor';

function renderModal(side: Side) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const common = { isOpen: true, onClose: vi.fn(), partyId: 'party-1', invoiceOutstanding: 4_000_000, invoiceDate: INVOICE_DATE };
  return render(
    <QueryClientProvider client={qc}>
      {side === 'customer'
        ? <ApplyCustomerDepositModal {...common} salesInvoiceId="inv-1" />
        : <ApplyDepositModal {...common} purchaseInvoiceId="inv-1" />}
    </QueryClientProvider>,
  );
}

const submitButton = () => screen.getByRole('button', { name: /^aplikasikan$/i });
const dateInput = () => screen.getByLabelText(/tanggal aplikasi/i) as HTMLInputElement;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2095, 3, 3, 10, 0, 0)); // 3 Apr 2095, browser calendar
  get.mockReset();
  post.mockReset();
  get.mockResolvedValue({ data: { data: [deposit] } });
  post.mockResolvedValue({ data: {} });
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each<[Side, string]>([
  ['customer', '/customer-deposits/apply'],
  ['vendor', '/vendor-deposits/apply'],
])('%s deposit apply: dated', (side, endpoint) => {
  it('defaults the date to today and sends it', async () => {
    renderModal(side);
    fireEvent.click(await screen.findByText('UM-209503-0001'));
    expect(dateInput().value).toBe('03/04/2095');
    fireEvent.click(submitButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith(endpoint, expect.objectContaining({
      depositPaymentId: 'dep-1', amount: 4_000_000, date: '2095-04-03',
    }), expect.objectContaining({ idempotencyKey: expect.any(String) }));
  });

  it('sends a back-dated day on or after the later of the deposit and Invoice dates', async () => {
    renderModal(side);
    fireEvent.click(await screen.findByText('UM-209503-0001'));
    fireEvent.change(dateInput(), { target: { value: '31/03/2095' } });
    fireEvent.click(submitButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ date: '2095-03-31' });
  });

  it('refuses a day before the Invoice date without calling the server', async () => {
    renderModal(side);
    fireEvent.click(await screen.findByText('UM-209503-0001'));
    fireEvent.change(dateInput(), { target: { value: '28/02/2095' } });
    expect(await screen.findByText(/tidak boleh sebelum 15/i)).toBeTruthy();
    expect(dateInput().getAttribute('aria-invalid')).toBe('true');
    expect((submitButton() as HTMLButtonElement).disabled).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses a day after today', async () => {
    renderModal(side);
    fireEvent.click(await screen.findByText('UM-209503-0001'));
    fireEvent.change(dateInput(), { target: { value: '04/04/2095' } });
    expect(await screen.findByText(/tidak boleh melewati hari ini/i)).toBeTruthy();
    expect((submitButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the server message with a hint for a coded refusal', async () => {
    post.mockRejectedValueOnce({
      response: { data: { error: 'Tahun buku 2095 sudah ditutup.', code: 'PERIOD_CLOSED' } },
    });
    renderModal(side);
    fireEvent.click(await screen.findByText('UM-209503-0001'));
    fireEvent.click(submitButton());
    expect(await screen.findByText(/Tahun buku 2095 sudah ditutup\. Tahun buku untuk tanggal itu sudah ditutup/)).toBeTruthy();
  });

  it('shows an uncoded server message as is', async () => {
    post.mockRejectedValueOnce({ response: { data: { error: 'Sisa deposit hanya Rp 1.00. Tidak cukup.' } } });
    renderModal(side);
    fireEvent.click(await screen.findByText('UM-209503-0001'));
    fireEvent.click(submitButton());
    expect(await screen.findByText('Sisa deposit hanya Rp 1.00. Tidak cukup.')).toBeTruthy();
  });
});
