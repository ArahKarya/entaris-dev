import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loadFormerRoleMoves } = vi.hoisted(() => ({ loadFormerRoleMoves: vi.fn() }));
vi.mock('../../ledger/partyRules', () => ({ loadFormerRoleMoves }));

import { vatAccounts, vatLedgerMonths, vatManualJournals } from '../vatLedgerCheck';

const account = (id: string) => ({ id, accountNumber: id, name: `Akun ${id}` });
const db = (mappings: { role: string; accountId: string }[]) => ({
  systemAccountMapping: { findMany: async () => mappings },
  account: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map(account) },
}) as never;
const mappings = [{ role: 'TAX_INPUT', accountId: '1.5.3' }, { role: 'TAX_OUTPUT', accountId: '2.2.1' }, { role: 'AR', accountId: '1.2.1' }];

describe('vatAccounts', () => {
  beforeEach(() => loadFormerRoleMoves.mockReset());

  it('reads the mapped account and those the role was moved away from, but none that has another role now', async () => {
    loadFormerRoleMoves.mockResolvedValue([
      { role: 'TAX_OUTPUT', accountId: '2.2.9' }, { role: 'TAX_OUTPUT', accountId: '1.2.1' }, { role: 'TAX_INPUT', accountId: '1.5.9' },
    ]);
    const { mapped, all } = await vatAccounts(db(mappings), 'output');
    expect(mapped.map((a) => a.id)).toEqual(['2.2.1']);
    expect(all.map((a) => a.id)).toEqual(['2.2.1', '2.2.9']);
  });

  it('without a mapping there is nothing to read, and no query that would read every account', async () => {
    loadFormerRoleMoves.mockResolvedValue([]);
    expect(await vatAccounts(db([]), 'output')).toEqual({ mapped: [], all: [] });
    const bounds = { gte: new Date('2026-11-01'), lt: new Date('2026-12-01') };
    const $queryRaw = vi.fn();
    expect(await vatLedgerMonths({ $queryRaw } as never, 'output', [], bounds, '2026-11')).toEqual([]);
    expect(await vatManualJournals({ $queryRaw } as never, 'output', [], bounds)).toEqual([]);
    expect($queryRaw).not.toHaveBeenCalled();
  });
});
