import { describe, expect, it } from 'vitest';
import {
  JOURNAL_KINDS,
  KIND_LABEL,
  PAYMENT_KINDS,
  cancelRoute,
  isInflowPaymentKind,
  kindLabel,
  signedPrefix,
  statusDocType,
} from './cash-ledger';

describe('kind labels', () => {
  it('labels every payment type and journal kind', () => {
    for (const k of [...PAYMENT_KINDS, ...JOURNAL_KINDS]) expect(KIND_LABEL[k]).toBeTruthy();
    expect(kindLabel('Transfer')).toBe('Pinbuk');
    expect(kindLabel('VendorDepositRefund')).toBe('Refund Uang Muka Supplier');
    expect(kindLabel('CustomerDepositRefund')).toBe('Refund Uang Muka Customer');
    expect(kindLabel('Unknown')).toBe('Unknown');
  });
});

describe('signedPrefix', () => {
  it('marks direction with a sign, not only colour', () => {
    expect(signedPrefix('in')).toBe('+');
    expect(signedPrefix('out')).toBe('−');
  });
});

describe('statusDocType', () => {
  it('maps the row source to the status registry doc type', () => {
    expect(statusDocType({ source: 'payment' })).toBe('payment');
    expect(statusDocType({ source: 'journal' })).toBe('journal');
  });
});

describe('cancelRoute', () => {
  it('cancels Receive/Pay/refunds through the confirmation dialog', () => {
    for (const kind of ['Receive', 'Pay', 'VendorRefund', 'CustomerRefund'] as const) {
      expect(cancelRoute({ source: 'payment', kind })).toEqual({ kind: 'dialog' });
    }
  });

  it('sends deposits and journals to their own modules', () => {
    expect(cancelRoute({ source: 'payment', kind: 'VendorDeposit' })).toMatchObject({ kind: 'redirect', path: '/vendor-deposits' });
    expect(cancelRoute({ source: 'payment', kind: 'CustomerDeposit' })).toMatchObject({ kind: 'redirect', path: '/customer-deposits' });
    expect(cancelRoute({ source: 'payment', kind: 'VendorDepositRefund' })).toMatchObject({ kind: 'redirect', path: '/vendor-deposits' });
    expect(cancelRoute({ source: 'payment', kind: 'CustomerDepositRefund' })).toMatchObject({ kind: 'redirect', path: '/customer-deposits' });
    for (const kind of JOURNAL_KINDS) {
      expect(cancelRoute({ source: 'journal', kind })).toMatchObject({ kind: 'redirect', path: '/gl' });
    }
  });

  it('points a deposit refund Payment at the deposit refund list', () => {
    expect(cancelRoute({ source: 'payment', kind: 'VendorDepositRefund' })).toMatchObject({
      message: 'Batalkan dari daftar refund uang muka di modul Uang Muka Supplier.',
    });
    expect(cancelRoute({ source: 'payment', kind: 'CustomerDepositRefund' })).toMatchObject({
      message: 'Batalkan dari daftar refund uang muka di modul Uang Muka Customer.',
    });
    expect(cancelRoute({ source: 'payment', kind: 'CustomerDeposit' })).toMatchObject({
      message: 'Batalkan dari modul Uang Muka Customer.',
    });
  });
});

describe('isInflowPaymentKind', () => {
  it('sorts every payment kind into in or out like the server INFLOW_PAYMENT_TYPES', () => {
    expect(PAYMENT_KINDS.filter(isInflowPaymentKind).sort()).toEqual(['CustomerDeposit', 'Receive', 'VendorDepositRefund', 'VendorRefund']);
    expect(isInflowPaymentKind('VendorDepositRefund')).toBe(true);
    expect(isInflowPaymentKind('CustomerDepositRefund')).toBe(false);
    expect(isInflowPaymentKind('Transfer')).toBe(false);
  });
});
