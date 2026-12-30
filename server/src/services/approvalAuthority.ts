// Who may decide an approval request (E7-R2). One check for every way a decision arrives: the web
// routes, the Telegram buttons and AIRA's appr_approve all go through decideApproval, which calls
// assertCanDecide before the AIRA branch, before the claim and before any document lock.
//
// The role a request needs is recorded when the request is made or resubmitted
// (snapshotRequiredRoleInTx, called by every approvalRequest.create), so a rule changed later does
// not change who decides a request already waiting (owner decision #27). NULL means no rule matched
// then, or the row is older than the column; the decision looks the active rule up instead.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { isAiToolDocumentType } from '../mcp/constants';
import { BusinessError } from '../utils/errors';
import { targetMakers } from './decisionTarget';
import { can, hasCap, isSuperAdminRole } from './permissionService';
import { PEOPLE_ONLY } from './serviceAccount';

type Db = Prisma.TransactionClient | typeof prisma;

/** The actor lacks the approvals module edit right or approval.decide, or is inactive (403). */
export const APPROVAL_NOT_PERMITTED = 'APPROVAL_NOT_PERMITTED';
/** The actor made the request (403); a super-admin may with a reason (owner decision #24). */
export const APPROVAL_SELF_DECISION = 'APPROVAL_SELF_DECISION';
/** The request needs another role than the actor's (403). */
export const APPROVAL_ROLE_REQUIRED = 'APPROVAL_ROLE_REQUIRED';

/** The actor made the schedule this request came from (403): somebody else approves it, also for a super-admin. */
export const APPROVAL_SCHEDULE_OWNER = 'APPROVAL_SCHEDULE_OWNER';

/** An agent may not decide this request (403): a guard option or a tool that always needs a person made it. */
export const APPROVAL_HUMAN_ONLY = 'APPROVAL_HUMAN_ONLY';

/** Payload field the server sets on such a request; its value names what asks for a person. */
export const HUMAN_ONLY_FIELD = 'hanya_orang';

/** Throws APPROVAL_HUMAN_ONLY when a marked request, or one with a confirm_mode, is decided in a session that is not a person's (`via` set). */
export function assertPersonDecides({ payload, confirmMode }: Pick<ApprovalRequest, 'payload' | 'confirmMode'>, via: string | undefined): void {
  const marked = !!payload && typeof payload === 'object' && !Array.isArray(payload) && !!payload[HUMAN_ONLY_FIELD];
  if (!via || (!marked && !confirmMode)) return;
  throw new BusinessError('Pengajuan ini hanya bisa diputus orang di Entaris, bukan lewat AIRA.', APPROVAL_HUMAN_ONLY, 403);
}

/** Somebody approves, or asks to revise, a request that only its requester runs (403). */
export const APPROVAL_OWN_CONFIRM = 'APPROVAL_OWN_CONFIRM';

/** Throws APPROVAL_OWN_CONFIRM for a request with a confirm_mode: it can be rejected, not approved for its requester. */
export function assertNotOwnConfirm({ confirmMode }: Pick<ApprovalRequest, 'confirmMode'>): void {
  if (confirmMode) throw new BusinessError('Permintaan ini hanya dijalankan oleh pengajunya sendiri, dengan tombol Jalankan di menu Persetujuan. Anda masih bisa menolaknya.', APPROVAL_OWN_CONFIRM, 403);
}

/** Minimum length of the reason a super-admin gives to decide their own request. */
export const SELF_DECISION_REASON_MIN = 10;

/** Audit action of a super-admin deciding their own request (audit_trail.action). */
export const SELF_DECISION_AUDIT_ACTION = 'APPROVAL_SELF_DECISION';

export const APPROVAL_NOT_PERMITTED_MESSAGE = 'Anda tidak berwenang memutus pengajuan.';
export const APPROVAL_SELF_DECISION_MESSAGE = 'Pengajuan Anda sendiri harus diputus orang lain.';

