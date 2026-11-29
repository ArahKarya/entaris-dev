import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import {
  purchaseReturnJournalLines, repeatedReturnLineIds, returnAccrualValue, returnPayableValue, returnableQty, splitReturnPayable,
} from '../purchaseReturnLines';

const d = (v: Decimal.Value) => new Decimal(v);
const zero = d(0);

describe('returnPayableValue', () => {
  it('values an invoice line per physical kg it covers', () => {
    // PI 10.000 kg = 50 jt, 500 kg back -> 2,5 jt.
    const v = returnPayableValue({ amount: d(50_000_000), covered: d(10_000), returnedQty: zero, returnedAmount: zero, quantity: d(500) });
    expect(v.unitValue.toFixed(6)).toBe('5000.000000');
    expect(v.amount.toFixed(2)).toBe('2500000.00');
  });

  it('a refaksi line is valued over the STT quantity it closes, not the billed quantity', () => {
    // Final billing of 380 kg (20 kg refaksi) closes 400 kg: 1.900.000 / 400 = 4.750 per kg.
    const v = returnPayableValue({ amount: d(1_900_000), covered: d(400), returnedQty: zero, returnedAmount: zero, quantity: d(50) });
    expect(v.amount.toFixed(2)).toBe('237500.00');
  });

  it('the return that takes what is left takes the rest of the amount, without cents left behind', () => {
    const first = returnPayableValue({ amount: d(100), covered: d(3), returnedQty: zero, returnedAmount: zero, quantity: d(1) });
    expect(first.amount.toFixed(2)).toBe('33.33');
    const second = returnPayableValue({ amount: d(100), covered: d(3), returnedQty: d(1), returnedAmount: first.amount, quantity: d(1) });
    expect(second.amount.toFixed(2)).toBe('33.33');
    const last = returnPayableValue({ amount: d(100), covered: d(3), returnedQty: d(2), returnedAmount: d('66.66'), quantity: d(1) });
    expect(last.amount.toFixed(2)).toBe('33.34');
  });

  it('a line that covers nothing has no value', () => {
    expect(returnPayableValue({ amount: d(10), covered: zero, returnedQty: zero, returnedAmount: zero, quantity: d(1) }).amount.toFixed(2)).toBe('0.00');
  });
});

describe('returnableQty', () => {
  it('is covered less the active returns, never below 0', () => {
    expect(returnableQty(d(600), d(100)).toFixed(3)).toBe('500.000');
    expect(returnableQty(d(600), d(700)).toFixed(3)).toBe('0.000');
  });
});

describe('returnAccrualValue', () => {
  const line = { receiptQty: d(3), lockedUnitCost: d('33.333333'), accrualReversed: zero, accrualReturned: zero };

  it('takes back round(qty x locked cost, 2) of an STT line not billed yet', () => {
    const v = returnAccrualValue({ receiptQty: d(1_000), lockedUnitCost: d(5_000), remainder: d(1_000), accrualReversed: zero, accrualReturned: zero, quantity: d(100) });
    expect(v.amount.toFixed(2)).toBe('500000.00');
    expect(v.unitValue.toFixed(0)).toBe('5000');
  });

  it('taking all of the remainder takes what is left of the accrual after invoices and earlier returns', () => {
    // A = round(3 x 33,333333, 2) = 100,00; one kg billed reversed 33,33, one kg returned took 33,33.
    const v = returnAccrualValue({ ...line, remainder: d(1), accrualReversed: d('33.33'), accrualReturned: d('33.33'), quantity: d(1) });
    expect(v.amount.toFixed(2)).toBe('33.34');
    expect(returnAccrualValue({ ...line, remainder: d(3), quantity: d(1) }).amount.toFixed(2)).toBe('33.33');
  });
});

describe('splitReturnPayable', () => {
  it('reduces the outstanding first and credits the rest', () => {
    const open = splitReturnPayable(d(2_500_000), d(20_000_000));
    expect([open.apReduce.toFixed(2), open.credit.toFixed(2)]).toEqual(['2500000.00', '0.00']);
    const paid = splitReturnPayable(d(2_500_000), d(0));
    expect([paid.apReduce.toFixed(2), paid.credit.toFixed(2)]).toEqual(['0.00', '2500000.00']);
    const mixed = splitReturnPayable(d(2_500_000), d(1_000_000));
    expect([mixed.apReduce.toFixed(2), mixed.credit.toFixed(2)]).toEqual(['1000000.00', '1500000.00']);
  });
});

describe('repeatedReturnLineIds', () => {
  it('lists the invoice or STT lines named twice', () => {
    expect(repeatedReturnLineIds([{ purchaseInvoiceItemId: 'a' }, { purchaseInvoiceItemId: 'b' }, { purchaseInvoiceItemId: 'a' }])).toEqual(['a']);
    expect(repeatedReturnLineIds([{ goodsReceiptItemId: 'x' }, { goodsReceiptItemId: 'y' }])).toEqual([]);
  });
});

describe('purchaseReturnJournalLines', () => {
  const accounts = { ap: 'AP', vendorDeposit: 'VD', accruedPayable: 'ACC', variance: 'PPV' };
  const base = { partyId: 'S', description: 'Retur', accounts, apReduce: zero, credit: zero, accrual: zero };

  it('goods out at an average above the invoice price: the difference is a debit on 5.11', () => {
    const { lines, variance } = purchaseReturnJournalLines({ ...base, apReduce: d(2_500_000), inventoryCredit: new Map([['INV', d(2_600_000)]]) });
    expect(variance.toFixed(2)).toBe('100000.00');
    expect(lines).toEqual([
      { accountId: 'AP', debit: '2500000.00', credit: '0', partyId: 'S', description: 'Retur' },
      { accountId: 'INV', debit: '0', credit: '2600000.00', partyId: null, description: 'Retur' },
      { accountId: 'PPV', debit: '100000.00', credit: '0', partyId: null, description: 'Retur' },
    ]);
  });

  it('a credit and an accrual carry the Supplier; a value below the payable credits 5.11', () => {
    const { lines, variance } = purchaseReturnJournalLines({
      ...base, apReduce: d(100), credit: d(50), accrual: d(25), inventoryCredit: new Map([['INV', d(150)]]),
    });
    expect(variance.toFixed(2)).toBe('-25.00');
    expect(lines.map((l) => [l.accountId, l.debit, l.credit, l.partyId])).toEqual([
      ['AP', '100.00', '0', 'S'], ['VD', '50.00', '0', 'S'], ['ACC', '25.00', '0', 'S'], ['INV', '0', '150.00', null], ['PPV', '0', '25.00', null],
    ]);
  });
});
