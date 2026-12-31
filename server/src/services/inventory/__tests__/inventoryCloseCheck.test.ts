// The inventory vs GL year-close items (PR-6.13b): which rows block, which only warn, when the
// total is the blocking item and when the account baselines cover it; and the account-move rule
// (INVENTORY remap or item account change on or after the year end).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Decimal from 'decimal.js';

const mocks = vi.hoisted(() => ({ loadFormerRoleMoves: vi.fn() }));
vi.mock('../../ledger/partyRules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ledger/partyRules')>()),
  loadFormerRoleMoves: mocks.loadFormerRoleMoves,
}));

import { inventoryAccountsMovedSince, inventoryCloseItems, type InventoryCloseFacts } from '../inventoryCloseCheck';
import type { InventoryGlDiff } from '../inventoryGlCheck';

const FY = { id: 'fy2125' };
const YEAR_END = new Date('2126-01-01T00:00:00+07:00');

function row(accountId: string | null, difference: string): InventoryGlDiff {
  const d = new Decimal(difference);
  return {
    accountId, accountNumber: accountId ? `1.4.${accountId}` : 'TOTAL', name: accountId ? `Persediaan ${accountId}` : 'Total',
    gl: d, bookValue: new Decimal(0), qtyTimesAvg: null, doUninvoiced: new Decimal(0),
    doLeftOut: new Decimal(0), docTypedDuplicate: new Decimal(0), nonJournalOther: new Decimal(0), phantomQtyValue: null, difference: d,
  };
}

function facts(accounts: InventoryGlDiff[], over: Partial<InventoryCloseFacts> = {}): InventoryCloseFacts {
  const total = accounts.reduce((s, r) => s.plus(r.difference), new Decimal(0));
  return {
    diffs: { accounts, total: row(null, total.toFixed(2)) },
    valueUnknownFrom: new Map(),
    accountsMoved: false,
    accountBaselineTotal: null,
    ...over,
  };
}

describe('inventoryCloseItems', () => {
  it('blocks per account over the 0.01 tolerance, keyed Account:<id> without a year; no total item', () => {
    const out = inventoryCloseItems(facts([row('a', '1000000'), row('b', '0.01'), row('c', '-0.02')]), FY);
    expect(out.block).toEqual([
      { key: 'Account:a', kind: 'Account', label: '1.4.a Persediaan a', amount: '1000000.00' },
      { key: 'Account:c', kind: 'Account', label: '1.4.c Persediaan c', amount: '-0.02' },
    ]);
    expect(out.notes).toEqual([]);
  });

  it('nothing when every account is within the tolerance', () => {
    expect(inventoryCloseItems(facts([row('a', '0.004'), row('b', '-0.01')]), FY)).toEqual({ block: [], notes: [] });
  });

  it('after an account move the accounts only warn and the total blocks, keyed Total:<fyId>', () => {
    const out = inventoryCloseItems(facts([row('a', '700'), row('b', '300')], { accountsMoved: true }), FY);
    expect(out.notes.map((i) => [i.key, i.amount])).toEqual([['Account:a', '700.00'], ['Account:b', '300.00']]);
    expect(out.block).toEqual([{ key: 'Total:fy2125', kind: 'Total', label: 'Total', amount: '1000.00' }]);
  });

  it('the total is covered by the account baselines when of the same sign and no larger', () => {
    const moved = (base: string) => inventoryCloseItems(
      facts([row('a', '1000')], { accountsMoved: true, accountBaselineTotal: new Decimal(base) }), FY,
    ).block[0]!;
    expect(moved('1000').baselined).toBe(true);
    expect(moved('1500').baselined).toBe(true);
    expect(moved('999.99').baselined).toBeUndefined();
    expect(moved('-1500').baselined).toBeUndefined();
  });

  it('an account whose value book starts after the year end is a note with the day and no amount; the total is unknown', () => {
    const out = inventoryCloseItems(facts([row('a', '41400000'), row('b', '5')], {
      valueUnknownFrom: new Map([['a', '2027-01-01']]), accountsMoved: true,
    }), FY);
    expect(out.notes).toEqual([
      { key: 'Account:a', kind: 'ValuationBaseline', label: '1.4.a Persediaan a', date: '2027-01-01' },
      { key: 'Account:b', kind: 'Account', label: '1.4.b Persediaan b', amount: '5.00' },
    ]);
    expect(out.block).toEqual([]);
  });

  it('without an account move, an account with a known value still blocks beside a note', () => {
    const out = inventoryCloseItems(facts([row('a', '10'), row('b', '5')], { valueUnknownFrom: new Map([['a', '2027-01-01']]) }), FY);
    expect(out.block.map((i) => i.key)).toEqual(['Account:b']);
    expect(out.notes.map((i) => i.key)).toEqual(['Account:a']);
  });
});

describe('inventoryAccountsMovedSince', () => {
  const tx = (auditCount: number) => ({ $queryRaw: vi.fn(async () => [{ n: auditCount }]) });

  beforeEach(() => mocks.loadFormerRoleMoves.mockReset());

  it('an INVENTORY role move at or after the year end counts; before it, or another role, does not', async () => {
    const move = (role: string, movedAt: string) => ({ role, accountId: 'x', toAccountId: 'y', movedAt: new Date(movedAt), source: 'history' });
    mocks.loadFormerRoleMoves.mockResolvedValue([move('INVENTORY', '2125-12-31T10:00:00Z'), move('AR', '2126-02-01T00:00:00Z')]);
    expect(await inventoryAccountsMovedSince(tx(0) as never, YEAR_END)).toBe(false);
    mocks.loadFormerRoleMoves.mockResolvedValue([move('INVENTORY', '2125-12-31T17:00:00Z')]);
    const t = tx(0);
    expect(await inventoryAccountsMovedSince(t as never, YEAR_END)).toBe(true);
    expect(t.$queryRaw).not.toHaveBeenCalled();
  });

  it('an item account change in the audit trail at or after the year end counts', async () => {
    mocks.loadFormerRoleMoves.mockResolvedValue([]);
    expect(await inventoryAccountsMovedSince(tx(1) as never, YEAR_END)).toBe(true);
    expect(await inventoryAccountsMovedSince(tx(0) as never, YEAR_END)).toBe(false);
  });
});
