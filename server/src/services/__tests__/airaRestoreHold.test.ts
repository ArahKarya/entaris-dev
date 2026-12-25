/** What is held for AIRA while a backup restore runs (13.W0): the copy that survives a restart, and what a person changes meanwhile. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiraKept } from '../airaRestoreHold';

const at = new Date('2026-12-01T03:00:00Z');
const later = new Date('2026-12-02T03:00:00Z');
const guard = (key: string) => ({ key, kind: 'pengaman', enabled: true, reason: 'uji', changedBy: null, changedAt: at });
const token = (id: string, over: object = {}) => ({ id, revokedAt: null, expiresAt: null, signingSecretEnc: `v1.${id}`, defaultActorUserId: null, ...over });
const KEPT: AiraKept = { guards: [guard('a')], tokens: [token('t1', { revokedAt: at }), token('t2', { expiresAt: later })], airaOff: true };

let dir: string;
let file: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aira-hold-')); file = path.join(dir, 'pending.json'); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The module as a server process that has just started sees it. */
const start = async () => { vi.resetModules(); return import('../airaRestoreHold'); };

describe('airaRestoreHold', () => {
  it('survives a restart with everything a person changed meanwhile, and leaves no file once it ends', async () => {
    const before = await start();
    before.startHold(KEPT, file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    before.keepGuard('a', null);
    before.keepGuard('b', guard('b'));
    before.keepToken('t2', { signingSecretEnc: 'v1.baru', revokedAt: later });
    before.keepAiraOff(false);
    const after = await start();
    expect(after.currentHold()).toBeNull();
    expect(after.resumeHold(file)).toBe(true);
    expect(after.currentHold()).toEqual({ guards: [guard('b')], tokens: [KEPT.tokens[0], token('t2', { expiresAt: later, signingSecretEnc: 'v1.baru', revokedAt: later })], airaOff: false });
    after.endHold();
    expect([after.currentHold(), fs.readdirSync(dir), after.resumeHold(file)]).toEqual([null, [], false]);
  });

  it('keeps AIRA off when the copy cannot be read, and refuses to start without a copy', async () => {
    const hold = await start();
    fs.writeFileSync(file, '{"guards":');
    expect(hold.resumeHold(file)).toBe(true);
    expect(hold.currentHold()).toEqual({ guards: [], tokens: [], airaOff: true });
    hold.endHold();
    expect(() => hold.startHold(KEPT, path.join(dir, 'tidak-ada', 'x.json'))).toThrow();
    expect(hold.currentHold()).toBeNull();
    hold.keepAiraOff(true);
    expect([hold.currentHold(), fs.readdirSync(dir)]).toEqual([null, []]);
  });

  it('shows a token as it was before the restore, and never takes a revocation back', async () => {
    const hold = await start();
    const row = { ...token('t2', { revokedAt: at, signingSecretEnc: 'v1.lama' }), name: 'uji' };
    expect(hold.asHeld(row)).toBe(row);
    hold.startHold(KEPT, file);
    expect(hold.asHeld(row)).toEqual({ ...row, expiresAt: later, signingSecretEnc: 'v1.t2' });
    expect(hold.asHeld(token('t1')).revokedAt).toEqual(at);
    expect(hold.asHeld(token('lain'))).toEqual(token('lain'));
    const limits = { tokenKind: 'satu_orang', maxTier: 'read', allUsers: false, allowPrivileged: false, allowedUserIds: ['u1'], confirmedUserIds: [], allowedToolsets: ['sistem'] };
    hold.keepToken('t2', limits);
    expect(hold.asHeld({ ...row, maxTier: null, allUsers: true })).toMatchObject(limits);
    expect(hold.withoutLimits({ expiresAt: later, ...limits })).toEqual({ expiresAt: later });
    hold.endHold();
  });

  it('merge: an unfinished restore wins over the database it left, which only adds', async () => {
    const { mergeKept } = await start();
    const now: AiraKept = { guards: [{ ...guard('a'), reason: 'di berkas' }, guard('c')], tokens: [token('t2', { revokedAt: later, signingSecretEnc: 'v1.lama' }), token('t3')], airaOff: false };
    expect(mergeKept(null, now)).toBe(now);
    expect(mergeKept(KEPT, now)).toEqual({
      guards: [guard('a'), guard('c')],
      tokens: [KEPT.tokens[0], token('t2', { expiresAt: later, revokedAt: later }), token('t3')],
      airaOff: true,
    });
  });
});
