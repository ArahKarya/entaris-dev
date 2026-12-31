// PR-8.P7 (E4-R9 / E4-R10 / E5-R5): the payment form proposes allocations oldest first, lets the
// user change them, always sends the full `allocations` list with an `overpayment` mode, and offers
// "make it a deposit" for a rest that no Invoice or opening balance takes (decision #12).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { get, post } }));

// Native selects instead of the Radix/cmdk picker, labelled by their placeholder.
vi.mock('./purchase-cash/OptionPicker', () => ({
  OptionPicker: ({ value, onChange, options, placeholder }: any) => (
    <select aria-label={placeholder} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">-</option>
      {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

// The attachment section after saving reads its own endpoints; not under test here.
vi.mock('./AttachmentPreview', () => ({ default: () => null }));
vi.mock('./AttachmentUpload', () => ({ default: () => null }));

// Dated well before today, so the form's default date (today) may settle both.
const OPEN = [
  { id: 'inv-a', invoiceNumber: 'INV-A', date: '2020-01-01', outstanding: '5000000' },
  { id: 'inv-b', invoiceNumber: 'INV-B', date: '2020-01-03', outstanding: '5000000' },
];
const customer = { id: 'c1', name: 'PT Pelanggan Setia', partyType: 'Customer', receivableOutstanding: 10_000_000, payableOutstanding: 10_000_000 };
const CASH = { id: 'acc-bank', accountNumber: '1.1.2', name: 'Bank', accountType: 'ASSET', isGroup: false, isActive: true };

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

const tr = i18n.getFixedT(null, 'paymentRest') as unknown as (key: string, opts?: Record<string, unknown>) => string;
const tf = i18n.getFixedT(null, 'finance') as unknown as (key: string, opts?: Record<string, unknown>) => string;

let openInvoices = OPEN;

beforeEach(() => {
  openInvoices = OPEN;
  get.mockReset();
  post.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === `/parties/${customer.id}/open-invoices`) return { data: { data: openInvoices, total: openInvoices.length } };
    if (url === '/coa/flat') return { data: { data: [CASH] } };
    return { data: { data: [] } };
  });
  post.mockResolvedValue({ data: { id: 'pay-1', depositCredit: null } });
});

async function openForm(type: 'Receive' | 'Pay', amount: number) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><PaymentModal isOpen onClose={vi.fn()} defaultType={type} /></QueryClientProvider>);
  fireEvent.change(screen.getByLabelText(tf('paymentModal.choose')), { target: { value: customer.id } });
  await screen.findByRole('region', { name: tf('paymentModal.openInvoicesList') });
  await waitFor(() => expect(screen.getByRole('option', { name: /1\.1\.2/ })).toBeTruthy());
  fireEvent.change(screen.getByLabelText(tf('paymentModal.chooseAccount')), { target: { value: CASH.id } });
  fireEvent.change(screen.getByLabelText(/^Jumlah (diterima|dibayar)/), { target: { value: String(amount) } });
}

const saveButton = () => screen.getByRole('button', { name: tf('paymentModal.save') });
const amountInput = (n: string) => screen.getByLabelText(tf('paymentModal.allocation.rowAmount', { number: n })) as HTMLInputElement;

