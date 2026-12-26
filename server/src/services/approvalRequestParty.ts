/**
 * The party an approver confirms, for a request whose payload does not name one (partyId is resolved by
 * approvalContextLookups.ts): requests about an existing document, and a purchase return, which names
 * only the invoice or STT it comes from.
 */
import type { ApprovalRequest, Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { mayViewRequestDocument, type DocumentReader } from './approvalRequestDocument';

type Db = Prisma.TransactionClient | typeof prisma;
type NameReader = (db: Db, id: string) => Promise<string | null>;

const SUPPLIER = { supplier: { select: { name: true } } } as const;
const CUSTOMER = { customer: { select: { name: true } } } as const;

const invoiceSupplier: NameReader = async (db, id) =>
  (await db.purchaseInvoice.findUnique({ where: { id }, select: SUPPLIER }))?.supplier.name ?? null;
const receiptSupplier: NameReader = async (db, id) =>
  (await db.goodsReceipt.findUnique({ where: { id }, select: SUPPLIER }))?.supplier.name ?? null;

const DOCUMENT_PARTY: Readonly<Record<string, NameReader>> = {
  PurchaseOrder: async (db, id) => (await db.purchaseOrder.findUnique({ where: { id }, select: SUPPLIER }))?.supplier?.name ?? null,
  PurchaseInvoice: invoiceSupplier,
  PurchaseInvoiceRevisePrice: invoiceSupplier,
  PurchaseReturn: async (db, id) => (await db.purchaseReturn.findUnique({ where: { id }, select: SUPPLIER }))?.supplier.name ?? null,
  SalesReturn: async (db, id) => (await db.salesReturn.findUnique({ where: { id }, select: CUSTOMER }))?.customer.name ?? null,
  SalesInvoiceCloseRemainder: async (db, id) => (await db.salesInvoice.findUnique({ where: { id }, select: CUSTOMER }))?.customer.name ?? null,
  DeliveryOrder: async (db, id) => (await db.deliveryOrder.findUnique({ where: { id }, select: CUSTOMER }))?.customer.name ?? null,
  PaymentRequest: async (db, id) => {
    const found = await db.paymentRequest.findUnique({ where: { id }, select: { payeeName: true, party: { select: { name: true } } } });
    return found?.party?.name ?? found?.payeeName ?? null;
  },
};

function returnSourceParty(db: Db, payload: unknown): Promise<string | null> | null {
  const { purchaseInvoiceId, goodsReceiptId } = (payload ?? {}) as { purchaseInvoiceId?: unknown; goodsReceiptId?: unknown };
  if (typeof purchaseInvoiceId === 'string' && purchaseInvoiceId) return invoiceSupplier(db, purchaseInvoiceId);
  return typeof goodsReceiptId === 'string' && goodsReceiptId ? receiptSupplier(db, goodsReceiptId) : null;
}

type PartyRow = Pick<ApprovalRequest, 'documentType' | 'documentId' | 'payload' | 'requestedBy'>;

/** The party of each row of the list, so that requests of the same type can be told apart before one is opened. */
export async function withPartyNames<T extends PartyRow>(db: Db, rows: readonly T[], reader: DocumentReader): Promise<(T & { partyName?: string })[]> {
  const partyIdOf = (row: PartyRow): string | null => {
    const id = (row.payload as { partyId?: unknown } | null)?.partyId;
    return typeof id === 'string' && id ? id : null;
  };
  const ids = [...new Set(rows.map(partyIdOf).filter((id): id is string => id !== null))];
  const parties = ids.length === 0 ? [] : await db.party.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  const names = new Map(parties.map((p) => [p.id, p.name]));
  return Promise.all(rows.map(async (row) => {
    const id = partyIdOf(row);
    const partyName = id ? names.get(id) : await requestPartyName(db, row, reader);
    return partyName ? { ...row, partyName } : row;
  }));
}

/** null: no party, not known, or a requester who may not open the document (as with its figures). */
export async function requestPartyName(
  db: Db, request: Pick<ApprovalRequest, 'documentType' | 'documentId' | 'payload' | 'requestedBy'>, reader: DocumentReader,
): Promise<string | null> {
  const { documentType, documentId } = request;
  if (!documentId) return documentType === 'PurchaseReturn' ? returnSourceParty(db, request.payload) : null;
  if (!Object.hasOwn(DOCUMENT_PARTY, documentType)) return null;
  if (request.requestedBy === reader.userId && !(await mayViewRequestDocument(db, documentType, documentId, reader))) return null;
  return DOCUMENT_PARTY[documentType](db, documentId);
}
