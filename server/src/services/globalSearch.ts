/**
 * Global search (GET /api/search): the command palette and the AIRA tool search_global.
 * One query per record type the caller may list (routes/searchScope), then rankHits shares the limit
 * between the types, so many matches of one type never push out the few of another.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import type { SearchScope } from '../routes/searchScope';
import { escapeLike, isInflowPaymentType } from './paymentList';
import { listedWhere, type ViewerCtx } from './paymentRequestRules';
import { paymentRequestViewer } from './paymentRequestViewer';

export interface SearchHit {
  type: string;
  id: string;
  title: string;
  subtitle: string | null;
  url: string;
  /** The document was cancelled. Always false for master data. */
  cancelled: boolean;
}

/** A hit and the number that makes it an exact match (null: the type has no number). */
interface Row {
  number: string | null;
  hit: SearchHit;
}

/** Condition on a type's own number and its other text fields. */
type Match = <F extends string>(number: F, ...others: F[]) => { OR: Array<{ [K in F]?: Prisma.StringFilter }> };

const textFilter = <F extends string>(field: F, filter: Prisma.StringFilter) =>
  ({ [field]: filter }) as { [K in F]?: Prisma.StringFilter };

/** Any of the fields contains `q`. */
const containing = (q: string): Match => (...fields) => ({
  OR: fields.map((field) => textFilter(field, { contains: escapeLike(q), mode: 'insensitive' })),
});

/** The number is `q`, in any letter case. The insensitive filter is an ILIKE, so wildcards are escaped. */
const numbered = (q: string): Match => (number) => ({
  OR: [textFilter(number, { equals: escapeLike(q), mode: 'insensitive' })],
});

interface Source {
  scope: keyof SearchScope;
  find: (match: Match, take: number, viewer: ViewerCtx) => Promise<Row[]>;
}

const NEWEST = [{ date: 'desc' }, { createdAt: 'desc' }] satisfies Array<Record<string, Prisma.SortOrder>>;
const ID_STATUS = { id: true, status: true } as const;
const PARTY_NAME = { select: { name: true } } as const;

const SUBTITLE_LENGTH = 80;

function documentRow(
  type: string,
  url: string,
  doc: { id: string; status: string },
  number: string,
  subtitle: string | null | undefined,
): Row {
  return {
    number,
    hit: { type, id: doc.id, title: number, subtitle: subtitle ?? null, url, cancelled: doc.status.toLowerCase() === 'cancelled' },
  };
}

const masterRow = (type: string, url: string, id: string, title: string, subtitle: string | null, number: string | null): Row => ({
  number,
  hit: { type, id, title, subtitle, url, cancelled: false },
});

