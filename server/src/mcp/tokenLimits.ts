// What a token may do on top of the rights of the person it acts for (plan step 13 §2.4): whom it acts
// for, its highest level, its toolsets. A token made before these limits has none (tokenKind null) and
// works as it always did, until an Admin limits it. Enforced by context.resolveActor (the person) and
// toolPolicy.decideTool (level, toolsets).

import type { McpToken, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { isSuperAdminInPerson, type SessionActor } from '../services/superAdminGuard';
import { SCHEDULE_OTHER_MAKER } from '../services/approvalOrigin';
import { addDays, businessDayOf, businessToday, daysBetween, startOfBusinessDay } from '../utils/businessDate';
import { PEOPLE_ONLY } from '../services/serviceAccount';
import { BusinessError } from '../utils/errors';

/**
 * banyak_orang: every call is signed. satu_orang: one person, for clients that cannot sign. jadwal:
 * signed, for work without a person in the chat; acts only as the service account (services/serviceAccount.ts).
 */
export type TokenKind = 'banyak_orang' | 'satu_orang' | 'jadwal';

/** Rights that make a role a high one; a super-admin holds them all. Such a person is not part of "all AIRA users" by itself. */
export const PRIVILEGED_CAPS = ['approval.bypass', 'period.lock', 'rbac.manage', 'journal.control'] as const;

export const TOKEN_DAYS = 180;
/** A token that needs no signature lives this long at most. */
export const ONE_PERSON_MAX_DAYS = 90;

export const TOKEN_PEOPLE_REQUIRED = 'TOKEN_PEOPLE_REQUIRED';
export const TOKEN_LIMITS_INVALID = 'TOKEN_LIMITS_INVALID';
/** Someone who is not a super-admin gives a token the powers of one (403). */
export const TOKEN_SUPER_ADMIN_ONLY = 'TOKEN_SUPER_ADMIN_ONLY';
/** The account behind the session does not manage tokens, or no longer (403). */
export const TOKEN_MANAGER_ONLY = 'TOKEN_MANAGER_ONLY';

export type TokenLimits = Pick<McpToken,
  'tokenKind' | 'defaultActorUserId' | 'expiresAt' | 'allUsers' | 'allowPrivileged' | 'allowedUserIds' | 'confirmedUserIds' | 'maxTier' | 'allowedToolsets'>;
/** The limits a request sends; what is left out keeps its value, or gets the default of a new token. */
export type TokenLimitsInput = Partial<Omit<TokenLimits, 'tokenKind' | 'confirmedUserIds'>>;

/** Only the limits of a token row. */
export const limitsOf = ({ tokenKind, defaultActorUserId, expiresAt, allUsers, allowPrivileged, allowedUserIds, confirmedUserIds, maxTier, allowedToolsets }: TokenLimits): TokenLimits =>
  ({ tokenKind, defaultActorUserId, expiresAt, allUsers, allowPrivileged, allowedUserIds, confirmedUserIds, maxTier, allowedToolsets });

type Db = Pick<Prisma.TransactionClient, 'user' | 'role'>;

/** Rights as the tables hold them now. The permission cache answers "no right" while it cannot be read, which would pass a high role as an ordinary one. */
const ROLE_RIGHTS = {
  key: true, isSuperAdmin: true, isActive: true, capabilities: { select: { capability: true } }, permissions: { where: { module: 'settings' }, select: { canEdit: true } },
} satisfies Prisma.RoleSelect;
type RoleRights = Prisma.RoleGetPayload<{ select: typeof ROLE_RIGHTS }>;
const roleRights = (key: string, db: Pick<Db, 'role'>): Promise<RoleRights | null> => db.role.findUnique({ where: { key }, select: ROLE_RIGHTS });

/** A role that is not there counts as a high one. */
const isPrivileged = (role: RoleRights | null | undefined): boolean =>
  !role || role.isSuperAdmin || role.capabilities.some((c) => (PRIVILEGED_CAPS as readonly string[]).includes(c.capability));

/** Whether this role is a high one now (plan step 13 §2.4). */
export const isPrivilegedRole = async (key: string, db: Pick<Db, 'role'> = prisma): Promise<boolean> => isPrivileged(await roleRights(key, db));
export type PersonRefusal = 'actor_not_allowed' | 'actor_not_confirmed' | 'actor_privileged' | 'actor_service_account';

/**
 * Why the token does not act for this person; null when it does. Judged by the role of today: someone
 * named by a person who is not a super-admin, and promoted to super-admin since, waits until a
 * super-admin confirms the token (`confirmedUserIds`), also when somebody else widened it after the last
 * confirmation. Otherwise whoever made or widened it would hold an Admin token.
 * The service account and tokens of kind jadwal go together only, also for a token of "all users".
 */
export async function personRefusal(token: Pick<McpToken, 'tokenKind' | 'allUsers' | 'allowPrivileged' | 'allowedUserIds' | 'confirmedUserIds'>, user: { id: string; role: string; isServiceAccount: boolean }, db: Db = prisma): Promise<PersonRefusal | null> {
  if (user.isServiceAccount) return token.tokenKind === 'jadwal' && !(await roleRights(user.role, db))?.isSuperAdmin ? null : 'actor_service_account';
  if (token.tokenKind === 'jadwal') return 'actor_not_allowed';
  if (token.allowedUserIds.includes(user.id)) {
    return token.confirmedUserIds.includes(user.id) || !(await roleRights(user.role, db))?.isSuperAdmin ? null : 'actor_not_confirmed';
  }
  if (!token.allUsers) return 'actor_not_allowed';
  return token.allowPrivileged || !isPrivileged(await roleRights(user.role, db)) ? null : 'actor_privileged';
}

/** Without a signature only an old token and a satu_orang token act, for their default actor. */
export const mayActUnsigned = (token: Pick<McpToken, 'tokenKind'>): boolean => token.tokenKind === null || token.tokenKind === 'satu_orang';

const everybody = (t: TokenLimits): boolean => t.allUsers && t.allowPrivileged;

/** An old token nobody has limited yet. */
export const isUnlimited = (t: TokenLimits): boolean =>
  t.tokenKind === null && t.allUsers && t.allowPrivileged && t.maxTier === null && t.allowedToolsets.length === 0;

/** The token still works on the last of its days, whole business days counted from today. */
const endOfDayIn = (days: number, now: Date): Date => new Date(startOfBusinessDay(addDays(businessToday(now), days + 1)).getTime() - 1000);

const SCHEDULE_ACCOUNT_ONLY = 'Token jadwal selalu bekerja sebagai akun layanan AIRA Otomatis; orangnya tidak dipilih.';
/** The highest level of a schedule token: nobody sees its work before it is recorded. */
const topTier = (kind: string | null): string | null => (kind === 'jadwal' ? 'standard' : null);

/** Refuses people on a schedule token; its account is added by tokenService.issueMcpToken. */
export function assertNoPeopleChosen(input: TokenLimitsInput): void {
  if (input.allUsers || input.allowedUserIds?.length || input.defaultActorUserId) throw new BusinessError(SCHEDULE_ACCOUNT_ONLY, TOKEN_LIMITS_INVALID);
}

function assertLimits(t: TokenLimits, now: Date): void {
  const refuse = (message: string, code = TOKEN_LIMITS_INVALID): never => { throw new BusinessError(message, code); };
  if (t.tokenKind === 'satu_orang') {
    if (t.allUsers || t.allowedUserIds.length !== 1 || t.defaultActorUserId !== t.allowedUserIds[0]) refuse('Token satu orang harus menunjuk tepat satu pengguna.');
    if (!t.expiresAt || daysBetween(businessToday(now), businessDayOf(t.expiresAt)) > ONE_PERSON_MAX_DAYS) {
      refuse(`Token satu orang wajib punya tanggal kedaluwarsa, paling lama ${ONE_PERSON_MAX_DAYS} hari dari sekarang.`);
    }
    return;
  }
  if (t.tokenKind === 'jadwal') {
    if (t.allUsers || t.defaultActorUserId || t.allowedUserIds.length !== 1) refuse(SCHEDULE_ACCOUNT_ONLY);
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
    confirmedUserIds: [],
    maxTier: input.maxTier ?? topTier(tokenKind),
    allowedToolsets: input.allowedToolsets ?? [],
  };
  assertLimits(limits, now);
  return limits;
}

/** The limits of `before` with the change of `input`. The kind of a token never changes. */
export function changedTokenLimits(before: TokenLimits, input: TokenLimitsInput, now: Date = new Date()): TokenLimits {
  if (before.tokenKind === 'jadwal') assertNoPeopleChosen(input);
  // Naming people ends "all users", and the other way around, unless the request says both.
  const people = input.allowedUserIds;
  const allUsers = input.allUsers ?? (people?.length ? false : before.allUsers);
  const next: TokenLimits = {
    ...before, ...input, allUsers,
    allowedUserIds: people ? [...new Set(people)] : allUsers ? [] : before.allowedUserIds,
    allowPrivileged: allUsers && (input.allowPrivileged ?? before.allowPrivileged),
  };
  next.maxTier ??= topTier(before.tokenKind);
  if (before.tokenKind === 'satu_orang') {
    const person = input.defaultActorUserId !== undefined ? input.defaultActorUserId : people ? people[0] ?? null : before.defaultActorUserId;
    next.defaultActorUserId = person;
    if (!people && person) next.allowedUserIds = [person];
  }
  // A token that acted for everybody, super-admins included, still does for the people who stay on it.
  next.confirmedUserIds = next.allowedUserIds.filter((id) => everybody(before) || before.confirmedUserIds.includes(id));
  assertLimits(next, now);
  return next;
}

/** The people a super-admin puts on a token, or leaves on it, may be or become super-admins. */
export async function withConfirmedPeople(actor: SessionActor, limits: TokenLimits, db: Db): Promise<TokenLimits> {
  return limits.allowedUserIds.length > 0 && (await isSuperAdminInPerson(actor, db)) ? { ...limits, confirmedUserIds: limits.allowedUserIds } : limits;
}

/** The unsigned calls of an old token must stay possible, or be given up on purpose. */
export async function assertDefaultActorCovered(t: TokenLimits, db: Db): Promise<void> {
  if (!t.defaultActorUserId) return;
  const user = await db.user.findUnique({ where: { id: t.defaultActorUserId }, select: { id: true, role: true, isServiceAccount: true } });
  const refusal = user ? await personRefusal(t, user, db) : 'actor_not_allowed';
  if (!refusal || refusal === 'actor_not_confirmed') return;
  throw new BusinessError('Aktor default token ini tidak termasuk orang yang dipilih. Pilih juga orangnya, atau kosongkan aktor default.', TOKEN_LIMITS_INVALID);
}

export async function superAdminsAmong(ids: readonly string[], db: Db): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const users = await db.user.findMany({ where: { id: { in: [...ids] } }, select: { id: true, role: true } });
  const roles = await db.role.findMany({ where: { key: { in: users.map((u) => u.role) }, isSuperAdmin: true }, select: { key: true } });
  const keys = new Set(roles.map((r) => r.key));
  return new Set(users.filter((u) => keys.has(u.role)).map((u) => u.id));
}

