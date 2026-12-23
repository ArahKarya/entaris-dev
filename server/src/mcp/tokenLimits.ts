// What a token may do on top of the rights of the person it acts for (plan step 13 §2.4): whom it acts
// for, its highest level, its toolsets. A token made before these limits has none (tokenKind null) and
// works as it always did, until an Admin limits it. Enforced by context.resolveActor (the person) and
// toolPolicy.decideTool (level, toolsets).

import type { McpToken, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { hasCap } from '../services/permissionService';
import { maySetAiraSwitch as isSuperAdminInPerson, type SwitchActor } from '../services/airaSwitches';
import { addDays, businessDayOf, businessToday, daysBetween, startOfBusinessDay } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';

/** banyak_orang: every call is signed. satu_orang: one person, for clients that cannot sign. */
export type TokenKind = 'banyak_orang' | 'satu_orang';

/** Rights that make a role a high one; a super-admin holds them all. Such a person is not part of "all AIRA users" by itself. */
export const PRIVILEGED_CAPS = ['approval.bypass', 'period.lock', 'rbac.manage', 'journal.control'] as const;

export const TOKEN_DAYS = 180;
/** A token that needs no signature lives this long at most. */
export const ONE_PERSON_MAX_DAYS = 90;

export const TOKEN_PEOPLE_REQUIRED = 'TOKEN_PEOPLE_REQUIRED';
export const TOKEN_LIMITS_INVALID = 'TOKEN_LIMITS_INVALID';
/** Someone who is not a super-admin gives a token the powers of one (403). */
export const TOKEN_SUPER_ADMIN_ONLY = 'TOKEN_SUPER_ADMIN_ONLY';

export type TokenLimits = Pick<McpToken,
  'tokenKind' | 'defaultActorUserId' | 'expiresAt' | 'allUsers' | 'allowPrivileged' | 'allowedUserIds' | 'maxTier' | 'allowedToolsets'>;
/** The limits a request sends; what is left out keeps its value, or gets the default of a new token. */
export type TokenLimitsInput = Partial<Omit<TokenLimits, 'tokenKind'>>;

/** Only the limits of a token row. */
export const limitsOf = ({ tokenKind, defaultActorUserId, expiresAt, allUsers, allowPrivileged, allowedUserIds, maxTier, allowedToolsets }: TokenLimits): TokenLimits =>
  ({ tokenKind, defaultActorUserId, expiresAt, allUsers, allowPrivileged, allowedUserIds, maxTier, allowedToolsets });

export async function isPrivilegedRole(role: string): Promise<boolean> {
  for (const cap of PRIVILEGED_CAPS) if (await hasCap(role, cap)) return true;
  return false;
}

/** Why the token does not act for this person; null when it does. Judged by the role of today. */
export async function personRefusal(token: Pick<McpToken, 'allUsers' | 'allowPrivileged' | 'allowedUserIds'>, user: { id: string; role: string }): Promise<'actor_not_allowed' | 'actor_privileged' | null> {
  if (token.allowedUserIds.includes(user.id)) return null;
  if (!token.allUsers) return 'actor_not_allowed';
  return token.allowPrivileged || !(await isPrivilegedRole(user.role)) ? null : 'actor_privileged';
}

/** Without a signature only an old token and a satu_orang token act, for their default actor. */
export const mayActUnsigned = (token: Pick<McpToken, 'tokenKind'>): boolean => token.tokenKind === null || token.tokenKind === 'satu_orang';

/** An old token nobody has limited yet. */
export const isUnlimited = (t: TokenLimits): boolean =>
  t.tokenKind === null && t.allUsers && t.allowPrivileged && t.maxTier === null && t.allowedToolsets.length === 0;

/** The token still works on the last of its days, whole business days counted from today. */
const endOfDayIn = (days: number, now: Date): Date => new Date(startOfBusinessDay(addDays(businessToday(now), days + 1)).getTime() - 1000);

function assertLimits(t: TokenLimits, now: Date): void {
  const refuse = (message: string, code = TOKEN_LIMITS_INVALID): never => { throw new BusinessError(message, code); };
  if (t.tokenKind === 'satu_orang') {
    if (t.allUsers || t.allowedUserIds.length !== 1 || t.defaultActorUserId !== t.allowedUserIds[0]) refuse('Token satu orang harus menunjuk tepat satu pengguna.');
    if (!t.expiresAt || daysBetween(businessToday(now), businessDayOf(t.expiresAt)) > ONE_PERSON_MAX_DAYS) {
      refuse(`Token satu orang wajib punya tanggal kedaluwarsa, paling lama ${ONE_PERSON_MAX_DAYS} hari dari sekarang.`);
    }
    return;
  }
  if (!t.allUsers && t.allowedUserIds.length === 0) refuse('Pilih minimal satu pengguna, atau centang "Semua pengguna AIRA".', TOKEN_PEOPLE_REQUIRED);
  if (t.allUsers && t.allowedUserIds.length > 0) refuse('Pilih penggunanya satu per satu, atau semua pengguna AIRA, bukan keduanya.');
  if (t.tokenKind === 'banyak_orang' && t.defaultActorUserId) refuse('Token untuk banyak orang tidak punya aktor default: tiap panggilannya wajib bertanda tangan.');
}

/** Limits of a new token: narrow unless chosen otherwise, valid for 180 days. */
export function newTokenLimits(input: TokenLimitsInput & { tokenKind?: TokenKind }, now: Date = new Date()): TokenLimits {
  const tokenKind = input.tokenKind ?? (input.defaultActorUserId ? 'satu_orang' : 'banyak_orang');
  const one = tokenKind === 'satu_orang';
  const people = [...new Set([...(input.allowedUserIds ?? []), ...(one && input.defaultActorUserId ? [input.defaultActorUserId] : [])])];
  const limits: TokenLimits = {
    tokenKind,
    defaultActorUserId: one ? people[0] ?? null : input.defaultActorUserId ?? null,
    expiresAt: input.expiresAt === undefined ? endOfDayIn(one ? ONE_PERSON_MAX_DAYS : TOKEN_DAYS, now) : input.expiresAt,
    allUsers: input.allUsers ?? false,
    allowPrivileged: !!input.allUsers && !!input.allowPrivileged,
    allowedUserIds: people,
    maxTier: input.maxTier ?? null,
    allowedToolsets: input.allowedToolsets ?? [],
  };
  assertLimits(limits, now);
  return limits;
}

/** The limits of `before` with the change of `input`. The kind of a token never changes. */
export function changedTokenLimits(before: TokenLimits, input: TokenLimitsInput, now: Date = new Date()): TokenLimits {
  // Naming people ends "all users", and the other way around, unless the request says both.
  const people = input.allowedUserIds;
  const allUsers = input.allUsers ?? (people?.length ? false : before.allUsers);
  const next: TokenLimits = {
    ...before, ...input, allUsers,
    allowedUserIds: people ? [...new Set(people)] : allUsers ? [] : before.allowedUserIds,
    allowPrivileged: allUsers && (input.allowPrivileged ?? before.allowPrivileged),
  };
  if (before.tokenKind === 'satu_orang') {
    const person = input.defaultActorUserId !== undefined ? input.defaultActorUserId : people ? people[0] ?? null : before.defaultActorUserId;
    next.defaultActorUserId = person;
    if (!people && person) next.allowedUserIds = [person];
  }
  assertLimits(next, now);
  return next;
}

type Db = Pick<Prisma.TransactionClient, 'user' | 'role'>;

/** The unsigned calls of an old token must stay possible, or be given up on purpose. */
export async function assertDefaultActorCovered(t: TokenLimits, db: Db): Promise<void> {
  if (!t.defaultActorUserId) return;
  const user = await db.user.findUnique({ where: { id: t.defaultActorUserId }, select: { id: true, role: true } });
  if (user && !(await personRefusal(t, user))) return;
  throw new BusinessError('Aktor default token ini tidak termasuk orang yang dipilih. Pilih juga orangnya, atau kosongkan aktor default.', TOKEN_LIMITS_INVALID);
}

async function superAdminsAmong(ids: readonly string[], db: Db): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const users = await db.user.findMany({ where: { id: { in: [...ids] } }, select: { id: true, role: true } });
  const roles = await db.role.findMany({ where: { key: { in: users.map((u) => u.role) }, isSuperAdmin: true }, select: { key: true } });
  const keys = new Set(roles.map((r) => r.key));
  return new Set(users.filter((u) => keys.has(u.role)).map((u) => u.id));
}

