/**
 * The stored decisions about the rest of an overpayment (payment_rest_decisions, step 12 numbers 27 and 29).
 * Only reads and writes of that table: services/paymentRest.ts makes the documents behind a decision, the
 * payment cancel (services/paymentCancel.ts) and the repair of old overpayments
 * (services/repair/overpaymentToDeposit.ts) keep the rows in step with theirs.
 */
import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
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