describe('PaymentModal allocation picker', () => {
  it('proposes oldest first and sends the full list with overpayment "reject"', async () => {
    await openForm('Receive', 7_000_000);
    expect(amountInput('INV-A').value).toBe('5.000.000');
    expect(amountInput('INV-B').value).toBe('2.000.000');

    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith('/payments', expect.objectContaining({
      paymentType: 'Receive',
      amount: 7_000_000,
      allocations: [{ invoiceType: 'SalesInvoice', invoiceId: 'inv-a', amount: 5_000_000 }, { invoiceType: 'SalesInvoice', invoiceId: 'inv-b', amount: 2_000_000 }],
      overpayment: 'reject',
    }), expect.objectContaining({ idempotencyKey: expect.any(String) }));
  });

  it('INV-B only: the rest is shown as a deposit already chosen and saved as one (27)', async () => {
    await openForm('Receive', 10_000_000);
    expect(screen.queryByRole('region', { name: tr('form.label') })).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: tf('paymentModal.allocation.rowSelect', { number: 'INV-A' }) }));
    expect(amountInput('INV-A').value).toBe('');

    const choice = screen.getByRole('region', { name: tr('form.label') });
    expect(within(choice).getByText(/5\.000\.000/)).toBeTruthy();
    expect(within(choice).getByText(tr('form.deposit'))).toBeTruthy();
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const body = post.mock.calls[0][1];
    expect(body.allocations).toEqual([{ invoiceType: 'SalesInvoice', invoiceId: 'inv-b', amount: 5_000_000 }]);
    expect(body.overpayment).toBe('deposit');
  });

  it('the rest can go to the other open Invoices, or the amount can be changed (27)', async () => {
    await openForm('Pay', 7_000_000);
    fireEvent.click(screen.getByRole('checkbox', { name: tf('paymentModal.allocation.rowSelect', { number: 'INV-B' }) }));
    fireEvent.click(screen.getByRole('button', { name: tr('form.changeAmount') }));
    expect(screen.getByLabelText('Jumlah dibayar (Rp)')).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: tr('form.spread') }));
    expect(amountInput('INV-B').value).toBe('2.000.000');
    expect(screen.queryByRole('region', { name: tr('form.label') })).toBeNull();
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toEqual(expect.objectContaining({ overpayment: 'reject', allocations: [expect.objectContaining({ amount: 5_000_000 }), expect.objectContaining({ amount: 2_000_000 })] }));
  });

  it('a payment to a Supplier names the Invoices as purchase Invoices', async () => {
    await openForm('Pay', 5_000_000);
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toEqual(expect.objectContaining({
      paymentType: 'Pay',
      allocations: [{ invoiceType: 'PurchaseInvoice', invoiceId: 'inv-a', amount: 5_000_000 }],
    }));
  });

  it('ticking Invoices fills an empty amount with their total, a typed amount stays (77)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><PaymentModal isOpen onClose={vi.fn()} defaultType="Pay" /></QueryClientProvider>);
    expect(screen.getByText('Pilih Supplier dulu.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(tf('paymentModal.choose')), { target: { value: customer.id } });
    await screen.findByRole('region', { name: tf('paymentModal.openInvoicesList') });
    expect(screen.getByText('Isi jumlahnya.')).toBeInTheDocument();
    const amount = screen.getByLabelText('Jumlah dibayar (Rp)');
    const tick = (n: string) => fireEvent.click(screen.getByRole('checkbox', { name: tf('paymentModal.allocation.rowSelect', { number: n }) }));
    tick('INV-B');
    expect(amount).toHaveValue('5.000.000');
    expect(screen.getByText('Pilih akun kas/bank.')).toBeInTheDocument();
    tick('INV-A');
    expect(amount).toHaveValue('10.000.000');
    fireEvent.change(amount, { target: { value: '7000000' } });
    tick('INV-A');
    expect(amount).toHaveValue('7.000.000');
  });

  it('a typed amount above the outstanding blocks saving', async () => {
    await openForm('Pay', 5_000_000);
    fireEvent.change(amountInput('INV-A'), { target: { value: '6000000' } });
    expect(screen.getByText(tf('paymentModal.allocation.rowInvalid'))).toBeTruthy();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('never proposes an Invoice dated after the payment and sends an empty list when nothing is chosen', async () => {
    openInvoices = [{ id: 'inv-late', invoiceNumber: 'INV-LATE', date: '2999-01-01', outstanding: '5000000' }];
    await openForm('Pay', 1_000_000);
    expect(amountInput('INV-LATE').disabled).toBe(true);
    // 10 jt payable - 5 jt on the Invoice = 5 jt opening, which takes the whole payment.
    expect(screen.queryByRole('region', { name: tr('form.label') })).toBeNull();
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toEqual(expect.objectContaining({ allocations: [], overpayment: 'reject' }));
  });

  it('a PAYMENT_OVERPAYMENT refusal shows the server message and offers the deposit choice', async () => {
    post.mockRejectedValueOnce({ response: { data: { error: 'Sisa pembayaran Rp 1000000.00 tidak teralokasi.', code: 'PAYMENT_OVERPAYMENT' } } });
    openInvoices = [{ id: 'inv-a', invoiceNumber: 'INV-A', date: '2020-01-01', outstanding: '5000000' }];
    await openForm('Receive', 6_000_000);
    // The form believes the 5 jt opening takes the 1 jt rest.
    expect(screen.queryByRole('region', { name: tr('form.label') })).toBeNull();
    fireEvent.click(saveButton());
    expect(await screen.findByText('Sisa pembayaran Rp 1000000.00 tidak teralokasi.')).toBeTruthy();
    expect(post.mock.calls[0]![1].overpayment).toBe('reject');
    expect(screen.getByText(tr('form.titleServer'))).toBeTruthy();

    post.mockResolvedValueOnce({ data: { id: 'pay-2', depositCredit: { id: 'dep-1', paymentNumber: 'PAY-2020-0002', amount: 1_000_000 } } });
    // The second press of a double click never accepts what the user has not read yet.
    fireEvent.click(screen.getByText(tr('form.titleServer')));
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1]).toEqual(expect.objectContaining({
      allocations: [{ invoiceType: 'SalesInvoice', invoiceId: 'inv-a', amount: 5_000_000 }],
      overpayment: 'deposit',
    }));
    const done = await screen.findByText(/PAY-2020-0002/);
    expect(within(done).getByText(/PAY-2020-0002/)).toBeTruthy();
  });

  it('a failed open-Invoice read says why Save is off and loads again on retry', async () => {
    let fail = true;
    get.mockImplementation(async (url: string) => {
      if (url === `/parties/${customer.id}/open-invoices`) {
        if (fail) throw Object.assign(new Error('Server error'), { response: { status: 500 } });
        return { data: { data: OPEN, total: OPEN.length } };
      }
      if (url === '/coa/flat') return { data: { data: [CASH] } };
      return { data: { data: [] } };
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><PaymentModal isOpen onClose={vi.fn()} defaultType="Receive" /></QueryClientProvider>);
    fireEvent.change(screen.getByLabelText(tf('paymentModal.choose')), { target: { value: customer.id } });

    expect(await screen.findByText(tf('paymentModal.allocation.loadFailed'))).toBeTruthy();
    expect(screen.queryByRole('region', { name: tf('paymentModal.openInvoicesList') })).toBeNull();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: tf('paymentModal.allocation.loadRetry') }));
    await screen.findByRole('region', { name: tf('paymentModal.openInvoicesList') });
    expect(screen.queryByText(tf('paymentModal.allocation.loadFailed'))).toBeNull();
  });

  it('a stale-list refusal reloads the open Invoices', async () => {
    post.mockRejectedValueOnce({ response: { data: { error: 'Invoice sudah lunas.', code: 'PAYMENT_ALLOCATION_INVOICE_NOT_OPEN' } } });
    await openForm('Receive', 5_000_000);
    const reads = get.mock.calls.filter(([url]) => url === `/parties/${customer.id}/open-invoices`).length;
    fireEvent.click(saveButton());
    expect(await screen.findByText(new RegExp(tf('paymentModal.allocation.staleList').slice(0, 30)))).toBeTruthy();
    await waitFor(() => expect(get.mock.calls.filter(([url]) => url === `/parties/${customer.id}/open-invoices`).length).toBeGreaterThan(reads));
  });
});

