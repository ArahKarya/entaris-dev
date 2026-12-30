// The document behind a generic approval request (POST /approvals/requests): its number and amount are
// read here, so an approver is not shown figures someone typed. A caller who may not open the document
// can still make the request, as before, but is not told its figures: the row then keeps none
// (amount NULL) and withDocumentFigures reads them for everyone else.

import { Prisma, type ApprovalRequest } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import type { APPROVAL_RULE_DOCUMENT_TYPES } from '../utils/approvalRuleSchemas';
import { sumKg } from '../utils/massUnits';
import type { AIRA_RULE_TYPE, HPP_RULE_TYPE } from './approvalAuthority';
import { canViewRequest } from './paymentRequestRules';
import { paymentRequestViewer } from './paymentRequestViewer';
import { can } from './permissionService';

type Db = Prisma.TransactionClient | typeof prisma;
/** Not AiraRequest and ProductionRunHpp: no request carries them and no document stands behind them. */
type DocumentType = Exclude<(typeof APPROVAL_RULE_DOCUMENT_TYPES)[number], typeof AIRA_RULE_TYPE | typeof HPP_RULE_TYPE>;

export interface RequestDocument { number: string; amount: number }
export interface DocumentReader { userId: string; role: string }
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

/** No amount of its own: the remainder has no price here. */
const deliveryOrder: Reader = async (db, id) => {
  const d = await db.deliveryOrder.findUnique({ where: { id }, select: { doNumber: true } });
  return d && { number: d.doNumber, amount: 0 };
};

/** Reader and the module whose view right opens the document, per type an approval rule can target. */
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
  DeliveryOrder: ['delivery_order', deliveryOrder],
  DeliveryOrderCloseRemainder: ['delivery_order', deliveryOrder],
  StockOpname: ['stock_opname', async (db, id) => {
    const d = await db.stockOpname.findUnique({ where: { id }, select: { opnameNumber: true } });
    return d && { number: d.opnameNumber, amount: 0 };
  }],
  SalesInvoiceCloseRemainder: ['sales_invoice', async (db, id) => {
    const d = await db.salesInvoice.findUnique({ where: { id }, select: { invoiceNumber: true, outstanding: true } });
    return d && { number: d.invoiceNumber, amount: Number(d.outstanding) };
  }],
};

const isKnownType = (documentType: string): documentType is DocumentType => Object.hasOwn(DOCUMENTS, documentType);

/** null: no such document, or an unknown type. */
export async function readRequestDocument(db: Db, documentType: string, id: string): Promise<RequestDocument | null> {
  return isKnownType(documentType) ? DOCUMENTS[documentType][1](db, id) : null;
}

/** May `user` open this document? The rule of its own route: a payment request is also open to its requester and approvers. */
export async function mayViewRequestDocument(db: Db, documentType: string, id: string, user: DocumentReader): Promise<boolean> {
  if (!isKnownType(documentType)) return false;
  if (documentType !== 'PaymentRequest') return can(user.role, DOCUMENTS[documentType][0], 'view');
  const pr = await db.paymentRequest.findUnique({
    where: { id }, select: { status: true, requesterId: true, supervisorId: true, directorRole: true, settlementSupervisorId: true },
  });
  return !!pr && canViewRequest(pr, await paymentRequestViewer(user));
}

type Row = Pick<ApprovalRequest, 'documentType' | 'documentId' | 'documentNumber' | 'amount' | 'payload' | 'requestedBy'>;

/** Adds number and amount to requests stored without them, except for a requester who may not open the document. */
export async function withDocumentFigures<T extends Row>(db: Db, rows: readonly T[], user: DocumentReader): Promise<T[]> {
  return Promise.all(rows.map(async (r) => {
    if (r.amount !== null || r.payload !== null || !r.documentId) return r;
    if (r.requestedBy === user.userId && !(await mayViewRequestDocument(db, r.documentType, r.documentId, user))) return r;
    const document = await readRequestDocument(db, r.documentType, r.documentId);
    return document ? { ...r, documentNumber: document.number, amount: new Prisma.Decimal(document.amount) } : r;
  }));
}
