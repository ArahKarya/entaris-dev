import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { cashDaysFromLines } from '../dashboardCash';

const D = (v: number) => new Prisma.Decimal(v);
const line = (day: string, ref: string, debit: number, credit: number, referenceType = 'JournalEntry') =>
  ({ day, referenceType, referenceId: ref, debit: D(debit), credit: D(credit) });
const plain = (r: ReturnType<typeof cashDaysFromLines>) => ({
  days: r.days.map((d) => [d.date, d.cashIn.toFixed(2), d.cashOut.toFixed(2)]),
  totalIn: r.totalIn.toFixed(2),
  totalOut: r.totalOut.toFixed(2),
});

describe('cashDaysFromLines (dashboard cash widget, E2-R20)', () => {
  it('nets each document per day: receipts in, payments out, a transfer between cash accounts nowhere', () => {
    const r = cashDaysFromLines([
      line('2413-06-10', 'receipt', 277.5, 0),
      line('2413-06-10', 'fee', 0, 30),
      line('2413-06-11', 'transfer', 50, 0), // into BNI
      line('2413-06-11', 'transfer', 0, 50), // out of the bank
      line('2413-06-12', 'cashbook', 0, 12, 'CashBook'),
    ]);
    expect(plain(r)).toEqual({
      days: [['2413-06-10', '277.50', '30.00'], ['2413-06-12', '0.00', '12.00']],
      totalIn: '277.50',
      totalOut: '42.00',
    });
  });

  it('counts only the non-cash part of a document that also moves money between cash accounts', () => {
    // DR Bank 100, CR Kas 30, CR Piutang 70: 70 came in, the 30 only moved.
    const r = cashDaysFromLines([line('2413-07-01', 'mixed', 100, 0), line('2413-07-01', 'mixed', 0, 30)]);
    expect(plain(r)).toEqual({ days: [['2413-07-01', '70.00', '0.00']], totalIn: '70.00', totalOut: '0.00' });
  });

  it('keeps two documents with the same id but another type apart and sums days in order', () => {
    const r = cashDaysFromLines([
      line('2413-07-03', 'x', 0, 5, 'Payment'),
      line('2413-07-02', 'x', 8, 0),
      line('2413-07-03', 'x', 1.25, 0),
    ]);
    expect(plain(r)).toEqual({
      days: [['2413-07-02', '8.00', '0.00'], ['2413-07-03', '1.25', '5.00']],
      totalIn: '9.25',
      totalOut: '5.00',
    });
  });

  it('is empty without lines', () => {
    expect(plain(cashDaysFromLines([]))).toEqual({ days: [], totalIn: '0.00', totalOut: '0.00' });
  });
});
