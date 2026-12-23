// Options a super-admin sets for the AIRA layer (plan step 13 §2.11). A guard (`pengaman`) restricts an
// agent more than its level does; a feature (`fitur`) opens something. All of them are off until a
// super-admin switches one on: no row in aira_switches = off, and nothing else may write one (no
// migration, seed, boot code, environment variable or other settings route; airaSwitches.test.ts scans).
// What a feature needs and leaves behind is in airaFeatures.ts. A data reset and a restore switch every
// feature off and keep the guards.
//
// Readers fail to the safe side: a feature that cannot be read is off, and while the guards cannot be
// read a write call of an agent answers "try again" without running (mcp/toolAccess.applyGuards).

import type { AiraSwitch, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { BusinessError } from '../utils/errors';
import { AIRA_FEATURES, FEATURE_GAPS, featureGaps, type AiraFeatureKey, type FeatureGap } from './airaFeatures';
import { notifyUsers } from './notificationService';
import { isSuperAdminInPerson, type SessionActor } from './superAdminGuard';

export type AiraSwitchKind = 'pengaman' | 'fitur';

/** Every known key. `name` is what the settings screen and the answers to an agent call it. */
export const AIRA_SWITCHES = {
  wajib_kunci: { kind: 'pengaman', name: 'Panggilan tulis wajib membawa kunci pengulangan' },
  tahan_sesudah_tak_pasti: { kind: 'pengaman', name: 'Tahan transaksi berikutnya sesudah hasil tak pasti' },
  direct_limits: { kind: 'fitur', name: 'Posting langsung di bawah batas nominal' },
  cloud_oauth: { kind: 'fitur', name: 'Klien AI di cloud' },
  opening_tools: { kind: 'fitur', name: 'Tool saldo awal' },
} as const satisfies Record<string, { kind: AiraSwitchKind; name: string }>;

export type AiraSwitchKey = keyof typeof AIRA_SWITCHES;

const SWITCH_KEYS = Object.keys(AIRA_SWITCHES) as AiraSwitchKey[];
const isSwitchKey = (key: string): key is AiraSwitchKey => Object.hasOwn(AIRA_SWITCHES, key);
const kindOf = (key: AiraSwitchKey): AiraSwitchKind => AIRA_SWITCHES[key].kind;
const isFeature = (key: string): key is AiraFeatureKey => Object.hasOwn(AIRA_FEATURES, key);

/** The setter is not an active super-admin in a session of their own (403). */
export const AIRA_SWITCH_ADMIN_ONLY = 'AIRA_SWITCH_ADMIN_ONLY';
export const AIRA_SWITCH_REASON_REQUIRED = 'AIRA_SWITCH_REASON_REQUIRED';
export const AIRA_SWITCH_UNKNOWN = 'AIRA_SWITCH_UNKNOWN';
/** The feature is not built in yet, or something it needs is missing (409, with the list). */
export const AIRA_FEATURE_UNAVAILABLE = 'AIRA_FEATURE_UNAVAILABLE';
/** A route that fills, prepares or uses a feature that is off (403). */
export const AIRA_FEATURE_DISABLED = 'AIRA_FEATURE_DISABLED';
/** audit_trail.action of a change, next to the general row of the HTTP request. */
export const AIRA_SWITCH_AUDIT_ACTION = 'AIRA_SWITCH_CHANGED';
export const SWITCH_REASON_MIN = 10;

type Db = Pick<Prisma.TransactionClient, 'airaSwitch'>;

export interface AiraSwitches {
  on: ReadonlySet<AiraSwitchKey>;
  /** false: the table is there but could not be read, so a guard that is on would go unnoticed. */
  readable: boolean;
}

/** Code before its migration: the table does not exist yet, so nothing was ever switched on. */
const isTableMissing = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 'P2021';

/** The guards each running restore found on. Until it has cleaned up they count, and every feature is off. */
const restores = new Set<readonly AiraSwitch[]>();

/** Called by services/airaRestore.ts; the returned function ends it. */
export function holdSwitchesDuringRestore(guards: readonly AiraSwitch[]): () => void {
  const held = [...guards];
  restores.add(held);
  return () => { restores.delete(held); };
}

/** The switches that are on: one query, no cache, so a change counts from the next call. Never throws. */
export async function readAiraSwitches(db: Db): Promise<AiraSwitches> {
  const keys = [...restores].flat().map((r) => r.key);
  let readable = true;
  try {
    keys.push(...(await db.airaSwitch.findMany({ where: { enabled: true }, select: { key: true } })).map((r) => r.key));
  } catch (err) {
    readable = isTableMissing(err);
    if (!readable) logger.error({ err }, 'AIRA: pilihan pengaman tidak terbaca');
  }
  const counts = (key: AiraSwitchKey) => !isFeature(key) || (restores.size === 0 && AIRA_FEATURES[key].installed);
  return { on: new Set(keys.filter(isSwitchKey).filter(counts)), readable };
}

/** Whether a feature is on. Unreadable, not installed or a restore running = off. The kill switch is checked before this. */
export async function isAiraFeatureOn(key: AiraFeatureKey, db: Db = prisma): Promise<boolean> {
  return (await readAiraSwitches(db)).on.has(key);
}

/** For every route that fills, prepares or uses a feature: the settings screen is not what stops a request. */
export async function assertAiraFeatureOn(key: AiraFeatureKey, db: Db = prisma): Promise<void> {
  if (await isAiraFeatureOn(key, db)) return;
  throw new BusinessError(`Fitur "${AIRA_SWITCHES[key].name}" sedang mati. Super-admin menyalakannya di Pengaturan > AIRA (MCP).`, AIRA_FEATURE_DISABLED, 403);
}

export interface AiraSwitchView {
  key: AiraSwitchKey;
  kind: AiraSwitchKind;
  enabled: boolean;
  reason: string | null;
  changedAt: Date | null;
  changedByName: string | null;
  /** Features only: what is missing before it can be switched on. */
  missing?: FeatureGap[];
}

/** Every known switch for the settings screen, with who changed it last. Throws when the table cannot be read. */
export async function listAiraSwitches(): Promise<AiraSwitchView[]> {
  const rows = await prisma.airaSwitch.findMany({ where: { key: { in: SWITCH_KEYS } } }).catch((err: unknown) => {
    if (isTableMissing(err)) return [];
    throw err;
  });
  const ids = rows.map((r) => r.changedBy).filter((id): id is string => !!id);
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
  return Promise.all(SWITCH_KEYS.map(async (key) => {
    const row = rows.find((r) => r.key === key);
    return {
      key, kind: kindOf(key), enabled: row?.enabled ?? false, reason: row?.reason ?? null, changedAt: row?.changedAt ?? null,
      changedByName: users.find((u) => u.id === row?.changedBy)?.fullName ?? null,
      ...(isFeature(key) && { missing: await featureGaps(prisma, key) }),
    };
  }));
}

export { isSuperAdminInPerson as maySetAiraSwitch };

export interface SetSwitchInput {
  key: string;
  enabled: boolean;
  reason: string;
  actor: SessionActor;
  ip?: string;
}

/** A step after the change itself that failed; switching to the strict side goes on without it. */
class SwitchStepError extends Error {
  readonly name = 'SwitchStepError';
  constructor(readonly step: SwitchStep, cause: unknown) { super(undefined, { cause }); }
}
type SwitchStep = 'audit' | 'clear';

/** Whether the change takes a restriction away: a guard goes off, or a feature on. */
const loosens = (key: AiraSwitchKey, enabled: boolean): boolean => (kindOf(key) === 'pengaman') !== enabled;

async function assertFeatureReady(tx: Prisma.TransactionClient, key: AiraFeatureKey): Promise<void> {
  const gaps = await featureGaps(tx, key);
  if (gaps.length === 0) return;
  throw new BusinessError(`Fitur ini belum bisa dinyalakan. Yang kurang: ${gaps.map((gap) => FEATURE_GAPS[gap]).join('; ')}.`, AIRA_FEATURE_UNAVAILABLE, 409);
}

/** Returns whether anything changed. */
async function writeSwitch(input: SetSwitchInput, skipped: ReadonlySet<SwitchStep>): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    // First of all, so an answer about the key or the reason goes to a super-admin only.
    if (!(await isSuperAdminInPerson(input.actor, tx))) {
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
    if (enabled && isFeature(key)) await assertFeatureReady(tx, key);
    const data = { kind: kindOf(key), enabled, reason, changedBy: input.actor.userId, changedAt: new Date() };
    await tx.airaSwitch.upsert({ where: { key }, create: { key, ...data }, update: data });

    const step = async (name: SwitchStep, work: () => Promise<unknown> | undefined) => {
      if (skipped.has(name)) return;
      try {
        await work();
      } catch (cause) {
        throw new SwitchStepError(name, cause);
      }
    };
    if (isFeature(key)) await step('clear', () => AIRA_FEATURES[key].clear?.(tx));
    await step('audit', () => tx.auditLog.create({
      data: {
        userId: input.actor.userId, action: AIRA_SWITCH_AUDIT_ACTION, entityType: 'aira_switches', entityId: key,
        oldValues: { enabled: before }, newValues: { enabled, reason }, ipAddress: input.ip ?? null,
      },
    }));
    return true;
  });
}

