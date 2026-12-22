/**
 * Open invoices of one party on one side (E4-R13, PR-8.P6), for the payment form and the allocation
 * picker: every sales or purchase invoice the party still owes on, with no page limit (the invoice
 * lists cap a page at 50, so a Customer with more open invoices lost some and the form's "balance
 * without an invoice" came out wrong).
 *
 * Open = status Submitted / PartiallyPaid / Overdue and outstanding above OUTSTANDING_TOLERANCE, the
 * filter the payment allocation reads. Ordered oldest first (date, dueDate, invoiceNumber, id): the
 * order the payment form proposes allocations in.
 */
import { Prisma, type PrismaClient } from '@prisma/client';
import { OUTSTANDING_TOLERANCE } from './salesInvoiceStatus';

export const OPEN_INVOICE_SIDES = ['sales', 'purchase'] as const;
export type OpenInvoiceSide = (typeof OPEN_INVOICE_SIDES)[number];

export function isOpenInvoiceSide(value: unknown): value is OpenInvoiceSide {
  return typeof value === 'string' && (OPEN_INVOICE_SIDES as readonly string[]).includes(value);
}

export interface OpenInvoice {
  id: string;
  invoiceNumber: string;
  date: Date;
  dueDate: Date | null;
  grandTotal: Prisma.Decimal;
  outstanding: Prisma.Decimal;
  status: string;
}

type OpenInvoiceDb = {
  salesInvoice: Pick<PrismaClient['salesInvoice'], 'findMany'>;
  purchaseInvoice: Pick<PrismaClient['purchaseInvoice'], 'findMany'>;
};

const OPEN_STATUSES = ['Submitted', 'PartiallyPaid', 'Overdue'] as const;

const SELECT = {
  id: true, invoiceNumber: true, date: true, dueDate: true, grandTotal: true, outstanding: true, status: true,
} as const;

const ORDER_BY = [
  { date: 'asc' as const },
  { dueDate: { sort: 'asc' as const, nulls: 'last' as const } },
  { invoiceNumber: 'asc' as const },
  { id: 'asc' as const },
];

export async function listOpenInvoices(db: OpenInvoiceDb, partyId: string, side: OpenInvoiceSide): Promise<OpenInvoice[]> {
  const where = {
    partyId,
    status: { in: [...OPEN_STATUSES] },
    outstanding: { gt: OUTSTANDING_TOLERANCE },
  };
  return side === 'sales'
    ? db.salesInvoice.findMany({ where, select: SELECT, orderBy: ORDER_BY })
    : db.purchaseInvoice.findMany({ where, select: SELECT, orderBy: ORDER_BY });
}
