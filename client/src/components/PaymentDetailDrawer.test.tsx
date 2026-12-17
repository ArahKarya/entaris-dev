import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, toastError } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), toastError: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, delete: vi.fn() } }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError, info: vi.fn() } }));

import i18n from '@/i18n';
import PaymentDetailDrawer from './PaymentDetailDrawer';

const tf = i18n.getFixedT(null, 'finance') as unknown as (key: string, opts?: Record<string, unknown>) => string;

const payment = {
  id: 'pay-1',
  paymentNumber: 'PAY-209701-0001',
  paymentType: 'Receive',
  date: '2097-02-01T05:00:00.000Z',
  amount: '15000000.00',
  status: 'Submitted',
  party: { id: 'c-1', name: 'PT Uji' },
  account: { id: 'a-1', accountNumber: '1.1.1', name: 'Kas' },
  splits: [],
  allocations: [
    { id: 'al-1', invoiceType: 'SalesInvoice', invoiceId: 'si-1', invoiceNumber: 'SI-209701-0001', allocatedAmount: '5000000.00' },
    { id: 'al-2', invoiceType: 'OpeningReceivable', invoiceId: 'c-1', invoiceNumber: null, allocatedAmount: '10000000.00' },
  ],
  journalEntry: null,
};

describe('PaymentDetailDrawer allocations', () => {
  it('labels what the payment took from the opening and shows no invoice number for it', async () => {
    get.mockImplementation(async (url: string) => ({ data: url.startsWith('/attachments') ? [] : payment }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <PaymentDetailDrawer paymentId="pay-1" onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/^(Saldo awal piutang|Opening receivable)$/)).toBeTruthy();
    expect(screen.getByText('SI-209701-0001')).toBeTruthy();
    expect(screen.queryByText('c-1...')).toBeNull();
  });
});

describe('PaymentDetailDrawer payment type', () => {
  const renderType = async (paymentType: string, label: RegExp) => {
    get.mockImplementation(async (url: string) => ({
      data: url.startsWith('/attachments') ? [] : { ...payment, paymentType, allocations: [] },
    }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <PaymentDetailDrawer paymentId="pay-1" onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    await screen.findByText(label);
    return screen.getByText(/15\.000\.000|15,000,000/);
  };

  it('shows a Customer deposit refund as money out, not as a receipt', async () => {
    const amount = await renderType('CustomerDepositRefund', /^(Refund Uang Muka Customer|Customer deposit refund)$/);
    expect(amount.className).toContain('text-danger-text');
    expect(screen.queryByText(/^(Terima Pembayaran|Receive payment)$/)).toBeNull();
  });

  it('shows a Supplier deposit refund as money in', async () => {
    const amount = await renderType('VendorDepositRefund', /^(Refund Uang Muka Supplier|Supplier deposit refund)$/);
    expect(amount.className).toContain('text-success-text');
  });
});

describe('PaymentDetailDrawer refund cancel (PR-8.P5b)', () => {
  const refund = {
    ...payment, id: 'ref-1', paymentNumber: 'PAY-209704-0001', paymentType: 'CustomerRefund', sourcePaymentId: 'pay-1',
    allocations: [{ id: 'al-3', invoiceType: 'SalesInvoice', invoiceId: 'si-1', invoiceNumber: 'SI-209701-0001', allocatedAmount: '-3000000.00' }],
  };
  const renderDrawer = (data: Record<string, unknown>) => {
    get.mockImplementation(async (url: string) => ({ data: url.startsWith('/attachments') ? [] : data }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <PaymentDetailDrawer paymentId={String(data.id)} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
  };

  it('cancels a sourced refund after confirmation', async () => {
    post.mockResolvedValueOnce({ data: { id: 'ref-1', status: 'Cancelled' } });
    renderDrawer(refund);
    fireEvent.click(await screen.findByRole('button', { name: tf('paymentDetailDrawer.cancelRefund.button') }));
    fireEvent.click(await screen.findByRole('button', { name: tf('paymentDetailDrawer.cancelRefund.confirm') }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payments/ref-1/cancel'));
  });

  it('explains a refund cancel refused because its invoice was settled again', async () => {
    post.mockRejectedValueOnce({ response: { status: 400, data: { error: 'server text', code: 'REFUND_INVOICE_RESETTLED' } } });
    renderDrawer(refund);
    fireEvent.click(await screen.findByRole('button', { name: tf('paymentDetailDrawer.cancelRefund.button') }));
    fireEvent.click(await screen.findByRole('button', { name: tf('paymentDetailDrawer.cancelRefund.confirm') }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(tf('refundErrors.invoiceResettled')));
  });

  it('offers no cancel for a Receive or a refund without a source', async () => {
    renderDrawer({ ...refund, sourcePaymentId: null });
    await screen.findByText('PAY-209704-0001');
    expect(screen.queryByRole('button', { name: tf('paymentDetailDrawer.cancelRefund.button') })).toBeNull();
  });
});
