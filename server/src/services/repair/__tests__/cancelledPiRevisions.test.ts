import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { quantityLeft, type LaterChange, type LaterMovement, type RevisionFacts } from '../cancelledPiRevisionFacts';
import { misfits } from '../cancelledPiRevisionFit';
import { classifyRevision } from '../cancelledPiRevisions';

const base = { doubt: null, period: null, dateYearClosed: false, corrected: false, worse: false, unknown: null, blocked: null, used: false } as const;
const verdict = (over: Partial<Parameters<typeof classifyRevision>[0]>) => {
  const { cls, cause, choices } = classifyRevision({ ...base, ...over });
  return `${cls} ${cause} ${choices.join('|')}`;
};

// A list that starts with '|' has no default: a blank line stays undecided.
describe('classifyRevision', () => {
  it.each<[string, Partial<Parameters<typeof classifyRevision>[0]>]>([
    ['irreversible active-revision void-split|void-only', {}],
    ['irreversible items-unclear void-only', { unknown: 'items-unclear' }],
    ['irreversible today-closed void-only', { blocked: 'today-closed' }],
    ['irreversible used-elsewhere void-split:|void-only', { used: true }],
    ['irreversible goods-returned void-only', { used: true, unknown: 'goods-returned' }],
    ['irreversible queue-settled void-only', { used: true, unknown: 'queue-settled' }],
    ['closed-year queue-settled |skip', { period: 'closed-year', dateYearClosed: true, unknown: 'queue-settled' }],
    ['closed-year used-elsewhere |correct-today', { period: 'closed-year', dateYearClosed: true, used: true }],
    ['review manually-corrected |skip', { corrected: true, worse: true, used: true }],
    ['closed-year manually-corrected |skip', { period: 'closed-year', dateYearClosed: true, corrected: true }],
    ['closed-year active-revision correct-today', { period: 'closed-year', dateYearClosed: true }],
    ['closed-year not-in-average |skip', { period: 'closed-year', dateYearClosed: true, unknown: 'not-in-average' }],
    ['closed-year stored-year-closed |skip', { period: 'closed-year' }],
    ['closed-year party-worse skip|correct-today', { period: 'closed-year', dateYearClosed: true, worse: true }],
    ['closed-year party-worse skip|correct-today', { period: 'closed-year', dateYearClosed: true, worse: true, used: true }],
    ['closed-year party-worse |skip', { period: 'closed-year', dateYearClosed: true, worse: true, unknown: 'items-unclear' }],
    ['closed-year party-worse |skip', { period: 'closed-year', worse: true }],
    ['irreversible party-worse skip|void-split|void-only', { worse: true }],
    ['irreversible party-worse skip|void-split:|void-only', { worse: true, used: true }],
    ['closed-year supplier-credit |skip', { period: 'closed-year', dateYearClosed: true, doubt: 'supplier-credit' }],
    ['period-locked active-revision |skip', { period: 'period-locked' }],
    ['no-fiscal-year active-revision |skip', { period: 'no-fiscal-year' }],
    ['irreversible party-worse skip|void-only', { worse: true, unknown: 'items-unclear' }],
    ['review supplier-credit |skip', { doubt: 'supplier-credit', worse: true }],
  ])('%s', (expected, over) => {
    expect(verdict(over)).toBe(expected);
  });
});