const everybody = (t: TokenLimits): boolean => t.allUsers && t.allowPrivileged;
const tierRank = (tier: string | null): number => ['read', 'standard', 'confirm', null].indexOf(tier);

/** More level, more toolsets or a later end than before. */
function reachesFurther(before: TokenLimits, after: TokenLimits): boolean {
  if (tierRank(after.maxTier) > tierRank(before.maxTier)) return true;
  if (before.allowedToolsets.length && (!after.allowedToolsets.length || after.allowedToolsets.some((x) => !before.allowedToolsets.includes(x)))) return true;
  return !!before.expiresAt && (!after.expiresAt || after.expiresAt > before.expiresAt);
}

/** Whether the token can act as a super-admin, now or as soon as one gets AIRA access. */
async function actsAsSuperAdmin(t: TokenLimits, db: Db): Promise<boolean> {
  const named = [...t.allowedUserIds, ...(t.defaultActorUserId ? [t.defaultActorUserId] : [])];
  return everybody(t) || (await superAdminsAmong(named, db)).size > 0;
}

const superAdminOnly = () => new BusinessError(
  'Hanya super-admin, dari sesinya sendiri, yang dapat membuat, melebarkan, atau memutar secret token yang bisa bertindak sebagai super-admin. Pilih orang lain, atau minta super-admin melakukannya.',
  TOKEN_SUPER_ADMIN_ONLY, 403,
);