/** Document type of the rules about requests of AIRA. Only a rule carries it: such a request is `ai_tool:<tool>`. */
export const AIRA_RULE_TYPE = 'AiraRequest';

/**
 * Document type of the rules about a production run whose HPP was lowered by hand. Only a rule carries it:
 * the request stays a ProductionRun or ProductionRunEdit, whose amount is input kg.
 */
export const HPP_RULE_TYPE = 'ProductionRunHpp';

/** A rule type of its own, with its amount in rupiah, that goes before the rules of the document type. */
export interface ApprovalRuleOverride { type: typeof HPP_RULE_TYPE; amount: Prisma.Decimal | number }

/**
 * The type of the rules that a request of `documentType` follows. Up to 4.2.x a rule could also name one
 * `ai_tool:<tool>`; one that is still active goes first (matchingRuleRole).
 */
export const ruleDocumentType = (documentType: string): string => (isAiToolDocumentType(documentType) ? AIRA_RULE_TYPE : documentType);

type Amount = Prisma.Decimal | number | null | undefined;

/**
 * The value the rules compare. No amount counts as 0, except on a request of AIRA: 0 only when it has
 * no value by nature (`tanpa_nilai`), else null = nobody knows it. That includes requests from before
 * the state existed, whose amount was an argument of the agent.
 */
function ruleValue(documentType: string, amount: Amount, amountState: string | null | undefined): number | null {
  const value = amount == null ? 0 : Number(amount);
  if (!isAiToolDocumentType(documentType) || amountState === 'tanpa_nilai') return value;
  return amountState === 'rupiah' && amount != null && value >= 0 ? value : null;
}

/**
 * The role an approval request of `documentType` worth `amount` needs: the active rule of its type
 * (ruleDocumentType) with the highest minimum amount at or below its value, or simply the highest one
 * when the value is not known. null when none matches. For a request of AIRA, a rule for its own
 * `ai_tool:<tool>` goes before the rules for AIRA. The migration
 * 20261201500000_approval_request_required_role fills open requests the same way; the read-only audit
 * repeats it in SQL (audit/controlsAuditSql.ts).
 */
