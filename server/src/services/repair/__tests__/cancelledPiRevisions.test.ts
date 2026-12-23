import { describe, expect, it } from 'vitest';
import { quantityLeft } from '../cancelledPiRevisionFacts';
import { classifyRevision } from '../cancelledPiRevisions';

const base = { doubt: null, period: null, dateYearClosed: false, worse: false, unknown: null, blocked: null } as const;
const verdict = (over: Partial<Parameters<typeof classifyRevision>[0]>) => {
  const { cls, cause, choices } = classifyRevision({ ...base, ...over });
  return `${cls} ${cause} ${choices.join('|')}`;
};

describe('classifyRevision', () => {
  it.each<[string, Partial<Parameters<typeof classifyRevision>[0]>]>([
    ['irreversible active-revision void-split|void-only', {}],
    ['irreversible items-unclear void-only', { unknown: 'items-unclear' }],
    ['irreversible today-closed void-only', { blocked: 'today-closed' }],
    ['closed-year active-revision correct-today', { period: 'closed-year', dateYearClosed: true }],
    ['closed-year not-in-average skip', { period: 'closed-year', dateYearClosed: true, unknown: 'not-in-average' }],
    ['closed-year stored-year-closed skip', { period: 'closed-year' }],
    ['closed-year party-worse skip', { period: 'closed-year', dateYearClosed: true, worse: true }],
    ['closed-year supplier-credit skip', { period: 'closed-year', dateYearClosed: true, doubt: 'supplier-credit' }],
    ['period-locked active-revision skip', { period: 'period-locked' }],
    ['no-fiscal-year active-revision skip', { period: 'no-fiscal-year' }],
    ['review party-worse skip', { worse: true, unknown: 'items-unclear' }],
    ['review supplier-credit skip', { doubt: 'supplier-credit', worse: true }],
  ])('%s', (expected, over) => {
    expect(verdict(over)).toBe(expected);
  });
});

describe('quantityLeft', () => {
  const left = (stockNow: number, since: Parameters<typeof quantityLeft>[1]) => {
    const r = quantityLeft(stockNow, since);
    return [r.atRevision.toString(), r.left.toString()];
  };
  it('is the stock now when nothing came in since', () => {
    expect(left(50, [{ movementType: 'Out', quantity: 30 }, { movementType: 'AdjustmentOut', quantity: 20 }])).toEqual(['100', '50']);
  });
  it('goods received since hold none of it, and later stock-outs take from both alike', () => {
    expect(left(100, [{ movementType: 'In', quantity: 100 }, { movementType: 'Out', quantity: 100 }])).toEqual(['100', '50']);
  });
  it('is gone once the stock ran out, whatever came in later', () => {
    expect(left(80, [{ movementType: 'Out', quantity: 100 }, { movementType: 'In', quantity: 80 }])).toEqual(['100', '0']);
  });
  it('there was no stock at the revision', () => {
    expect(left(80, [{ movementType: 'In', quantity: 80 }])).toEqual(['0', '0']);
  });
});