/** Every active super-admin reads that a feature went on or a guard off: it may not have been one of them. */
async function tellSuperAdmins({ key, enabled, reason, actor }: SetSwitchInput & { key: AiraSwitchKey }): Promise<void> {
  try {
    const roles = await prisma.role.findMany({ where: { isSuperAdmin: true, isActive: true }, select: { key: true } });
    const users = await prisma.user.findMany({ where: { isActive: true, role: { in: roles.map((r) => r.key) } }, select: { id: true } });
    const by = (await prisma.user.findUnique({ where: { id: actor.userId }, select: { fullName: true } }))?.fullName ?? '-';
    const { name } = AIRA_SWITCHES[key];
    await notifyUsers(prisma, {
      userIds: users.map((u) => u.id), type: 'system', metadata: { link: '/settings?tab=agentic', switchKey: key },
      title: enabled ? 'Fitur AIRA dinyalakan' : 'Pengaman AIRA dimatikan',
      message: enabled ? `${by} menyalakan "${name}". Alasan: ${reason.trim()}` : `${by} mematikan "${name}". Alasan: ${reason.trim()}`,
    });
  } catch (err) {
    logger.error({ err, key }, 'AIRA: pemberitahuan perubahan pilihan gagal');
  }
}

/**
 * The only way a person changes a switch: change and audit row commit together. When the audit row
 * (or emptying what a feature granted) fails, a change that loosens is refused and one that tightens
 * goes through and is logged. Setting a switch to what it already is changes nothing.
 */
