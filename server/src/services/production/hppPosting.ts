// Where a posted run meets the approval of its HPP (hppApproval.ts), and what its request is told beforehand.
import type { Prisma } from '@prisma/client';
import type Decimal from 'decimal.js';
import type { ProductionPostingActor, SubmitProductionRunInput } from '../productionRunSubmit';
import { assertHppApproved, recordLoweredHpp } from './hppApproval';
import { hasManualValuation } from './productionCosting';
import { resolveRunConversionCosts } from './productionCostContext';
import { estimateCosting } from './productionEstimate';

type Tx = Prisma.TransactionClient;

/** Thrown after costing to roll a preview back (ProductionPostingActor.previewHpp). */
export class HppPreview extends Error {
  constructor(readonly variance: Decimal) { super(HppPreview.name); }
}

/**
 * The request this transaction approves, or null for a direct posting. approvalDecision claims it before it
 * posts: a new run has no document on its request yet, which no other approved request lacks, and an edit
 * names an acting user only when it runs from its request.
 */
async function requestBeingApproved(tx: Tx, { edits, requestedBy, approvedBy }: { edits: string | null; requestedBy: string; approvedBy: string | undefined }) {
  if (!approvedBy) return null;
  return tx.approvalRequest.findFirst({
    where: { documentType: edits ? 'ProductionRunEdit' : 'ProductionRun', documentId: edits, status: 'Approved', requestedBy, approvedBy },
    orderBy: { decidedAt: 'desc' }, select: { payload: true },
  });
}

/** After costing: refuses a lowered HPP the actor may not let through, and records the one it lets through. */
export async function passHppApproval(tx: Tx, { run, edits, variance, reason, userId, actor }: {
  run: { id: string; runNumber: string }; edits: boolean; variance: Decimal; reason: string | null | undefined; userId: string; actor: ProductionPostingActor;
}): Promise<void> {
  if (actor.previewHpp) throw new HppPreview(variance);
  if (!variance.gt(0)) return;
  const actorId = actor.actingUserId ?? userId;
  const { role } = await tx.user.findUniqueOrThrow({ where: { id: actorId }, select: { role: true } });
  const approval = await requestBeingApproved(tx, { edits: edits ? run.id : null, requestedBy: userId, approvedBy: actor.actingUserId });
  await assertHppApproved(tx, { variance, actor: { id: actorId, role }, approval });
  await recordLoweredHpp(tx, { run, actorId, variance, reason });
}

/** The variance a run valued by hand would post now, null for any other. Checks no rights: its callers do. */
export async function quoteHpp(db: Tx, body: SubmitProductionRunInput): Promise<Decimal | null> {
  if (!hasManualValuation(body)) return null;
  // A line without a standard counts as stored, so its right is not asked for here.
  const { costs } = await resolveRunConversionCosts(db, body, { actingUserId: '', storedCosts: body.costs?.filter((c) => !c.standardId) });
  return (await estimateCosting(db, body, costs)).costing.loweredValue;
}
