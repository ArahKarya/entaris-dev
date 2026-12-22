import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, perms } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  perms: { editModules: [] as string[], caps: [] as string[] },
}));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('../../lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', () => ({
  can: (module: string, action = 'view') => action === 'view' || perms.editModules.includes(module),
  cap: (name: string) => perms.caps.includes(name),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import RefundVendorDepositModal from '../RefundVendorDepositModal';
import RefundCustomerDepositModal from '../RefundCustomerDepositModal';

const deposit = { id: 'dep-1', paymentNumber: 'PAY-0001', party: { id: 'party-1', name: 'PT Uji' }, amount: 10_000_000, remaining: 10_000_000 };

const invoices = [
  { id: 'inv-a', invoiceNumber: 'INV-A', date: '2026-01-05T00:00:00.000Z', dueDate: null, status: 'Submitted', outstanding: 3_000_000 },
  { id: 'inv-b', invoiceNumber: 'INV-B', date: '2026-02-05T00:00:00.000Z', dueDate: null, status: 'PartiallyPaid', outstanding: 2_000_000 },
  { id: 'inv-paid', invoiceNumber: 'INV-PAID', date: '2026-01-06T00:00:00.000Z', dueDate: null, status: 'Paid', outstanding: 0 },
  { id: 'inv-draft', invoiceNumber: 'INV-DRAFT', date: '2026-01-07T00:00:00.000Z', dueDate: null, status: 'Draft', outstanding: 1_000_000 },
  { id: 'inv-later', invoiceNumber: 'INV-LATER', date: '2999-01-01T00:00:00.000Z', dueDate: null, status: 'Submitted', outstanding: 1_000_000 },
];

function signIn(user: { paymentEdit: boolean; caps: string[] }) {
  perms.editModules = user.paymentEdit ? ['payment'] : [];
  perms.caps = user.caps;
}

function renderModal(side: 'vendor' | 'customer') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Modal = side === 'vendor' ? RefundVendorDepositModal : RefundCustomerDepositModal;
  return render(
    <QueryClientProvider client={qc}>
      <Modal isOpen onClose={vi.fn()} deposit={deposit} />
    </QueryClientProvider>,
  );
}

const submit = () => fireEvent.click(screen.getByRole('button', { name: /^proses$/i }));

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === '/parties/party-1') return { data: { outstandingAmount: 5_000_000 } };
    if (url === '/coa/flat') return { data: { data: [] } };
    if (url === '/purchase/invoices' || url === '/sales/invoices') return { data: { data: invoices } };
    throw new Error(`unexpected GET ${url}`);
  });
  post.mockResolvedValue({ data: { refundPaymentNumber: null } });
});

describe('Refund deposit modals: cash refund right', () => {
  it.each(['vendor', 'customer'] as const)('%s: hides the cash refund without deposit.refund', async (side) => {
    signIn({ paymentEdit: true, caps: [] });
    renderModal(side);
    expect(await screen.findByText(/hanya offset/i)).toBeTruthy();
    expect(screen.queryByText(/refund kas/i, { selector: 'label' })).toBeNull();
    expect(get.mock.calls.some(([url]) => url === '/coa/flat')).toBe(false);
  });

  it.each(['vendor', 'customer'] as const)('%s: hides the cash refund without edit on payments', async (side) => {
    signIn({ paymentEdit: false, caps: ['deposit.refund'] });
    renderModal(side);
    expect(await screen.findByText(/hanya offset/i)).toBeTruthy();
  });

  it.each(['vendor', 'customer'] as const)('%s: shows the cash refund with payment edit and deposit.refund', async (side) => {
    signIn({ paymentEdit: true, caps: ['deposit.refund'] });
    renderModal(side);
    expect(await screen.findByText(/refund kas/i, { selector: 'label' })).toBeTruthy();
    expect(screen.queryByText(/hanya offset/i)).toBeNull();
  });
});

describe('Refund deposit modals: chosen invoices', () => {
  it.each([
    ['vendor', '/purchase/invoices', '/vendor-deposits/dep-1/refund'],
    ['customer', '/sales/invoices', '/customer-deposits/dep-1/refund'],
  ] as const)('%s: lists open invoices up to the date and posts allocations that add up to the offset', async (side, listUrl, refundUrl) => {
    signIn({ paymentEdit: true, caps: [] });
    renderModal(side);
    fireEvent.click(await screen.findByRole('button', { name: /pilih invoice/i }));

    expect(await screen.findByText('INV-A')).toBeTruthy();
    expect(get).toHaveBeenCalledWith(listUrl, { params: { partyId: 'party-1', limit: 500 } });
    expect(screen.getByText('INV-B')).toBeTruthy();
    for (const hidden of ['INV-PAID', 'INV-DRAFT', 'INV-LATER']) expect(screen.queryByText(hidden)).toBeNull();

    fireEvent.change(screen.getByRole('spinbutton', { name: /INV-A/ }), { target: { value: '1500000' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: /INV-B/ }), { target: { value: '2000000' } });
    submit();

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const [url, body] = post.mock.calls[0];
    expect(url).toBe(refundUrl);
    expect(body).toMatchObject({
      offsetAmount: 3_500_000,
      allocations: [
        { invoiceId: 'inv-a', amount: 1_500_000 },
        { invoiceId: 'inv-b', amount: 2_000_000 },
      ],
      cashAmount: 0,
      cashAccountId: null,
    });
  });

  it.each(['vendor', 'customer'] as const)('%s: drops the amount of an invoice the earlier offset date hides', async (side) => {
    signIn({ paymentEdit: true, caps: [] });
    const { container } = renderModal(side);
    fireEvent.click(await screen.findByRole('button', { name: /pilih invoice/i }));
    await screen.findByText('INV-B');

    fireEvent.change(screen.getByRole('spinbutton', { name: /INV-A/ }), { target: { value: '1500000' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: /INV-B/ }), { target: { value: '2000000' } });
    fireEvent.change(container.ownerDocument.querySelector('input[type="date"]')!, { target: { value: '2026-02-01' } });
    await waitFor(() => expect(screen.queryByText('INV-B')).toBeNull());

    // Back to a later date: INV-B shows again, but its old amount is gone.
    fireEvent.change(container.ownerDocument.querySelector('input[type="date"]')!, { target: { value: '2026-03-01' } });
    expect(((await screen.findByRole('spinbutton', { name: /INV-B/ })) as HTMLInputElement).value).toBe('');
    fireEvent.change(container.ownerDocument.querySelector('input[type="date"]')!, { target: { value: '2026-02-01' } });
    await waitFor(() => expect(screen.queryByText('INV-B')).toBeNull());
    submit();

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const body = post.mock.calls[0][1];
    expect(body).toMatchObject({ date: '2026-02-01', offsetAmount: 1_500_000, allocations: [{ invoiceId: 'inv-a', amount: 1_500_000 }] });
  });

  it('sends no allocations for the automatic offset', async () => {
    signIn({ paymentEdit: true, caps: [] });
    renderModal('vendor');
    const offsetInput = await screen.findByLabelText(/offset ke hutang/i);
    fireEvent.change(offsetInput, { target: { value: '1000000' } });
    submit();

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const body = post.mock.calls[0][1];
    expect(body.offsetAmount).toBe(1_000_000);
    expect(body).not.toHaveProperty('allocations');
  });
});
