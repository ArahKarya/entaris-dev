/**
 * The documents a return can come from, for the forms of Retur Penjualan and Retur Pembelian: found by
 * number or party over the whole history, and readable with the right to make the return itself. The
 * invoice and STT lists need rights of their own, which not every role that returns goods has.
 */
import type { InvoiceStatus, Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { firstString, parseListPaging } from '../utils/listQuery';
import { buildGoodsReceiptWhere } from './goodsReceiptList';

type Db = Prisma.TransactionClient | typeof prisma;
type Query = Record<string, unknown>;

export interface ReturnSource {
  id: string;
  number: string;
  date: Date;
  /** null for an STT: only those with something left to bill are listed. */
  status: InvoiceStatus | null;
  party: { id: string; name: string };
}
export interface ReturnSourcePage { data: ReturnSource[]; total: number; page: number; limit: number }

const RETURNABLE: InvoiceStatus[] = ['Submitted', 'PartiallyPaid', 'Paid', 'Overdue'];
const PAGING = { defaultLimit: 50, maxLimit: 200 };
const PARTY = { select: { id: true, name: true } } as const;

/** GET /sales-returns/invoices. */
export async function salesReturnSources(db: Db, query: Query): Promise<ReturnSourcePage> {
  const { page, limit, skip } = parseListPaging(query, PAGING);
  const search = firstString(query.search);
  const where: Prisma.SalesInvoiceWhereInput = {
    status: { in: RETURNABLE },
    ...(search && {
      OR: [
        { invoiceNumber: { contains: search, mode: 'insensitive' } },
        { customer: { name: { contains: search, mode: 'insensitive' } } },
      ],
    }),
  };
  const [rows, total] = await Promise.all([
    db.salesInvoice.findMany({
      where, select: { id: true, invoiceNumber: true, date: true, status: true, customer: PARTY },
      orderBy: [{ date: 'desc' }, { invoiceNumber: 'desc' }], skip, take: limit,
    }),
    db.salesInvoice.count({ where }),
  ]);
  return { data: rows.map(({ invoiceNumber, customer, ...r }) => ({ ...r, number: invoiceNumber, party: customer })), total, page, limit };
}

async function purchaseInvoiceSources(db: Db, query: Query): Promise<ReturnSourcePage> {
  const { page, limit, skip } = parseListPaging(query, PAGING);
  const search = firstString(query.search);
  const where: Prisma.PurchaseInvoiceWhereInput = {
    status: { in: RETURNABLE },
    ...(search && {
      OR: [
        { invoiceNumber: { contains: search, mode: 'insensitive' } },
        { supplier: { name: { contains: search, mode: 'insensitive' } } },
      ],
    }),
  };
  const [rows, total] = await Promise.all([
    db.purchaseInvoice.findMany({
      where, select: { id: true, invoiceNumber: true, date: true, status: true, supplier: PARTY },
      orderBy: [{ date: 'desc' }, { invoiceNumber: 'desc' }], skip, take: limit,
    }),
    db.purchaseInvoice.count({ where }),
  ]);
  return { data: rows.map(({ invoiceNumber, supplier, ...r }) => ({ ...r, number: invoiceNumber, party: supplier })), total, page, limit };
}

/** STT with something left to bill; found also by truck and PO number, as in the STT list. */
async function receiptSources(db: Db, query: Query): Promise<ReturnSourcePage> {
  const { page, limit, skip } = parseListPaging(query, PAGING);
  const filter = buildGoodsReceiptWhere({ status: 'Uninvoiced', search: query.search });
  if (!filter.ok) throw new Error(filter.error);
  const { where } = filter;
  const [rows, total] = await Promise.all([
    db.goodsReceipt.findMany({
      where, select: { id: true, sttNumber: true, date: true, supplier: PARTY },
      orderBy: [{ date: 'desc' }, { sttNumber: 'desc' }], skip, take: limit,
    }),
    db.goodsReceipt.count({ where }),
  ]);
  return { data: rows.map(({ sttNumber, supplier, ...r }) => ({ ...r, status: null, number: sttNumber, party: supplier })), total, page, limit };
}

/** GET /purchase/returns/sources; null for an unknown `kind`. */
export async function purchaseReturnSources(db: Db, query: Query): Promise<ReturnSourcePage | null> {
  const kind = firstString(query.kind) ?? 'invoice';
  if (kind === 'invoice') return purchaseInvoiceSources(db, query);
  return kind === 'receipt' ? receiptSources(db, query) : null;
}
