import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { makeAutoTx } from '../../../__tests__/helpers/autoTx';
import { computeDailyCashFlow } from '../dashboardCash';

const flat = (sql: Prisma.Sql) => sql.sql.replace(/\s+/g, ' ');
const range = { start: '2413-06-01', end: '2413-06-30' };

describe('computeDailyCashFlow (dashboard cash widget, E2-R20)', () => {
  it('reads the cash days in one grouped query over the CASH accounts, without OPENING and close journals', async () => {
    const { tx, fn } = makeAutoTx({
      'systemAccountMapping.findMany': () => [{ accountId: 'bank' }, { accountId: 'bni' }],
      $queryRaw: () => [
        { day: '2413-06-10', netDebit: '277.5', netCredit: '30' },
        { day: '2413-06-12', netDebit: 0, netCredit: new Prisma.Decimal('12.004') },
      ],
    });
    const r = await computeDailyCashFlow(tx, range);
    expect(r).toEqual({
      startDate: range.start,
      endDate: range.end,
      days: [{ date: '2413-06-10', cashIn: 277.5, cashOut: 30 }, { date: '2413-06-12', cashIn: 0, cashOut: 12 }],
      totalIn: 277.5,
      totalOut: 42,
      net: 235.5,
    });
    expect(fn('$queryRaw')).toHaveBeenCalledTimes(1);
    const sql = fn('$queryRaw').mock.calls[0]![0] as Prisma.Sql;
    expect(flat(sql)).toContain('GROUP BY 1, 2, 3');
    expect(flat(sql)).not.toMatch(/LIMIT/);
    expect(sql.values).toEqual(expect.arrayContaining(['bank', 'bni', 'OPENING']));
  });

  it('sums in Decimal, not in floating point', async () => {
    const { tx } = makeAutoTx({
      'systemAccountMapping.findMany': () => [{ accountId: 'bank' }],
      $queryRaw: () => [
        { day: '2413-06-01', netDebit: '0.1', netCredit: 0 },
        { day: '2413-06-02', netDebit: '0.2', netCredit: 0 },
      ],
    });
    const r = await computeDailyCashFlow(tx, range);
    expect(r.totalIn).toBe(0.3);
    expect(r.net).toBe(0.3);
  });

  it('is empty without CASH accounts or cash days', async () => {
    const { tx } = makeAutoTx();
    expect(await computeDailyCashFlow(tx, range)).toEqual({
      startDate: range.start, endDate: range.end, days: [], totalIn: 0, totalOut: 0, net: 0,
    });
  });
});
