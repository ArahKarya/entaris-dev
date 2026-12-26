/**
 * The one reader and writer of numbers a person types. The interface language decides the marks: Indonesian
 * "1.500.000,50", English "1,500,000.50". Text that cannot be read that way, or can be read in two ways, is
 * reported as unreadable; it is never guessed. The rest of the app gets a plain value: "1500000.5".
 */
import { LOCALE } from '@/lib/format';

export interface NumberMarks {
  thousands: string;
  decimal: string;
}

export type NumberProblem = 'format' | 'ambiguous' | 'decimals' | 'whole' | 'negative' | 'tooLong';

export type NumberReading =
  | { status: 'empty' }
  /** `value` is plain: digits, an optional leading minus and a dot before the decimals. */
  | { status: 'ok'; value: string }
  /** On the way to a number ("1.5" before "1.500"); a problem once the person leaves the field. */
  | { status: 'partial' }
  | { status: 'error'; problem: NumberProblem };

export interface NumberRules {
  marks: NumberMarks;
  /** Most digits after the decimal mark; undefined = no limit. */
  maxDecimals?: number;
  allowNegative: boolean;
  /** False for a year: 2026 is never written "2.026". */
  grouping: boolean;
}

/** A JavaScript number keeps 15 digits exactly; more would change silently. */
const MAX_DIGITS = 15;

export function marksFor(locale: string = LOCALE): NumberMarks {
  return locale.startsWith('en') ? { thousands: ',', decimal: '.' } : { thousands: '.', decimal: ',' };
}

const esc = (mark: string): string => `\\${mark}`;
const problem = (p: NumberProblem): NumberReading => ({ status: 'error', problem: p });

function group(digits: string, thousands: string): string {
  return digits.replace(/\B(?=(\d{3})+$)/g, thousands);
}

const dropLeadingZeros = (digits: string): string => digits.replace(/^0+(?=\d)/, '');

/** Reads text strictly by the marks of the interface language. */
export function readNumberText(text: string, rules: NumberRules): NumberReading {
  if (text === '') return { status: 'empty' };
  const T = esc(rules.marks.thousands);
  const D = esc(rules.marks.decimal);
  if (text === '-' || text === rules.marks.decimal || text === `-${rules.marks.decimal}`) return { status: 'partial' };
  if (new RegExp(`^-?[1-9]\\d{0,2}(${T}\\d{3})*${T}\\d{0,2}$`).test(text)) return { status: 'partial' };
  const match = new RegExp(`^(-?)(\\d*|[1-9]\\d{0,2}(?:${T}\\d{3})+)(?:${D}(\\d*))?$`).exec(text);
  if (!match) return problem('format');
  const [, sign, whole, fraction = ''] = match;
  const integer = dropLeadingZeros(whole.split(rules.marks.thousands).join('')) || '0';
  if (sign && !rules.allowNegative) return problem('negative');
  if (rules.maxDecimals !== undefined && fraction.length > rules.maxDecimals) {
    return problem(rules.maxDecimals === 0 ? 'whole' : 'decimals');
  }
  if (integer.length + fraction.length > MAX_DIGITS) return problem('tooLong');
  return { status: 'ok', value: `${sign}${integer}${fraction ? `.${fraction}` : ''}` };
}

/** Removes what surrounds an amount in a bank statement: "Rp", "IDR", spaces, ",-" and accounting parentheses. */
function stripPasted(text: string): string {
  const plain = text.replace(/[\s\u00a0\u202f]+/g, ' ').replace(/\u2212/g, '-').trim();
  const inside = /^\((.*)\)$/.exec(plain);
  const body = (inside ? inside[1] : plain).trim();
  const amount = /^(-?)\s*(?:(?:rp|idr)\.?\s*)?(-?)\s*(.*?)(?:,--?)?(?:\s*idr)?$/i.exec(body);
  if (!amount) return plain;
  const minuses = [inside ? '-' : '', amount[1], amount[2]].join('');
  // "(-1.500)" says negative twice; leave it unreadable.
  return minuses.length > 1 ? plain : `${minuses}${amount[3]}`;
}

/**
 * Reads a whole pasted text. The marks of the other language are accepted only when the text proves them:
 * "1,500,000" or "1,500,000.00" has one reading, "1,500" has two and is refused.
 */
export function readPastedNumber(text: string, rules: NumberRules): NumberReading {
  const body = stripPasted(text);
  const T = esc(rules.marks.thousands);
  const D = esc(rules.marks.decimal);
  if (rules.maxDecimals !== 0 && new RegExp(`^-?[1-9]\\d{0,2}${D}\\d{3}$`).test(body)) return problem('ambiguous');
  if (body === '' && text.trim() !== '') return problem('format');
  const own = readNumberText(body, rules);
  if (own.status === 'ok' || own.status === 'empty') return own;
  const otherGroups = new RegExp(`^-?[1-9]\\d{0,2}((${D}\\d{3}){2,}|(${D}\\d{3})+${T}\\d+)$`);
  const plainDecimal = new RegExp(`^-?\\d{4,}${T}\\d{1,2}$`);
  if (otherGroups.test(body) || plainDecimal.test(body)) {
    return readNumberText(body, { ...rules, marks: { thousands: rules.marks.decimal, decimal: rules.marks.thousands } });
  }
  return own.status === 'partial' ? problem('format') : own;
}

