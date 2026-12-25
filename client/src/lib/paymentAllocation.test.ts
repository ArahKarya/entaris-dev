import { describe, it, expect } from 'vitest';
import {
  allocationPayload,
  fifoAllocations,
  invoiceDay,
  invalidAllocationIds,
  overpaymentMode,
  summarizeAllocation,
  type OpenInvoiceRow,
} from './paymentAllocation';

// Oldest first, the order GET /parties/:id/open-invoices returns.
const INVOICES: OpenInvoiceRow[] = [
  { id: 'a', invoiceNumber: 'INV-A', date: '2026-10-01', outstanding: '5000000' },
  { id: 'b', invoiceNumber: 'INV-B', date: '2026-10-03', outstanding: '5000000' },
  { id: 'c', invoiceNumber: 'INV-C', date: '2026-10-10', outstanding: '3000000' },
];

describe('fifoAllocations', () => {
  it('fills the oldest invoices first and stops at the amount', () => {
    expect(fifoAllocations(INVOICES, 7_000_000, '2026-10-31')).toEqual({ a: 5_000_000, b: 2_000_000 });
  });

  it('skips an invoice dated after the payment (E4-R9: a receipt on 5 Oct settles only INV-A and INV-B)', () => {
    expect(fifoAllocations(INVOICES, 20_000_000, '2026-10-05')).toEqual({ a: 5_000_000, b: 5_000_000 });
  });

  it('works in cents, so fractions do not drift', () => {
    const rows: OpenInvoiceRow[] = [
      { id: 'x', invoiceNumber: 'X', date: '2026-10-01', outstanding: '0.1' },
      { id: 'y', invoiceNumber: 'Y', date: '2026-10-01', outstanding: '0.2' },
    ];
    expect(fifoAllocations(rows, 0.3, '2026-10-01')).toEqual({ x: 0.1, y: 0.2 });
  });

  it('allocates nothing for a zero amount', () => {
    expect(fifoAllocations(INVOICES, 0, '2026-10-31')).toEqual({});
  });
});

describe('invoiceDay', () => {
  it('keeps a date-only value and reads a timestamp in the browser calendar', () => {
    expect(invoiceDay('2026-10-01')).toBe('2026-10-01');
    const local = new Date(2026, 9, 1, 0, 0, 0);
    expect(invoiceDay(local.toISOString())).toBe('2026-10-01');
  });
});

describe('summarizeAllocation', () => {
  it('splits the rest into what the opening balance takes and the excess', () => {
    expect(summarizeAllocation({ amount: 10_000_000, lines: { b: 5_000_000 }, openingOutstanding: 2_000_000 })).toEqual({
      allocated: 5_000_000,
      remainder: 5_000_000,
      toOpening: 2_000_000,
      excess: 3_000_000,
    });
  });

  it('has no excess when the opening takes the rest', () => {
    expect(summarizeAllocation({ amount: 1_000, lines: {}, openingOutstanding: 5_000 }).excess).toBe(0);
  });

  it('reports an allocation above the amount as a negative remainder', () => {
    expect(summarizeAllocation({ amount: 1_000, lines: { a: 1_500 }, openingOutstanding: 0 })).toEqual({
      allocated: 1_500,
      remainder: -500,
      toOpening: 0,
      excess: 0,
    });
  });
});

describe('invalidAllocationIds', () => {
  it('flags a line above its outstanding and a line on an Invoice dated after the payment', () => {
    const bad = invalidAllocationIds(INVOICES, { a: 5_000_000.01, b: 5_000_000.02, c: 1 }, '2026-10-05');
    expect([...bad].sort()).toEqual(['b', 'c']);
  });
});

describe('allocationPayload', () => {
  it('sends every chosen line with an amount, in the list order, and drops empty ones', () => {
    expect(allocationPayload(INVOICES, { c: 1_000, a: 0, b: 2_500.5 }, 'SalesInvoice')).toEqual([
      { invoiceType: 'SalesInvoice', invoiceId: 'b', amount: 2_500.5 },
      { invoiceType: 'SalesInvoice', invoiceId: 'c', amount: 1_000 },
    ]);
  });

  it('is an empty list (not undefined) when nothing is chosen, so the server runs no FIFO', () => {
    expect(allocationPayload(INVOICES, {}, 'PurchaseInvoice')).toEqual([]);
  });
});

describe('overpaymentMode', () => {
  it('asks for a deposit only when there is an excess and the user chose it', () => {
    expect(overpaymentMode(3_000_000, true)).toBe('deposit');
    expect(overpaymentMode(3_000_000, false)).toBe('reject');
    expect(overpaymentMode(0.01, true)).toBe('reject');
  });
});
