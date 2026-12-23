import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { advanceRemainingOn, signedAdvance, suggestEmployee, type AdvanceMovement } from '../cashBookAdvance';

const moves = (...list: Array<[string, number]>): AdvanceMovement[] => list.map(([day, amount]) => ({ day, amount: new Decimal(amount) }));
const remaining = (list: AdvanceMovement[], day: string) => advanceRemainingOn(list, day).toNumber();

describe('advanceRemainingOn', () => {
  it('counts what was given up to the day', () => {
    const list = moves(['2471-03-10', 500], ['2471-03-01', 200]);
    expect(remaining(list, '2471-02-28')).toBe(0);
    expect(remaining(list, '2471-03-01')).toBe(200);
    expect(remaining(list, '2471-03-10')).toBe(700);
  });

  it('does not offer money a later return already gave back', () => {
    const list = moves(['2471-03-01', 500], ['2471-03-20', -400]);
    expect(remaining(list, '2471-03-05')).toBe(100);
    // Given again after the return: the days in between still end at 100.
    expect(remaining([...list, ...moves(['2471-03-25', 300])], '2471-03-05')).toBe(100);
    expect(remaining([...list, ...moves(['2471-03-25', 300])], '2471-03-25')).toBe(400);
  });

  it('nets the rows of one day before judging it', () => {
    expect(remaining(moves(['2471-03-01', 100], ['2471-03-09', -300], ['2471-03-09', 300]), '2471-03-02')).toBe(100);
  });

  it('is exact and may be negative', () => {
    expect(advanceRemainingOn(moves(['2471-01-01', 0.1], ['2471-01-02', 0.2]), '2471-01-02').toString()).toBe('0.3');
    expect(remaining(moves(['2471-01-02', -50]), '2471-01-01')).toBe(-50);
    expect(remaining([], '2471-01-01')).toBe(0);
  });

  it('signs a row by its type', () => {
    expect([signedAdvance('uang_muka', '12.5').toString(), signedAdvance('terima_kasbon', '12.5').toString()]).toEqual(['12.5', '-12.5']);
  });
});

describe('suggestEmployee', () => {
  const employees = [
    { id: 'a', fullName: 'Andi Saputra' },
    { id: 'b', fullName: 'Andi Wijaya' },
    { id: 'c', fullName: 'Rénata Putri' },
  ];

  it('takes the only best match, whatever the case and accents', () => {
    expect(suggestEmployee('KASBON renata (gudang)', employees)?.id).toBe('c');
    expect(suggestEmployee('Kasbon andi wijaya 500rb', employees)?.id).toBe('b');
  });

  it('suggests nobody on a tie or without a name', () => {
    expect(suggestEmployee('Kasbon Andi', employees)).toBeNull();
    expect(suggestEmployee('Kasbon sopir', employees)).toBeNull();
    // A part of a word is not a name.
    expect(suggestEmployee('Kasbon Andika', employees)).toBeNull();
  });
});