/**
 * Refuses a change that gives a token powers of a super-admin it did not have, unless a super-admin
 * makes it. `before` null: a new token. Narrowing, renaming and shortening pass.
 */
export async function assertMayGrant(actor: SwitchActor, before: TokenLimits | null, after: TokenLimits, db: Db): Promise<void> {
  const added = after.allowedUserIds.filter((id) => !before || !(everybody(before) || before.allowedUserIds.includes(id)));
  const newDefault = after.defaultActorUserId && after.defaultActorUserId !== before?.defaultActorUserId ? [after.defaultActorUserId] : [];
  const grants = (everybody(after) && !(before && everybody(before)))
    || (await superAdminsAmong([...added, ...newDefault], db)).size > 0
    || (!!before && reachesFurther(before, after) && (await actsAsSuperAdmin(after, db)));
  if (grants && !(await isSuperAdminInPerson(actor, db))) throw superAdminOnly();
}

/** A new signing secret is a new credential: for a token that acts as a super-admin only they get one. */
export async function assertMayRotate(actor: SwitchActor, token: TokenLimits): Promise<void> {
  if ((await actsAsSuperAdmin(token, prisma)) && !(await isSuperAdminInPerson(actor))) throw superAdminOnly();
}

export interface TokenPerson { id: string; fullName: string; role: string; airaTier: string; superAdmin: boolean; privileged: boolean }

/** Everybody a token can act for: active, with AIRA access. */
export async function listTokenPeople(): Promise<TokenPerson[]> {
  const users = await prisma.user.findMany({
    where: { isActive: true, airaEnabled: true }, select: { id: true, fullName: true, role: true, airaTier: true }, orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
  });
  const superAdmins = await superAdminsAmong(users.map((u) => u.id), prisma);
  return Promise.all(users.map(async (u) => ({ ...u, superAdmin: superAdmins.has(u.id), privileged: superAdmins.has(u.id) || (await isPrivilegedRole(u.role)) })));
}
