import { describe, expect, it } from 'vitest';
import { computeDeductions, splitShare } from './invoiceDeductions';

const KAS = { accountNumber: '1.1.1', name: 'Kas', isCash: true };
const KOMISI = { accountNumber: '6.10', name: 'Beban Komisi', isCash: false };

function allocation(allocatedAmount: number, amount: number, splits: Array<{ amount: number; account: typeof KAS }>, extra = {}) {
  return {
    allocatedAmount: String(allocatedAmount),
    payment: { paymentNumber: 'PAY-1', date: '2310-03-10', status: 'Submitted', amount: String(amount), splits, ...extra },
  };
}

describe('computeDeductions (E4-R13)', () => {
  it('counts a split by the share of the payment that settles this invoice: 100 jt over 60/40 gives 600 rb and 400 rb', () => {
    const splits = [{ amount: 99_000_000, account: KAS }, { amount: 1_000_000, account: KOMISI }];
    const a = computeDeductions([allocation(60_000_000, 100_000_000, splits)]);
    const b = computeDeductions([allocation(40_000_000, 100_000_000, splits)]);
    expect(a.total).toBe(600_000);
    expect(a.lines).toEqual([expect.objectContaining({ label: 'Beban Komisi', accountNumber: '6.10', amount: 600_000 })]);
    expect(b.total).toBe(400_000);
  });

  it('tells cash by the account isCash flag (CASH role), not by the 1.1 number', () => {
    const otherCash = { accountNumber: '9.9', name: 'Kas lain', isCash: true };
    const notCash = { accountNumber: '1.1.9', name: 'Titipan', isCash: false };
    const res = computeDeductions([allocation(10, 10, [{ amount: 6, account: otherCash }, { amount: 4, account: notCash }])]);
    expect(res.lines.map((l) => [l.accountNumber, l.amount])).toEqual([['1.1.9', 4]]);
  });

  it('rounds each split share to the cent and sums by account', () => {
    const splits = [{ amount: 99.99, account: KAS }, { amount: 0.01, account: KOMISI }, { amount: 1, account: KOMISI }];
    const res = computeDeductions([allocation(33.33, 101, splits), allocation(67.67, 101, splits, { paymentNumber: 'PAY-2' })]);
    // 1.01 of 101 in commission, 33.33/101 and 67.67/101 of it
    expect(res.byAccount).toEqual([{ label: 'Beban Komisi', accountNumber: '6.10', total: 1.01 }]);
  });

  it('skips cancelled payments, payments without splits and a zero payment amount', () => {
    expect(computeDeductions([
      allocation(10, 10, [{ amount: 1, account: KOMISI }], { status: 'Cancelled' }),
      allocation(10, 10, []),
      allocation(10, 0, [{ amount: 1, account: KOMISI }]),
    ]).total).toBe(0);
    expect(computeDeductions(undefined).total).toBe(0);
  });
});

describe('splitShare', () => {
  it('scales a split by allocated over payment amount, to the cent', () => {
    expect(splitShare(1_000_000, 60_000_000, 100_000_000)).toBe(600_000);
    expect(splitShare(1, 1, 3)).toBe(0.33);
    expect(splitShare(5, 5, 0)).toBe(0);
  });
});
