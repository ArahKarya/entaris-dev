// A payment request that pays a purchase invoice (E8-R10, plan step 10 PR-10.P5b). The invoice already
// booked the expense and the payable, so the request has no expense lines: it names the invoice and an
// amount, and Finance's payment is a Payment of type Pay allocated to that invoice (submitPaymentInTx).
// The Payment owns the journal; it is cancelled from the request only (services/paymentCancel.ts).

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { submitPaymentInTx } from '../paymentSubmit';
import { OUTSTANDING_TOLERANCE } from '../salesInvoiceStatus';

type Tx = Prisma.TransactionClient;

/** Error code: only a request of a VENDOR_PAYMENT type, paid to the invoice's Supplier and without expense lines, pays an invoice. */
export const PR_INVOICE_REQUEST_INVALID = 'PR_INVOICE_REQUEST_INVALID';
/** Error code (403): the user may not see purchase invoices. */
export const PR_INVOICE_FORBIDDEN = 'PR_INVOICE_FORBIDDEN';
/** Error code: the invoice is a draft, cancelled or settled. */
export const PR_INVOICE_NOT_OPEN = 'PR_INVOICE_NOT_OPEN';
/** Error code: the request asks for more than the invoice still owes. */
export const PR_INVOICE_OVER_OUTSTANDING = 'PR_INVOICE_OVER_OUTSTANDING';

const OPEN_STATUSES: readonly string[] = ['Submitted', 'PartiallyPaid', 'Overdue'];
/** Requests that still ask for a payment; a draft does not yet. */
const WAITING_STATUSES = ['SUBMITTED', 'PENDING_FINANCE', 'PENDING_DIRECTOR', 'APPROVED', 'REVISION'];

async function openInvoice(tx: Tx, invoiceId: string, amount: Decimal) {
  const invoice = await tx.purchaseInvoice.findUnique({
    where: { id: invoiceId },
    select: { id: true, invoiceNumber: true, partyId: true, status: true, outstanding: true },
  });
  if (!invoice) throw new BusinessError('Invoice Pembelian tidak ditemukan.', PR_INVOICE_NOT_OPEN);
  const outstanding = new Decimal(invoice.outstanding.toString());
  if (!OPEN_STATUSES.includes(invoice.status) || outstanding.lte(OUTSTANDING_TOLERANCE)) {
    throw new BusinessError(`Invoice Pembelian ${invoice.invoiceNumber} sudah lunas atau tidak terbuka, jadi tidak bisa dibayar lewat pengajuan.`, PR_INVOICE_NOT_OPEN);
  }
  if (amount.gt(outstanding)) {
    throw new BusinessError(
      `Nominal pengajuan Rp ${amount.toFixed(2)} melebihi sisa Invoice Pembelian ${invoice.invoiceNumber} (Rp ${outstanding.toFixed(2)}).`,
      PR_INVOICE_OVER_OUTSTANDING,
    );
  }
  return invoice;
}