describe('quantityLeft', () => {
  const left = (stockNow: number, since: Omit<LaterMovement, 'id'>[]) => {
    const r = quantityLeft(stockNow, since.map((m, i) => ({ id: `M${i}`, ...m })));
    return [r.atRevision.toString(), r.left.toString(), [...r.out].map(([use, qty]) => `${use} ${qty}`).join(', ')];
  };
  it('is the stock now when nothing came in since, and tells a sale from other uses', () => {
    expect(left(50, [{ movementType: 'Out', quantity: 30 }, { movementType: 'AdjustmentOut', quantity: 20, use: 'StockOpname' }])).toEqual(['100', '50', 'sold 30, StockOpname 20']);
  });
  it('goods received since hold none of it, and later stock-outs take from both alike', () => {
    expect(left(100, [{ movementType: 'In', quantity: 100 }, { movementType: 'Out', quantity: 100 }])).toEqual(['100', '50', 'sold 50']);
  });
  it('is gone once the stock ran out, whatever came in later', () => {
    expect(left(80, [{ movementType: 'Out', quantity: 100 }, { movementType: 'In', quantity: 80 }])).toEqual(['100', '0', 'sold 100']);
  });
  it('there was no stock at the revision', () => {
    expect(left(80, [{ movementType: 'In', quantity: 80 }])).toEqual(['0', '0', '']);
  });
  it('returned goods bring back the share their delivery took, in parts and also after the stock ran out', () => {
    expect(left(100, [{ movementType: 'Out', quantity: 50 }, { movementType: 'In', quantity: 50, returns: 'M0' }])).toEqual(['100', '100', '']);
    expect(left(40, [{ movementType: 'Out', quantity: 100 }, { movementType: 'In', quantity: 30, returns: 'M0' }, { movementType: 'In', quantity: 10, returns: 'M0' }])).toEqual(['100', '40', 'sold 60']);
    // Half of what the delivery took was the revised goods; so is half of what comes back.
    expect(left(120, [{ movementType: 'In', quantity: 100 }, { movementType: 'Out', quantity: 100 }, { movementType: 'In', quantity: 20, returns: 'M1' }])).toEqual(['100', '60', 'sold 40']);
  });
  it('a settlement of the old COGS queue takes its share of the value to COGS without moving goods', () => {
    const settled = (stockNow: number, since: LaterChange[]) => {
      const r = quantityLeft(stockNow, since);
      return [r.atRevision.toString(), r.left.toString(), [...r.out].map(([use, qty]) => `${use} ${qty}`).join(', '), [...r.settled].map(([id, qty]) => `${id} ${qty}`).join(', ')];
    };
    const sale = (id: string, quantity: number): LaterChange => ({ id, movementType: 'Out', quantity });
    expect(settled(50, [{ id: 'S', settles: 20 }, sale('M', 50)])).toEqual(['100', '40', 'sold 40', 'S 20']);
    // Half of the stock held the revision.
    expect(settled(200, [{ id: 'I', movementType: 'In', quantity: 100 }, { id: 'S', settles: 20 }])).toEqual(['100', '90', '', 'S 10']);
    expect(settled(80, [sale('M', 100), { id: 'I', movementType: 'In', quantity: 80 }, { id: 'S', settles: 20 }])).toEqual(['100', '0', 'sold 100', '']);
  });
  it('returned goods of a delivery before the revision bring back nothing', () => {
    expect(left(120, [{ movementType: 'In', quantity: 20, returns: 'before' }])).toEqual(['100', '100', '']);
  });
});

describe('misfits', () => {
  /** Rows of one Supplier whose payable is `difference` too high; `inStock` is taken from one item worth `value`. */
  const tooMuch = (difference: number, deltas: number[], { inStock = 0, value = 100, decision = 'void-split', hidden = false } = {}) => {
    const decided = deltas.map((delta, i) => ({
      decision, hidden, facts: {
        journal: { id: String(i) }, payable: { accountId: 'ap', partyId: 'pt', delta: new Decimal(delta) },
        shares: [{ item: { id: 'item', stockValue: value }, inStock: new Decimal(inStock) }],
      } as unknown as RevisionFacts,
    }));
    return [...misfits({ roles: new Map([['ap', 'AP' as const]]), differences: new Map([['AP|pt', new Decimal(difference)]]), names: new Map() }, decided)].join(' ');
  };
  it('two journals fit while each one still takes the difference down', () => {
    expect(tooMuch(8, [5, 3])).toBe('');
    expect(tooMuch(6, [4, 4])).toBe('');
    expect(tooMuch(-4, [-2, -2])).toBe('');
  });
  it('each right alone and too much together: both, or only the one the other makes needless', () => {
    expect(tooMuch(3, [5, 3])).toBe('JV-0 JV-1');
    expect(tooMuch(5, [5, 5])).toBe('JV-0 JV-1');
    expect(tooMuch(3, [1, 4])).toBe('JV-0');
  });
  it('a row shown as party-worse may widen the difference, but not take the whole value of an item', () => {
    expect(tooMuch(0, [5])).toBe('JV-0');
    expect(tooMuch(0, [5], { hidden: true })).toBe('');
    expect(tooMuch(0, [5], { hidden: true, inStock: 100 })).toBe('JV-0');
  });
  it('together they may not take the whole value of an item, unless its value stays as it is', () => {
    expect(tooMuch(8, [5, 3], { inStock: 50 })).toBe('JV-0 JV-1');
    expect(tooMuch(8, [5, 3], { inStock: 49 })).toBe('');
    expect(tooMuch(8, [5, 3], { inStock: 50, decision: 'void-only' })).toBe('');
  });
});
