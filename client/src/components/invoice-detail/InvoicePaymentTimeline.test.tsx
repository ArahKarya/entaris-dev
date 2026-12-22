import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { InvoicePaymentTimeline, type PaymentTimelineEntry } from './InvoicePaymentTimeline';

const entries: PaymentTimelineEntry[] = [
  { kind: 'deposit', id: 'app-1', label: 'PAY-202610-0001', date: '2026-10-01', amount: 4_000_000 },
];

describe('InvoicePaymentTimeline: batal alokasi uang muka', () => {
  it('menampilkan tombol batal bila pengguna boleh membatalkan', () => {
    const onCancel = vi.fn();
    render(<InvoicePaymentTimeline entries={entries} isSales invoiceCancelled={false} onCancelDepositApp={onCancel} />);
    fireEvent.click(screen.getByRole('button'));
    expect(onCancel).toHaveBeenCalledWith('app-1');
  });

  it('menyembunyikan tombol batal tanpa capability doc.cancel', () => {
    render(<InvoicePaymentTimeline entries={entries} isSales invoiceCancelled={false} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('InvoicePaymentTimeline: kredit Supplier dari revisi harga', () => {
  const credit: PaymentTimelineEntry[] = [
    { kind: 'credit', id: 'alloc-9', label: 'PAY-202612-0009', date: '2026-12-01', amount: -1_000_000 },
  ];

  it('memberi label kredit Supplier, bukan tunai/bank, tanpa tombol batal', () => {
    render(<InvoicePaymentTimeline entries={credit} isSales={false} invoiceCancelled={false} onCancelDepositApp={vi.fn()} />);
    expect(screen.getByText(/Kredit Supplier \(revisi harga\)|Supplier credit \(price revision\)/)).toBeTruthy();
    expect(screen.queryByText(/^(Tunai\/Bank|Cash\/bank)$/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
