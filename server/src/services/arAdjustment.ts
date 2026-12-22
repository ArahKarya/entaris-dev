// Receivable adjustments (Penyesuaian Piutang, ARJ-YYYYMM-NNNN, E4-R15, plan step 8 PR-8.P8).
// "Tutup sisa" closes a small remainder of a sales invoice that the Customer will not pay (bank
// charges, rounding): one ar_adjustments row of kind SmallBalance and its journal
// JV-ARJ-… = DR ROUNDING_ACCOUNT / CR AR (Customer), posted through postJournal as SYSTEM_DOC.
//   - the amount is the whole outstanding, read under the AR -> invoice locks, and at most the
//     company limit (company_settings.small_balance_limit, default Rp 10.000, owner decision #15);
//   - the invoice outstanding moves through setSalesInvoiceOutstandingInTx only, so its status
//     follows (Paid after a close, back to PartiallyPaid after the cancel);
//   - lock order (stockLocks.ts header, "Tutup sisa / batalnya"): AR -> sales invoice -> ARJ number
//     -> other accounts (postJournal), the same for the cancel;
//   - while an adjustment is active the invoice cannot be cancelled (INVOICE_HAS_AR_ADJUSTMENT) or
//     returned (SALES_RETURN_HAS_AR_ADJUSTMENT): both read it under the same locks. Without the first,
//     pay -> close -> cancel payment -> cancel invoice would void the invoice journal and leave the
//     adjustment's AR credit behind, with the AR GL below the subledger.
//   - a role without approval.bypass only queues the close (SalesInvoiceCloseRemainder,
//     services/arAdjustmentApproval.ts): it is a new financial action on an existing document. The
//     queue stores the outstanding it saw, and the approval closes only that amount;
//   - the close is dated no earlier than the last settlement that left the remainder.
// The adjustment is a document, not a manual party adjustment (services/ledger/partyAdjustments.ts):
// the subledger already follows the lower outstanding, so the AR checks stay as they are.

