import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('@/lib/pdf/useCompanyPDF', () => ({ useCompanyPDF: () => ({}) }));

import { SalesReturnDetailDrawer } from './SalesReturnDetailDrawer';

const doc = {
  id: 'r1', returnNumber: 'RN-202612-0001', date: '2026-12-03', status: 'Submitted', subtotal: 0, taxAmount: '550.00', pphAmount: 0,
  totalReturn: 0, arReducedAmount: 0, creditCreatedAmount: 0, buyerNoteNumber: 'NR-007', customer: { id: 'c', name: 'Toko Lama' },
  salesInvoice: null, deliveryOrder: { id: 'do-1', doNumber: 'SJ-202611-0004' },
  items: [{ id: 'l1', itemName: 'Beras', quantity: '5.000', unit: 'kg', rate: 0, amount: 0, restock: true }],
  journal: { entryNumber: 'JV-RN-202612-0001', items: [{ id: 'j1', debit: '5000.00', credit: 0, account: { accountNumber: '1.4.2', name: 'Persediaan' } }] },
};

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <SalesReturnDetailDrawer returnId="r1" onClose={vi.fn()} onOpenInvoice={vi.fn()} />
  </QueryClientProvider>,
);

describe('SalesReturnDetailDrawer', () => {
  beforeEach(() => get.mockReset());

  it('a return before billing names its Surat Jalan and PPN, without prices, receivable or credit note', async () => {
    get.mockResolvedValue({ data: doc });
    show();
    expect(await screen.findByText('SJ-202611-0004')).toBeInTheDocument();
    expect(screen.getByText('NR-007')).toBeInTheDocument();
    expect(screen.getByText('PPN Keluaran yang dibalik')).toBeInTheDocument();
    expect(screen.getByText(/JV-RN-202612-0001/)).toBeInTheDocument();
    expect(screen.queryByText('Mengurangi piutang Invoice')).not.toBeInTheDocument();
    expect(screen.queryByText('Jumlah')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /PDF/ })).not.toBeInTheDocument();
  });

  it('a return of an Invoice keeps its figures and credit note', async () => {
    get.mockResolvedValue({ data: { ...doc, deliveryOrder: null, salesInvoice: { id: 'si', invoiceNumber: 'SI-1' }, items: [{ ...doc.items[0], rate: 1000, amount: 5000 }] } });
    show();
    expect(await screen.findByText('SI-1')).toBeInTheDocument();
    expect(screen.getByText('Mengurangi piutang Invoice')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /PDF|nota/i })).toBeInTheDocument();
  });
});