/** The request columns of a draft that pays an invoice, once the invoice, Supplier and amount fit. */
export async function invoiceRequestHeader(
  tx: Tx,
  input: { purchaseInvoiceId: string; invoiceAmount?: number | null; payeeKind: string; partyId?: string | null; lines: readonly unknown[] },
  kind: string,
): Promise<{ purchaseInvoiceId: string; totalAmount: string }> {
  if (kind !== 'VENDOR_PAYMENT') {
    throw new BusinessError('Bayar Invoice Pembelian hanya untuk jenis pengajuan pembayaran supplier.', PR_INVOICE_REQUEST_INVALID);
  }
  if (input.lines.length > 0) {
    throw new BusinessError('Pengajuan yang membayar Invoice Pembelian tidak memakai rincian biaya: bebannya sudah dibukukan di Invoice.', PR_INVOICE_REQUEST_INVALID);
  }
  const amount = new Decimal(input.invoiceAmount ?? 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (!amount.gt(0)) throw new BusinessError('Isi nominal yang dibayar untuk Invoice Pembelian ini.', PR_INVOICE_REQUEST_INVALID);
  const invoice = await openInvoice(tx, input.purchaseInvoiceId, amount);
  if (input.payeeKind !== 'VENDOR' || input.partyId !== invoice.partyId) {
    throw new BusinessError(`Invoice Pembelian ${invoice.invoiceNumber} bukan milik Supplier penerima pengajuan ini.`, PR_INVOICE_REQUEST_INVALID);
  }
  return { purchaseInvoiceId: invoice.id, totalAmount: amount.toFixed(2) };
}

interface InvoiceRequest {
  id: string;
  number: string;
  status: string;
  purpose: string;
  purchaseInvoiceId: string | null;
  totalAmount: { toString(): string };
}

/** Refuses a submission or a Finance approval once the invoice no longer owes the requested amount. */
export async function assertInvoiceStillOwed(tx: Tx, pr: InvoiceRequest): Promise<void> {
  if (pr.purchaseInvoiceId) await openInvoice(tx, pr.purchaseInvoiceId, new Decimal(pr.totalAmount.toString()));
}

/** Other requests waiting to pay the same invoice: allowed (it may be paid in parts), but worth knowing. */
export async function invoiceRequestWarnings(db: Tx, pr: InvoiceRequest): Promise<string[]> {
  if (!pr.purchaseInvoiceId || ['PAID', 'REJECTED', 'CANCELLED'].includes(pr.status)) return [];
  const others = await db.paymentRequest.findMany({
    where: { purchaseInvoiceId: pr.purchaseInvoiceId, id: { not: pr.id }, status: { in: WAITING_STATUSES } },
    select: { number: true },
    orderBy: { number: 'asc' },
  });
  return others.length === 0 ? [] : [`Invoice Pembelian yang sama juga diajukan di ${others.map((o) => o.number).join(', ')}.`];
}

/**
 * Pays the invoice: DR payable / CR cash or bank through a Pay allocated to this invoice alone. The
 * caller holds the request row (lock order: a document of its own before the invoices). What the
 * invoice owes is checked again under its lock by the allocation.
 */
export async function submitInvoicePaymentInTx(
  tx: Tx,
  pr: InvoiceRequest & { purchaseInvoiceId: string },
  input: { cashAccountId: string; paymentDate: string; reference?: string | null },
  userId: string,
) {
  const amount = new Decimal(pr.totalAmount.toString());
  const invoice = await openInvoice(tx, pr.purchaseInvoiceId, amount);
  const { payment } = await submitPaymentInTx(tx, {
    date: input.paymentDate,
    partyId: invoice.partyId,
    paymentType: 'Pay',
    accountId: input.cashAccountId,
    amount: amount.toNumber(),
    referenceNo: input.reference || null,
    notes: `Pengajuan ${pr.number}: ${pr.purpose}`.slice(0, 250),
    allocations: [{ invoiceType: 'PurchaseInvoice', invoiceId: invoice.id, amount }],
  }, userId);
  const { journalEntry } = await tx.payment.findUniqueOrThrow({
    where: { id: payment.id },
    select: { journalEntry: { select: { id: true, entryNumber: true } } },
  });
  return { payment, journal: journalEntry! };
}

/**
 * Takes deleted invoices and payments (old dummy data only) off the requests that name them; both keys
 * are RESTRICT. The request keeps its number and history. An open or paid one is cancelled: it has no
 * expense lines, so without its invoice there is nothing left to pay.
 */
export async function releaseDeletedInvoicesInTx(
  tx: Tx,
  deleted: { invoiceIds: readonly string[]; paymentIds: readonly string[] },
  actorId: string,
): Promise<void> {
  const released = await tx.paymentRequest.updateManyAndReturn({
    where: { OR: [{ purchaseInvoiceId: { in: [...deleted.invoiceIds] } }, { paymentId: { in: [...deleted.paymentIds] } }] },
    data: { purchaseInvoiceId: null, paymentId: null },
    select: { id: true, status: true },
  });
  const live = released.filter((r) => r.status !== 'REJECTED' && r.status !== 'CANCELLED');
  if (live.length === 0) return;
  const note = 'Invoice Pembelian dummy di pengajuan ini dihapus lewat Hapus data dummy.';
  await tx.paymentRequest.updateMany({
    where: { id: { in: live.map((r) => r.id) } },
    data: {
      status: 'CANCELLED', cancelledAt: new Date(), lastNote: note,
      paidAt: null, paidById: null, paymentDate: null, cashAccountId: null, paymentReference: null,
    },
  });
  await tx.paymentRequestHistory.createMany({
    data: live.map((r) => ({ paymentRequestId: r.id, action: 'CANCEL', actorId, fromStatus: r.status, toStatus: 'CANCELLED', note })),
  });
}
