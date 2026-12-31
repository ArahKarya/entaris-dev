// Pure parts of the step-10 close checks: how register differences become checklist items, and which
// expenses of a year another year books.
import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { UNKNOWN_ACCOUNT } from '../guarantees/guaranteeAsOf';
import { bookedOutsideYear } from '../paymentRequest/expenseCutoff';
import { registerItems } from '../registerCloseChecks';

const diff = (accountId: string, amount: number) => ({ accountId, accountNumber: `1.8.${accountId}`, name: 'Jaminan', difference: new Prisma.Decimal(amount) });
const step = (fromAccountId: string, toAccountId: string) => ({ fromAccountId, toAccountId });
const short = (rows: Parameters<typeof registerItems>[0], steps: Parameters<typeof registerItems>[1] = []) =>
  registerItems(rows, steps).map((i) => [i.key, i.amount]);

describe('registerItems', () => {
  it('gives one item per account, keyed without a year; the two rows of one asset account add up', () => {
    expect(registerItems([diff('a', 40), diff('a', 5), diff('b', -0.01)])).toEqual([
      { key: 'Account:a', kind: 'Account', label: '1.8.a Jaminan', amount: '45.00' },
      { key: 'Account:b', kind: 'Account', label: '1.8.b Jaminan', amount: '-0.01' },
    ]);
  });

  it('uses the key of the first account when the role moves on, and when it comes back', () => {
    expect(short([diff('b', 5)], [step('a', 'b')])).toEqual([['Account:a', '5.00']]);
    expect(short([diff('c', 5)], [step('a', 'b'), step('b', 'c')])).toEqual([['Account:a', '5.00']]);
    expect(short([diff('a', 5)], [step('a', 'b'), step('b', 'a')])).toEqual([['Account:a', '5.00']]);
    expect(short([diff('b', 5)], [step('a', 'b'), step('x', 'a')])).toEqual([['Account:a', '5.00']]);
  });

  it('adds up what a cancel left on both ends of a move; only the rest is an item', () => {
    expect(short([diff('a', -7), diff('b', 7)], [step('a', 'b')])).toEqual([]);
    expect(registerItems([diff('a', -7), diff('b', 12)], [step('a', 'b')])).toEqual([
      { key: 'Account:a', kind: 'Account', label: '1.8.a Jaminan + 1.8.b Jaminan', amount: '5.00', baselineKeys: ['Account:a', 'Account:b'] },
    ]);
    expect(short([diff('a', -7), diff('b', 7)])).toEqual([['Account:a', '-7.00'], ['Account:b', '7.00']]);
  });

  it('takes the baseline of every account its reclasses link: a role can join an account another role left', () => {
    const keys = (rows: Parameters<typeof registerItems>[0], steps: Parameters<typeof registerItems>[1]) => registerItems(rows, steps).map((i) => i.baselineKeys);
    // Captured on a; then another role left b for c, and this role moved from a to b.
    expect(keys([diff('b', 5)], [step('b', 'c'), step('a', 'b')])).toEqual([['Account:b', 'Account:c', 'Account:a']]);
    expect(keys([diff('b', 5)], [step('a', 'b'), step('x', 'a')])).toEqual([['Account:a', 'Account:b', 'Account:x']]);
    expect(keys([diff('d', 5)], [step('a', 'b'), step('c', 'd'), step('b', 'c')])).toEqual([['Account:a', 'Account:b', 'Account:c', 'Account:d']]);
    expect(keys([diff('z', 5)], [step('a', 'b')])).toEqual([undefined]);
  });

  it('names guarantees without a stored account', () => {
    expect(registerItems([diff(UNKNOWN_ACCOUNT, -3)])).toEqual([
      { key: 'Account:unknown', kind: 'Account', label: '(akun tidak tersimpan)', amount: '-3.00' },
    ]);
  });
});

describe('bookedOutsideYear', () => {
  const YEAR = { startDay: '2026-01-01', endDay: '2026-12-31' };
  const rows = (...r: Array<[string | null, number]>) => r.map(([day, amount]) => ({ day, amount: new Prisma.Decimal(amount) }));
  const outside = (spent: ReturnType<typeof rows>, booked: ReturnType<typeof rows>) => {
    const found = bookedOutsideYear(spent, booked, YEAR);
    return found && [found.firstDay, Number(found.amount)];
  };

  it('is null when the year books what was spent in it', () => {
    expect(outside(rows(['2026-12-28', 5]), rows(['2026-12-31', 5]))).toBeNull();
    expect(outside(rows(['2027-01-03', 5]), rows())).toBeNull();
    expect(outside(rows([null, 5]), rows())).toBeNull();
  });

  it('counts an expense without a journal, and one another year books', () => {
    expect(outside(rows(['2026-12-28', 5]), rows())).toEqual(['2026-12-28', 5]);
    expect(outside(rows(['2026-12-28', 5]), rows(['2027-01-05', 5]))).toEqual(['2026-12-28', 5]);
  });

  it('counts only the part booked in another year, the oldest expense in the oldest journal', () => {
    expect(outside(rows(['2026-12-28', 6]), rows(['2027-01-10', 1], ['2026-12-31', 5]))).toEqual(['2026-12-28', 1]);
    expect(outside(rows(['2027-01-02', 2], ['2026-12-28', 5]), rows(['2026-12-31', 5], ['2027-01-10', 2]))).toBeNull();
    // December of the year before was booked in January of this year: that does not make up for this December.
    expect(outside(rows(['2025-12-30', 4], ['2026-12-28', 5]), rows(['2026-01-05', 4], ['2027-01-05', 5]))).toEqual(['2026-12-28', 5]);
  });

  it('follows the receipt day of a journal, not its date: a receipt of a closed year is booked on the approval day, after newer ones', () => {
    // Approved 5 January 2027: 28 December 2025 (closed) went to that day, 20 November 2026 stayed on its own.
    const spent = rows(['2025-12-28', 700_000], ['2026-11-20', 300_000]);
    const booked = [
      { day: '2026-11-20', originDay: '2026-11-20', amount: new Prisma.Decimal(300_000) },
      { day: '2027-01-05', originDay: '2025-12-28', amount: new Prisma.Decimal(700_000) },
    ];
    expect(outside(spent, booked)).toBeNull();
    const missing = bookedOutsideYear(spent, booked, { startDay: '2025-01-01', endDay: '2025-12-31' });
    expect([missing?.firstDay, Number(missing?.amount)]).toEqual(['2025-12-28', 700_000]);
  });
});
