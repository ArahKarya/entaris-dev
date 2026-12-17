// Core of scripts/repair/e5-pi-approval-amount.ts: purchase invoice approval requests still in the
// queue (Pending / NeedsRevision) whose stored amount is not the invoice grand total. Before E5-R1
// the queue amount subtracted the header potongan a second time, and a resubmit stored biayaLain
// alone. Only `amount` and the `required_role` that follows from it (approvalAuthority) are ever
// written (approve recomputes the invoice from the payload), never the payload, the status or a
// journal. Each corrected request also gets one audit row (via 'repair') naming the accountant who
// approved the run, in the same transaction.

import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { CreatePurchaseInvoiceBaseSchema } from '../utils/schemas';
import { computePurchaseInvoiceTotals, headerPotonganMismatch } from './purchaseInvoiceCalc';
import { snapshotRequiredRoleInTx } from './approvalAuthority';

type Db = Prisma.TransactionClient | typeof prisma;

export const PI_APPROVAL_OPEN_STATUSES = ['Pending', 'NeedsRevision'] as const;

/**
 * fix              amount differs from the grand total; --apply corrects it
 * potonganMismatch header potongan differs from Σ potonganItem: approve will refuse the payload,
 *                  so the approver asks for a revision; reported only
 * invalidPayload   the payload no longer parses; reported only
 */
export type PiApprovalAmountAction = 'fix' | 'potonganMismatch' | 'invalidPayload';

export interface PiApprovalAmountRow {
  requestId: string;
  status: string;
  createdAt: Date;
  requester: string;
  /** User id of the requester: the audit row of a fix hangs off it (a script has no user). */
  requesterId: string;
  storedAmount: number | null;
  /** null when the payload does not parse. */
  computedAmount: number | null;
  headerPotongan: number | null;
  potonganItemTotal: number | null;
  action: PiApprovalAmountAction;
  /** First validation issue, for invalidPayload rows. */
  error: string | null;
}

const sameAmount = (stored: Prisma.Decimal | null, computed: Decimal) =>
  stored !== null && new Decimal(stored.toString()).eq(computed);

/** Read-only: one row per open purchase invoice request that needs a fix or a manual look. */
export async function planPiApprovalAmountFixes(db: Db): Promise<PiApprovalAmountRow[]> {
  const requests = await db.approvalRequest.findMany({
    where: { documentType: 'PurchaseInvoice', status: { in: [...PI_APPROVAL_OPEN_STATUSES] } },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, status: true, createdAt: true, amount: true, payload: true, requestedBy: true,
      requester: { select: { fullName: true } },
    },
  });

  const rows: PiApprovalAmountRow[] = [];
  for (const r of requests) {
    const base = {
      requestId: r.id,
      status: r.status,
      createdAt: r.createdAt,
      requester: r.requester.fullName,
      requesterId: r.requestedBy,
      storedAmount: r.amount === null ? null : Number(r.amount),
    };
    const parsed = CreatePurchaseInvoiceBaseSchema.safeParse(r.payload);
    if (!parsed.success) {
      rows.push({
        ...base, computedAmount: null, headerPotongan: null, potonganItemTotal: null,
        action: 'invalidPayload', error: parsed.error.issues[0]?.message ?? 'invalid',
      });
      continue;
    }
    const totals = computePurchaseInvoiceTotals(parsed.data);
    const figures = {
      computedAmount: totals.grandTotal.toNumber(),
      headerPotongan: parsed.data.potongan ?? 0,
      potonganItemTotal: totals.potonganItemTotal.toNumber(),
      error: null,
    };
    if (headerPotonganMismatch(parsed.data)) rows.push({ ...base, ...figures, action: 'potonganMismatch' });
    else if (!sameAmount(r.amount, totals.grandTotal)) rows.push({ ...base, ...figures, action: 'fix' });
  }
  return rows;
}

export const PI_APPROVAL_AMOUNT_AUDIT_ACTION = 'e5-pi-approval-amount';

export interface PiApprovalAmountApplyResult {
  approvedBy: string;
  /** Requests whose amount was corrected. */
  applied: string[];
  /** Planned fixes skipped because the request changed since the plan (decided, resubmitted). */
  skipped: string[];
}

/**
 * Writes the `fix` rows of `plan`: `amount`, and the required role the corrected amount needs (so a
 * request does not keep the role its wrong amount matched), only while the request still has the
 * status, amount and required role this run saw. `approvedBy` (the accountant who approved the
 * run) is required and is recorded on one audit row per corrected request (old and new amount and
 * role), so the approval survives in the database even if the CSV report is lost. The audit row's
 * user is the requester, since a script has no user of its own; `via: 'repair'` and viaMeta mark
 * it as written by this script.
 */
export async function applyPiApprovalAmountFixes(
  db: Db,
  plan: readonly PiApprovalAmountRow[],
  approvedBy: string,
): Promise<PiApprovalAmountApplyResult> {
  const name = approvedBy.trim();
  if (!name) throw new Error('--apply needs --approved-by "<accountant name>"');
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const row of plan) {
    if (row.action !== 'fix' || row.computedAmount === null) continue;
    const current = await db.approvalRequest.findUnique({ where: { id: row.requestId }, select: { requiredRole: true } });
    const requiredRole = await snapshotRequiredRoleInTx(db, 'PurchaseInvoice', row.computedAmount);
    const { count } = current
      ? await db.approvalRequest.updateMany({
        where: { id: row.requestId, status: row.status, amount: row.storedAmount, requiredRole: current.requiredRole },
        data: { amount: row.computedAmount, requiredRole },
      })
      : { count: 0 };
    if (!current || count !== 1) {
      skipped.push(row.requestId);
      continue;
    }
    await db.auditLog.create({
      data: {
        userId: row.requesterId,
        action: PI_APPROVAL_AMOUNT_AUDIT_ACTION,
        entityType: 'ApprovalRequest',
        entityId: row.requestId,
        oldValues: { amount: row.storedAmount, requiredRole: current.requiredRole },
        newValues: { amount: row.computedAmount, requiredRole, approvedBy: name },
        via: 'repair',
        viaMeta: { script: PI_APPROVAL_AMOUNT_AUDIT_ACTION, approvedBy: name },
      },
    });
    applied.push(row.requestId);
  }
  return { approvedBy: name, applied, skipped };
}
