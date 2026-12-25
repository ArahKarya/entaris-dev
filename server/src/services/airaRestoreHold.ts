// What a database restore must not undo in the AIRA layer (plan step 13 §2.9, §2.11): the guards that
// are on, every token as it is (revoked, secret, expiry, default actor, limits), and an AIRA that is stopped.
// Held from before psql starts until services/airaRestore.ts has written it into the restored database.
// Until then the tables may say otherwise, so their readers ask here too: airaSwitches.ts,
// airaKillSwitch.ts and mcp/tokenService.ts. What a person changes meanwhile is kept as well.
//
// A copy in a file next to the backups survives a restart. It holds signing secrets encrypted only, as a
// backup does. In memory it covers one server process, which is how Entaris runs.

import fs from 'fs';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { logger } from '../lib/logger';

const date = z.coerce.date().nullable();
// Optional: a copy written before a token had limits lacks them.
const limits = {
  tokenKind: z.string().nullable(), maxTier: z.string().nullable(), allUsers: z.boolean(), allowPrivileged: z.boolean(),
  allowedUserIds: z.array(z.string()), confirmedUserIds: z.array(z.string()), allowedToolsets: z.array(z.string()),
};
const Kept = z.object({
  guards: z.array(z.object({ key: z.string(), kind: z.string(), enabled: z.boolean(), reason: z.string().nullable(), changedBy: z.string().nullable(), changedAt: z.coerce.date() })),
  tokens: z.array(z.object({ id: z.string(), revokedAt: date, expiresAt: date, signingSecretEnc: z.string(), defaultActorUserId: z.string().nullable() }).extend(z.object(limits).partial().shape)),
  airaOff: z.boolean(),
});
export type AiraKept = z.infer<typeof Kept>;
export type KeptGuard = AiraKept['guards'][number];
export type KeptToken = AiraKept['tokens'][number];
/** The columns of KeptToken, for a query. */
export const KEPT_TOKEN = {
  id: true, revokedAt: true, expiresAt: true, signingSecretEnc: true, defaultActorUserId: true,
  tokenKind: true, maxTier: true, allUsers: true, allowPrivileged: true, allowedUserIds: true, confirmedUserIds: true, allowedToolsets: true,
} satisfies Prisma.McpTokenSelect;

/** What a kept token overrides in a database whose token table is older than the limits. */
export function withoutLimits({ tokenKind: _k, maxTier: _m, allUsers: _a, allowPrivileged: _p, allowedUserIds: _u, confirmedUserIds: _c, allowedToolsets: _t, ...access }: Partial<KeptToken>): Partial<KeptToken> {
  return access;
}

let hold: { kept: AiraKept; file: string } | null = null;

/** What is held, or null when no restore is running or waiting for its clean-up. */
export const currentHold = (): AiraKept | null => hold?.kept ?? null;

function save(kept: AiraKept, file: string): void {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(kept), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** Throws when the copy cannot be written: then the restore must not start. */
export function startHold(kept: AiraKept, file: string): void {
  save(kept, file);
  hold = { kept, file };
}

export function endHold(): void {
  if (!hold) return;
  const { file } = hold;
  hold = null;
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    logger.error({ err, file }, 'AIRA: berkas pengamanan restore tidak bisa dihapus; hapus sebelum aplikasi dimulai ulang');
  }
}

/** At startup: takes over the copy an unfinished restore left. False when there is none. */
export function resumeHold(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  try {
    hold = { kept: Kept.parse(JSON.parse(fs.readFileSync(file, 'utf8'))), file };
  } catch (err) {
    // Which tokens were revoked is unknown, so AIRA stays off until a person turns it on in Settings.
    logger.error({ err, file }, 'AIRA: berkas pengamanan restore tidak terbaca, AIRA dimatikan');
    hold = { kept: { guards: [], tokens: [], airaOff: true }, file };
  }
  return true;
}

function change(next: (kept: AiraKept) => AiraKept): void {
  if (!hold) return;
  hold = { ...hold, kept: next(hold.kept) };
  try {
    save(hold.kept, hold.file);
  } catch (err) {
    logger.error({ err, file: hold.file }, 'AIRA: perubahan selama restore hanya tersimpan di memori');
  }
}

export const heldGuard = (key: string): KeptGuard | undefined => hold?.kept.guards.find((g) => g.key === key);

/** A person switched this guard on (its row) or off (null). */
export function keepGuard(key: string, row: KeptGuard | null): void {
  change((kept) => ({ ...kept, guards: [...kept.guards.filter((g) => g.key !== key), ...(row ? [row] : [])] }));
}

/** A person stopped AIRA or turned it on. */
export function keepAiraOff(airaOff: boolean): void {
  change((kept) => ({ ...kept, airaOff }));
}

/** A person revoked, rotated or changed this token. */
export function keepToken(id: string, access: Partial<Omit<KeptToken, 'id'>>): void {
  change((kept) => ({ ...kept, tokens: kept.tokens.map((t) => (t.id === id ? { ...t, ...access } : t)) }));
}

/** What a kept token overrides on its row. A row that is revoked stays revoked. */
export function keptAccess({ id: _id, revokedAt, ...access }: KeptToken): Partial<KeptToken> {
  return { ...access, ...(revokedAt && { revokedAt }) };
}

/** The token as it counts: its row, or what is held about it while a restore runs. */
export function asHeld<T extends { id: string }>(row: T): T {
  const kept = hold?.kept.tokens.find((t) => t.id === row.id);
  return kept ? { ...row, ...keptAccess(kept) } : row;
}

/** An earlier restore that never finished its clean-up knows better than the database it left behind. */
export function mergeKept(earlier: AiraKept | null, now: AiraKept): AiraKept {
  if (!earlier) return now;
  const others = <T, K>(rows: readonly T[], known: readonly T[], id: (row: T) => K) => rows.filter((row) => !known.some((k) => id(k) === id(row)));
  return {
    guards: [...earlier.guards, ...others(now.guards, earlier.guards, (g) => g.key)],
    tokens: [
      ...earlier.tokens.map((t) => ({ ...t, revokedAt: t.revokedAt ?? now.tokens.find((n) => n.id === t.id)?.revokedAt ?? null })),
      ...others(now.tokens, earlier.tokens, (t) => t.id),
    ],
    airaOff: earlier.airaOff || now.airaOff,
  };
}
