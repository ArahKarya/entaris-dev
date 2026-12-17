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