async function matchingRuleRole(db: Db, documentType: string, amount: Amount, amountState: string | null | undefined): Promise<string | null> {
  const value = ruleValue(documentType, amount, amountState);
  const ruleOf = (type: string) => db.approvalRule.findFirst({
    where: { documentType: type, isActive: true, ...(value === null ? {} : { minAmount: { lte: value } }) },
    orderBy: [{ minAmount: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
    select: { requiredRole: true },
  });
  const general = ruleDocumentType(documentType);
  const rule = await ruleOf(documentType) ?? (general === documentType ? null : await ruleOf(general));
  return rule?.requiredRole ?? null;
}

/** A rule type of its own has no matching rule, and there is no active super admin role to fall back on. */
export const SUPER_ADMIN_ROLE_MISSING = 'SUPER_ADMIN_ROLE_MISSING';

/** The role such an override needs: its matching rule, or the super admin role when there is none. */
async function overrideRole(db: Db, rule: ApprovalRuleOverride): Promise<string> {
  const matched = await matchingRuleRole(db, rule.type, rule.amount, null);
  if (matched) return matched;
  const superAdmin = await db.role.findFirst({ where: { isSuperAdmin: true, isActive: true }, orderBy: { createdAt: 'asc' }, select: { key: true } });
  if (!superAdmin) throw new BusinessError('Tidak ada peran Super Admin yang aktif untuk memutus pengajuan ini.', SUPER_ADMIN_ROLE_MISSING);
  return superAdmin.key;
}

/**
 * The required_role to store on a new or resubmitted approval request. Every approvalRequest.create
 * sets it from here (approvalAuthority.test.ts scans for creates that do not). `amountState` is the one
 * of a request of AIRA (mcp/requestSummary.ts). `rule` wins over the rules of `documentType` (HPP_RULE_TYPE).
 */
export function snapshotRequiredRoleInTx(
  db: Db, documentType: string, amount: Amount, amountState?: string | null, rule?: ApprovalRuleOverride,
): Promise<string | null> {
  return rule ? overrideRole(db, rule) : matchingRuleRole(db, documentType, amount, amountState);
}

/** The role `request` waits for: its snapshot, or the active rule when that is NULL. */
const requiredRoleOf = async (db: Db, request: Pick<ApprovalRequest, 'documentType' | 'amount' | 'amountState' | 'requiredRole'>): Promise<string | null> =>
  request.requiredRole ?? matchingRuleRole(db, request.documentType, request.amount, request.amountState);

/** That role when it is not `role`, else null. */
export async function otherRequiredRole(db: Db, request: Parameters<typeof requiredRoleOf>[1], role: string): Promise<string | null> {
  const required = await requiredRoleOf(db, request);
  return required === role ? null : required;
}

export const requiredRoleMessage = (role: string): string => `Pengajuan ini harus diputus oleh peran ${role}.`;

/** Holds the approvals module edit right: needed to press Jalankan on one's own request, on the screen, in the chat panel and on Telegram. */
export const canRunOwnRequests = (role: string): Promise<boolean> => can(role, 'approvals', 'edit');

/** Holds the approvals module edit right and approval.decide (super-admin always). */
export async function canDecideApprovals(role: string): Promise<boolean> {
  return (await can(role, 'approvals', 'edit')) && (await hasCap(role, 'approval.decide'));
}

export interface CanDecideResult {
  /** Set when a super-admin decides their own request: the reason to record in the audit trail. */
  selfDecisionReason: string | null;
}

/** The reason a super-admin gives to decide their own request; throws for anybody else, and without one. */
function reasonForOwn(superAdmin: boolean, given: string | undefined): string {
  if (!superAdmin) throw new BusinessError(APPROVAL_SELF_DECISION_MESSAGE, APPROVAL_SELF_DECISION, 403);
  const reason = (given ?? '').trim();
  if (reason.length < SELF_DECISION_REASON_MIN) {
    throw new BusinessError(`Memutus pengajuan sendiri wajib disertai alasan minimal ${SELF_DECISION_REASON_MIN} karakter.`, APPROVAL_SELF_DECISION, 403);
  }
  return reason;
}

/**
 * The same bans for what a request of AIRA would itself approve (services/decisionTarget.ts): the actor
 * would decide their own request under the name of the person who asked for that approval. Returns the
 * reason to record, as assertCanDecide does. Only for approving; anybody may refuse.
 */
export async function assertNotOwnTarget(db: Db, request: Pick<ApprovalRequest, 'documentType' | 'payload'>, actorUserId: string, opts: { reason?: string } = {}): Promise<CanDecideResult> {
  const own = (await targetMakers(db, request)).filter((m) => m.userId === actorUserId);
  if (own.length === 0) return { selfDecisionReason: null };
  if (own.some((m) => m.as === 'payment')) {
    throw new BusinessError('Ini menyetujui Pengajuan Pembayaran Anda sendiri, jadi orang lain yang harus menyetujuinya. Anda tetap bisa menolaknya.', APPROVAL_SELF_DECISION, 403);
  }
  if (own.some((m) => m.as === 'schedule')) {
    throw new BusinessError('Ini menyetujui permintaan jadwal yang Anda buat, jadi orang lain yang harus menyetujuinya. Anda tetap bisa menolaknya.', APPROVAL_SCHEDULE_OWNER, 403);
  }
  const actor = await db.user.findUnique({ where: { id: actorUserId }, select: { role: true } });
  return { selfDecisionReason: reasonForOwn(!!actor && (await isSuperAdminRole(actor.role)), opts.reason) };
}

/**
 * Throws a 403 BusinessError unless `actorUserId` may decide `request` (approve, reject or ask
 * for a revision):
 * - the actor is an active person and holds the approvals module edit right and approval.decide;
 * - the actor did not make the schedule that asks for it, unless they refuse it (`refuses`): the
 *   service account asks in nobody's name, so this is the maker's own request;
 * - the actor did not make the request, except a super-admin giving a reason of at least
 *   SELF_DECISION_REASON_MIN characters (returned so the caller records it);
 * - the actor's role is the request's required role (the snapshot, or the active rule when the
 *   snapshot is NULL), or the actor is a super-admin.
 * Reads only the actor, the role cache and at most one rule: no row locks.
 */
export async function assertCanDecide(
  db: Db,
  request: Pick<ApprovalRequest, 'requestedBy' | 'documentType' | 'amount' | 'amountState' | 'requiredRole' | 'scheduledBy'>,
  actorUserId: string,
  opts: { reason?: string; refuses?: boolean } = {},
): Promise<CanDecideResult> {
  const actor = await db.user.findUnique({ where: { id: actorUserId }, select: { id: true, role: true, isActive: true, isServiceAccount: true } });
  if (!actor || !actor.isActive || actor.isServiceAccount || !(await canDecideApprovals(actor.role))) {
    throw new BusinessError(APPROVAL_NOT_PERMITTED_MESSAGE, APPROVAL_NOT_PERMITTED, 403);
  }
  if (actor.id === request.scheduledBy && !opts.refuses) {
    throw new BusinessError('Permintaan ini diajukan jadwal yang Anda buat, jadi orang lain yang harus menyetujuinya. Anda tetap bisa menolaknya.', APPROVAL_SCHEDULE_OWNER, 403);
  }
  const superAdmin = await isSuperAdminRole(actor.role);
  const selfDecisionReason = actor.id === request.requestedBy ? reasonForOwn(superAdmin, opts.reason) : null;

  if (!superAdmin) {
    const requiredRole = await otherRequiredRole(db, request, actor.role);
    if (requiredRole) {
      throw new BusinessError(requiredRoleMessage(requiredRole), APPROVAL_ROLE_REQUIRED, 403);
    }
  }
  return { selfDecisionReason };
}

export interface Approvers {
  /** Everybody assertCanDecide lets approve the request without giving a reason. */
  others: string[];
  /** Those of `others` without approval.view_all: they may decide it, but the Approvals menu does not show it to them. */
  cannotOpen: string[];
  /** Who may only decide it as a super-admin with a reason: its requester, or the requester of what it would approve. */
  self: string | null;
}

/** Who may approve `request` now, by the rules of assertCanDecide and assertNotOwnTarget. */
export async function approversOf(
  db: Db,
  request: Pick<ApprovalRequest, 'requestedBy' | 'documentType' | 'amount' | 'amountState' | 'requiredRole' | 'scheduledBy'> & Partial<Pick<ApprovalRequest, 'payload'>>,
): Promise<Approvers> {
  const requiredRole = await requiredRoleOf(db, request);
  const people = await db.user.findMany({ where: { ...PEOPLE_ONLY, isActive: true }, select: { id: true, role: true } });
  const superAdmins = new Set<string>();
  const deciding = new Set<string>();
  for (const role of new Set(people.map((p) => p.role))) {
    if (await isSuperAdminRole(role)) superAdmins.add(role);
    if ((superAdmins.has(role) || !requiredRole || requiredRole === role) && (await canDecideApprovals(role))) deciding.add(role);
  }
  const makers = await targetMakers(db, { documentType: request.documentType, payload: request.payload ?? null });
  const never = new Set([request.scheduledBy, ...makers.filter((m) => m.as !== 'requester').map((m) => m.userId)]);
  const own = new Set([request.requestedBy, ...makers.map((m) => m.userId)]);
  const able = people.filter((p) => deciding.has(p.role) && !never.has(p.id));
  const others = able.filter((p) => !own.has(p.id));
  const seesAll = new Map<string, boolean>();
  for (const role of deciding) seesAll.set(role, await hasCap(role, 'approval.view_all'));
  return {
    others: others.map((p) => p.id),
    cannotOpen: others.filter((p) => !seesAll.get(p.role)).map((p) => p.id),
    self: [request.requestedBy, ...own].find((id) => able.some((p) => p.id === id && superAdmins.has(p.role))) ?? null,
  };
}
