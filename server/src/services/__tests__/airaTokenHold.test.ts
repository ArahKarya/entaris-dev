/** Tokens a restore of an old backup left without their limits (13.T1 x 13.W0): held in memory and in a file until a super-admin confirms them. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeldToken } from '../airaTokenHold';

const token = (id: string, over: Partial<HeldToken> = {}): HeldToken => ({
  id, expiresAt: new Date('2026-12-30T03:00:00Z'), defaultActorUserId: null, tokenKind: null, maxTier: 'read', allUsers: false, allowPrivileged: false,
  allowedUserIds: ['u1'], confirmedUserIds: [], allowedToolsets: ['penjualan'], ...over,
});

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aira-held-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The module as a server process that has just started sees it. */
const start = async () => { vi.resetModules(); return import('../airaTokenHold'); };

describe('airaTokenHold', () => {
  it('holds over a restart with the limits of the first restore, and leaves no file once all are confirmed', async () => {
    const before = await start();
    before.holdTokens([token('t1'), token('t2')], dir);
    before.holdTokens([token('t1', { maxTier: null, allowedToolsets: [] })], dir); // a later restore only saw what the first one left
    const [file] = fs.readdirSync(dir);
    expect(fs.statSync(path.join(dir, file)).mode & 0o777).toBe(0o600);
    const after = await start();
    expect(after.heldTokenIds()).toEqual([]);
    after.resumeHeldTokens(dir);
    expect(after.heldToken('t1')).toEqual(token('t1'));
    after.releaseHeldToken('t1');
    expect([after.heldToken('t1'), after.heldTokenIds()]).toEqual([undefined, ['t2']]);
    after.releaseHeldToken('t2');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('writes nothing when no token had limits, and refuses to go on when the file cannot be written', async () => {
    const hold = await start();
    hold.holdTokens([], dir);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(() => hold.holdTokens([token('t1')], path.join(dir, 'tidak-ada'))).toThrow();
    expect(hold.heldTokenIds()).toEqual([]);
    fs.writeFileSync(path.join(dir, 'aira-tokens-held.json'), '[{');
    expect(() => hold.resumeHeldTokens(dir)).not.toThrow();
  });
});
