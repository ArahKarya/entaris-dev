import { describe, expect, it } from 'vitest';
import { CORRECTION_COLUMNS } from '../repairCorrections';
import { readCorrectionGroups } from '../correctionGroups';

type Cells = Partial<Record<(typeof CORRECTION_COLUMNS)[number], string>>;

const BASE: Cells = { kind: 'doc', origin_closed: 'no', status: 'proposed', finding: 'uji:1' };
const csv = (...rows: Cells[]): string =>
  [CORRECTION_COLUMNS.join(','), ...rows.map((r) => CORRECTION_COLUMNS.map((c) => ({ ...BASE, ...r })[c] ?? '').join(','))].join('\n');
const pair = (key: string, over: Cells = {}, amount = '100'): [Cells, Cells] =>
  [{ key, account_number: '7.1', debit: amount, ...over }, { key, account_number: '4.1', credit: amount, ...over }];

describe('readCorrectionGroups', () => {
  it('makes one journal of the lines of a key, in key order, with its decisions', () => {
    const [skip, plain, chosen] = readCorrectionGroups(csv(
      ...pair('B-2', { status: 'review' }), { ...pair('C-3')[0], account_number: '3.2', decision: 'Counter: 6.10' }, pair('C-3')[1], { ...pair('A-1')[0], decision: 'SKIP' }, pair('A-1')[1],
    ));
    expect([skip, plain, chosen].map((g) => [g.key, g.skipped, g.held])).toEqual([['A-1', true, false], ['B-2', false, true], ['C-3', false, false]]);
    expect(chosen.lines.map((l) => [l.accountNumber, l.counter, l.debit.toFixed(2), l.credit.toFixed(2)])).toEqual([['3.2', '6.10', '100.00', '0.00'], ['4.1', null, '0.00', '100.00']]);
  });

  it.each<[string, Cells[], string]>([
    ['an unbalanced journal', [pair('A')[0], pair('A', {}, '99')[1]], 'A: Jurnal tidak seimbang'],
    ['a journal of one line', [pair('A')[0]], 'A: Jurnal minimal memiliki 2 baris'],
    ['a line without an amount', [...pair('A'), { key: 'A', account_number: '1.1' }], 'A: Baris 3: Baris jurnal tanpa nilai'],
    ['a line on both sides', [{ key: 'A', account_number: '1.1', debit: '5', credit: '5' }, ...pair('A')], 'A: Baris 1: Satu baris jurnal'],
    ['a file pasted together twice', [...pair('A'), ...pair('A')], 'A: a line is there twice'],
    ['one key in two places', [...pair('A'), ...pair('B'), ...pair('A', {}, '5')], 'A: the lines are not together'],
    ['lines that disagree about their journal', [pair('A')[0], pair('A', { kind: 'party-adjust' })[1]], 'A: the lines differ in kind'],
    ['a key no sourceKey takes', pair('A:1'), 'A:1: the key takes only letters'],
    ['a decision it does not know', pair('A', { decision: 'counter:' }), 'A: the decision "counter:" is not apply, skip or counter:<account>'],
    ['skip next to another decision', [pair('A', { decision: 'skip' })[0], pair('A', { decision: 'apply' })[1]], 'A: skip leaves out the whole key'],
    ['a day that does not exist', pair('A', { date: '2507-02-30' }), 'A: 2507-02-30 is not a date'],
    ['no line', [], 'the corrections CSV has no line'],
  ])('refuses the whole file for %s', (_what, rows, message) => {
    expect(() => readCorrectionGroups(csv(...pair('Z'), ...rows).replace(rows.length ? '' : /\n[^]*/, ''))).toThrow(message);
  });

  it('keeps the lines apart that Retained Earnings stands in for, and still refuses the file pasted together twice', () => {
    const retained = (over: Cells): Cells => ({ key: 'A', account_number: '3.2', debit: '50', ...over });
    const cash: Cells = { key: 'A', account_number: '1.3', credit: '100' };
    const proposed = [retained({ counter: '4.1' }), retained({ counter: '4.2' }), cash];
    const byHand = [retained({ decision: 'counter:4.1' }), retained({ decision: 'counter:4.2' }), cash];
    expect(readCorrectionGroups(csv(...proposed))[0].lines.map((l) => [l.accountNumber, l.counter])).toEqual([['3.2', null], ['3.2', null], ['1.3', null]]);
    expect(readCorrectionGroups(csv(...byHand))[0].lines.map((l) => l.counter)).toEqual(['4.1', '4.2', null]);
    // Deciding one of the two copies does not make them two lines.
    for (const twice of [[...proposed, ...proposed], [retained({ counter: '4.1' }), retained({ counter: '4.1', decision: 'counter:4.1' }), cash]]) {
      expect(() => readCorrectionGroups(csv(...twice))).toThrow('A: a line is there twice');
    }
  });

  it('names every problem at once', () => {
    expect(() => readCorrectionGroups(csv(pair('A')[0], pair('A', {}, '1')[1], ...pair('B', { decision: 'post' })))).toThrow(/A: Jurnal tidak seimbang.*B: the decision "post"/);
  });
});
