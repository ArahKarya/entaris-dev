import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { answersOfRows, parseAdvanceAnswers } from '../employeeAdvanceAnswers';
import { closedShare } from '../employeeAdvance';
import { mirroredJournals, type HandJournal } from '../employeeAdvanceClosing';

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

  it('reads the decision of an OPENING line: skip leaves it out, blank or apply keeps it, the rest is refused', () => {
    const decided = (...lines: string[]) => parseAdvanceAnswers(['key,employee,amount,date,decision,counter', ...lines].join('\n')).openings.map((o) => o.employee);
    expect(decided('OPENING,sari,3,, Skip ,', 'OPENING,budi,2,,apply,', 'OPENING,ani,1,,,', 'OPENING-x-20260101,tono,1,2026-01-01,skip,')).toEqual(['budi', 'ani']);
    expect(() => decided('OPENING,sari,3,,open,')).toThrow('decided with skip or apply, not "open"');
    expect(() => decided('OPENING,sari,3,,,6.1')).toThrow('takes no counter account');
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

describe('mirroredJournals', () => {
  const journal = (id: string, day: string, net: Record<string, number>, handMade = true): HandJournal =>
    ({ id, number: `JV-${id}`, day, handMade, net: new Map(Object.entries(net).map(([k, v]) => [k, new Decimal(v)])) });
  const mirrored = (...journals: HandJournal[]) => Object.fromEntries(mirroredJournals(journals, new Set(['cash']), new Set(['kasbon'])));

  it('finds a closing that the same accounts took back later, each reversal for one closing', () => {
    expect(mirrored(
      journal('a', '2026-03-01', { kasbon: -5, beban: 5 }), journal('b', '2026-03-05', { kasbon: -5, beban: 5 }), journal('c', '2026-03-09', { kasbon: 5, beban: -5 }),
    )).toEqual({ b: { number: 'JV-c', takesBack: true } });
  });

  it('a new advance paid from cash takes back no closing on an expense account; after a repayment in cash it stays open which it is', () => {
    const later = journal('c', '2026-04-01', { kasbon: 5, cash: -5 });
    expect(mirrored(journal('a', '2026-03-01', { kasbon: -5, beban: 5 }), later)).toEqual({});
    expect(mirrored(journal('a', '2026-03-01', { kasbon: -5, cash: 5 }), later)).toEqual({ a: { number: 'JV-c', takesBack: false } });
  });

  it.each([
    ['another amount', { kasbon: 4, beban: -4 }, '2026-03-09', true], ['an earlier day', { kasbon: 5, beban: -5 }, '2026-02-01', true], ['a document', { kasbon: 5, beban: -5 }, '2026-03-09', false],
  ])('%s takes nothing back', (_name, net, day, handMade) => {
    const both = [journal('a', '2026-03-01', { kasbon: -5, beban: 5 }), journal('c', day, net, handMade)];
    expect(mirrored(...both.sort((x, y) => x.day.localeCompare(y.day)))).toEqual({});
  });
});

describe('closedShare (difference at the end of the last closed year, rest today)', () => {
  it.each([[-4, -5, -4], [-4, -3, -3], [-4, -4, -4], [0, -5, 0], [4, -5, 0], [-4, 0, 0]])('%d of %d is %d', (atEnd, rest, closed) => {
    expect(closedShare(new Decimal(atEnd), new Decimal(rest)).toNumber()).toBe(closed);
  });
});