const tierRank = (tier: string | null): number => ['read', 'standard', 'confirm', null].indexOf(tier);

/** More level, more toolsets or a later end than before. */
function reachesFurther(before: TokenLimits, after: TokenLimits): boolean {
  if (tierRank(after.maxTier) > tierRank(before.maxTier)) return true;
  if (before.allowedToolsets.length && (!after.allowedToolsets.length || after.allowedToolsets.some((x) => !before.allowedToolsets.includes(x)))) return true;
  return !!before.expiresAt && (!after.expiresAt || after.expiresAt > before.expiresAt);
}

/** Whether the token can act as one of these super-admins, now or as soon as they get AIRA access. */
export const reachesSuperAdmin = (t: TokenLimits, superAdmins: ReadonlySet<string>): boolean => everybody(t) || t.confirmedUserIds.some((id) => superAdmins.has(id));

/** Named on the token and a super-admin now, but not served until a super-admin confirms it. */
export const unconfirmedSuperAdmins = (t: TokenLimits, superAdmins: ReadonlySet<string>): string[] =>
  t.allowedUserIds.filter((id) => superAdmins.has(id) && !t.confirmedUserIds.includes(id));

const actsAsSuperAdmin = async (t: TokenLimits, db: Db): Promise<boolean> => reachesSuperAdmin(t, await superAdminsAmong(t.confirmedUserIds, db));

