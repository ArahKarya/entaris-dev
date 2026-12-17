import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), delete: vi.fn() } }));

import PaymentDetailDrawer from './PaymentDetailDrawer';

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
