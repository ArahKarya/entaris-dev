/**
 * The stored decisions about the rest of an overpayment (payment_rest_decisions, step 12 numbers 27 and 29).
 * Only reads and writes of that table: services/paymentRest.ts makes the documents behind a decision, the
 * payment cancel (services/paymentCancel.ts) and the repair of old overpayments
 * (services/repair/overpaymentToDeposit.ts) keep the rows in step with theirs.
 */
import Decimal from 'decimal.js';
import type { PaymentType, Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

export const REST_DECISIONS = ['deposit', 'refund', 'move', 'correct', 'leave'] as const;
export type RestDecision = (typeof REST_DECISIONS)[number];

/** The rest of the payment is a deposit with a journal of its own: cancel that decision first. */
export const PAYMENT_HAS_REST_DECISION = 'PAYMENT_HAS_REST_DECISION';

export interface RestDecisionRow {
  paymentId: string;
  decision: RestDecision;
  amount: Decimal;
  /** Only with `move`. */
  target?: { invoiceType: 'SalesInvoice' | 'PurchaseInvoice'; invoiceId: string };
  resultPaymentId?: string;
  bankMutationDate?: Date;
  bankReference?: string;
  reason?: string;
  decidedBy: string;
  decidedAt: Date;
  /** Set by the repair script: only the undo of that run takes the decision back. */
  repairRunId?: string;
}

export async function recordRestDecisionInTx(tx: Tx, row: RestDecisionRow): Promise<string> {
  const { id } = await tx.paymentRestDecision.create({
    data: {
      paymentId: row.paymentId, decision: row.decision, amount: row.amount.toFixed(2),
      targetInvoiceType: row.target?.invoiceType ?? null, targetInvoiceId: row.target?.invoiceId ?? null,
      resultPaymentId: row.resultPaymentId ?? null, bankMutationDate: row.bankMutationDate ?? null, bankReference: row.bankReference ?? null,
      reason: row.reason ?? null, decidedBy: row.decidedBy, decidedAt: row.decidedAt, repairRunId: row.repairRunId ?? null,
    },
    select: { id: true },
  });
  return id;
}

/** Refuses the cancel of a payment whose rest a decision made a deposit: the journal of that deposit would stay. */
export async function assertNoRestDepositInTx(tx: Tx, payment: { id: string; paymentNumber: string }): Promise<void> {
  const found = await tx.paymentRestDecision.findFirst({
    where: { paymentId: payment.id, decision: 'deposit', cancelledAt: null }, select: { resultPayment: { select: { paymentNumber: true } } },
  });
  if (!found) return;
  throw new BusinessError(
    `Kelebihan bayar ${payment.paymentNumber} sudah dijadikan uang muka ${found.resultPayment?.paymentNumber ?? ''}. Batalkan dulu keputusannya di Pembayaran, tab Kelebihan Bayar.`,
    PAYMENT_HAS_REST_DECISION,
  );
}

/** Decisions that took money of the party off the receivable or payable, or put it on another Invoice. */
const TAKES_CREDIT: RestDecision[] = ['deposit', 'refund', 'move', 'correct'];

/**
 * The refusal for cancelling `payment` when a decision in force about another payment of the party on the same side
 * may hold its rest; null without one. The caller checks first whether the party still has that rest.
 */
export async function restTakenByOthersInTx(tx: Tx, payment: { id: string; paymentNumber: string; partyId: string; paymentType: PaymentType }): Promise<BusinessError | null> {
  const found = await tx.paymentRestDecision.findFirst({
    where: {
      decision: { in: TAKES_CREDIT }, cancelledAt: null, paymentId: { not: payment.id },
      payment: { partyId: payment.partyId, paymentType: payment.paymentType, status: 'Submitted' },
    },
    orderBy: [{ decidedAt: 'desc' }, { id: 'asc' }], select: { repairRunId: true, payment: { select: { paymentNumber: true } } },
  });
  if (!found) return null;
  const { paymentNumber: other } = found.payment;
  return new BusinessError(
    found.repairRunId
      ? `Sisa ${payment.paymentNumber} sudah ikut terpakai oleh perbaikan data lama atas kelebihan bayar ${other}. Minta operator meng-undo run perbaikannya dulu, dengan persetujuan pemilik, lalu batalkan pembayaran ini.`
      : `Sisa ${payment.paymentNumber} sudah ikut terpakai oleh keputusan atas kelebihan bayar ${other}. Batalkan dulu keputusan itu di Pembayaran, tab Kelebihan Bayar, lalu batalkan pembayaran ini.`,
    PAYMENT_HAS_REST_DECISION,
  );
}

/** The payments with a part of their rest left where it is, or moved to an Invoice, by a decision in force. */
export async function leftOrMovedPaymentIds(tx: Tx, paymentIds: readonly string[]): Promise<Set<string>> {
  const rows = await tx.paymentRestDecision.findMany({
    where: { paymentId: { in: [...paymentIds] }, decision: { in: ['leave', 'move'] }, cancelledAt: null }, select: { paymentId: true },
  });
  return new Set(rows.map((r) => r.paymentId));
}

/** Closes the decisions of a cancelled payment and the one that made it. */
export async function closeRestDecisionsInTx(tx: Tx, paymentId: string, now: Date = new Date()): Promise<void> {
  await tx.paymentRestDecision.updateMany({
    where: { cancelledAt: null, OR: [{ paymentId }, { resultPaymentId: paymentId }] }, data: { cancelledAt: now },
  });
}

/** Payment id -> the part of its rest a decision leaves where it is. */
export async function leftRestsOf(tx: Tx, paymentIds: readonly string[]): Promise<Map<string, Decimal>> {
  if (paymentIds.length === 0) return new Map();
  const rows = await tx.paymentRestDecision.groupBy({
    by: ['paymentId'], where: { paymentId: { in: [...paymentIds] }, decision: 'leave', cancelledAt: null }, _sum: { amount: true },
  });
  return new Map(rows.map((r) => [r.paymentId, new Decimal((r._sum.amount ?? 0).toString())]));
}
