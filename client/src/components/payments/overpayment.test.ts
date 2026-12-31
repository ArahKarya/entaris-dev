import { describe, expect, it } from 'vitest';
import { restCauseKey, restDecisionBody, restFormErrors, spreadExcess, type OpenRest, type RestForm } from './overpayment';

const row = { rest: '2000000.00', available: '1500000.00', cause: 'overpaid', payment: {} } as OpenRest;
const form: RestForm = { decision: 'deposit', amount: 1_500_000, targetInvoiceId: 'inv', accountId: 'bank', bankMutationDate: '2026-12-01', bankReference: ' TRF-1 ', reason: ' salah ' };

describe('restFormErrors', () => {
  it('asks each decision for what it needs', () => {
    const bare = { ...form, targetInvoiceId: '', accountId: '', bankMutationDate: '', bankReference: '', reason: '' };
    expect(restFormErrors(row, bare)).toEqual([]);
    expect(restFormErrors(row, { ...bare, decision: 'move' })).toEqual(['target', 'bankDate', 'bankReference']);
    expect(restFormErrors(row, { ...bare, decision: 'refund' })).toEqual(['account', 'bankDate', 'bankReference']);
    expect(restFormErrors(row, { ...bare, decision: 'correct' })).toEqual(['bankDate', 'bankReference', 'reason']);
    expect(restFormErrors(row, { ...bare, decision: 'leave' })).toEqual(['reason']);
  });

  it('uses no more than what is there; leaving may take the whole rest', () => {
    expect(restFormErrors(row, { ...form, amount: 1_500_000.01 })).toEqual(['amount']);
    expect(restFormErrors(row, { ...form, amount: 0 })).toEqual(['amount']);
    expect(restFormErrors(row, { ...form, decision: 'leave', amount: 2_000_000 })).toEqual([]);
  });
});

it('the body holds only what the decision asks for, so the server does not refuse a field of another one', () => {
  expect(restDecisionBody({ ...form, reason: '' })).toEqual({ decision: 'deposit', amount: 1_500_000 });
  expect(restDecisionBody({ ...form, decision: 'move' })).toEqual({ decision: 'move', amount: 1_500_000, targetInvoiceId: 'inv', bankMutationDate: '2026-12-01', bankReference: 'TRF-1', reason: 'salah' });
  expect(restDecisionBody({ ...form, decision: 'refund' })).toMatchObject({ accountId: 'bank' });
  expect(restDecisionBody({ ...form, decision: 'leave' })).toEqual({ decision: 'leave', amount: 1_500_000, reason: 'salah' });
});

it('a cause that does not hold anything back needs no words', () => {
  expect(restCauseKey('overpaid')).toBeNull();
  expect(restCauseKey('open-invoices')).toBeNull();
  expect(restCauseKey('opening-untraced')).toBe('opening');
});

describe('spreadExcess', () => {
  const invoices = [
    { id: 'a', invoiceNumber: 'A', date: '2026-01-01', outstanding: '5' }, { id: 'late', invoiceNumber: 'L', date: '2026-03-01', outstanding: '9' },
    { id: 'b', invoiceNumber: 'B', date: '2026-01-02', outstanding: '4.5' },
  ];

  it('fills the other Invoices oldest first and leaves the lines the user has', () => {
    expect(spreadExcess(invoices, { b: 1 }, 7, '2026-02-01')).toEqual({ a: 5, b: 3 });
  });

  it('gives the same lines back when no Invoice has room', () => {
    const full = { a: 5, b: 4.5 };
    expect(spreadExcess(invoices, full, 7, '2026-02-01')).toBe(full);
  });
});
