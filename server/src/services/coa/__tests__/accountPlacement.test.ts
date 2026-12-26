import { describe, expect, it } from 'vitest';
import { placeLooseAccounts } from '../accountPlacement';

const acc = (accountNumber: string, rootType: string, parent: string | null, isGroup = false) => ({
  id: `id-${accountNumber}`, accountNumber, rootType, parentId: parent && `id-${parent}`, isGroup,
});
const parents = (list: ReturnType<typeof acc>[]) => Object.fromEntries(placeLooseAccounts(list).map((a) => [a.accountNumber, a.parentId]));

describe('placeLooseAccounts (47)', () => {
  it('puts an account without a parent under the nearest group of its number', () => {
    expect(parents([
      acc('5', 'EXPENSE', null, true), acc('5.1', 'EXPENSE', '5', true), acc('5.12', 'EXPENSE', null), acc('5.1.3', 'EXPENSE', null),
    ])).toEqual({ 5: null, 5.1: 'id-5', 5.12: 'id-5', '5.1.3': 'id-5.1' });
  });

  it('keeps a parent that was set, also one the number does not suggest', () => {
    expect(parents([acc('5', 'EXPENSE', null, true), acc('6', 'EXPENSE', null, true), acc('5.12', 'EXPENSE', '6')])['5.12']).toBe('id-6');
  });

  it('never moves an account under another root type, a detail account or itself', () => {
    expect(parents([acc('7', 'REVENUE', null, true), acc('7.9', 'EXPENSE', null)])['7.9']).toBeNull();
    expect(parents([acc('5', 'EXPENSE', null, false), acc('5.1', 'EXPENSE', null)])['5.1']).toBeNull();
    // 5 hangs under 5.1, which has no parent of its own: placing 5.1 under 5 would lose both.
    expect(parents([acc('5', 'EXPENSE', '5.1', true), acc('5.1', 'EXPENSE', null, true)])).toEqual({ 5: 'id-5.1', 5.1: null });
  });
});
