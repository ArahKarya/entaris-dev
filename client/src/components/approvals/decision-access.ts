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
}

export function decisionViewer(): DecisionViewer {
  const user = getStoredUser();
  return {
    userId: user?.id ?? null,
    role: user?.role ?? null,
    superAdmin: !!user?.isSuperAdmin,
    mayDecide: can('approvals', 'edit') && cap('approval.decide'),
  };
}

/**
 * - `decide`: the usual approve / reject / request-revision buttons;
 * - `selfWithReason`: a super-admin's own request: deciding needs a reason (owner decision #24);
 * - `own`: the user made the request, someone else decides it;
 * - `otherRole`: the request waits for `requiredRole`;
 * - `none`: no right to decide.
 */
export type DecisionAccess =
  | { kind: 'decide' }
  | { kind: 'selfWithReason' }
  | { kind: 'own' }
  | { kind: 'otherRole'; requiredRole: string }
  | { kind: 'none' };

export interface DecisionTarget {
  requestedBy: string;
  /** Role recorded when the request was made; null means the active rule is looked up at decision time. */
  requiredRole?: string | null;
}

export function decisionAccess(request: DecisionTarget, viewer: DecisionViewer): DecisionAccess {
  if (!viewer.mayDecide || !viewer.userId) return { kind: 'none' };
  if (request.requestedBy === viewer.userId) return viewer.superAdmin ? { kind: 'selfWithReason' } : { kind: 'own' };
  if (!viewer.superAdmin && request.requiredRole && request.requiredRole !== viewer.role) {
    return { kind: 'otherRole', requiredRole: request.requiredRole };
  }
  return { kind: 'decide' };
}

/** The decision buttons show (with or without the reason field). */
export const showsDecisionButtons = (access: DecisionAccess): boolean =>
  access.kind === 'decide' || access.kind === 'selfWithReason';