export async function setAiraSwitch(input: SetSwitchInput): Promise<void> {
  const skipped = new Set<SwitchStep>();
  const { key, enabled, actor } = input;
  for (;;) {
    try {
      if (!(await writeSwitch(input, skipped)) || !isSwitchKey(key)) return;
      break;
    } catch (err) {
      if (!(err instanceof SwitchStepError)) throw err;
      if (!isSwitchKey(key) || loosens(key, enabled)) throw err.cause;
      logger.error({ err: err.cause, step: err.step, key, enabled, userId: actor.userId }, 'AIRA: pilihan tetap diubah karena mengetatkan, tetapi satu langkahnya gagal');
      skipped.add(err.step);
    }
  }
  logger.warn({ key, enabled, userId: actor.userId }, 'AIRA: pilihan diubah');
  if (loosens(key, enabled)) await tellSuperAdmins({ ...input, key });
}

/** For the data reset, in its transaction: guards stay, features go off with everything they granted. */
export async function resetAiraFeaturesInTx(tx: Prisma.TransactionClient): Promise<void> {
  await tx.airaSwitch.deleteMany({ where: { kind: 'fitur' } });
  for (const feature of Object.values(AIRA_FEATURES)) await feature.clear?.(tx);
}

/** After a restore: every feature off, and the guards that were on before it on again, next to those of the backup. */
export async function restoreAiraSwitchesInTx(tx: Prisma.TransactionClient, guards: readonly AiraSwitch[]): Promise<void> {
  await tx.airaSwitch.deleteMany({ where: { kind: 'fitur' } });
  for (const { key, ...data } of guards) {
    await tx.airaSwitch.upsert({ where: { key }, create: { key, ...data }, update: data });
  }
}
