// Resubmit of an approval request in NeedsRevision (PUT /approvals/requests/:id/resubmit).
// One function per concern so later fixes each change their own function: the PI total,
// the production-run gate and the conditional status update.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import type { z } from 'zod';
import type { prisma } from '../lib/prisma';
import { CreateProductionRunSchema, CreatePurchaseInvoiceSchema, CreatePurchaseReturnSchema } from '../utils/schemas';
import { negativeStockBypassDenied } from '../utils/negativeStockGate';
import { computePurchaseInvoiceTotals } from './purchaseInvoiceCalc';
import { previewPurchaseReturnInTx } from './purchaseReturnSubmit';
import { PI_LINE_STT_MISMATCH, PI_QTY_OVER_RECEIPT, PI_RECEIPT_LEGACY_BACKFILL, assertLinkedLinesMatch } from './purchaseInvoiceMatch';
import { PI_PARTIAL_REFAKSI, PI_RECEIPT_LINE_BILLED } from './purchaseBilling';
import { PI_LINE_ACCOUNT_REFUSALS, planPurchaseInvoiceLines } from './purchaseInvoiceLineAccounts';
import { BusinessError } from '../utils/errors';
import { assertDateOrder, DATE_ORDER_INVALID } from '../utils/dateOrder';
import { STALE_STATUS } from '../utils/cancelClaim';
import { APPROVAL_ALREADY_DECIDED } from './approvalClaim';
import type { ApprovalRuleOverride } from './approvalAuthority';
import type { RequestOrigin } from './approvalOrigin';
import { hppRule, withHppQuote } from './production/hppApproval';
import { quoteHpp } from './production/hppPosting';
import { assertCostBasesHaveMass, PRODUCTION_BASIS_NO_MASS } from './production/productionCosting';
import {
  PRODUCTION_COST_ADHOC_FORBIDDEN,
  PRODUCTION_HPP_OVERRIDE_FORBIDDEN,
  PRODUCTION_HPP_REASON_REQUIRED,
  assertManualHppAllowed,
  PRODUCTION_COST_STANDARD_INVALID,
  resolveRunConversionCosts,
} from './production/productionCostContext';
import { sumKg } from '../utils/massUnits';

type Db = Prisma.TransactionClient | typeof prisma;

const PI_MATCH_REFUSALS = [
  PI_LINE_STT_MISMATCH,
  PI_QTY_OVER_RECEIPT,
  PI_RECEIPT_LINE_BILLED,
  PI_RECEIPT_LEGACY_BACKFILL,
  PI_PARTIAL_REFAKSI,
  ...PI_LINE_ACCOUNT_REFUSALS,
];

// The hard match rules (E5-R11) and the line accounts (E5-R10) on a resubmitted purchase invoice,
// as when it was queued: the refusal for the route to answer with (400), null when the lines pass.
async function purchaseInvoiceMatchError(db: Db, payload: PurchaseInvoiceResubmitPayload): Promise<BusinessError | null> {
  try {
    assertDateOrder('invoiceDue', payload.date, payload.dueDate);
    await assertLinkedLinesMatch(db, payload);
    await planPurchaseInvoiceLines(db, payload);
    return null;
  } catch (e) {
    if (e instanceof BusinessError && e.code && (e.code === DATE_ORDER_INVALID || PI_MATCH_REFUSALS.includes(e.code))) return e;
    throw e;
  }
}

export type PurchaseInvoiceResubmitPayload = z.infer<typeof CreatePurchaseInvoiceSchema>;
export type ProductionRunResubmitPayload = z.infer<typeof CreateProductionRunSchema>;

/** `rule`: decides the required role instead of the rules of the document type (approvalAuthority.ts). */
export type ResubmitAmountResult = { ok: true; amount: number; rule?: ApprovalRuleOverride } | { ok: false; error: string; code?: string };

// Approval amount of a resubmitted purchase invoice: the invoice grand total, the same figure
// POST /purchase/invoices queues and the approval posts.
export function purchaseInvoiceResubmitAmount(payload: PurchaseInvoiceResubmitPayload): number {
  return computePurchaseInvoiceTotals(payload).grandTotal.toNumber();
}

// Approval amount of a resubmitted production run: Σ input kg (E6-R5), the figure the draft post
// and the edit request queue. Lines whose item is not in a mass unit (or unknown) are left out.
export function productionRunResubmitAmount(payload: ProductionRunResubmitPayload, unitOf: (itemId: string) => string | null): number {
  return sumKg(payload.inputs.map((l) => ({ unit: unitOf(l.itemId), quantity: l.quantity }))).toNumber();
}