const superAdminOnly = () => new BusinessError(
  'Hanya super-admin, dari sesinya sendiri, yang dapat membuat, melebarkan, memperpanjang, atau memutar secret token yang bisa bertindak sebagai super-admin. Pilih orang lain, atau minta super-admin melakukannya.',
  TOKEN_SUPER_ADMIN_ONLY, 403,
);

/**
 * Only an active person who may edit settings and manage roles now, in their own session, makes or
 * changes a token. The route gates judge the role in the JWT, which outlives the account by up to a
 * day, and a token made in that time would outlive it by months. Revoking stays open.
 */
export async function assertManagesTokens(actor: SessionActor, db: Db): Promise<void> {
  const user = actor.via ? null : await db.user.findUnique({ where: { id: actor.userId }, select: { role: true, isActive: true } });
  const role = user?.isActive ? await roleRights(user.role, db) : null;
  if (role?.isActive && (role.isSuperAdmin || (role.capabilities.some((c) => c.capability === 'rbac.manage') && role.permissions.some((p) => p.canEdit)))) return;
  throw new BusinessError('Akun ini tidak aktif, atau tidak lagi berhak mengelola token AIRA. Token hanya dibuat dan diubah dari sesi orang yang boleh mengubah Pengaturan dan mengelola peran.', TOKEN_MANAGER_ONLY, 403);
}

