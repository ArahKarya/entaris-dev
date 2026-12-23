// Vendor bills on payment requests (E8-R10, plan step 10 PR-10.P4, open question #16): the Supplier's
// invoice number, used once per Supplier among live requests, and the purchase invoices still open that
// may be the same bill. The requester only gets a warning; Finance cannot approve or pay before
// confirming, with a reason, that the request is another bill.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { addDays, businessDayOf, businessDayRange } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { isAdvanceKind } from '../paymentRequestRules';

type Tx = Prisma.TransactionClient;

/** Error code (409): open purchase invoices look like this bill and Finance has not confirmed them. */
export const VENDOR_BILL_DUPLICATE = 'VENDOR_BILL_DUPLICATE';
/** Error code: another live request of the Supplier has this invoice number. */
export const VENDOR_INVOICE_NO_USED = 'VENDOR_INVOICE_NO_USED';
/** Error code: a vendor payment is submitted without the Supplier's invoice number. */
export const VENDOR_INVOICE_NO_REQUIRED = 'VENDOR_INVOICE_NO_REQUIRED';
/** Error code: a vendor payment is submitted with an employee as payee. */
export const VENDOR_PAYEE_REQUIRED = 'VENDOR_PAYEE_REQUIRED';

/** Two amounts this close (share of the larger one) may be the same bill. */
const AMOUNT_TOLERANCE = 0.01;
/** Days between the bill and the purchase invoice, either way. */
const MAX_DAYS_APART = 60;

const INVOICE_SEPARATOR = ', ';

/** Whether the request pays a bill of a Supplier; advances and trips have none yet. */
export const isVendorBill = (payeeKind: string, kind: string): boolean => payeeKind === 'VENDOR' && !isAdvanceKind(kind);

export interface VendorBillRequest {
  id: string;
  number: string;
  status: string;
  payeeKind: string;
  partyId: string | null;
  totalAmount: { toString(): string };
  submittedAt: Date | null;
  createdAt: Date;
  duplicateAckInvoices: string | null;
  /** The request pays this purchase invoice itself. */
  purchaseInvoiceId: string | null;
  type: { kind: string };
}

export interface VendorBillMatch {
  id: string;
  invoiceNumber: string;
  /** Business day, YYYY-MM-DD. */
  date: string;
  grandTotal: string;
  outstanding: string;
}

export function isSimilarAmount(a: Decimal.Value, b: Decimal.Value): boolean {
  const [x, y] = [new Decimal(a), new Decimal(b)];
  return x.minus(y).abs().lte(Decimal.max(x, y).times(AMOUNT_TOLERANCE));
}

/**
 * First and last expense day: one bill may cover several months. An older request without dates counts
 * from the day it was submitted.
 */
async function billDays(db: Tx, pr: VendorBillRequest): Promise<{ first: string; last: string }> {
  const lines = await db.paymentRequestLine.findMany({ where: { paymentRequestId: pr.id }, select: { expenseDate: true } });
  const days = lines.flatMap((l) => (l.expenseDate ? [businessDayOf(l.expenseDate)] : [])).sort();
  const [first, last] = [days[0], days.at(-1)];
  if (first && last) return { first, last };
  const submitted = businessDayOf(pr.submittedAt ?? pr.createdAt);
  return { first: submitted, last: submitted };
}

const confirmedInvoices = (pr: VendorBillRequest): string[] => pr.duplicateAckInvoices?.split(INVOICE_SEPARATOR) ?? [];

/** The request can still be stopped: it is not paid, rejected or cancelled. */
const isUnpaid = (status: string): boolean => !['PAID', 'REJECTED', 'CANCELLED'].includes(status);

/**
 * Open purchase invoices of the same Supplier within 1% of the request, by their total or by what is
 * left to pay, and dated from 60 days before its first expense day to 60 days after its last one,
 * without the ones Finance confirmed already. None for a request that pays an invoice: it books no
 * second expense.
 */
export async function unconfirmedVendorBills(db: Tx, pr: VendorBillRequest): Promise<VendorBillMatch[]> {
  if (!pr.partyId || pr.purchaseInvoiceId || !isVendorBill(pr.payeeKind, pr.type.kind) || !isUnpaid(pr.status)) return [];
  const { first, last } = await billDays(db, pr);
  const invoices = await db.purchaseInvoice.findMany({
    where: {
      partyId: pr.partyId,
      status: { notIn: ['Draft', 'Cancelled'] },
      outstanding: { gt: 0 },
      invoiceNumber: { notIn: confirmedInvoices(pr) },
      date: { gte: businessDayRange(addDays(first, -MAX_DAYS_APART)).gte, lt: businessDayRange(addDays(last, MAX_DAYS_APART)).lt },
    },
    select: { id: true, invoiceNumber: true, date: true, grandTotal: true, outstanding: true },
    orderBy: [{ date: 'asc' }, { invoiceNumber: 'asc' }],
  });
  const amount = pr.totalAmount.toString();
  return invoices
    .filter((i) => isSimilarAmount(amount, i.grandTotal.toString()) || isSimilarAmount(amount, i.outstanding.toString()))
    .map((i) => ({
      id: i.id,
      invoiceNumber: i.invoiceNumber,
      date: businessDayOf(i.date),
      grandTotal: i.grandTotal.toFixed(2),
      outstanding: i.outstanding.toFixed(2),
    }));
}