// Its amount, and the HPP rule by its variance now when it is valued below the calculated cost.
async function productionRunPriced(db: Db, payload: ProductionRunResubmitPayload): Promise<ResubmitAmountResult> {
  const amount = productionRunResubmitAmount(payload, await itemUnits(db, payload));
  try {
    const rule = hppRule((await quoteHpp(db as Prisma.TransactionClient, payload)) ?? 0);
    return { ok: true, amount, ...(rule && { rule }) };
  } catch (e) {
    if (e instanceof BusinessError) return { ok: false, error: e.message, ...(e.code ? { code: e.code } : {}) };
    throw e;
  }
}

async function itemUnits(db: Db, payload: ProductionRunResubmitPayload): Promise<(itemId: string) => string | null> {
  const ids = [...new Set([...payload.inputs, ...payload.outputs].map((l) => l.itemId))];
  const items = ids.length ? await db.inventoryItem.findMany({ where: { id: { in: ids } }, select: { id: true, unit: true } }) : [];
  const units = new Map(items.map((i) => [i.id, i.unit]));
  return (itemId) => units.get(itemId) ?? null;
}

// Approval amount of a resubmitted purchase return: the payable value it gives back, after the
// same checks as when it was queued (routes/purchaseReturns.ts). The source loader takes row locks,
// so it runs in a transaction of its own when `db` is the client; a refusal is answered with 400.
async function purchaseReturnResubmitAmount(db: Db, payload: z.infer<typeof CreatePurchaseReturnSchema>): Promise<ResubmitAmountResult> {
  try {
    const preview = '$transaction' in db
      ? await db.$transaction((tx) => previewPurchaseReturnInTx(tx, payload))
      : await previewPurchaseReturnInTx(db, payload);
    return { ok: true, amount: preview.amount.toNumber() };
  } catch (e) {
    if (e instanceof BusinessError) return { ok: false, error: e.message, code: e.code };
    throw e;
  }
}

/**
 * Types that live on after "Minta Revisi": resubmitAmount below takes the corrected payload, and a
 * Purchase Order is edited as a draft and submitted again. Any other type has no such step, so asking
 * for a revision closes the request (approvalDecision.rejectInTx) instead of leaving it waiting.
 */
const TYPES_THAT_COME_BACK: ReadonlySet<string> = new Set(['PurchaseInvoice', 'PurchaseReturn', 'ProductionRun', 'PurchaseOrder']);
export const comesBackAfterRevision = (documentType: string): boolean => TYPES_THAT_COME_BACK.has(documentType);

// Validates the raw payload for the request's document type and returns its approval amount.
// null = the type cannot be resubmitted (the route answers 400 'Tipe dokumen tidak didukung.').
export async function resubmitAmount(db: Db, documentType: string, rawPayload: unknown): Promise<ResubmitAmountResult | null> {
  if (documentType === 'PurchaseInvoice') {
    const parsed = CreatePurchaseInvoiceSchema.safeParse(rawPayload);
    if (!parsed.success) return { ok: false, error: 'Data invoice tidak valid: ' + parsed.error.issues[0]?.message };
    const matchError = await purchaseInvoiceMatchError(db, parsed.data);
    if (matchError) return { ok: false, error: matchError.message, code: matchError.code };
    return { ok: true, amount: purchaseInvoiceResubmitAmount(parsed.data) };
  }
  if (documentType === 'PurchaseReturn') {
    const parsed = CreatePurchaseReturnSchema.safeParse(rawPayload);
    if (!parsed.success) return { ok: false, error: 'Data retur pembelian tidak valid: ' + parsed.error.issues[0]?.message };
    return purchaseReturnResubmitAmount(db, parsed.data);
  }
  if (documentType === 'ProductionRun') {
    const parsed = CreateProductionRunSchema.safeParse(rawPayload);
    if (!parsed.success) return { ok: false, error: 'Data produksi tidak valid: ' + parsed.error.issues[0]?.message };
    return productionRunPriced(db, parsed.data);
  }
  return null;
}

// A resubmitted production run that asks for the negative-stock bypass needs the resubmitter to
// hold inventory.negative_stock, like posting a draft does: the approver only needs approval.decide
// and the approval runs the payload as is. false = the route answers 403 and leaves the request
// in NeedsRevision. Call it after resubmitAmount accepted the payload; the schema's allowNegativeStock
// is a strict boolean, so the raw value is the one the approval will use.
// Delivery orders cannot be resubmitted yet (resubmitAmount returns null), so they need no gate here.
export async function productionRunResubmitAllowed(role: string, documentType: string, rawPayload: unknown): Promise<boolean> {
  if (documentType !== 'ProductionRun') return true;
  const allowNegativeStock = (rawPayload as { allowNegativeStock?: unknown } | null)?.allowNegativeStock === true;
  return !(await negativeStockBypassDenied(role, allowNegativeStock));
}