/**
 * Refuses a change that gives a token powers of a super-admin it did not have, unless a super-admin
 * makes it. `before` null: a new token. Narrowing, renaming and shortening pass.
 */
export async function assertMayGrant(actor: SessionActor, before: TokenLimits | null, after: TokenLimits, db: Db): Promise<void> {
  const added = after.allowedUserIds.filter((id) => !before || !(everybody(before) || before.allowedUserIds.includes(id)));
  const newDefault = after.defaultActorUserId && after.defaultActorUserId !== before?.defaultActorUserId ? [after.defaultActorUserId] : [];
  const grants = (everybody(after) && !(before && everybody(before)))
    || (await superAdminsAmong([...added, ...newDefault], db)).size > 0
    || (!!before && reachesFurther(before, after) && (await actsAsSuperAdmin(after, db)));
  if (grants && !(await isSuperAdminInPerson(actor, db))) throw superAdminOnly();
}

/**
 * A super-admin confirms people for the token as it is then. When someone else gives it more reach, the
 * confirmation ends: the token still acts for them, but not for one who becomes a super-admin later.
 * Runs after assertMayGrant, which needs the confirmations to see who is a super-admin already.
 */
export async function withoutOutgrownConfirmation(actor: SessionActor, before: TokenLimits, after: TokenLimits, db: Db): Promise<TokenLimits> {
  return after.confirmedUserIds.length > 0 && reachesFurther(before, after) && !(await isSuperAdminInPerson(actor, db)) ? { ...after, confirmedUserIds: [] } : after;
}

/**
 * A new signing secret is a new credential: for a token that acts as a super-admin only they get one,
 * and one that somebody else gets ends the confirmation, as widening does. Returns what the rotation
 * changes in the limits. An old token is rotated as before, so an engine that lost its secret does not
 * wait for a super-admin. The secret of a schedule goes to nobody but its maker, also not to a
 * super-admin: its requests carry the maker's name, who may not approve them (approvalAuthority).
 */
export async function assertMayRotate(actor: SessionActor, token: TokenLimits & { createdById: string }): Promise<Partial<TokenLimits>> {
  if (token.tokenKind === 'jadwal' && actor.userId !== token.createdById) {
    throw new BusinessError('Token jadwal ini dibuat orang lain, dan permintaannya tercatat atas nama pembuat itu. Hanya ia yang bisa memutar secret-nya; buat token jadwal sendiri, lalu cabut yang ini.', SCHEDULE_OTHER_MAKER, 409);
  }
  if (token.tokenKind === null || (await isSuperAdminInPerson(actor))) return {};
  if (await actsAsSuperAdmin(token, prisma)) throw superAdminOnly();
  return { confirmedUserIds: [] };
}

export interface TokenPerson { id: string; fullName: string; role: string; airaTier: string; superAdmin: boolean; privileged: boolean }

/** Everybody an ordinary token can act for: active, with AIRA access. */
export async function listTokenPeople(): Promise<TokenPerson[]> {
  const users = await prisma.user.findMany({
    where: { ...PEOPLE_ONLY, isActive: true, airaEnabled: true }, select: { id: true, fullName: true, role: true, airaTier: true }, orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
  });
  const roles = new Map((await prisma.role.findMany({ where: { key: { in: users.map((u) => u.role) } }, select: ROLE_RIGHTS })).map((r) => [r.key, r]));
  return users.map((u) => ({ ...u, superAdmin: !!roles.get(u.role)?.isSuperAdmin, privileged: isPrivileged(roles.get(u.role)) }));
}
