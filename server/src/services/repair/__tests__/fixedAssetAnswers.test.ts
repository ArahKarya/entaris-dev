import { describe, expect, it } from 'vitest';
import { ANSWER_COLUMNS, answersOf, bookedAnswer, parseAssetAnswers } from '../fixedAssetAnswers';

const HEADER = ['key', 'decision', ...ANSWER_COLUMNS];
const csv = (...rows: Record<string, string>[]) => [HEADER, ...rows.map((r) => HEADER.map((c) => r[c] ?? ''))].map((r) => r.join(';')).join('\r\n');

describe('answers file of e11-fixed-asset-register', () => {
  it('reads the answers of a file an Indonesian spreadsheet saved, and leaves lines without one out', () => {
    const answers = parseAssetAnswers(csv(
      { key: 'ASSET-a', decision: 'catch-up', kind: 'SALE', opening_accumulated: '60000000,50', proceeds: 'booked:JV-7' }, { key: 'ASSET-b', decision: 'skip' }, { key: 'DEP-c', decision: 'apply' },
    ));
    expect([...answers.keys()]).toEqual(['ASSET-a']);
    expect(answers.get('ASSET-a')).toMatchObject({ kind: 'SALE', opening_accumulated: '60000000.50', proceeds: 'booked:JV-7', journal: '' });
  });

  it('gives back the answers written into a plan row', () => {
    const [answers] = parseAssetAnswers(csv({ key: 'ASSET-a', kind: 'LOST', opening_accumulated: '0' })).values();
    expect(answersOf({ detail: { ...answers, journal: null, document: 'FA-1' } })).toEqual(answers);
  });

  it.each([
    [{ key: 'ASSET-a', kind: 'SOLD' }, 'line 2: kind'],
    [{ key: 'ASSET-a', opening_accumulated: '60.000.000' }, 'line 2: opening_accumulated'],
    [{ key: 'ASSET-a', proceeds: 'yes' }, 'line 2: proceeds'],
    [{ key: 'DEP-a', kind: 'SALE' }, 'only the ASSET- rows take answers'],
  ])('refuses the whole file for %j', (row, problem) => {
    expect(() => parseAssetAnswers(csv(row))).toThrow(problem);
  });

  it('refuses a missing column and an asset answered twice', () => {
    expect(() => parseAssetAnswers('key,decision\nASSET-a,skip')).toThrow('lacks the columns: kind');
    expect(() => parseAssetAnswers(csv({ key: 'ASSET-a', kind: 'LOST' }, { key: 'ASSET-a', kind: 'SCRAP' }))).toThrow('answered twice');
  });
});

const file = (proceeds: string): string =>
  [['key', ...ANSWER_COLUMNS].join(','), ['ASSET-a', ...ANSWER_COLUMNS.map((c) => (c === 'proceeds' ? `"${proceeds}"` : ''))].join(',')].join('\n');

describe('the column proceeds', () => {
  it.each(['none', 'booked:JV-202608-0012', 'booked:JV-202608-0012@8.7', 'account:1.1.5', 'account:1.1.5 not:JV-1', 'account:1.1.5 not:JV-1,JV-2;JV-3'])('takes %s', (proceeds) => {
    expect(parseAssetAnswers(file(proceeds)).get('ASSET-a')?.proceeds).toBe(proceeds);
  });

  it.each(['booked:', 'booked:JV-1 JV-2', 'booked:JV-1 not:JV-2', 'account:', 'account:1.1.5 not:', 'account:1.1.5 JV-1', 'bank'])('refuses %s', (proceeds) => {
    expect(() => parseAssetAnswers(file(proceeds))).toThrow('line 2: proceeds');
  });

  it('names the journal and, when given, the account', () => {
    expect([bookedAnswer('booked:JV-1'), bookedAnswer('booked:JV-1@8.7'), bookedAnswer('account:8.7')]).toEqual([
      { journal: 'JV-1', account: null }, { journal: 'JV-1', account: '8.7' }, null,
    ]);
  });
});
