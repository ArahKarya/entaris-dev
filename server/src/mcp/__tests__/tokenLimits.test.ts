import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../services/permissionService', () => ({ hasCap: vi.fn() }));

import { effectiveUserTier } from '../policy';
import { changedTokenLimits, isUnlimited, newTokenLimits, type TokenLimits } from '../tokenLimits';

// 23:30 in Jakarta, so the UTC day is another one an hour later.
const NOW = new Date('2604-03-10T16:30:00Z');
const OLD: TokenLimits = {
  tokenKind: null, defaultActorUserId: 'a', expiresAt: null, allUsers: true, allowPrivileged: true, allowedUserIds: [], maxTier: null, allowedToolsets: [],
};

describe('newTokenLimits', () => {
  it('is for the people named, follows their level and ends after 180 business days', () => {
    expect(newTokenLimits({ allowedUserIds: ['a', 'b', 'a'] }, NOW)).toEqual({
      tokenKind: 'banyak_orang', defaultActorUserId: null, expiresAt: new Date('2604-09-06T16:59:59Z'), allUsers: false, allowPrivileged: false,
      allowedUserIds: ['a', 'b'], maxTier: null, allowedToolsets: [],
    });
    expect(newTokenLimits({ allUsers: true, expiresAt: null }, NOW)).toMatchObject({ allUsers: true, allowPrivileged: false, expiresAt: null });
  });

  it('the high-right tick means nothing without "all users"', () => {
    expect(newTokenLimits({ allowedUserIds: ['a'], allowPrivileged: true }, NOW).allowPrivileged).toBe(false);
  });

  it('a default actor alone makes a one-person token of 90 days, its longest', () => {
    const one = newTokenLimits({ defaultActorUserId: 'a' }, NOW);
    expect(one).toMatchObject({ tokenKind: 'satu_orang', allowedUserIds: ['a'], expiresAt: new Date('2604-06-08T16:59:59Z') });
    expect(() => newTokenLimits({ defaultActorUserId: 'a', expiresAt: new Date('2604-06-08T17:00:00Z') }, NOW)).toThrow(/paling lama 90 hari/);
  });
});

describe('changedTokenLimits', () => {
  it('naming people ends "all users" and the tick; the other way around clears the names', () => {
    const named = changedTokenLimits(OLD, { allowedUserIds: ['a'] }, NOW);
    expect(named).toMatchObject({ allUsers: false, allowPrivileged: false, allowedUserIds: ['a'], defaultActorUserId: 'a', tokenKind: null, expiresAt: null });
    expect(changedTokenLimits(named, { allUsers: true }, NOW)).toMatchObject({ allUsers: true, allowPrivileged: false, allowedUserIds: [] });
    expect(() => changedTokenLimits(OLD, { allUsers: false }, NOW)).toThrow(/minimal satu pengguna/);
  });

  it('keeps what is not sent, and a one-person token moves to another person as a whole', () => {
    expect(changedTokenLimits(OLD, { maxTier: 'standard' }, NOW)).toEqual({ ...OLD, maxTier: 'standard' });
    const one = newTokenLimits({ defaultActorUserId: 'a' }, NOW);
    for (const input of [{ defaultActorUserId: 'b' }, { allowedUserIds: ['b'] }]) {
      expect(changedTokenLimits(one, input, NOW)).toMatchObject({ defaultActorUserId: 'b', allowedUserIds: ['b'] });
    }
    expect(() => changedTokenLimits(one, { defaultActorUserId: null }, NOW)).toThrow(/tepat satu/);
  });

  it('only an old token without any limit counts as unlimited', () => {
    expect(isUnlimited(OLD)).toBe(true);
    for (const over of [{ maxTier: 'read' }, { allowPrivileged: false }, { allowedToolsets: ['laporan'] }, { tokenKind: 'banyak_orang' }]) {
      expect(isUnlimited({ ...OLD, ...over })).toBe(false);
    }
  });
});

describe('effectiveUserTier with a token limit', () => {
  it.each([
    ['direct', null, false, 'direct'], ['direct', 'standard', false, 'standard'], ['direct', 'read', false, 'read'], ['standard', 'read', false, 'read'],
    ['read', 'standard', false, 'read'], ['direct', null, true, 'standard'], ['direct', 'read', true, 'read'],
    // A limit this code does not know never gives more than reading.
    ['direct', 'confirm', false, 'read'],
  ])('%s with limit %s (group %s) is %s', (tier, limit, group, want) => {
    expect(effectiveUserTier(tier, group, limit)).toBe(want);
  });
});
