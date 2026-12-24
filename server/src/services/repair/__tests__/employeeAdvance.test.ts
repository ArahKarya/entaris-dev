import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { answersOfRows, parseAdvanceAnswers } from '../employeeAdvanceAnswers';
import { linkFits } from '../employeeAdvanceClosing';

const HEAD = 'key,employee,amount,date,notes';
const parse = (...lines: string[]) => parseAdvanceAnswers([HEAD, ...lines].join('\n'));

describe('answers of the employee advance repair', () => {
  it('reads the employee of a cash book row and the opening lines, and skips lines without an employee', () => {
    const { employees, openings } = parse('ADV-a,budi,2000000.00,2026-01-05,', 'RET-b,,1,,', 'PR-c,,5,,', 'OPENING, sari ,"1500000,5",,Kasbon 2025', 'OPENING-x,budi,3,2026-02-01,');
    expect([...employees]).toEqual([['ADV-a', 'budi']]);
    expect(openings).toEqual([
      { employee: 'sari', amount: '1500000.50', day: undefined, notes: 'Kasbon 2025' }, { employee: 'budi', amount: '3.00', day: '2026-02-01', notes: '' },
    ]);
  });

  it.each([
    ['PR-c,budi,5,,', 'line 2: only the ADV- and RET- rows'],
    ['OPENING,,5,,', 'an OPENING line names its employee'],
    ['OPENING,budi,0,,', 'amount'],
    ['OPENING,budi,1.500.000,,', 'amount'],
    ['OPENING,budi,5,05/01/2026,', 'date'],
  ])('refuses %s', (line, problem) => {
    expect(() => parse(line)).toThrow(problem);
  });

  it('refuses a row answered twice and a file without the column employee', () => {
    expect(() => parse('ADV-a,budi,1,,', 'ADV-a,sari,1,,')).toThrow('ADV-a is answered twice');
    expect(() => parseAdvanceAnswers('key,amount,date\nADV-a,1,')).toThrow('lacks the columns: employee');
  });

  it('reads the same answers back from the rows they made', () => {
    const row = (key: string, amount: number, detail: Record<string, string | null>) => ({ key, amount: new Prisma.Decimal(amount), detail });
    expect(answersOfRows([row('ADV-a', 2, { employee: 'budi' }), row('PR-c', 5, { employee: 'sari' }), row('OPENING-u-20260101', 3, { employee: 'sari', date: '2026-01-01', notes: null })]))
      .toEqual({ employees: new Map([['ADV-a', 'budi']]), openings: [{ employee: 'sari', amount: '3.00', day: '2026-01-01', notes: '' }] });
  });
});

describe('linkFits (difference = ledger less register)', () => {
  it.each([
    ['closed by hand and nothing else', -5, 0, true],
    ['with opening money nobody is named for', -2, 3, true],
    ['with another advance closed by hand as well', -9, 0, true],
    ['the closing taken back by hand', 0, 0, false],
    ['opening money that came in after the closing', -2, 0, false],
  ])('an advance of 5, %s', (_name, difference, unnamedBefore, fits) => {
    expect(linkFits(new Decimal(difference), new Decimal(5), new Decimal(unnamedBefore))).toBe(fits);
  });
});
