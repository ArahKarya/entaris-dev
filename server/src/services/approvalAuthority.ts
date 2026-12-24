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
import { BusinessError } from '../utils/errors';
import { can, hasCap, isSuperAdminRole } from './permissionService';

type Db = Prisma.TransactionClient | typeof prisma;

/** The actor lacks the approvals module edit right or approval.decide, or is inactive (403). */
export const APPROVAL_NOT_PERMITTED = 'APPROVAL_NOT_PERMITTED';
/** The actor made the request (403); a super-admin may with a reason (owner decision #24). */
export const APPROVAL_SELF_DECISION = 'APPROVAL_SELF_DECISION';
/** The request needs another role than the actor's (403). */
export const APPROVAL_ROLE_REQUIRED = 'APPROVAL_ROLE_REQUIRED';

/** An agent may not decide this request (403): a guard option or a tool that always needs a person made it. */
export const APPROVAL_HUMAN_ONLY = 'APPROVAL_HUMAN_ONLY';

/** Payload field the server sets on such a request; its value names what asks for a person. */
export const HUMAN_ONLY_FIELD = 'hanya_orang';

/** Throws APPROVAL_HUMAN_ONLY when a marked request is decided in a session that is not a person's (`via` set). */
export function assertPersonDecides(request: Pick<ApprovalRequest, 'payload'>, via: string | undefined): void {
  const { payload } = request;
  if (!via || !payload || typeof payload !== 'object' || Array.isArray(payload) || !payload[HUMAN_ONLY_FIELD]) return;
  throw new BusinessError('Pengajuan ini hanya bisa diputus orang di Entaris, bukan lewat AIRA.', APPROVAL_HUMAN_ONLY, 403);
}

/** Minimum length of the reason a super-admin gives to decide their own request. */
export const SELF_DECISION_REASON_MIN = 10;

/** Audit action of a super-admin deciding their own request (audit_trail.action). */
export const SELF_DECISION_AUDIT_ACTION = 'APPROVAL_SELF_DECISION';

export const APPROVAL_NOT_PERMITTED_MESSAGE = 'Anda tidak berwenang memutus pengajuan.';
export const APPROVAL_SELF_DECISION_MESSAGE = 'Pengajuan Anda sendiri harus diputus orang lain.';

function amountOf(amount: Prisma.Decimal | number | null | undefined): number {
  return amount == null ? 0 : Number(amount);
}

/**
 * The role an approval request of `documentType` worth `amount` needs: the active rule of that type
 * with the highest minimum amount at or below it (no amount counts as 0). null when none matches.
 * The migration 20261201500000_approval_request_required_role fills open requests the same way.
 */
async function matchingRuleRole(db: Db, documentType: string, amount: Prisma.Decimal | number | null | undefined): Promise<string | null> {
  const rule = await db.approvalRule.findFirst({
    where: { documentType, isActive: true, minAmount: { lte: amountOf(amount) } },
    orderBy: [{ minAmount: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
    select: { requiredRole: true },
  });
  return rule?.requiredRole ?? null;
}

/**
 * The required_role to store on a new or resubmitted approval request. Every approvalRequest.create
 * sets it from here (approvalAuthority.test.ts scans for creates that do not).
 */
export function snapshotRequiredRoleInTx(db: Db, documentType: string, amount: Prisma.Decimal | number | null | undefined): Promise<string | null> {
  return matchingRuleRole(db, documentType, amount);
}

/** Holds the approvals module edit right and approval.decide (super-admin always). */
export async function canDecideApprovals(role: string): Promise<boolean> {
  return (await can(role, 'approvals', 'edit')) && (await hasCap(role, 'approval.decide'));
}

export interface CanDecideResult {
  /** Set when a super-admin decides their own request: the reason to record in the audit trail. */
  selfDecisionReason: string | null;
}

/**
 * Throws a 403 BusinessError unless `actorUserId` may decide `request` (approve, reject or ask
 * for a revision):
 * - the actor is active and holds the approvals module edit right and approval.decide;
 * - the actor did not make the request, except a super-admin giving a reason of at least
 *   SELF_DECISION_REASON_MIN characters (returned so the caller records it);
 * - the actor's role is the request's required role (the snapshot, or the active rule when the
 *   snapshot is NULL), or the actor is a super-admin.
 * Reads only the actor, the role cache and at most one rule: no row locks.
 */
export async function assertCanDecide(
  db: Db,
  request: Pick<ApprovalRequest, 'requestedBy' | 'documentType' | 'amount' | 'requiredRole'>,
  actorUserId: string,
  opts: { reason?: string } = {},
): Promise<CanDecideResult> {
  const actor = await db.user.findUnique({ where: { id: actorUserId }, select: { id: true, role: true, isActive: true } });
  if (!actor || !actor.isActive || !(await canDecideApprovals(actor.role))) {
    throw new BusinessError(APPROVAL_NOT_PERMITTED_MESSAGE, APPROVAL_NOT_PERMITTED, 403);
  }
  const superAdmin = await isSuperAdminRole(actor.role);

  let selfDecisionReason: string | null = null;
  if (actor.id === request.requestedBy) {
    if (!superAdmin) throw new BusinessError(APPROVAL_SELF_DECISION_MESSAGE, APPROVAL_SELF_DECISION, 403);
    const reason = (opts.reason ?? '').trim();
    if (reason.length < SELF_DECISION_REASON_MIN) {
      throw new BusinessError(
        `Memutus pengajuan sendiri wajib disertai alasan minimal ${SELF_DECISION_REASON_MIN} karakter.`,
        APPROVAL_SELF_DECISION, 403,
      );
    }
    selfDecisionReason = reason;
  }

  if (!superAdmin) {
    const requiredRole = request.requiredRole ?? (await matchingRuleRole(db, request.documentType, request.amount));
    if (requiredRole && requiredRole !== actor.role) {
      throw new BusinessError(`Pengajuan ini harus diputus oleh peran ${requiredRole}.`, APPROVAL_ROLE_REQUIRED, 403);
    }
  }
  return { selfDecisionReason };
}
