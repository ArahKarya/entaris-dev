// PR-8.P5b: a Customer / Supplier refund must name its source payment (decision #13), shows what
// that source can still give back (unallocated rest + invoices + opening) and explains coded refusals.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';
import { formatRupiah } from '@/lib/format';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { get, post } }));

// Native selects instead of the Radix/cmdk picker, labelled by their placeholder.
vi.mock('./purchase-cash/OptionPicker', () => ({
  OptionPicker: ({ value, onChange, options, placeholder, emptyLabel }: any) => (
    <select aria-label={placeholder} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{emptyLabel ?? ''}</option>
      {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

const customer = { id: 'c1', name: 'PT Pelanggan', partyType: 'Customer' };
vi.mock('@/hooks/usePartyPicker', () => ({
  usePartyPicker: ({ selectedId }: { selectedId?: string | null }) => ({
    pickerProps: { options: [{ value: customer.id, label: customer.name }], onSearchChange: () => {}, loading: false },
    options: [],
    parties: [customer],
    selectedParty: selectedId === customer.id ? customer : null,
    total: 1,
    isLoading: false,
  }),
}));

import PaymentModal from './PaymentModal';

const tf = i18n.getFixedT(null, 'finance') as unknown as (key: string, opts?: Record<string, unknown>) => string;

const refundable = {
  unallocated: '2000000.00',
  invoices: [{ invoiceType: 'SalesInvoice', invoiceId: 'si-1', invoiceNumber: 'SI-230901-0001', amount: '5000000.00' }],
  openings: [],
  total: '7000000.00',
};

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === '/coa/flat') {
      return { data: { data: [{ id: 'cash', accountNumber: '1.1.1', name: 'Kas', accountType: 'ASSET', isGroup: false }] } };
    }
    if (url === '/payments') {
      return { data: { data: [
        { id: 'r1', paymentNumber: 'PAY-230903-0001', partyId: 'c1', status: 'Submitted', paymentType: 'Receive', amount: '10000000.00', date: '2309-03-01' },
      ] } };
    }
    if (url === '/payments/r1') return { data: { id: 'r1', refundable } };
    // The saved state shows the transfer-proof list of the new payment.
    if (url.startsWith('/attachments/')) return { data: [] };
    return { data: { data: [] } };
  });
  post.mockResolvedValue({ data: { id: 'ref-1' } });
});

async function openRefund() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><PaymentModal isOpen onClose={vi.fn()} defaultType="CustomerRefund" /></QueryClientProvider>);
  fireEvent.change(await screen.findByLabelText(tf('paymentModal.choose')), { target: { value: 'c1' } });
  const cash = await screen.findByLabelText(tf('paymentModal.chooseAccount'));
  await waitFor(() => expect(cash.querySelectorAll('option').length).toBeGreaterThan(1));
  fireEvent.change(cash, { target: { value: 'cash' } });
  const source = await screen.findByLabelText(tf('paymentModal.source.choose'));
  await waitFor(() => expect(source.querySelectorAll('option').length).toBeGreaterThan(1));
  return source;
}

const saveButton = () => screen.getByRole('button', { name: tf('paymentModal.save') });

describe('PaymentModal sourced refund', () => {
  it('cannot be sent without a source payment', async () => {
    await openRefund();
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '1000000' } });
    expect(saveButton()).toHaveProperty('disabled', true);
    fireEvent.click(saveButton());
    expect(post).not.toHaveBeenCalled();
  });

  it('shows the limit of the chosen source and sends the source with the refund', async () => {
    const source = await openRefund();
    fireEvent.change(source, { target: { value: 'r1' } });
    expect(await screen.findByText('SI-230901-0001', { exact: false })).toBeTruthy();
    expect(screen.getByText(tf('refundLimit.unallocated'))).toBeTruthy();
    expect(screen.getByText(/7\.000\.000|7,000,000/)).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '7000000' } });
    await waitFor(() => expect(saveButton()).toHaveProperty('disabled', false));
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toBe('/payments');
    expect(post.mock.calls[0][1]).toMatchObject({ paymentType: 'CustomerRefund', partyId: 'c1', amount: 7000000, refundSourcePaymentId: 'r1' });
  });

  it('refuses an amount a cent above the limit', async () => {
    const source = await openRefund();
    fireEvent.change(source, { target: { value: 'r1' } });
    await screen.findByText(tf('refundLimit.unallocated'));
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '7000000.01' } });
    // The matcher text is compared to the whitespace-normalized DOM text (formatRupiah uses a no-break space).
    expect(await screen.findByText(tf('refundLimit.exceeds', { limit: formatRupiah(7000000) }).replace(/\s+/g, ' '))).toBeTruthy();
    expect(saveButton()).toHaveProperty('disabled', true);
  });

  it('explains a coded refusal from the server', async () => {
    post.mockRejectedValueOnce({ response: { status: 400, data: { error: 'server text', code: 'REFUND_EXCEEDS_SOURCE' } } });
    const source = await openRefund();
    fireEvent.change(source, { target: { value: 'r1' } });
    await screen.findByText(tf('refundLimit.unallocated'));
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '1000000' } });
    await waitFor(() => expect(saveButton()).toHaveProperty('disabled', false));
    fireEvent.click(saveButton());
    expect(await screen.findByText(tf('refundErrors.exceedsSource'))).toBeTruthy();
    expect(screen.queryByText('server text')).toBeNull();
  });
});

// PR-8.C4: one Idempotency-Key per opening of the form (E7-R3).
describe('PaymentModal Idempotency-Key', () => {
  async function fillRefund() {
    fireEvent.change(await screen.findByLabelText(tf('paymentModal.choose')), { target: { value: 'c1' } });
    const cash = await screen.findByLabelText(tf('paymentModal.chooseAccount'));
    await waitFor(() => expect(cash.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(cash, { target: { value: 'cash' } });
    const source = await screen.findByLabelText(tf('paymentModal.source.choose'));
    await waitFor(() => expect(source.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(source, { target: { value: 'r1' } });
    await screen.findByText(tf('refundLimit.unallocated'));
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '1000000' } });
    await waitFor(() => expect(saveButton()).toHaveProperty('disabled', false));
  }
  const keyOf = (call: unknown[]) => (call[2] as { idempotencyKey?: string } | undefined)?.idempotencyKey;

  it('a retry after a lost response carries the same key; reopening the form takes a new one', async () => {
    // The first answer never arrives (timeout / dropped connection): the payment may already be posted.
    post.mockRejectedValueOnce(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (isOpen: boolean) => (
      <QueryClientProvider client={qc}><PaymentModal isOpen={isOpen} onClose={vi.fn()} defaultType="CustomerRefund" /></QueryClientProvider>
    );
    const { rerender } = render(ui(true));
    await fillRefund();
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveButton()).toHaveProperty('disabled', false));
    // A new press, not the second half of a double click.
    fireEvent.click(document.body);
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));

    const first = keyOf(post.mock.calls[0]);
    expect(first).toMatch(/^[A-Za-z0-9:._-]{1,200}$/);
    expect(keyOf(post.mock.calls[1])).toBe(first);
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);

    rerender(ui(false));
    rerender(ui(true));
    await fillRefund();
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(keyOf(post.mock.calls[2])).toMatch(/^[A-Za-z0-9:._-]{1,200}$/);
    expect(keyOf(post.mock.calls[2])).not.toBe(first);
  });
});
