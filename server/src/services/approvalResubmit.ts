// Resubmit of an approval request in NeedsRevision (PUT /approvals/requests/:id/resubmit).
// One function per concern so later fixes each change their own function: the PI total,
// the production-run gate and the conditional status update.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import type { z } from 'zod';
import type { prisma } from '../lib/prisma';
import { CreateProductionRunSchema, CreatePurchaseInvoiceSchema } from '../utils/schemas';
import { negativeStockBypassDenied } from '../utils/negativeStockGate';
import { computePurchaseInvoiceTotals } from './purchaseInvoiceCalc';
import { BusinessError } from '../utils/errors';
import { STALE_STATUS } from '../utils/cancelClaim';
import { APPROVAL_ALREADY_DECIDED } from './approvalClaim';
import { assertCostBasesHaveMass, PRODUCTION_BASIS_NO_MASS } from './production/productionCosting';
import { sumKg } from '../utils/massUnits';

type Db = Prisma.TransactionClient | typeof prisma;

export type PurchaseInvoiceResubmitPayload = z.infer<typeof CreatePurchaseInvoiceSchema>;
export type ProductionRunResubmitPayload = z.infer<typeof CreateProductionRunSchema>;

export type ResubmitAmountResult = { ok: true; amount: number } | { ok: false; error: string; code?: string };

// Approval amount of a resubmitted purchase invoice: the invoice grand total, the same figure
// POST /purchase/invoices queues and the approval posts.
export function purchaseInvoiceResubmitAmount(payload: PurchaseInvoiceResubmitPayload): number {
  return computePurchaseInvoiceTotals(payload).grandTotal.toNumber();
}

// Approval amount of a resubmitted production run: Σ input kg (E6-R5), the figure the draft post
// and the edit request queue. Lines whose item is not in a mass unit (or unknown) are left out.
// Throws PRODUCTION_BASIS_NO_MASS, like those paths, for a per-kg cost with no kg on its side.
export function productionRunResubmitAmount(payload: ProductionRunResubmitPayload, unitOf: (itemId: string) => string | null): number {
  const inputs = payload.inputs.map((l) => ({ unit: unitOf(l.itemId), quantity: l.quantity }));
  const outputs = payload.outputs.map((l) => ({ unit: unitOf(l.itemId), quantity: l.quantity, isByProduct: l.isByProduct }));
  assertCostBasesHaveMass({ inputs, outputs, costs: payload.costs });
  return sumKg(inputs).toNumber();
}

async function itemUnits(db: Db, payload: ProductionRunResubmitPayload): Promise<(itemId: string) => string | null> {
  const ids = [...new Set([...payload.inputs, ...payload.outputs].map((l) => l.itemId))];
  const items = ids.length ? await db.inventoryItem.findMany({ where: { id: { in: ids } }, select: { id: true, unit: true } }) : [];
  const units = new Map(items.map((i) => [i.id, i.unit]));
  return (itemId) => units.get(itemId) ?? null;
}

// Validates the raw payload for the request's document type and returns its approval amount.
// null = the type cannot be resubmitted (the route answers 400 'Tipe dokumen tidak didukung.').
export async function resubmitAmount(db: Db, documentType: string, rawPayload: unknown): Promise<ResubmitAmountResult | null> {
  if (documentType === 'PurchaseInvoice') {
    const parsed = CreatePurchaseInvoiceSchema.safeParse(rawPayload);
    if (!parsed.success) return { ok: false, error: 'Data invoice tidak valid: ' + parsed.error.issues[0]?.message };
    return { ok: true, amount: purchaseInvoiceResubmitAmount(parsed.data) };
  }
  if (documentType === 'ProductionRun') {
    const parsed = CreateProductionRunSchema.safeParse(rawPayload);
    if (!parsed.success) return { ok: false, error: 'Data produksi tidak valid: ' + parsed.error.issues[0]?.message };
    try {
      return { ok: true, amount: productionRunResubmitAmount(parsed.data, await itemUnits(db, parsed.data)) };
    } catch (e) {
      if (e instanceof BusinessError && e.code === PRODUCTION_BASIS_NO_MASS) return { ok: false, error: e.message, code: e.code };
      throw e;
    }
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

// Stores the corrected payload (as sent, not the parsed copy) and sends the request back to Pending.
// Conditional on NeedsRevision: a request that moved on since the route read it (resubmitted twice
// at once, or decided) gets STALE_STATUS instead of being overwritten. The row is read back after
// the update because the route answers with it and the audit trail takes its id from that answer.
export async function applyResubmit(db: Db, requestId: string, rawPayload: Prisma.InputJsonValue, amount: number): Promise<ApprovalRequest> {
  const res = await db.approvalRequest.updateMany({
    where: { id: requestId, status: 'NeedsRevision' },
    data: {
      payload: rawPayload,
      amount,
      status: 'Pending',
      rejectedBy: null,
      decidedAt: null,
    },
  });
  if (res.count !== 1) throw new BusinessError(APPROVAL_ALREADY_DECIDED, STALE_STATUS);
  return db.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
}