/** A stored value (number, or the string of a Decimal) as plain text without rounding; '' when it is not a number. */
export function plainNumber(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (/^-?\d+(\.\d+)?$/.test(text) && typeof value === 'string') {
    const [whole, fraction = ''] = text.split('.');
    const digits = dropLeadingZeros(whole.replace('-', ''));
    const kept = fraction.replace(/0+$/, '');
    const negative = text.startsWith('-') && /[1-9]/.test(digits + kept);
    return `${negative ? '-' : ''}${digits}${kept ? `.${kept}` : ''}`;
  }
  const n = text === '' ? NaN : Number(text);
  if (!Number.isFinite(n)) return '';
  // 15 digits: hides binary noise such as 0.30000000000000004.
  const clean = Number(n.toPrecision(MAX_DIGITS));
  return clean === 0 ? '0' : clean.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
}

/** Plain value to the text of the field: "1500000.5" becomes "1.500.000,5" in Indonesian. */
export function numberToText(value: number | string | null | undefined, rules: Pick<NumberRules, 'marks' | 'grouping'>): string {
  const plain = plainNumber(value);
  if (plain === '') return '';
  const [whole, fraction] = plain.replace('-', '').split('.');
  const integer = rules.grouping ? group(whole, rules.marks.thousands) : whole;
  return `${plain.startsWith('-') ? '-' : ''}${integer}${fraction ? rules.marks.decimal + fraction : ''}`;
}

export interface NumberEdit {
  text: string;
  caret: number;
  reading: NumberReading;
}

/** Groups the whole part of readable text and keeps what was typed after the decimal mark ("1500," stays open). */
function regroup(text: string, rules: NumberRules): string {
  const { thousands, decimal } = rules.marks;
  const at = text.indexOf(decimal);
  const whole = (at === -1 ? text : text.slice(0, at)).split(thousands).join('');
  const sign = whole.startsWith('-') ? '-' : '';
  const digits = dropLeadingZeros(whole.replace('-', ''));
  return `${sign}${rules.grouping ? group(digits, thousands) : digits}${at === -1 ? '' : text.slice(at)}`;
}

/** Caret position that keeps the same digits to its right, whatever marks were added or removed. */
function caretFromRight(text: string, keptRight: number, thousands: string): number {
  let position = text.length;
  for (let left = keptRight; position > 0 && left > 0; position -= 1) {
    if (text[position - 1] !== thousands) left -= 1;
  }
  return position;
}

function difference(before: string, after: string): { start: number; inserted: string; removed: string } {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  return { start, inserted: after.slice(start, after.length - end), removed: before.slice(start, before.length - end) };
}

interface EditInput {
  /** What the field showed before the change. */
  before: string;
  /** What the browser made of it. */
  after: string;
  caret: number;
  /** How it changed; 'whole' = pasted, dropped, filled in or undone, so the text is read as a whole. */
  how: 'typed' | 'backspace' | 'delete' | 'whole';
}

/** One change of the field: typing keeps the marks in place, a paste is read as a whole. */
export function editNumberText({ before, after, caret, how }: EditInput, rules: NumberRules): NumberEdit {
  const { thousands } = rules.marks;
  const { start, inserted, removed } = difference(before, after);
  const settle = (text: string, at: number, reading: NumberReading): NumberEdit => {
    if (reading.status !== 'ok') return { text, caret: at, reading };
    const shown = regroup(text, rules);
    const keptRight = text.slice(at).split(thousands).join('').length;
    return { text: shown, caret: caretFromRight(shown, keptRight, thousands), reading };
  };

  if (how === 'whole' || (inserted.length > 1 && !/^\d+$/.test(inserted))) {
    const reading = readPastedNumber(after, rules);
    if (reading.status === 'empty') return { text: '', caret: 0, reading };
    if (reading.status !== 'ok') return { text: after, caret, reading };
    const text = numberToText(reading.value, rules);
    return { text, caret: text.length, reading };
  }

  // A letter does nothing, as in every number field. Marks are kept: a mark in the wrong place must be seen.
  if (inserted.length === 1 && !/[\d.,]/.test(inserted) && !(inserted === '-' && start === 0 && rules.allowNegative)) {
    return { text: before, caret: Math.max(0, caret - 1), reading: readNumberText(before, rules) };
  }

  const wasReadable = ['ok', 'empty'].includes(readNumberText(before, rules).status);
  if (!wasReadable || inserted === thousands) return settle(after, caret, readNumberText(after, rules));

  // The marks in readable text are ours, so they follow the digits. Deleting only a mark deletes the digit beside it.
  const onlyMark = inserted === '' && removed === thousands && how !== 'typed';
  const cut = onlyMark ? (how === 'delete' ? caret : caret - 1) : -1;
  const next = onlyMark ? after.slice(0, cut) + after.slice(cut + 1) : after;
  const at = onlyMark && how === 'backspace' ? caret - 1 : caret;
  const strip = (part: string): string => part.split(thousands).join('');
  const text = strip(next);
  return settle(text, strip(next.slice(0, at)).length, readNumberText(text, rules));
}
