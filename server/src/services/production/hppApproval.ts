// Approval of a production run whose output is valued by hand below the calculated cost (rule 17). The right
// approval.bypass does not skip it: such a run posts only by somebody of the approver role, which comes from
// the approval rules of type ProductionRunHpp by the amount of the variance, else is the super admin role.
import type { ApprovalRequest, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { canDecideApprovals, HPP_RULE_TYPE, snapshotRequiredRoleInTx, type ApprovalRuleOverride } from '../approvalAuthority';
import { isSuperAdminRole } from '../permissionService';

type Tx = Prisma.TransactionClient;

/** Error code: the run waits for approval; the route queues it (202). */
export const HPP_APPROVAL_REQUIRED = 'HPP_APPROVAL_REQUIRED';
/** Error code (409): the stock moved since the request was made, so more than the approver was shown would go to variance. */
export const HPP_VARIANCE_CHANGED = 'HPP_VARIANCE_CHANGED';
/** audit_trail action of a run posted with a lowered HPP. */
export const HPP_LOWERED_AUDIT_ACTION = 'PRODUCTION_HPP_LOWERED';

/** Payload field the server sets on a request of a run valued by hand: the variance its approver is shown. */
export const HPP_QUOTE_KEY = '_hpp';
export interface HppQuote { variance: string }

/** Cents that move with the stock book are not a changed valuation. */
const QUOTE_TOLERANCE = 1;

const rupiah = (amount: Decimal) => `Rp ${amount.toNumber().toLocaleString('id-ID', { maximumFractionDigits: 2 })}`;

export class HppApprovalRequiredError extends BusinessError {
  constructor(readonly variance: Decimal, role: string) {
    super(`HPP di bawah hitungan sistem (selisih ${rupiah(variance)}) hanya bisa diposting atau disetujui peran ${role}.`, HPP_APPROVAL_REQUIRED, 403);
    this.name = 'HppApprovalRequiredError';
  }
}

/** Decides the role of a request by the variance; none for a run at the calculated cost. */
export const hppRule = (variance: Decimal.Value): ApprovalRuleOverride | undefined =>
  (new Decimal(variance).gt(0) ? { type: HPP_RULE_TYPE, amount: new Decimal(variance).toNumber() } : undefined);

export interface HppApprovalInput {
  /** Calculated cost minus the value typed, in rupiah; at or below 0 needs no approval. */
  variance: Decimal;
  /** Who posts the run, or approves its request. */
  actor: { id: string; role: string };
  /** The approval request being executed, or null for a direct submit. */
  approval: Pick<ApprovalRequest, 'payload'> | null;
}

const quoteOf = (payload: unknown): HppQuote | null => (payload as Record<string, HppQuote | undefined> | null)?.[HPP_QUOTE_KEY] ?? null;

/**
 * Throws unless the run may post with this variance. A request that carries its quote was decided by the role
 * recorded on it, for that variance: only a larger one is refused. One from before the quote existed, and a
 * direct posting, need an actor of the approver role as the rules are now.
 */
export async function assertHppApproved(tx: Tx, { variance, actor, approval }: HppApprovalInput): Promise<void> {
  if (!variance.gt(0)) return;
  const quote = quoteOf(approval?.payload);
  if (quote) {
    if (variance.lte(new Decimal(quote.variance).plus(QUOTE_TOLERANCE))) return;
    throw new BusinessError(
      `Selisih HPP sekarang ${rupiah(variance)}, lebih besar daripada ${rupiah(new Decimal(quote.variance))} saat diajukan, karena nilai stok bahan berubah. Tolak pengajuan ini dan minta pengaju mengajukan ulang.`,
      HPP_VARIANCE_CHANGED,
      409,
    );
  }
  if (await isSuperAdminRole(actor.role)) return;
  const role = (await snapshotRequiredRoleInTx(tx, 'ProductionRun', 0, undefined, hppRule(variance)))!;
  if (actor.role === role && (await canDecideApprovals(role))) return;
  throw new HppApprovalRequiredError(variance, role);
}

/** The payload of a request with the quote of the server; one sent by a client is dropped. */
export function withHppQuote(payload: object, variance: Decimal | null): Record<string, unknown> {
  const { [HPP_QUOTE_KEY]: _sent, ...rest } = payload as Record<string, unknown>;
  return variance ? { ...rest, [HPP_QUOTE_KEY]: { variance: variance.toFixed(2) } satisfies HppQuote } : rest;
}

/** Who let the lower value through, how much and why. */
export async function recordLoweredHpp(tx: Tx, { run, actorId, variance, reason }: {
  run: { id: string; runNumber: string }; actorId: string; variance: Decimal; reason: string | null | undefined;
}): Promise<void> {
  if (!variance.gt(0)) return;
  await tx.auditLog.create({
    data: {
      userId: actorId, action: HPP_LOWERED_AUDIT_ACTION, entityType: 'ProductionRun', entityId: run.id,
      newValues: { runNumber: run.runNumber, variance: variance.toFixed(2), reason: reason ?? null },
    },
  });
}