import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { businessDayOf, businessToday } from '../utils/businessDate';
import { claimCancel, type CancelTrail } from '../utils/cancelClaim';
import { generateDocumentNumber } from '../utils/documentNumber';
import { assertPeriodOpen } from '../utils/periodGuard';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { cancelJournalsInTx } from './ledger/cancelJournals';
import { sourceKeys } from './ledger/journalSource';
import { postJournal } from './ledger/postJournal';
import { lockArThenSalesInvoiceInTx, setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
import { mappedAccount, systemAccounts } from './systemAccounts';

type Tx = Prisma.TransactionClient;
type Db = Tx | { companySettings: Tx['companySettings'] };

/** Default limit of one small-balance close when no company settings row exists (owner decision #15). */
export const DEFAULT_SMALL_BALANCE_LIMIT = new Decimal(10000);

/** Error code: the invoice has nothing left to close (Draft, Cancelled, or outstanding 0). */
export const AR_ADJUSTMENT_NOTHING_OPEN = 'AR_ADJUSTMENT_NOTHING_OPEN';
/** Error code: the outstanding is above company_settings.small_balance_limit. */
export const AR_ADJUSTMENT_ABOVE_LIMIT = 'AR_ADJUSTMENT_ABOVE_LIMIT';
/** Error code: the amount the caller saw is no longer the outstanding (a payment moved it). */
export const AR_ADJUSTMENT_AMOUNT_CHANGED = 'AR_ADJUSTMENT_AMOUNT_CHANGED';
/** Error code: the date is before the invoice date or after the business day today. */
export const AR_ADJUSTMENT_DATE_RANGE = 'AR_ADJUSTMENT_DATE_RANGE';
/** Error code: ROUNDING_ACCOUNT is the Inventory Variance account too (owner decision #15). */
export const AR_ADJUSTMENT_ROUNDING_SHARED = 'AR_ADJUSTMENT_ROUNDING_SHARED';
/** Error code: the adjustment is missing or belongs to another invoice. */
export const AR_ADJUSTMENT_NOT_FOUND = 'AR_ADJUSTMENT_NOT_FOUND';
/** Error code: the sales invoice cancel is refused while an adjustment is active. */
export const INVOICE_HAS_AR_ADJUSTMENT = 'INVOICE_HAS_AR_ADJUSTMENT';
/** Error code: the sales return submit is refused while an adjustment is active (plan §2.10). */
export const SALES_RETURN_HAS_AR_ADJUSTMENT = 'SALES_RETURN_HAS_AR_ADJUSTMENT';

export interface CloseRemainderInput {
  /** YYYY-MM-DD business day; default today. */
  date?: string;
  /** The outstanding the caller saw; refused when the invoice now owes something else. */
  amount?: Decimal.Value;
  reason?: string | null;
}

/** The largest remainder one close may take (company settings, default Rp 10.000). */
export async function smallBalanceLimitOf(db: Db): Promise<Decimal> {
  const row = await db.companySettings.findUnique({ where: { slug: 'default' }, select: { smallBalanceLimit: true } });
  return row ? new Decimal(row.smallBalanceLimit.toString()) : DEFAULT_SMALL_BALANCE_LIMIT;
}

/** Numbers of the adjustments of an invoice that are not cancelled, in number order. */
export async function activeArAdjustmentNumbers(tx: Tx, salesInvoiceId: string): Promise<string[]> {
  const rows = await tx.arAdjustment.findMany({
    where: { salesInvoiceId, status: { not: 'Cancelled' } },
    select: { adjustmentNumber: true },
    orderBy: { adjustmentNumber: 'asc' },
  });
  return rows.map((r) => r.adjustmentNumber);
}

/**
 * Refuses with `code` while the invoice has an active adjustment. Call it under the AR -> invoice
 * locks (the close and its cancel take them), so a close racing the caller is either seen or waits.
 */
export async function assertNoActiveArAdjustment(
  tx: Tx,
  invoice: { id: string; invoiceNumber: string },
  code: typeof INVOICE_HAS_AR_ADJUSTMENT | typeof SALES_RETURN_HAS_AR_ADJUSTMENT,
): Promise<void> {
  const numbers = await activeArAdjustmentNumbers(tx, invoice.id);
  if (numbers.length === 0) return;
  const list = numbers.join(', ');
  throw new BusinessError(
    code === INVOICE_HAS_AR_ADJUSTMENT
      ? `Invoice ${invoice.invoiceNumber} punya penyesuaian piutang aktif (${list}), jadi tidak bisa dibatalkan. Batalkan penyesuaiannya dulu.`
      : `Invoice ${invoice.invoiceNumber} punya penyesuaian piutang aktif (${list}), jadi tidak bisa diretur. Batalkan penyesuaiannya dulu.`,
    code,
  );
}

/**
 * The last business day a settlement of the invoice is dated: active payment allocations (their
 * allocation date), active sales returns and active deposit applications. null when none.
 */
export async function lastSettlementDayOf(db: Tx, invoiceId: string): Promise<string | null> {
  const allocation = await db.paymentAllocation.findFirst({
    where: { invoiceType: 'SalesInvoice', invoiceId, isCancelled: false },
    orderBy: { allocationDate: 'desc' }, select: { allocationDate: true },
  });
  const salesReturn = await db.salesReturn.findFirst({
    where: { salesInvoiceId: invoiceId, status: { not: 'Cancelled' } },
    orderBy: { date: 'desc' }, select: { date: true },
  });
  const application = await db.customerDepositApplication.findFirst({
    where: { salesInvoiceId: invoiceId, isCancelled: false },
    orderBy: { appliedAt: 'desc' }, select: { appliedAt: true },
  });
  const days = [allocation?.allocationDate, salesReturn?.date, application?.appliedAt]
    .filter((d): d is Date => d != null)
    .map((d) => businessDayOf(d));
  return days.length ? days.reduce((a, b) => (a > b ? a : b)) : null;
}

/**
 * The business day of the close: default today, never before the invoice, never before the last
 * settlement that left the remainder (the write-off belongs to the period the remainder exists in),
 * never after today.
 */
function closeDay(input: string | undefined, invoice: { invoiceNumber: string; date: Date }, lastSettlementDay: string | null): string {
  const today = businessToday();
  const day = input ?? today;
  const invoiceDay = businessDayOf(invoice.date);
  if (day < invoiceDay) {
    throw new BusinessError(`Tanggal penyesuaian ${day} sebelum tanggal Invoice ${invoice.invoiceNumber} (${invoiceDay}).`, AR_ADJUSTMENT_DATE_RANGE);
  }
  if (lastSettlementDay && day < lastSettlementDay) {
    throw new BusinessError(
      `Tanggal penyesuaian ${day} sebelum pelunasan terakhir Invoice ${invoice.invoiceNumber} (${lastSettlementDay}). Sisa tagihan baru ada sejak tanggal itu.`,
      AR_ADJUSTMENT_DATE_RANGE,
    );
  }
  if (day > today) throw new BusinessError(`Tanggal penyesuaian ${day} melewati hari ini (${today}).`, AR_ADJUSTMENT_DATE_RANGE);
  return day;
}

interface ClosableInvoice {
  id: string;
  invoiceNumber: string;
  date: Date;
  status: string;
  outstanding: Prisma.Decimal | Decimal.Value;
}

/**
 * The one check of a close, shared by the close itself (under the AR -> invoice locks) and the
 * approval queue (no locks; the approval runs the close and checks again). Returns the amount (the
 * whole outstanding) and the business day.
 */
export async function assertRemainderClosable(
  tx: Tx, invoice: ClosableInvoice, input: CloseRemainderInput,
): Promise<{ amount: Decimal; day: string }> {
  const amount = new Decimal(invoice.outstanding.toString());
  if (invoice.status === 'Draft' || invoice.status === 'Cancelled' || amount.lte(0)) {
    throw new BusinessError(`Invoice ${invoice.invoiceNumber} tidak punya sisa tagihan untuk ditutup.`, AR_ADJUSTMENT_NOTHING_OPEN);
  }
  if (input.amount !== undefined && !amount.eq(new Decimal(input.amount))) {
    throw new BusinessError(
      `Sisa tagihan Invoice ${invoice.invoiceNumber} sekarang Rp ${amount.toFixed(2)}, bukan Rp ${new Decimal(input.amount).toFixed(2)}. Muat ulang lalu periksa lagi.`,
      AR_ADJUSTMENT_AMOUNT_CHANGED,
    );
  }
  const limit = await smallBalanceLimitOf(tx);
  if (amount.gt(limit)) {
    throw new BusinessError(
      `Sisa tagihan Invoice ${invoice.invoiceNumber} Rp ${amount.toFixed(2)} melebihi batas tutup sisa Rp ${limit.toFixed(2)}.`,
      AR_ADJUSTMENT_ABOVE_LIMIT,
    );
  }
  const day = closeDay(input.date, invoice, await lastSettlementDayOf(tx, invoice.id));
  return { amount, day };
}

/**
 * ROUNDING_ACCOUNT, refused while it is also the Inventory Variance account (real shrinkage must stay
 * apart). Also used by the project guarantee settlement (services/guarantees/guaranteePosting.ts).
 */
export async function roundingAccount(tx: Tx) {
  const rounding = await mappedAccount(tx, 'ROUNDING_ACCOUNT');
  const shared = await tx.systemAccountMapping.count({ where: { role: 'INVENTORY_VARIANCE', accountId: rounding.id } });
  if (shared > 0) {
    throw new BusinessError(
      `Akun Pembulatan (${rounding.accountNumber} ${rounding.name}) sama dengan akun Selisih Persediaan. Minta akuntan memetakan akun Pembulatan tersendiri di Pengaturan > Akun Sistem.`,
      AR_ADJUSTMENT_ROUNDING_SHARED,
    );
  }
  return rounding;
}

/**
 * Closes the whole outstanding of a sales invoice as a small balance (E4-R15): DR ROUNDING_ACCOUNT /
 * CR AR (Customer) through postJournal, outstanding to 0 (status Paid), one ar_adjustments row.
 * Refused when nothing is open, above the limit, when `amount` is given and differs from the
 * outstanding, or outside [max(invoice date, last settlement), today]. Caller owns the transaction.
 */
export async function closeInvoiceRemainderInTx(tx: Tx, invoiceId: string, input: CloseRemainderInput, userId: string) {
  await lockArThenSalesInvoiceInTx(tx, invoiceId);
  const invoice = await tx.salesInvoice.findUnique({
    where: { id: invoiceId },
    select: { id: true, invoiceNumber: true, date: true, status: true, outstanding: true, partyId: true, customer: { select: { name: true } } },
  });
  if (!invoice) throw new BusinessError('Invoice tidak ditemukan.');
  const { amount, day } = await assertRemainderClosable(tx, invoice, input);
  const date = new Date(day);
  const fiscalYear = await assertPeriodOpen(tx, { date }, 'invoice');
  const rounding = await roundingAccount(tx);
  const ar = await systemAccounts.getAccount('AR');

  const id = randomUUID();
  const adjustmentNumber = await generateDocumentNumber(tx, 'ARJ', date, fiscalYear.id);
  const description = `Tutup sisa ${invoice.invoiceNumber}`;
  const { journal } = await postJournal(tx, {
    date,
    narration: `Penyesuaian Piutang ${adjustmentNumber}: tutup sisa ${invoice.invoiceNumber} - ${invoice.customer.name}`,
    lines: [
      { accountId: rounding.id, debit: amount.toFixed(2), description },
      { accountId: ar.id, partyId: invoice.partyId, credit: amount.toFixed(2), description },
    ],
    sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.arAdjustment(id), entryNumber: `JV-${adjustmentNumber}`,
    createdBy: userId, accountRule: DOCUMENT_RULE, partyRule: 'strict', expectFiscalYearId: fiscalYear.id,
  });
  const { status } = await setSalesInvoiceOutstandingInTx(tx, invoice.id, { delta: amount.neg() });
  const reason = input.reason?.trim() || null;
  const adjustment = await tx.arAdjustment.create({
    data: {
      id, adjustmentNumber, kind: 'SmallBalance', date, salesInvoiceId: invoice.id, partyId: invoice.partyId,
      amount: amount.toFixed(2), accountId: rounding.id, reason, journalEntryId: journal.id, fiscalYearId: fiscalYear.id, createdBy: userId,
    },
  });
  await recalcPartyOutstanding(tx, invoice.partyId);
  return {
    adjustment, journalEntryNumber: journal.entryNumber,
    invoice: { id: invoice.id, invoiceNumber: invoice.invoiceNumber, outstanding: '0.00', status },
  };
}

/**
 * Cancels an adjustment of `invoiceId`: its journal is voided (the journal's year must be open) and
 * the invoice outstanding goes back up by the amount. A second cancel gets STALE_STATUS.
 */
export async function cancelArAdjustmentInTx(tx: Tx, invoiceId: string, adjustmentId: string, trail: CancelTrail) {
  const found = await tx.arAdjustment.findUnique({ where: { id: adjustmentId }, select: { salesInvoiceId: true } });
  if (!found || found.salesInvoiceId !== invoiceId) {
    throw new BusinessError('Penyesuaian piutang tidak ditemukan pada Invoice ini.', AR_ADJUSTMENT_NOT_FOUND);
  }
  await lockArThenSalesInvoiceInTx(tx, invoiceId);
  await claimCancel(tx.arAdjustment, adjustmentId, {
    status: 'Cancelled', cancelledAt: new Date(), cancelledById: trail.cancelledById, cancelReason: trail.cancelReason,
  });
  const adjustment = await tx.arAdjustment.findUniqueOrThrow({
    where: { id: adjustmentId },
    include: { journalEntry: { include: { items: true } } },
  });
  await cancelJournalsInTx(tx, [adjustment.journalEntry], { label: 'invoice', trail });
  const { outstanding, status } = await setSalesInvoiceOutstandingInTx(tx, invoiceId, { delta: adjustment.amount.toString() });
  await recalcPartyOutstanding(tx, adjustment.partyId);
  return { id: adjustment.id, status: 'Cancelled' as const, invoice: { id: invoiceId, outstanding: outstanding.toFixed(2), status } };
}
