/**
 * Which decision buttons a request shows to the signed-in user (E7-R2). Mirrors
 * server/src/services/approvalAuthority.ts assertCanDecide; the server stays the authority, this only
 * keeps buttons that would answer 403 off the screen.
 */
import { can, cap, getStoredUser } from '@/lib/permissions';

/** Minimum length of the reason a super-admin gives to decide their own request (server SELF_DECISION_REASON_MIN). */
export const SELF_DECISION_REASON_MIN = 10;

/** The signed-in user as far as deciding requests goes. */
export interface DecisionViewer {
  userId: string | null;
  role: string | null;
  superAdmin: boolean;
  /** Holds the approvals module edit right and approval.decide (super-admin always). */
  mayDecide: boolean;
  /** Holds the approvals module edit right: enough to run one's own request (confirmMode `self`). */
  mayRun: boolean;
}

export function decisionViewer(): DecisionViewer {
  const user = getStoredUser();
  return {
    userId: user?.id ?? null,
    role: user?.role ?? null,
    superAdmin: !!user?.isSuperAdmin,
    mayDecide: can('approvals', 'edit') && cap('approval.decide'),
    mayRun: can('approvals', 'edit'),
  };
}

/**
 * - `decide`: the usual approve / reject / request-revision buttons;
 * - `selfWithReason`: a super-admin's own request: deciding needs a reason (owner decision #24);
 * - `own`: the user made the request, someone else decides it;
 * - `otherRole`: the request waits for `requiredRole`;
 * - `run`: the user's own request that waits for their press on Jalankan (server mcp/ownConfirm.ts);
 *   only a super-admin may also reject it, with a reason;
 * - `runByOther`: the same request of somebody else: a decider may only reject it, also once expired;
 * - `none`: no right to decide.
 */
export type DecisionAccess =
  | { kind: 'decide' }
  | { kind: 'selfWithReason' }
  | { kind: 'own' }
  | { kind: 'otherRole'; requiredRole: string }
  | { kind: 'run'; expired: boolean; mayReject: boolean }
  | { kind: 'runByOther'; expired: boolean; mayReject: boolean }
  | { kind: 'none' };

export interface DecisionTarget {
  requestedBy: string;
  /** Role recorded when the request was made; null means the active rule is looked up at decision time. */
  requiredRole?: string | null;
  /** 'self': only the requester runs it, until expiresAt. */
  confirmMode?: string | null;
  expiresAt?: string | null;
}

export function decisionAccess(request: DecisionTarget, viewer: DecisionViewer, now = new Date()): DecisionAccess {
  if (request.confirmMode === 'self') {
    const expired = !request.expiresAt || new Date(request.expiresAt) <= now;
    if (request.requestedBy !== viewer.userId) {
      const itsRole = viewer.superAdmin || !request.requiredRole || request.requiredRole === viewer.role;
      return { kind: 'runByOther', expired, mayReject: viewer.mayDecide && !!viewer.userId && itsRole };
    }
    if (!viewer.mayRun) return { kind: 'none' };
    return { kind: 'run', expired, mayReject: viewer.superAdmin };
  }
  if (!viewer.mayDecide || !viewer.userId) return { kind: 'none' };
  if (request.requestedBy === viewer.userId) return viewer.superAdmin ? { kind: 'selfWithReason' } : { kind: 'own' };
  if (!viewer.superAdmin && request.requiredRole && request.requiredRole !== viewer.role) {
    return { kind: 'otherRole', requiredRole: request.requiredRole };
  }
  return { kind: 'decide' };
}

/** A waiting request its viewer can count as open: not one that only somebody else can run, or that came too late to run. */
export function isOpenRequest(request: DecisionTarget, viewer: DecisionViewer, now = new Date()): boolean {
  if (request.confirmMode !== 'self') return true;
  const access = decisionAccess(request, viewer, now);
  return access.kind === 'run' && !access.expired;
}

/** Reject is the only decision on a request its requester runs. */
export const mayOnlyReject = (access: DecisionAccess | null): boolean =>
  (access?.kind === 'run' || access?.kind === 'runByOther') && access.mayReject;

/** The decision buttons show (with or without the reason field). */
export const showsDecisionButtons = (access: DecisionAccess): boolean =>
  access.kind === 'decide' || access.kind === 'selfWithReason';
