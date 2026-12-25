import { describe, expect, it } from 'vitest';
import {
  editNumberText,
  marksFor,
  numberToText,
  plainNumber,
  readNumberText,
  readPastedNumber,
  type NumberEdit,
  type NumberRules,
} from './numberText';

const rules = (locale: 'id-ID' | 'en-US', extra: Partial<NumberRules> = {}): NumberRules => ({
  marks: marksFor(locale),
  allowNegative: true,
  grouping: true,
  ...extra,
});
const ID = rules('id-ID');
const EN = rules('en-US');
const ok = (value: string) => ({ status: 'ok', value });
const error = (problem: string) => ({ status: 'error', problem });

/** Types one character at a time at the end, the way a person does. */
function type(text: string, r: NumberRules, from = ''): NumberEdit {
  return [...text].reduce<NumberEdit>(
    (now, ch) => {
      const after = now.text.slice(0, now.caret) + ch + now.text.slice(now.caret);
      return editNumberText({ before: now.text, after, caret: now.caret + 1, how: 'typed' }, r);
    },
    { text: from, caret: from.length, reading: readNumberText(from, r) },
  );
}

describe('readNumberText', () => {
  it.each([
    ['1.500', '1500'],
    ['250.000.000', '250000000'],
    ['1500000', '1500000'],
    ['1.500.000,00', '1500000.00'],
    ['150000,00', '150000.00'],
    ['1,5', '1.5'],
    [',5', '0.5'],
    ['1500,', '1500'],
    ['-2.500,25', '-2500.25'],
    ['007', '7'],
  ])('Indonesian %s is %s', (text, value) => {
    expect(readNumberText(text, ID)).toEqual(ok(value));
  });

  it.each([
    ['1,500', '1500'],
    ['1,500,000', '1500000'],
    ['1,500,000.50', '1500000.50'],
    ['1.5', '1.5'],
    ['1.500', '1.500'],
  ])('English %s is %s', (text, value) => {
    expect(readNumberText(text, EN)).toEqual(ok(value));
  });

  it('text that ends inside a group is not finished', () => {
    for (const text of ['1.', '1.5', '1.50', '1.500.0', '15.00', '-', ',']) expect(readNumberText(text, ID)).toEqual({ status: 'partial' });
  });

  it('impossible text is a problem, never a guess', () => {
    for (const text of ['1,500,000', '1.5000', '0.5', '0.500', '1..500', '1.500,5,5', '1500.00', '1.50,5', 'abc', '1e3', '1-2']) {
      expect(readNumberText(text, ID), text).toEqual(error('format'));
    }
    for (const text of ['1.500.000', '1.5.0', '1500,000']) expect(readNumberText(text, EN), text).toEqual(error('format'));
  });

  it('respects decimals, sign and the digits a number can hold', () => {
    expect(readNumberText('1,500', { ...ID, maxDecimals: 2 })).toEqual(error('decimals'));
    expect(readNumberText('1,5', { ...ID, maxDecimals: 0 })).toEqual(error('whole'));
    expect(readNumberText('-5', { ...ID, allowNegative: false })).toEqual(error('negative'));
    expect(readNumberText('1234567890123456', ID)).toEqual(error('tooLong'));
  });
});

describe('readPastedNumber', () => {
  it.each([
    ['1.500.000,00', '1500000.00'],
    ['Rp 1.500', '1500'],
    ['Rp1.500.000,-', '1500000'],
    ['Rp. 2.000', '2000'],
    ['IDR 1.500.000,00', '1500000.00'],
    ['\u00a0 1.500.000,00\t', '1500000.00'],
    ['(1.250.000)', '-1250000'],
    ['-Rp 2.500', '-2500'],
    ['Rp -2.500', '-2500'],
    ['\u22122.500', '-2500'],
    ['1,500,000.00', '1500000.00'],
    ['1,500,000', '1500000'],
    ['1500000.25', '1500000.25'],
    ['1,5', '1.5'],
    ['0,125', '0.125'],
  ])('Indonesian screen reads %s as %s', (text, value) => {
    expect(readPastedNumber(text, ID)).toEqual(ok(value));
  });

  it('an English screen still reads an Indonesian statement when it has one reading', () => {
    expect(readPastedNumber('1.500.000,00', EN)).toEqual(ok('1500000.00'));
    expect(readPastedNumber('Rp 1.500.000', EN)).toEqual(ok('1500000'));
    expect(readPastedNumber('1,500', EN)).toEqual(ok('1500'));
  });

  it('text with two readings is refused', () => {
    expect(readPastedNumber('1,500', ID)).toEqual(error('ambiguous'));
    expect(readPastedNumber('Rp 1.500', EN)).toEqual(error('ambiguous'));
    expect(readPastedNumber('1,500', { ...ID, maxDecimals: 2 })).toEqual(error('ambiguous'));
  });

  it('other text is refused', () => {
    for (const text of ['1.50', '15.00', 'Rp', '1.500 / 2.000', '1.500.000,00 CR', '1 500 000', '(-1.500)', '12/10/2026']) {
      expect(readPastedNumber(text, ID), text).toEqual(error('format'));
    }
  });
});