const RESUBMIT_COST_REFUSALS = [
  PRODUCTION_COST_STANDARD_INVALID, PRODUCTION_COST_ADHOC_FORBIDDEN, PRODUCTION_BASIS_NO_MASS,
  PRODUCTION_HPP_REASON_REQUIRED, PRODUCTION_HPP_OVERRIDE_FORBIDDEN,
];

// A resubmitted production run's cost lines must name valid standards, and a line without one needs
// the resubmitter to hold production.cost_adhoc (E6-R6), as when posting a draft; the approval checks
// again with the approver's right. Then, like the draft post and the edit request, a per-kg cost with
// no kg on its side is refused, on the basis the approval costs with (the standard's, not the one
// sent). A manual HPP or typed main price needs a reason and the resubmitter's production.hpp_override
// (E6-R7). Returns the refusal (400 PRODUCTION_COST_STANDARD_INVALID, 403 PRODUCTION_COST_ADHOC_FORBIDDEN,
// 400 PRODUCTION_BASIS_NO_MASS, 400 PRODUCTION_HPP_REASON_REQUIRED or 403 PRODUCTION_HPP_OVERRIDE_FORBIDDEN) for the route to answer with, null when the payload passes or is
// not a production run. Call it after resubmitAmount accepted the payload.
export async function productionRunResubmitCostError(
  db: Db, documentType: string, rawPayload: unknown, userId: string,
): Promise<BusinessError | null> {
  if (documentType !== 'ProductionRun') return null;
  const parsed = CreateProductionRunSchema.safeParse(rawPayload);
  if (!parsed.success) return null;
  try {
    await assertManualHppAllowed(db, parsed.data, userId);
    const resolved = await resolveRunConversionCosts(db, parsed.data, { actingUserId: userId });
    if (resolved.costs.length === 0) return null;
    const unitOf = await itemUnits(db, parsed.data);
    assertCostBasesHaveMass({
      inputs: parsed.data.inputs.map((l) => ({ unit: unitOf(l.itemId), quantity: l.quantity })),
      outputs: parsed.data.outputs.map((l) => ({ unit: unitOf(l.itemId), quantity: l.quantity, isByProduct: l.isByProduct })),
      costs: resolved.costs,
    });
    return null;
  } catch (e) {
    if (e instanceof BusinessError && e.code && RESUBMIT_COST_REFUSALS.includes(e.code)) return e;
    throw e;
  }
}

// The payload as sent, with the variance its approver is shown when it is a production run valued by hand.
async function quotedPayload(db: Db, rawPayload: Prisma.InputJsonValue): Promise<Prisma.InputJsonValue> {
  const run = CreateProductionRunSchema.safeParse(rawPayload);
  return withHppQuote(rawPayload as object, run.success ? await quoteHpp(db as Prisma.TransactionClient, run.data) : null) as Prisma.InputJsonValue;
}

// Stores the corrected payload (as sent, not the parsed copy) and sends the request back to Pending.
// Conditional on NeedsRevision: a request that moved on since the route read it (resubmitted twice
// at once, or decided) gets STALE_STATUS instead of being overwritten. The row is read back after
// the update because the route answers with it and the audit trail takes its id from that answer.
// `requiredRole` is the role the new amount needs (approvalAuthority.snapshotRequiredRoleInTx);
// `origin` replaces the first one, because the content now comes from this session; its scheduledBy is
// the same person (approvalOrigin.assertSameScheduleMaker, checked by the route).
export async function applyResubmit(
  db: Db, requestId: string, rawPayload: Prisma.InputJsonValue, amount: number, requiredRole: string | null, origin: RequestOrigin,
): Promise<ApprovalRequest> {
  const res = await db.approvalRequest.updateMany({
    where: { id: requestId, status: 'NeedsRevision' },
    data: {
      payload: await quotedPayload(db, rawPayload),
      amount,
      requiredRole,
      ...origin,
      status: 'Pending',
      rejectedBy: null,
      decidedAt: null,
    },
  });
  if (res.count !== 1) throw new BusinessError(APPROVAL_ALREADY_DECIDED, STALE_STATUS);
  return db.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
}