const numbersOf = (bills: readonly VendorBillMatch[]): string => bills.map((b) => b.invoiceNumber).join(INVOICE_SEPARATOR);

export const vendorBillWarnings = (bills: readonly VendorBillMatch[]): string[] =>
  bills.length === 0
    ? []
    : [`Mungkin tagihan ganda: Supplier ini punya Invoice Pembelian terbuka dengan nominal dan tanggal yang mirip (${numbersOf(bills)}). Keuangan harus mengonfirmasi dengan alasan sebelum menyetujui atau membayar.`];

export interface VendorBillAck {
  /** Request columns to write with the status change. */
  data: { duplicateAckInvoices: string; duplicateAckReason: string; duplicateAckBy: string; duplicateAckAt: Date };
  /** Note of the history row. */
  note: string;
}

/**
 * Gate before Finance approves or pays. Null when nothing is open to confirm; otherwise the
 * confirmation to store. It has to name every open match: an invoice posted after Finance looked is
 * refused, not confirmed unseen.
 */
export async function confirmVendorBills(
  tx: Tx,
  pr: VendorBillRequest,
  input: { duplicateReason?: string | null; duplicateInvoices?: readonly string[] },
  ctx: { actorId: string; now: Date },
): Promise<VendorBillAck | null> {
  const open = await unconfirmedVendorBills(tx, pr);
  if (open.length === 0) return null;
  const reason = input.duplicateReason?.trim();
  if (!reason || open.some((b) => !input.duplicateInvoices?.includes(b.invoiceNumber))) {
    throw new BusinessError(
      `Pengajuan ${pr.number} mungkin tagihan ganda dari Invoice Pembelian yang masih terbuka: ${numbersOf(open)}. Periksa, lalu konfirmasi dengan alasan bila tagihannya memang berbeda.`,
      VENDOR_BILL_DUPLICATE,
      409,
    );
  }
  return {
    data: {
      duplicateAckInvoices: [...confirmedInvoices(pr), ...open.map((b) => b.invoiceNumber)].join(INVOICE_SEPARATOR),
      duplicateAckReason: reason,
      duplicateAckBy: ctx.actorId,
      duplicateAckAt: ctx.now,
    },
    note: `${numbersOf(open)}: ${reason}`,
  };
}

/** A submitted vendor payment names its Supplier and the Supplier's invoice number or the purchase invoice; drafts may lack both. */
export function assertVendorBill(pr: { payeeKind: string; partyId: string | null; vendorInvoiceNo: string | null; purchaseInvoiceId: string | null; type: { kind: string } }): void {
  if (pr.type.kind !== 'VENDOR_PAYMENT') return;
  if (pr.payeeKind !== 'VENDOR' || !pr.partyId) {
    throw new BusinessError('Pembayaran supplier harus dibayarkan ke Supplier. Pilih Supplier penerimanya sebelum mengajukan.', VENDOR_PAYEE_REQUIRED);
  }
  if (!pr.vendorInvoiceNo && !pr.purchaseInvoiceId) {
    throw new BusinessError('Nomor tagihan Supplier belum diisi. Isi nomor yang tertulis di tagihannya sebelum mengajukan.', VENDOR_INVOICE_NO_REQUIRED);
  }
}

/** Refuses a number another live request of the Supplier has, ignoring case. The unique index decides a race. */
export async function assertVendorInvoiceNoFree(tx: Tx, input: { partyId: string | null; vendorInvoiceNo: string | null }, requestId: string | null): Promise<void> {
  if (!input.partyId || !input.vendorInvoiceNo) return;
  const [taken] = await tx.$queryRaw<Array<{ number: string }>>`
    SELECT number FROM payment_requests
     WHERE party_id = ${input.partyId} AND lower(vendor_invoice_no) = lower(${input.vendorInvoiceNo})
       AND status NOT IN ('CANCELLED', 'REJECTED') AND id IS DISTINCT FROM ${requestId}
     LIMIT 1`;
  if (taken) {
    throw new BusinessError(`Nomor tagihan ${input.vendorInvoiceNo} dari Supplier ini sudah dipakai di pengajuan ${taken.number}.`, VENDOR_INVOICE_NO_USED);
  }
}

/** The unique index refused a number another request took at the same moment: the same answer as the check. */
export function asInvoiceNoConflict(error: unknown): unknown {
  const e = error as { code?: string; message?: string; meta?: unknown } | null;
  const taken = e?.code === 'P2002' && `${e.message ?? ''}${JSON.stringify(e.meta ?? null)}`.includes('vendor_invoice_no');
  return taken ? new BusinessError('Nomor tagihan ini baru saja dipakai pengajuan lain untuk Supplier yang sama.', VENDOR_INVOICE_NO_USED) : error;
}
