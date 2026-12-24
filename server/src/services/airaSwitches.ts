// Options a super-admin sets for the AIRA layer (plan step 13 §2.11). A guard (`pengaman`) restricts an
// agent more than its level does; a feature (`fitur`) opens something. All of them are off until a
// super-admin switches one on: no row in aira_switches = off, and nothing else may write one (no
// migration, seed, boot code, environment variable or other settings route; airaSwitches.test.ts scans).
//
// Readers fail to the safe side: a feature that cannot be read is off, and while the guards cannot be
// read a write call of an agent answers "try again" without running (mcp/toolAccess.decideCall). Reads
// go on, so a group chat gets full answers for as long as that lasts.

import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { BusinessError } from '../utils/errors';

export type AiraSwitchKind = 'pengaman' | 'fitur';

/** Every known key. `name` is what the settings screen and the answers to an agent call it. */
export const AIRA_SWITCHES = {
  wajib_kunci: { kind: 'pengaman', name: 'Panggilan tulis wajib membawa kunci pengulangan' },
  tahan_sesudah_tak_pasti: { kind: 'pengaman', name: 'Tahan transaksi berikutnya sesudah hasil tak pasti' },
  putusan_oleh_orang: { kind: 'pengaman', name: 'Persetujuan hanya diputus orang di Entaris' },
  kendali_oleh_orang: { kind: 'pengaman', name: 'Tutup buku, kunci periode, dan kendali pembukuan hanya di layar' },
  kunci_auto: { kind: 'pengaman', name: 'Tool pembukuan tidak bisa disetel otomatis' },
  tahan_antrean_dicabut: { kind: 'pengaman', name: 'Tahan permintaan bila AIRA mati atau tokennya dicabut' },
  batas_pending: { kind: 'pengaman', name: 'Paling banyak 20 permintaan menunggu per orang' },
  konfirmasi_sendiri: { kind: 'pengaman', name: 'Pengguna Langsung menekan Jalankan sendiri' },
  grup_ringkas: { kind: 'pengaman', name: 'Chat grup hanya stok dan status dokumen' },
  satu_panggilan: { kind: 'pengaman', name: 'Satu panggilan tool per kiriman' },
} as const satisfies Record<string, { kind: AiraSwitchKind; name: string }>;

export type AiraSwitchKey = keyof typeof AIRA_SWITCHES;

const SWITCH_KEYS = Object.keys(AIRA_SWITCHES) as AiraSwitchKey[];
const isSwitchKey = (key: string): key is AiraSwitchKey => Object.hasOwn(AIRA_SWITCHES, key);
const kindOf = (key: AiraSwitchKey): AiraSwitchKind => AIRA_SWITCHES[key].kind;

/** The setter is not an active super-admin in a session of their own (403). */
export const AIRA_SWITCH_ADMIN_ONLY = 'AIRA_SWITCH_ADMIN_ONLY';
export const AIRA_SWITCH_REASON_REQUIRED = 'AIRA_SWITCH_REASON_REQUIRED';
export const AIRA_SWITCH_UNKNOWN = 'AIRA_SWITCH_UNKNOWN';
/** audit_trail.action of a change, next to the general row of the HTTP request. */
export const AIRA_SWITCH_AUDIT_ACTION = 'AIRA_SWITCH_CHANGED';
export const SWITCH_REASON_MIN = 10;

/** The guard options could not be read, so an agent's request was refused before anything ran (409). */
export const AIRA_GUARDS_UNREADABLE = 'AIRA_GUARDS_UNREADABLE';
export const AIRA_GUARDS_UNREADABLE_MESSAGE = 'Pilihan pengaman AIRA sedang tidak terbaca. Coba lagi sebentar.';

type Db = Pick<Prisma.TransactionClient, 'airaSwitch'>;

export interface AiraSwitches {
  on: ReadonlySet<AiraSwitchKey>;
  /** false: the table is there but could not be read, so a guard that is on would go unnoticed. */
  readable: boolean;
}

/** Code before its migration: the table does not exist yet, so nothing was ever switched on. */
const isTableMissing = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 'P2021';

/** The switches that are on: one query, no cache, so a change counts from the next call. Never throws. */
export async function readAiraSwitches(db: Db): Promise<AiraSwitches> {
  try {
    const rows = await db.airaSwitch.findMany({ where: { enabled: true }, select: { key: true } });
    return { on: new Set(rows.map((r) => r.key).filter(isSwitchKey)), readable: true };
  } catch (err) {
    if (isTableMissing(err)) return { on: new Set(), readable: true };
    logger.error({ err }, 'AIRA: pilihan pengaman tidak terbaca');
    return { on: new Set(), readable: false };
  }
}

export interface AiraSwitchView {
  key: AiraSwitchKey;
  kind: AiraSwitchKind;
  enabled: boolean;
  reason: string | null;
  changedAt: Date | null;
  changedByName: string | null;
}