describe('plainNumber and numberToText', () => {
  it('shows a stored value without losing digits', () => {
    expect(numberToText(1500000.5, ID)).toBe('1.500.000,5');
    expect(numberToText('1500000.50', EN)).toBe('1,500,000.5');
    expect(numberToText('5000.666667', ID)).toBe('5.000,666667');
    expect(numberToText('1500.000', ID)).toBe('1.500');
    expect(numberToText(-250000, ID)).toBe('-250.000');
    expect(numberToText(2026, { ...ID, grouping: false })).toBe('2026');
    expect(numberToText(0.1 + 0.2, ID)).toBe('0,3');
    expect(numberToText(0.0000001, ID)).toBe('0,0000001');
  });
  it('empty and unusable values are empty text', () => {
    for (const v of ['', null, undefined, NaN, 'abc', Infinity]) expect(numberToText(v, ID)).toBe('');
    expect(plainNumber(0)).toBe('0');
    expect(plainNumber(-0)).toBe('0');
    expect(plainNumber('-0.00')).toBe('0');
  });
});

describe('editNumberText', () => {
  it('groups while typing, with or without the marks typed by hand', () => {
    expect(type('1500000', ID)).toEqual({ text: '1.500.000', caret: 9, reading: ok('1500000') });
    expect(type('250.000.000', ID)).toEqual({ text: '250.000.000', caret: 11, reading: ok('250000000') });
    expect(type('1500000', EN).text).toBe('1,500,000');
    expect(type('1,500,000', EN).reading).toEqual(ok('1500000'));
  });

  it('one more digit on a grouped amount makes it ten times larger, in both languages', () => {
    expect(type('0', EN, '250,000')).toMatchObject({ text: '2,500,000', reading: ok('2500000') });
    expect(type('0', ID, '250.000')).toMatchObject({ text: '2.500.000', reading: ok('2500000') });
  });

  it('decimal quantities are typed as they are said', () => {
    expect(type('1,5', ID)).toEqual({ text: '1,5', caret: 3, reading: ok('1.5') });
    expect(type('0,05', ID).reading).toEqual(ok('0.05'));
    expect(type('1500,25', ID)).toMatchObject({ text: '1.500,25', reading: ok('1500.25') });
    expect(type('1.5', EN).reading).toEqual(ok('1.5'));
  });

  it('marks of the other language end in a problem, not in another number', () => {
    expect(type('1.5', ID).reading).toEqual({ status: 'partial' });
    expect(type('0.5', ID).reading).toEqual(error('format'));
    expect(type('1,500,000', ID).reading).toEqual(error('format'));
    expect(type('1.500.000', EN).reading).toEqual(error('format'));
  });

  it('letters do nothing', () => {
    expect(type('12a3', ID)).toEqual({ text: '123', caret: 3, reading: ok('123') });
    expect(type('-5', { ...ID, allowNegative: false }).reading).toEqual(ok('5'));
    expect(type('-5', ID).reading).toEqual(ok('-5'));
  });

  it('the caret stays beside the same digit', () => {
    // 1.|500.000 with a 2 typed after the 1
    expect(editNumberText({ before: '1.500.000', after: '12.500.000', caret: 2, how: 'typed' }, ID)).toMatchObject({ text: '12.500.000', caret: 3 });
    // 150|.000 with a 7 typed at the caret
    expect(editNumberText({ before: '150.000', after: '1507.000', caret: 4, how: 'typed' }, ID)).toMatchObject({ text: '1.507.000', caret: 6 });
    // Backspace on the 5 of 1.5|00.000
    expect(editNumberText({ before: '1.500.000', after: '1.00.000', caret: 2, how: 'backspace' }, ID)).toMatchObject({ text: '100.000', caret: 1 });
  });

  it('Backspace and Delete on a mark remove the digit beside it', () => {
    expect(editNumberText({ before: '1.500', after: '1500', caret: 1, how: 'backspace' }, ID)).toMatchObject({ text: '500', caret: 0 });
    expect(editNumberText({ before: '1.500', after: '1500', caret: 1, how: 'delete' }, ID)).toMatchObject({ text: '100', caret: 1 });
  });

  it('a pasted text replaces the amount as a whole', () => {
    const paste = (before: string, after: string) => editNumberText({ before, after, caret: after.length, how: 'whole' }, ID);
    expect(paste('', 'Rp 1.500')).toMatchObject({ text: '1.500', reading: ok('1500') });
    expect(paste('1.500', '1500')).toMatchObject({ text: '1.500', reading: ok('1500') });
    expect(paste('15.000', '15.00')).toMatchObject({ text: '15.00', reading: error('format') });
    expect(paste('1.500', '  ')).toMatchObject({ text: '', reading: { status: 'empty' } });
  });

  it('digits pasted inside an amount count as typed', () => {
    expect(editNumberText({ before: '1.500', after: '1.500000', caret: 8, how: 'typed' }, ID)).toMatchObject({ text: '1.500.000', caret: 9 });
  });

  it('a year is not grouped', () => {
    expect(type('2026', { ...ID, grouping: false, maxDecimals: 0 }).text).toBe('2026');
  });
});
