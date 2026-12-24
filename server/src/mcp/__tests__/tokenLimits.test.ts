import { describe, expect, it, vi } from 'vitest';

const { findRole } = vi.hoisted(() => ({ findRole: vi.fn() }));
vi.mock('../../lib/prisma', () => ({ prisma: { role: { findUnique: findRole } } }));
// The cached rights as they are after a failed read: nobody has any.
vi.mock('../../services/permissionService', () => ({ hasCap: vi.fn().mockResolvedValue(false) }));

import { effectiveUserTier } from '../policy';
import { changedTokenLimits, isUnlimited, newTokenLimits, personRefusal, type TokenLimits } from '../tokenLimits';

// 23:30 in Jakarta, so the UTC day is another one an hour later.
const NOW = new Date('2604-03-10T16:30:00Z');
const OLD: TokenLimits = {
  tokenKind: null, defaultActorUserId: 'a', expiresAt: null, allUsers: true, allowPrivileged: true, allowedUserIds: [], confirmedUserIds: [], maxTier: null, allowedToolsets: [],
};

describe('newTokenLimits', () => {
  it('is for the people named, follows their level and ends after 180 business days', () => {
    expect(newTokenLimits({ allowedUserIds: ['a', 'b', 'a'] }, NOW)).toEqual({
      tokenKind: 'banyak_orang', defaultActorUserId: null, expiresAt: new Date('2604-09-06T16:59:59Z'), allUsers: false, allowPrivileged: false,
      allowedUserIds: ['a', 'b'], confirmedUserIds: [], maxTier: null, allowedToolsets: [],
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

  it('a schedule token has the service account alone and stays at level Standar, whatever changes', () => {
    const token = newTokenLimits({ tokenKind: 'jadwal', allowedUserIds: ['robot'] }, NOW);
    expect(token).toMatchObject({ tokenKind: 'jadwal', allUsers: false, defaultActorUserId: null, allowedUserIds: ['robot'], maxTier: 'standard' });
    expect(changedTokenLimits(token, { maxTier: null }, NOW)).toEqual(token);
    expect(changedTokenLimits(token, { maxTier: 'read' }, NOW)).toEqual({ ...token, maxTier: 'read' });
    for (const input of [{ allUsers: true }, { allowedUserIds: ['a'] }, { allowedUserIds: [] }, { defaultActorUserId: 'robot' }]) {
      expect(() => changedTokenLimits(token, input, NOW), JSON.stringify(input)).toThrow(/akun layanan/);
    }
    expect(() => newTokenLimits({ tokenKind: 'jadwal', allUsers: true }, NOW)).toThrow(/akun layanan/);
  });

  it('people stay confirmed as long as they stay on the token, and nobody new is', () => {
    const named = changedTokenLimits(OLD, { allowedUserIds: ['a', 'b'] }, NOW);
    // The old token already acted for everybody, super-admins included.
    expect(named.confirmedUserIds).toEqual(['a', 'b']);
    expect(changedTokenLimits(named, { allowedUserIds: ['a', 'c'] }, NOW).confirmedUserIds).toEqual(['a']);
    expect(changedTokenLimits(named, { maxTier: 'read' }, NOW).confirmedUserIds).toEqual(['a', 'b']);
    expect(changedTokenLimits(changedTokenLimits(named, { allUsers: true }, NOW), { allowedUserIds: ['a'] }, NOW).confirmedUserIds).toEqual([]);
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

describe('"all AIRA users" without high-right people', () => {
  const refusal = () => personRefusal({ tokenKind: 'banyak_orang', allUsers: true, allowPrivileged: false, allowedUserIds: [], confirmedUserIds: [] }, { id: 'a', role: 'r', isServiceAccount: false });
  const role = (isSuperAdmin: boolean, ...caps: string[]) => ({ key: 'r', isSuperAdmin, isActive: true, capabilities: caps.map((capability) => ({ capability })), permissions: [] });

  it('judges the role from the table, and one that is missing as a high one', async () => {
    for (const [found, want] of [[role(true), 'actor_privileged'], [role(false, 'period.lock'), 'actor_privileged'], [null, 'actor_privileged'], [role(false, 'doc.cancel'), null]] as const) {
      findRole.mockResolvedValueOnce(found);
      expect(await refusal()).toBe(want);
    }
  });

  it('does not let the call through when the role cannot be read', async () => {
    findRole.mockRejectedValueOnce(new Error('db down'));
    await expect(refusal()).rejects.toThrow('db down');
  });
});

describe('effectiveUserTier with a token limit', () => {
  it.each([
    ['direct', null, false, 'direct'], ['direct', 'standard', false, 'standard'], ['direct', 'read', false, 'read'], ['standard', 'read', false, 'read'],
    ['read', 'standard', false, 'read'], ['direct', null, true, 'standard'], ['direct', 'read', true, 'read'],
    // Between Standar and Langsung: it only lowers a direct level, and in a group chat that is Standar already.
    ['direct', 'confirm', false, 'confirm'], ['standard', 'confirm', false, 'standard'], ['read', 'confirm', false, 'read'], ['direct', 'confirm', true, 'standard'],
    // A limit this code does not know never gives more than reading.
    ['direct', 'lain', false, 'read'],
  ])('%s with limit %s (group %s) is %s', (tier, limit, group, want) => {
    expect(effectiveUserTier(tier, group, limit)).toBe(want);
  });
});
