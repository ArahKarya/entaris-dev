import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

const { accountMovements } = vi.hoisted(() => ({ accountMovements: vi.fn() }));
vi.mock('../../ledger/ledgerQueries', () => ({ accountMovements }));

import { vatLedgerCheck } from '../vatLedgerCheck';

const D = (v: number) => new Prisma.Decimal(v);
const account = (accountNumber: string, name: string) => ({ accountNumber, name });
const mapped = [
  { role: 'TAX_INPUT', accountId: 'in', account: account('1.5.3', 'PPN Masukan') },
  { role: 'TAX_OUTPUT', accountId: 'out', account: account('2.2.1', 'PPN Keluaran') },
];
const db = (rows: unknown[]) => ({ systemAccountMapping: { findMany: async () => rows } }) as never;
const range = { start: '2026-11-01', end: '2026-11-30' };

describe('vatLedgerCheck (96)', () => {
  beforeEach(() => accountMovements.mockReset());

  it('sets the report beside each PPN account, output on credit and input on debit', async () => {
    accountMovements.mockResolvedValue(new Map([['out', { debit: D(10), credit: D(110) }]]));
    expect(await vatLedgerCheck(db(mapped), range, { output: 110, input: 528 })).toEqual({
      output: { accounts: [account('2.2.1', 'PPN Keluaran')], report: 110, gl: 100, difference: 10 },
      input: { accounts: [account('1.5.3', 'PPN Masukan')], report: 528, gl: 0, difference: 528 },
    });
  });

  it('works without a mapping and leaves out ranges it cannot compare', async () => {
    accountMovements.mockResolvedValue(new Map());
    expect(await vatLedgerCheck(db([]), range, { output: 1, input: 0 })).toMatchObject({ output: { accounts: [], gl: 0, difference: 1 } });
    expect(await vatLedgerCheck(db(mapped), { start: '2026-11-30', end: '2026-11-01' }, { output: 1, input: 0 })).toBeNull();
    expect(await vatLedgerCheck(db(mapped), { start: '2026-11-01T00:00:00Z', end: '2026-11-30' }, { output: 1, input: 0 })).toBeNull();
  });
});
