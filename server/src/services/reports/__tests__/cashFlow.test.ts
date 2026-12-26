import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import type { CashFlowCategory } from '../../coa/reportAttributes';
import { classifyCashFlow, type FlowAccount } from '../cashFlow';

const D = (v: number) => new Prisma.Decimal(v);
const mv = (debit: number, credit: number) => ({ debit: D(debit), credit: D(credit) });
const acc = (id: string, accountNumber: string): FlowAccount => ({ id, accountNumber, name: `Akun ${accountNumber}` });

const accounts = new Map([
  ['bank', acc('bank', '1.1.2')],
  ['bni', acc('bni', '1.1.10')],
  ['ar', acc('ar', '1.2.1')],
  ['asset', acc('asset', '1.6.1')],
  ['accum', acc('accum', '1.7.1')],
  ['capital', acc('capital', '3.3')],
  ['fee', acc('fee', '6.5')],
  ['gain', acc('gain', '7.1')],
  ['capex', acc('capex', '7.2')],
  ['misc', acc('misc', '9.9')],
  ['unmapped', acc('unmapped', '1.1.11')],
]);
const categories: Record<string, CashFlowCategory | null> = {
  ar: 'OPERATING', asset: 'INVESTING', accum: 'NON_CASH', capital: 'FINANCING', fee: 'OPERATING', gain: 'OPERATING',
  capex: 'INVESTING', misc: null, unmapped: 'CASH',
};
const classify = (lines: Array<[string, ReturnType<typeof mv>]>, fixed: Array<[string, ReturnType<typeof mv>]> = []) => classifyCashFlow({
  cashIds: new Set(['bank', 'bni']),
  cashJournalLines: new Map(lines),
  fixedAssetJournalLines: new Map(fixed),
  accounts,
  categoryOf: (id) => categories[id] ?? null,
});
const amounts = (rows: Array<{ account: FlowAccount; amount: Prisma.Decimal }>) => rows.map((r) => [r.account.id, r.amount.toFixed(2)]);

describe('classifyCashFlow (E2-R20)', () => {
  it('gives each counterpart line its own value: 280 receivable net of a 2.5 commission is 277.5 in', () => {
    // DR bank 277.5, DR fee 2.5 / CR receivable 280; cash rows are skipped.
    const r = classify([['bank', mv(277.5, 0)], ['ar', mv(0, 280)], ['fee', mv(2.5, 0)]]);
    expect(r.totals.operating.toFixed(2)).toBe('277.50');
    expect(amounts(r.details.operating)).toEqual([['ar', '280.00'], ['fee', '-2.50']]);
    expect(r.totals.investing.isZero() && r.totals.financing.isZero()).toBe(true);
  });

  it('puts the whole cash of a fixed-asset journal in investing, the disposal gain included', () => {
    // Book value 80 sold for 100: DR bank 100, DR accum 40 / CR asset 120, CR gain 20.
    const lines: Array<[string, ReturnType<typeof mv>]> = [['bank', mv(100, 0)], ['accum', mv(40, 0)], ['asset', mv(0, 120)], ['gain', mv(0, 20)]];
    const r = classify([...lines, ['ar', mv(0, 30)]], lines);
    expect(r.totals.investing.toFixed(2)).toBe('100.00');
    expect(amounts(r.details.investing)).toEqual([['asset', '120.00'], ['accum', '-40.00'], ['gain', '20.00']]);
    // The gain account's own receipts outside the disposal stay in operating.
    expect(amounts(r.details.operating)).toEqual([['ar', '30.00']]);
    expect(r.review).toEqual([]);
  });

  it('98: the disposal of a registered asset is one row with the cash received; the section total stays', () => {
    const sale: Array<[string, ReturnType<typeof mv>]> = [['bank', mv(100, 0)], ['accum', mv(40, 0)], ['asset', mv(0, 120)], ['gain', mv(0, 20)]];
    const purchase = 30;
    const all: Array<[string, ReturnType<typeof mv>]> = [['bank', mv(100, purchase)], ['accum', mv(40, 0)], ['asset', mv(purchase, 120)], ['gain', mv(0, 20)]];
    const r = classifyCashFlow({
      cashIds: new Set(['bank']), cashJournalLines: new Map(all), fixedAssetJournalLines: new Map(all), assetSaleLines: new Map(sale),
      accounts, categoryOf: (id) => categories[id] ?? null,
    });
    expect(r.assetSale.toFixed(2)).toBe('100.00');
    expect(amounts(r.details.investing)).toEqual([['asset', '-30.00']]);
    expect(r.totals.investing.toFixed(2)).toBe('70.00');
    expect(r.totals.operating.isZero()).toBe(true);
  });

  it('splits one account between a fixed-asset journal and its other cash journals', () => {
    const r = classify([['gain', mv(0, 25)]], [['gain', mv(0, 20)]]);
    expect(amounts(r.details.investing)).toEqual([['gain', '20.00']]);
    expect(amounts(r.details.operating)).toEqual([['gain', '5.00']]);
  });

  it('keeps one investing row for an INVESTING account inside and outside fixed-asset journals', () => {
    // Disposal gain booked on an INVESTING account: 20 in a disposal journal, 5 of scrap proceeds outside one.
    const r = classify([['capex', mv(0, 25)]], [['capex', mv(0, 20)]]);
    expect(amounts(r.details.investing)).toEqual([['capex', '25.00']]);
    expect(r.totals.investing.toFixed(2)).toBe('25.00');
    expect(r.details.operating).toEqual([]);
  });

  it('classifies financing, and keeps unusable categories in operating for review', () => {
    const r = classify([['capital', mv(0, 200)], ['misc', mv(10, 0)], ['unmapped', mv(50, 0)], ['accum', mv(0, 1)]]);
    expect(r.totals.financing.toFixed(2)).toBe('200.00');
    expect(r.totals.operating.toFixed(2)).toBe('-59.00');
    expect(r.review.map((x) => [x.account.id, x.category, x.amount.toFixed(2)])).toEqual([
      ['unmapped', 'CASH', '-50.00'], ['accum', 'NON_CASH', '1.00'], ['misc', null, '-10.00'],
    ]);
  });

  it('shows nothing for a transfer between cash accounts and drops zero rows', () => {
    const r = classify([['bank', mv(0, 50)], ['bni', mv(50, 0)], ['fee', mv(5, 5)]]);
    expect([r.details.operating, r.details.investing, r.details.financing]).toEqual([[], [], []]);
    expect(r.totals.operating.isZero()).toBe(true);
  });
});
