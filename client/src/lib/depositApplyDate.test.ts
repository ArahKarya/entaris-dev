import { describe, it, expect } from 'vitest';
import { applyDateFloor, applyDateIssue, applyErrorHintKey, storedDay } from './depositApplyDate';

describe('storedDay', () => {
  it('keeps the calendar day of a date-only value stored at UTC midnight', () => {
    expect(storedDay('2095-03-01T00:00:00.000Z')).toBe('2095-03-01');
  });

  it('reads any other instant in the browser calendar', () => {
    const local = new Date(2095, 2, 1, 0, 0, 0);
    if (local.getTime() % 86_400_000 === 0) return; // browser runs at UTC: same as the case above
    expect(storedDay(local.toISOString())).toBe('2095-03-01');
  });

  it('returns null for an empty or unreadable value', () => {
    expect(storedDay(null)).toBeNull();
    expect(storedDay('')).toBeNull();
    expect(storedDay('not a date')).toBeNull();
  });
});

describe('applyDateFloor', () => {
  it('takes the later of the deposit day and the Invoice day', () => {
    expect(applyDateFloor('2095-03-01T00:00:00.000Z', '2095-03-15T00:00:00.000Z')).toBe('2095-03-15');
    expect(applyDateFloor('2095-03-20T00:00:00.000Z', '2095-03-15T00:00:00.000Z')).toBe('2095-03-20');
  });

  it('uses whichever date is known', () => {
    expect(applyDateFloor(null, '2095-03-15T00:00:00.000Z')).toBe('2095-03-15');
    expect(applyDateFloor(null, null)).toBeNull();
  });
});

describe('applyDateIssue', () => {
  it('accepts the floor day and today, and refuses outside them', () => {
    expect(applyDateIssue('2095-03-15', '2095-03-15', '2095-04-03')).toBeNull();
    expect(applyDateIssue('2095-04-03', '2095-03-15', '2095-04-03')).toBeNull();
    expect(applyDateIssue('2095-03-14', '2095-03-15', '2095-04-03')).toBe('beforeFloor');
    expect(applyDateIssue('2095-04-04', '2095-03-15', '2095-04-03')).toBe('future');
    expect(applyDateIssue('', '2095-03-15', '2095-04-03')).toBe('required');
  });
});

describe('applyErrorHintKey', () => {
  it('maps the dated apply and period codes, and nothing else', () => {
    expect(applyErrorHintKey('DEPOSIT_APPLY_BEFORE_DEPOSIT')).toBe('beforeDeposit');
    expect(applyErrorHintKey('DEPOSIT_APPLY_BEFORE_INVOICE')).toBe('beforeInvoice');
    expect(applyErrorHintKey('DEPOSIT_APPLY_FUTURE_DATE')).toBe('future');
    expect(applyErrorHintKey('PERIOD_CLOSED')).toBe('periodClosed');
    expect(applyErrorHintKey('PERIOD_LOCKED')).toBe('periodLocked');
    expect(applyErrorHintKey('STOCK_INSUFFICIENT')).toBeNull();
    expect(applyErrorHintKey(undefined)).toBeNull();
    expect(applyErrorHintKey('constructor')).toBeNull();
  });
});