/** In the order the types are shown; with more matching types than the limit, the first ones win. */
const SOURCES: readonly Source[] = [
  {
    scope: 'parties',
    find: async (match, take) => (await prisma.party.findMany({
      where: match('name', 'email'), select: { id: true, name: true, partyType: true }, orderBy: { name: 'asc' }, take,
    })).map((p) => masterRow('party', '/parties', p.id, p.name, p.partyType === 'Customer' ? 'Pelanggan' : 'Vendor', null)),
  },
  {
    scope: 'salesInvoices',
    find: async (match, take) => (await prisma.salesInvoice.findMany({
      where: match('invoiceNumber', 'notes'), select: { ...ID_STATUS, invoiceNumber: true, customer: PARTY_NAME }, orderBy: NEWEST, take,
    })).map((i) => documentRow('sales', '/sales', i, i.invoiceNumber, `Penjualan - ${i.customer.name}`)),
  },
  {
    scope: 'purchaseInvoices',
    find: async (match, take) => (await prisma.purchaseInvoice.findMany({
      where: match('invoiceNumber', 'notes'), select: { ...ID_STATUS, invoiceNumber: true, supplier: PARTY_NAME }, orderBy: NEWEST, take,
    })).map((i) => documentRow('purchase', '/purchase', i, i.invoiceNumber, `Pembelian - ${i.supplier.name}`)),
  },
  {
    scope: 'payments',
    find: async (match, take) => (await prisma.payment.findMany({
      where: match('paymentNumber', 'notes'), select: { ...ID_STATUS, paymentNumber: true, paymentType: true }, orderBy: NEWEST, take,
    })).map((p) => documentRow('payment', '/payments', p, p.paymentNumber, isInflowPaymentType(p.paymentType) ? 'Penerimaan' : 'Pengeluaran')),
  },
  {
    scope: 'journals',
    find: async (match, take) => (await prisma.journalEntry.findMany({
      where: match('entryNumber', 'narration'), select: { ...ID_STATUS, entryNumber: true, narration: true }, orderBy: NEWEST, take,
    })).map((j) => documentRow('journal', '/gl', j, j.entryNumber, j.narration?.substring(0, 50))),
  },
  {
    scope: 'accounts',
    find: async (match, take) => (await prisma.account.findMany({
      where: match('accountNumber', 'name'), select: { id: true, name: true, accountNumber: true }, orderBy: { accountNumber: 'asc' }, take,
    })).map((a) => masterRow('account', '/coa', a.id, `${a.accountNumber} ${a.name}`, 'Akun', a.accountNumber)),
  },
  {
    scope: 'items',
    find: async (match, take) => (await prisma.inventoryItem.findMany({
      where: match('code', 'name'), select: { id: true, code: true, name: true }, orderBy: { name: 'asc' }, take,
    })).map((i) => masterRow('item', '/inventory', i.id, `${i.code} ${i.name}`, null, i.code)),
  },
  {
    scope: 'salesOrders',
    find: async (match, take) => (await prisma.salesOrder.findMany({
      where: match('soNumber', 'customerRefNo', 'notes'), select: { ...ID_STATUS, soNumber: true, customer: PARTY_NAME }, orderBy: NEWEST, take,
    })).map((o) => documentRow('sales_order', '/sales-orders', o, o.soNumber, o.customer.name)),
  },
  {
    scope: 'deliveryOrders',
    find: async (match, take) => (await prisma.deliveryOrder.findMany({
      where: match('doNumber', 'notes'), select: { ...ID_STATUS, doNumber: true, customer: PARTY_NAME }, orderBy: NEWEST, take,
    })).map((o) => documentRow('delivery_order', '/delivery-orders', o, o.doNumber, o.customer.name)),
  },
  {
    scope: 'quotations',
    find: async (match, take) => (await prisma.quotation.findMany({
      where: match('quotationNumber', 'notes'), select: { ...ID_STATUS, quotationNumber: true, customer: PARTY_NAME }, orderBy: NEWEST, take,
    })).map((q) => documentRow('quotation', '/quotations', q, q.quotationNumber, q.customer.name)),
  },
  {
    scope: 'salesReturns',
    find: async (match, take) => (await prisma.salesReturn.findMany({
      where: match('returnNumber', 'notes'), select: { ...ID_STATUS, returnNumber: true, customer: PARTY_NAME }, orderBy: NEWEST, take,
    })).map((r) => documentRow('sales_return', '/sales-returns', r, r.returnNumber, r.customer.name)),
  },
  {
    scope: 'purchaseOrders',
    find: async (match, take) => (await prisma.purchaseOrder.findMany({
      where: match('poNumber', 'notes'), select: { ...ID_STATUS, poNumber: true, supplier: PARTY_NAME }, orderBy: NEWEST, take,
    })).map((o) => documentRow('purchase_order', '/purchase-orders', o, o.poNumber, o.supplier?.name)),
  },
  {
    scope: 'goodsReceipts',
    find: async (match, take) => (await prisma.goodsReceipt.findMany({
      // Backfilled receipts stay out, as in the receipt list (services/goodsReceiptList).
      where: { ...match('sttNumber', 'notes'), isLegacyBackfill: false },
      select: { ...ID_STATUS, sttNumber: true, supplier: PARTY_NAME }, orderBy: NEWEST, take,
    })).map((r) => documentRow('goods_receipt', '/goods-receipts', r, r.sttNumber, r.supplier.name)),
  },
  {
    scope: 'purchaseReturns',
    find: async (match, take) => (await prisma.purchaseReturn.findMany({
      where: match('returnNumber', 'notes'), select: { ...ID_STATUS, returnNumber: true, supplier: PARTY_NAME }, orderBy: NEWEST, take,
    })).map((r) => documentRow('purchase_return', '/purchase-returns', r, r.returnNumber, r.supplier.name)),
  },
  {
    scope: 'paymentRequests',
    find: async (match, take, viewer) => (await prisma.paymentRequest.findMany({
      where: { AND: [listedWhere(viewer), match('number', 'purpose', 'payeeName')] },
      select: { ...ID_STATUS, number: true, payeeName: true, purpose: true }, orderBy: { createdAt: 'desc' }, take,
    })).map((r) => documentRow('payment_request', `/payment-requests/${r.id}`, r, r.number, `${r.payeeName} - ${r.purpose}`.slice(0, SUBTITLE_LENGTH))),
  },
];

const hasNumber = (row: Row, q: string): boolean => row.number?.toLowerCase() === q.toLowerCase();

/** Matches of one type, newest or first by name; the record numbered `q` is always among them. */
async function searchSource(source: Source, q: string, limit: number, viewer: ViewerCtx): Promise<Row[]> {
  const rows = await source.find(containing(q), limit, viewer);
  if (rows.length < limit || rows.some((row) => row.number === null || hasNumber(row, q))) return rows;
  return [...(await source.find(numbered(q), 1, viewer)), ...rows];
}

/**
 * Picks `limit` rows from the groups: records numbered `q`, then one of each group in turn until the
 * limit is full, so what a small group leaves is shared by the rest. The rows of a group stay together.
 */
export function rankHits(groups: ReadonlyArray<readonly Row[]>, q: string, limit: number): SearchHit[] {
  const ranked = groups.flatMap((rows, group) =>
    rows.map((row, position) => ({ hit: row.hit, group, position, after: hasNumber(row, q) ? 0 : 1 })));
  return [...ranked]
    .sort((a, b) => a.after - b.after || a.position - b.position || a.group - b.group)
    .slice(0, limit)
    .sort((a, b) => a.after - b.after || a.group - b.group || a.position - b.position)
    .map(({ hit }) => hit);
}

/** Search every type in `scope`. At most `limit` rows in total. */
export async function globalSearch(
  user: { userId: string; role: string },
  scope: SearchScope,
  q: string,
  limit: number,
): Promise<SearchHit[]> {
  const viewer = await paymentRequestViewer(user);
  const groups = await Promise.all(
    SOURCES.filter((source) => scope[source.scope]).map((source) => searchSource(source, q, limit, viewer)),
  );
  return rankHits(groups, q, limit);
}