/** Every known switch for the settings screen, with who changed it last. Throws when the table cannot be read. */
export async function listAiraSwitches(): Promise<AiraSwitchView[]> {
  const rows = await prisma.airaSwitch.findMany({ where: { key: { in: SWITCH_KEYS } } }).catch((err: unknown) => {
    if (isTableMissing(err)) return [];
    throw err;
  });
  const ids = rows.map((r) => r.changedBy).filter((id): id is string => !!id);
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
  return SWITCH_KEYS.map((key) => {
    const row = rows.find((r) => r.key === key);
    return {
      key, kind: kindOf(key), enabled: row?.enabled ?? false, reason: row?.reason ?? null, changedAt: row?.changedAt ?? null,
      changedByName: users.find((u) => u.id === row?.changedBy)?.fullName ?? null,
    };
  });
}

export interface SwitchActor {
  userId: string;
  /** `via` of the session: set for an agent (mcp) and the demo generator, empty for a person. */
  via?: string;
}

/** An active super-admin in their own session. Read from the tables, not from the JWT, which outlives a demotion. */
export async function maySetAiraSwitch(actor: SwitchActor, db: Pick<Prisma.TransactionClient, 'user' | 'role'> = prisma): Promise<boolean> {
  if (actor.via) return false;
  const user = await db.user.findUnique({ where: { id: actor.userId }, select: { role: true, isActive: true } });
  if (!user?.isActive) return false;
  const role = await db.role.findUnique({ where: { key: user.role }, select: { isSuperAdmin: true, isActive: true } });
  return !!role?.isActive && role.isSuperAdmin;
}

export interface SetSwitchInput {
  key: string;
  enabled: boolean;
  reason: string;
  actor: SwitchActor;
  ip?: string;
}

class SwitchAuditError extends Error {
  readonly name = 'SwitchAuditError';
}

/** Whether the change takes a restriction away: a guard goes off, or a feature on. */
const loosens = (key: AiraSwitchKey, enabled: boolean): boolean => (kindOf(key) === 'pengaman') !== enabled;

/** Returns whether anything changed. */
async function writeSwitch(input: SetSwitchInput, withAudit: boolean): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    // First of all, so an answer about the key or the reason goes to a super-admin only.
    if (!(await maySetAiraSwitch(input.actor, tx))) {
      throw new BusinessError('Hanya super-admin yang dapat mengubah pilihan ini, dari sesinya sendiri di Entaris.', AIRA_SWITCH_ADMIN_ONLY, 403);
    }
    const { key, enabled } = input;
    if (!isSwitchKey(key)) throw new BusinessError('Pilihan AIRA tidak dikenal.', AIRA_SWITCH_UNKNOWN, 404);
    const reason = input.reason.trim();
    if (reason.length < SWITCH_REASON_MIN) {
      throw new BusinessError(`Alasan wajib diisi, minimal ${SWITCH_REASON_MIN} karakter.`, AIRA_SWITCH_REASON_REQUIRED);
    }
    // There may be no row to lock yet: two changes of one key take turns here.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('aira_switches'), hashtext(${key}))`;
    const before = (await tx.airaSwitch.findUnique({ where: { key }, select: { enabled: true } }))?.enabled ?? false;
    if (before === enabled) return false;
    const data = { kind: kindOf(key), enabled, reason, changedBy: input.actor.userId, changedAt: new Date() };
    await tx.airaSwitch.upsert({ where: { key }, create: { key, ...data }, update: data });
    if (!withAudit) return true;
    try {
      await tx.auditLog.create({
        data: {
          userId: input.actor.userId, action: AIRA_SWITCH_AUDIT_ACTION, entityType: 'aira_switches', entityId: key,
          oldValues: { enabled: before }, newValues: { enabled, reason }, ipAddress: input.ip ?? null,
        },
      });
    } catch (cause) {
      throw new SwitchAuditError(undefined, { cause });
    }
    return true;
  });
}

/**
 * The only writer of aira_switches: change and audit row commit together. When the audit row cannot be
 * written, a change that loosens is refused and one that tightens goes through and is logged. Setting a
 * switch to what it already is changes nothing.
 */
export async function setAiraSwitch(input: SetSwitchInput): Promise<void> {
  let changed: boolean;
  try {
    changed = await writeSwitch(input, true);
  } catch (err) {
    if (!(err instanceof SwitchAuditError) || !isSwitchKey(input.key) || loosens(input.key, input.enabled)) throw err;
    logger.error({ err, key: input.key, enabled: input.enabled, userId: input.actor.userId }, 'AIRA: jejak audit pilihan gagal ditulis; pilihan tetap diubah karena mengetatkan');
    changed = await writeSwitch(input, false);
  }
  if (changed) logger.warn({ key: input.key, enabled: input.enabled, userId: input.actor.userId }, 'AIRA: pilihan diubah');
}