describe('51: opened from an unpaid Invoice', () => {
  const openFromInvoice = async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><PaymentModal isOpen onClose={vi.fn()} forInvoice={{ id: 'inv-b', partyId: customer.id, outstanding: 5_000_000 }} /></QueryClientProvider>);
    await screen.findByRole('region', { name: tf('paymentModal.openInvoicesList') });
    await waitFor(() => expect(screen.getByRole('option', { name: /1\.1\.2/ })).toBeTruthy());
    fireEvent.change(screen.getByLabelText(tf('paymentModal.chooseAccount')), { target: { value: CASH.id } });
  };
  const typeAmount = (value: number) => fireEvent.change(screen.getByLabelText(tf('paymentModal.amountReceive')), { target: { value: String(value) } });
  const savedBody = async () => {
    fireEvent.click(saveButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    return post.mock.calls[0]![1];
  };

  it('has the party, the open amount and that Invoice filled in', async () => {
    await openFromInvoice();
    expect(await savedBody()).toMatchObject({ partyId: customer.id, amount: 5_000_000, paymentType: 'Receive', allocations: [{ invoiceId: 'inv-b', amount: 5_000_000 }] });
  });

  it('a partial payment stays on that Invoice, not on an older one', async () => {
    await openFromInvoice();
    typeAmount(2_000_000);
    expect(amountInput('INV-A').value).toBe('');
    expect(amountInput('INV-B').value).toBe('2.000.000');
    expect(await savedBody()).toMatchObject({ amount: 2_000_000, allocations: [{ invoiceId: 'inv-b', amount: 2_000_000 }] });
  });

  it('never takes more than the Invoice has open', async () => {
    await openFromInvoice();
    typeAmount(6_000_000);
    expect(amountInput('INV-A').value).toBe('');
    expect(amountInput('INV-B').value).toBe('5.000.000');
  });

  it('a line the user typed no longer follows the amount', async () => {
    await openFromInvoice();
    fireEvent.change(amountInput('INV-B'), { target: { value: '1000000' } });
    typeAmount(3_000_000);
    expect(amountInput('INV-B').value).toBe('1.000.000');
  });

  it('an emptied amount follows the lines the user fills in (77)', async () => {
    await openFromInvoice();
    fireEvent.change(screen.getByLabelText(tf('paymentModal.amountReceive')), { target: { value: '' } });
    fireEvent.change(amountInput('INV-B'), { target: { value: '1000000' } });
    expect(await savedBody()).toMatchObject({ amount: 1_000_000, allocations: [{ invoiceId: 'inv-b', amount: 1_000_000 }] });
  });

  it('refilling goes to the oldest Invoice first', async () => {
    await openFromInvoice();
    fireEvent.click(screen.getByRole('button', { name: tf('paymentModal.allocation.refill') }));
    typeAmount(2_000_000);
    expect(amountInput('INV-A').value).toBe('2.000.000');
    expect(amountInput('INV-B').value).toBe('');
  });
});
