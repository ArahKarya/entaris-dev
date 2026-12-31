/**
 * What tells one request from another before it is opened: the party, for a request whose payload does not
 * name one (partyId is resolved by approvalContextLookups.ts), and the date of the document it is about.
 * That is a request about an existing document, or a return, which names only the invoice (or STT, or Surat Jalan) it comes from.
 */
import type { ApprovalRequest, Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { businessDayOf } from '../utils/businessDate';
import { mayViewRequestDocument, type DocumentReader } from './approvalRequestDocument';

type Db = Prisma.TransactionClient | typeof prisma;
interface DocumentFacts { party: string | null; date: Date | null }
type FactsReader = (db: Db, id: string) => Promise<DocumentFacts | null>;

const SUPPLIER = { date: true, supplier: { select: { name: true } } } as const;
const CUSTOMER = { date: true, customer: { select: { name: true } } } as const;
const ofSupplier = (d: { date: Date; supplier: { name: string } | null } | null): DocumentFacts | null => d && { party: d.supplier?.name ?? null, date: d.date };
const ofCustomer = (d: { date: Date; customer: { name: string } | null } | null): DocumentFacts | null => d && { party: d.customer?.name ?? null, date: d.date };

const invoice: FactsReader = async (db, id) => ofSupplier(await db.purchaseInvoice.findUnique({ where: { id }, select: SUPPLIER }));
const salesInvoice: FactsReader = async (db, id) => ofCustomer(await db.salesInvoice.findUnique({ where: { id }, select: CUSTOMER }));
const receipt: FactsReader = async (db, id) => ofSupplier(await db.goodsReceipt.findUnique({ where: { id }, select: SUPPLIER }));
const deliveryOrder: FactsReader = async (db, id) => ofCustomer(await db.deliveryOrder.findUnique({ where: { id }, select: CUSTOMER }));
const productionRun: FactsReader = async (db, id) => {
  const run = await db.productionRun.findUnique({ where: { id }, select: { date: true } });
  return run && { party: null, date: run.date };
};

const DOCUMENT_FACTS: Readonly<Record<string, FactsReader>> = {
  PurchaseOrder: async (db, id) => ofSupplier(await db.purchaseOrder.findUnique({ where: { id }, select: SUPPLIER })),
  PurchaseInvoice: invoice,
  PurchaseInvoiceRevisePrice: invoice,
  PurchaseReturn: async (db, id) => ofSupplier(await db.purchaseReturn.findUnique({ where: { id }, select: SUPPLIER })),
  ProductionRun: productionRun,
  ProductionRunEdit: productionRun,
  SalesReturn: async (db, id) => ofCustomer(await db.salesReturn.findUnique({ where: { id }, select: CUSTOMER })),
  SalesInvoiceCloseRemainder: salesInvoice,
  DeliveryOrder: deliveryOrder,
  DeliveryOrderCloseRemainder: deliveryOrder,
  StockOpname: async (db, id) => {
    const count = await db.stockOpname.findUnique({ where: { id }, select: { date: true } });
    return count && { party: null, date: count.date };
  },
  // It has no document date, only days it is to be paid or travelled on.
  PaymentRequest: async (db, id) => {
    const found = await db.paymentRequest.findUnique({ where: { id }, select: { payeeName: true, party: { select: { name: true } } } });
    return found && { party: found.party?.name ?? found.payeeName ?? null, date: null };
  },
};

/** Per type, the payload fields that name the document it comes from; the first one filled in counts. */
const SOURCE_FACTS: Readonly<Record<string, readonly (readonly [field: string, read: FactsReader])[]>> = {
  PurchaseReturn: [['purchaseInvoiceId', invoice], ['goodsReceiptId', receipt]],
  SalesReturn: [['salesInvoiceId', salesInvoice], ['deliveryOrderId', deliveryOrder]],
};

type PartyRow = Pick<ApprovalRequest, 'documentType' | 'documentId' | 'payload' | 'requestedBy'>;

/** null: no document, one that is not known, or a requester who may not open it (as with its figures). */
async function documentFacts(db: Db, request: PartyRow, reader: DocumentReader): Promise<DocumentFacts | null> {
  const { documentType, documentId } = request;
  if (!documentId || !Object.hasOwn(DOCUMENT_FACTS, documentType)) return null;
  if (request.requestedBy === reader.userId && !(await mayViewRequestDocument(db, documentType, documentId, reader))) return null;
  return DOCUMENT_FACTS[documentType](db, documentId);
}

async function partyWithoutDocument(db: Db, { documentType, documentId, payload }: PartyRow): Promise<string | null> {
  if (documentId || !Object.hasOwn(SOURCE_FACTS, documentType)) return null;
  const named = (payload ?? {}) as Record<string, unknown>;
  for (const [field, read] of SOURCE_FACTS[documentType]) {
    const id = named[field];
    if (typeof id === 'string' && id) return (await read(db, id))?.party ?? null;
  }
  return null;
}

/** Party and document date (YYYY-MM-DD) of each row of the list, so that requests of the same type can be told apart before one is opened. */
export async function withPartyAndDate<T extends PartyRow>(db: Db, rows: readonly T[], reader: DocumentReader): Promise<(T & { partyName?: string; documentDate?: string })[]> {
  const partyIdOf = (row: PartyRow): string | null => {
    const id = (row.payload as { partyId?: unknown } | null)?.partyId;
    return typeof id === 'string' && id ? id : null;
  };
  const ids = [...new Set(rows.map(partyIdOf).filter((id): id is string => id !== null))];
  const parties = ids.length === 0 ? [] : await db.party.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  const names = new Map(parties.map((p) => [p.id, p.name]));
  return Promise.all(rows.map(async (row) => {
    const id = partyIdOf(row);
    const facts = await documentFacts(db, row, reader);
    const partyName = id ? names.get(id) : facts?.party ?? await partyWithoutDocument(db, row);
    return { ...row, ...(partyName ? { partyName } : {}), ...(facts?.date ? { documentDate: businessDayOf(facts.date) } : {}) };
  }));
}

/** The party of one request, see withPartyAndDate. */
export async function requestPartyName(db: Db, request: PartyRow, reader: DocumentReader): Promise<string | null> {
  return (await documentFacts(db, request, reader))?.party ?? partyWithoutDocument(db, request);
}
