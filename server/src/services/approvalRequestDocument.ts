// The document behind a generic approval request (POST /approvals/requests): its number and amount are
// read here, never taken from the caller, so an approver is not shown figures someone typed.

import type { Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import type { APPROVAL_RULE_DOCUMENT_TYPES } from '../utils/approvalRuleSchemas';
import { sumKg } from '../utils/massUnits';
import { can } from './permissionService';

type Db = Prisma.TransactionClient | typeof prisma;
type DocumentType = (typeof APPROVAL_RULE_DOCUMENT_TYPES)[number];

export interface RequestDocument { number: string; amount: number }
type Reader = (db: Db, id: string) => Promise<RequestDocument | null>;

const purchaseInvoice: Reader = async (db, id) => {
  const d = await db.purchaseInvoice.findUnique({ where: { id }, select: { invoiceNumber: true, grandTotal: true } });
  return d && { number: d.invoiceNumber, amount: Number(d.grandTotal) };
};

/** Input kg, the figure a production request carries (E6-R5). */
const productionRun: Reader = async (db, id) => {
  const d = await db.productionRun.findUnique({
    where: { id }, select: { runNumber: true, items: { where: { lineType: 'Input' }, select: { quantity: true, item: { select: { unit: true } } } } },
  });
  return d && { number: d.runNumber, amount: sumKg(d.items.map((l) => ({ unit: l.item.unit, quantity: l.quantity }))).toNumber() };
};

/** Reader and the module whose view right the caller needs, per type an approval rule can target. */
const DOCUMENTS: Readonly<Record<DocumentType, readonly [module: string, read: Reader]>> = {
  PurchaseOrder: ['purchase_order', async (db, id) => {
    const d = await db.purchaseOrder.findUnique({ where: { id }, select: { poNumber: true, grandTotal: true, totalEstimated: true } });
    return d && { number: d.poNumber, amount: Number(d.grandTotal) || Number(d.totalEstimated) };
  }],
  PaymentRequest: ['payment_request', async (db, id) => {
    const d = await db.paymentRequest.findUnique({ where: { id }, select: { number: true, totalAmount: true } });
    return d && { number: d.number, amount: Number(d.totalAmount) };
  }],
  PurchaseInvoice: ['purchase_invoice', purchaseInvoice],
  PurchaseInvoiceRevisePrice: ['purchase_invoice', purchaseInvoice],
  ProductionRun: ['production', productionRun],
  ProductionRunEdit: ['production', productionRun],
  SalesReturn: ['sales_return', async (db, id) => {
    const d = await db.salesReturn.findUnique({ where: { id }, select: { returnNumber: true, totalReturn: true } });
    return d && { number: d.returnNumber, amount: Number(d.totalReturn) };
  }],
  PurchaseReturn: ['purchase_return', async (db, id) => {
    const d = await db.purchaseReturn.findUnique({ where: { id }, select: { returnNumber: true, apReducedAmount: true, accrualReducedAmount: true, creditCreatedAmount: true } });
    return d && { number: d.returnNumber, amount: d.apReducedAmount.plus(d.accrualReducedAmount).plus(d.creditCreatedAmount).toNumber() };
  }],
  DeliveryOrder: ['delivery_order', async (db, id) => {
    const d = await db.deliveryOrder.findUnique({ where: { id }, select: { doNumber: true } });
    return d && { number: d.doNumber, amount: 0 };
  }],
  SalesInvoiceCloseRemainder: ['sales_invoice', async (db, id) => {
    const d = await db.salesInvoice.findUnique({ where: { id }, select: { invoiceNumber: true, outstanding: true } });
    return d && { number: d.invoiceNumber, amount: Number(d.outstanding) };
  }],
};

/** null: no such document, an unknown type, or `role` may not view it. */
export async function readRequestDocument(db: Db, documentType: string, id: string, role: string): Promise<RequestDocument | null> {
  if (!Object.hasOwn(DOCUMENTS, documentType)) return null;
  const [module, read] = DOCUMENTS[documentType as DocumentType];
  return (await can(role, module, 'view')) ? read(db, id) : null;
}
