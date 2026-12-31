/**
 * What happens to the rest of an overpayment (step 12 numbers 27 and 29): one decision per call for the
 * whole rest or a part of it, and the way back. Never an income account.
 *   deposit  DR Piutang / CR Uang Muka Customer, or DR Uang Muka Pembelian / CR Hutang, dated today
 *   refund   CustomerRefund / VendorRefund of this payment, dated the day of the bank mutation
 *   move     one more allocation row, dated today, to another open Invoice of the same party; no journal
 *   correct  typed wrong. Period open: the payment is cancelled and recorded again without the rest. Period
 *            closed or locked: a refund of today on the same account, which takes the difference back
 *   leave    stays where it is, with a reason (number 29: it belongs to another party and a year is closed)
 * The limit is what services/repair/overpaymentToDeposit.ts reads for the old overpayments: the rest, and
 * never more than the party really has too much.
 *
 * Lock order (services/inventory/stockLocks.ts): all payments of the party on this side (0), as the repair
 * takes them, because they share its credit; AR and the Invoices (1); numbers (3); accounts (4); party.
 */
import Decimal from 'decimal.js';
import type { Payment, Prisma } from '@prisma/client';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { businessDateValue, businessToday } from '../utils/businessDate';
import type { CancelTrail } from '../utils/cancelClaim';
import { generateDocumentNumber } from '../utils/documentNumber';
import { BusinessError } from '../utils/errors';
import { assertPeriodOpen } from '../utils/periodGuard';
import { assertDepositCreditReleasableInTx, createDepositCreditInTx, lockPaymentCreditsInTx, releaseDepositCreditInTx } from './depositCredit';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { cancelJournalsInTx } from './ledger/cancelJournals';
import { postJournal } from './ledger/postJournal';
import {
  allocationSideOfPayment, lockRestTargetsInTx, moveRestToInvoiceInTx, netPaymentAllocationsInTx, takeBackMovedRestInTx, type AllocationSide,
} from './paymentAllocation';
import { cancelPaymentInTx } from './paymentCancel';
import { closeRestDecisionsInTx, leftOrMovedPaymentIds, recordRestDecisionInTx, type RestDecision } from './paymentRestDecisions';
import type { RestDecisionInput } from './paymentRestSchema';
import { submitPaymentInTx } from './paymentSubmit';
import { assertRefundWithinRevisionCreditInTx } from './purchaseRevisionCredit';
import type { OverpaymentCause } from './repair/overpaymentBudget';
import { paymentKey, planOverpaymentToDeposit } from './repair/overpaymentToDeposit';
import { periodStatusNoLock, type RepairPlanRow } from './repair/repairPlan';
import { OUTSTANDING_TOLERANCE } from './salesInvoiceStatus';
import { mappedAccount } from './systemAccounts';

type Tx = Prisma.TransactionClient;

/** The payment has no rest that waits for a decision. */
export const PAYMENT_REST_NONE = 'PAYMENT_REST_NONE';
/** More than the rest, or than the party really has too much. */
export const PAYMENT_REST_EXCEEDS = 'PAYMENT_REST_EXCEEDS';
/** The Invoice to move to belongs to somebody else. */
export const PAYMENT_REST_OTHER_PARTY = 'PAYMENT_REST_OTHER_PARTY';
/** The bank mutation is dated after today. */
export const PAYMENT_REST_BANK_DATE = 'PAYMENT_REST_BANK_DATE';
/** Recording a payment again takes the right to cancel documents. */
export const PAYMENT_REST_CANCEL_RIGHT = 'PAYMENT_REST_CANCEL_RIGHT';
/** A payment is recorded again only without its whole rest. */
export const PAYMENT_REST_CORRECT_WHOLE = 'PAYMENT_REST_CORRECT_WHOLE';
/** The payment is split over several accounts, so nobody can say which one was typed wrong. */
export const PAYMENT_REST_CORRECT_SPLIT = 'PAYMENT_REST_CORRECT_SPLIT';
/** A part of the rest is left or moved by a decision, which a new entry of the payment cannot take over. */
export const PAYMENT_REST_CORRECT_DECIDED = 'PAYMENT_REST_CORRECT_DECIDED';
/** An opening balance or a balance without a party may be what the payment settled. */
export const PAYMENT_REST_UNCLEAR = 'PAYMENT_REST_UNCLEAR';
export const PAYMENT_REST_DECISION_CANCELLED = 'PAYMENT_REST_DECISION_CANCELLED';
/** A repair run made the decision: only its undo takes it back. */
export const PAYMENT_REST_OF_REPAIR = 'PAYMENT_REST_OF_REPAIR';
/** The payment was recorded again: cancel the new one instead. */
export const PAYMENT_REST_REENTERED = 'PAYMENT_REST_REENTERED';

/** What of a payment waits for a decision, and how much of it a decision may use. */
export interface RestStanding {
  rest: Decimal;
  available: Decimal;
  /** Why the plan of old overpayments would or would not move it. */
  cause: OverpaymentCause;
}

/** The payment may have settled a balance nobody gave it to, so its rest may not be there at all. */
const UNCLEAR: ReadonlySet<OverpaymentCause> = new Set(['opening-unused', 'opening-untraced', 'partyless-balance']);

/** An open Invoice of the party comes first in the plan and hides a balance without a party. */
const causeOf = ({ detail, cause }: RepairPlanRow): OverpaymentCause =>
  (cause === 'no-party-credit' && OUTSTANDING_TOLERANCE.lt(String(detail.balance_without_party ?? 0)) ? 'partyless-balance' : cause as OverpaymentCause);

/** `movable` is missing on a payment that is itself in doubt: nothing of it may be used. */
export function standingOf(row: RepairPlanRow): RestStanding {
  const cause = causeOf(row);
  return { rest: Decimal.max(String(row.detail.rest), 0), available: new Decimal(UNCLEAR.has(cause) ? 0 : String(row.detail.movable ?? 0)), cause };
}

export interface DecisionMaker {
  userId: string;
  /** Holds doc.cancel. */
  mayCancel: boolean;
}

export interface DecidedRest {
  id: string;
  decision: RestDecision;
  amount: number;
  /** The deposit, refund or new payment the decision made. */
  resultPayment: { id: string; paymentNumber: string } | null;
}

interface Decided {
  resultPaymentId?: string;
  target?: { invoiceType: 'SalesInvoice' | 'PurchaseInvoice'; invoiceId: string };
}

interface Case {
  payment: Payment;
  side: AllocationSide;
  amount: Decimal;
  standing: RestStanding;
  input: RestDecisionInput;
  who: DecisionMaker;
  now: Date;
}

const REFUND_TYPE = { RECEIVABLE: 'CustomerRefund', PAYABLE: 'VendorRefund' } as const;
const INVOICE_TYPE = { RECEIVABLE: 'SalesInvoice', PAYABLE: 'PurchaseInvoice' } as const;
const CREDIT_SIDE = { RECEIVABLE: 'CUSTOMER', PAYABLE: 'VENDOR' } as const;

async function lockedPaymentInTx(tx: Tx, paymentId: string): Promise<{ payment: Payment; side: AllocationSide }> {
  const seen = await tx.payment.findUnique({ where: { id: paymentId }, select: { partyId: true, paymentType: true } });
  if (!seen) throw new BusinessError('Pembayaran tidak ditemukan.');
  const side = allocationSideOfPayment(seen.paymentType);
  if (!side) throw new BusinessError('Hanya penerimaan dari Customer dan pembayaran ke Supplier yang bisa punya kelebihan bayar.', PAYMENT_REST_NONE);
  await tx.$queryRaw`
    SELECT id FROM payments WHERE party_id = ${seen.partyId} AND payment_type::text = ${seen.paymentType} AND status::text <> 'Cancelled' ORDER BY id FOR UPDATE`;
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
  if (payment.status !== 'Submitted') throw new BusinessError('Pembayaran ini sudah dibatalkan atau belum diposting.', PAYMENT_REST_NONE);
  return { payment, side };
}

async function standingInTx(tx: Tx, payment: Payment): Promise<RestStanding> {
  const row = (await planOverpaymentToDeposit(tx, null, { partyIds: [payment.partyId] })).find((r) => r.key === paymentKey(payment.id));
  const standing = row && standingOf(row);
  if (standing && standing.rest.gt(OUTSTANDING_TOLERANCE)) return standing;
  throw new BusinessError(`Pembayaran ${payment.paymentNumber} tidak punya kelebihan bayar yang belum diputuskan.`, PAYMENT_REST_NONE);
}

function assertWithin({ payment, amount, standing, input }: Case): void {
  // Leaving money where it is needs no proof that it is there.
  const limit = input.decision === 'leave' ? standing.rest : standing.available;
  if (amount.lte(limit)) return;
  if (UNCLEAR.has(standing.cause)) {
    throw new BusinessError(
      `Kelebihan bayar ${payment.paymentNumber} belum bisa dipakai: ada saldo awal atau saldo tanpa pihak yang mungkin dilunasi pembayaran ini. Bereskan saldo itu dulu, atau pilih Biarkan dan tulis alasannya.`,
      PAYMENT_REST_UNCLEAR,
    );
  }
  throw new BusinessError(
    `Jumlah Rp ${amount.toFixed(2)} melebihi kelebihan bayar ${payment.paymentNumber} yang bisa dipakai (Rp ${limit.toFixed(2)}).`, PAYMENT_REST_EXCEEDS,
  );
}

async function toDeposit(tx: Tx, { payment, side, amount, who, now }: Case): Promise<Decided> {
  const date = businessDateValue(now);
  const [control, deposit] = side === 'RECEIVABLE'
    ? [await mappedAccount(tx, 'AR'), await mappedAccount(tx, 'CUSTOMER_DEPOSIT')] : [await mappedAccount(tx, 'AP'), await mappedAccount(tx, 'VENDOR_DEPOSIT')];
  const fiscalYear = await assertPeriodOpen(tx, { date }, 'uang muka');
  const paymentNumber = await generateDocumentNumber(tx, 'PAY', date, fiscalYear.id);
  const [debit, credit] = side === 'RECEIVABLE' ? [control, deposit] : [deposit, control];
  const words = `Kelebihan bayar ${payment.paymentNumber} menjadi uang muka ${paymentNumber}`;
  await postJournal(tx, {
    date, narration: words, sourceType: 'SYSTEM_DOC', createdBy: who.userId, entryNumber: depositJournalNumber(paymentNumber),
    accountRule: DOCUMENT_RULE, partyRule: 'strict', now,
    lines: [
      { accountId: debit.id, partyId: payment.partyId, debit: amount.toFixed(2), description: words },
      { accountId: credit.id, partyId: payment.partyId, credit: amount.toFixed(2), description: words },
    ],
  });
  const { id } = await createDepositCreditInTx(tx, {
    side: CREDIT_SIDE[side], source: { kind: 'Payment', sourcePaymentId: payment.id }, partyId: payment.partyId, amount: amount.toFixed(2), date,
    fiscalYearId: fiscalYear.id, referenceNo: payment.paymentNumber, notes: `Kelebihan bayar ${payment.paymentNumber}`, userId: who.userId, paymentNumber,
  });
  return { resultPaymentId: id };
}

/** As every payment names its journal; the deposit has no link to it, like the other deposits of a source document. */
const depositJournalNumber = (paymentNumber: string): string => `JV-${paymentNumber}`;

async function giveBack(tx: Tx, { payment, side, amount, input, who }: Case, i: { date: string; accountId: string; notes: string }): Promise<Decided> {
  const { payment: refund } = await submitPaymentInTx(tx, {
    date: i.date, partyId: payment.partyId, paymentType: REFUND_TYPE[side], accountId: i.accountId, amount: amount.toNumber(),
    referenceNo: input.bankReference, notes: i.notes, refundSourcePaymentId: payment.id,
  }, who.userId);
  return { resultPaymentId: refund.id };
}

const invoiceOf = (tx: Tx, side: AllocationSide, id: string) => {
  const query = { where: { id }, select: { invoiceNumber: true, partyId: true, date: true, fiscalYearId: true } };
  return side === 'RECEIVABLE' ? tx.salesInvoice.findUnique(query) : tx.purchaseInvoice.findUnique(query);
};

/** Number 29: money of another party is never moved. What to do instead depends on whether both periods are open. */
async function assertSameParty(tx: Tx, { payment, side, input }: Case): Promise<void> {
  const invoice = await invoiceOf(tx, side, input.targetInvoiceId!);
  if (!invoice || invoice.partyId === payment.partyId) return;
  const { cls } = await periodStatusNoLock(tx, [payment, invoice]);
  throw new BusinessError(
    cls === null
      ? `Invoice ${invoice.invoiceNumber} milik pihak lain, jadi tidak bisa menerima kelebihan bayar ini. Batalkan pembayaran ${payment.paymentNumber} lalu catat lagi atas nama pihak yang benar.`
      : `Invoice ${invoice.invoiceNumber} milik pihak lain dan salah satu periodenya sudah ditutup atau dikunci. Kelebihan bayar ini tidak dipindahkan: pilih Biarkan dan tulis alasannya.`,
    PAYMENT_REST_OTHER_PARTY,
  );
}

async function moveOn(tx: Tx, c: Case): Promise<Decided> {
  const { payment, side, amount, input, now } = c;
  const invoiceId = input.targetInvoiceId!;
  await assertSameParty(tx, c);
  const day = businessDateValue(now);
  await assertPeriodOpen(tx, { date: day }, 'pembayaran');
  await lockRestTargetsInTx(tx, side, [invoiceId]);
  await moveRestToInvoiceInTx(tx, { paymentId: payment.id, side, partyId: payment.partyId, invoiceId, amount, day });
  await recalcPartyOutstanding(tx, payment.partyId);
  return { target: { invoiceType: INVOICE_TYPE[side], invoiceId } };
}

/** The period of the payment is open: cancelled, and recorded again on its own day without the rest. */
async function recordAgain(tx: Tx, { payment, side, amount, standing, input, who }: Case): Promise<Decided> {
  if (!who.mayCancel) {
    throw new BusinessError('Mengoreksi pembayaran di periode yang masih terbuka membatalkan pembayaran lama, jadi perlu hak membatalkan dokumen.', PAYMENT_REST_CANCEL_RIGHT);
  }
  if ((await leftOrMovedPaymentIds(tx, [payment.id])).size > 0) {
    throw new BusinessError(
      `Sebagian kelebihan bayar ${payment.paymentNumber} sudah dibiarkan atau dipindahkan. Batalkan dulu keputusan itu di Pembayaran, tab Kelebihan Bayar, lalu koreksi seluruh kelebihannya.`,
      PAYMENT_REST_CORRECT_DECIDED,
    );
  }
  if (!amount.eq(standing.rest)) {
    throw new BusinessError(
      `Koreksi input di periode yang masih terbuka mencatat ulang pembayaran tanpa seluruh kelebihannya (Rp ${standing.rest.toFixed(2)}). Isi jumlah itu.`, PAYMENT_REST_CORRECT_WHOLE,
    );
  }
  const invoiceType = INVOICE_TYPE[side];
  const settled = (await netPaymentAllocationsInTx(tx, payment.id)).filter((a) => a.invoiceType === invoiceType && a.amount.gt(0));
  // Every lock the cancel and the new payment take after this one is held already, or comes later in the order.
  await lockRestTargetsInTx(tx, side, await openOrSettledIds(tx, side, payment.partyId, settled.map((a) => a.invoiceId)));
  await generateDocumentNumber(tx, 'PAY', payment.date, payment.fiscalYearId);
  await cancelPaymentInTx(tx, payment.id, { cancelledById: who.userId, cancelReason: input.reason ?? null });
  const right = new Decimal(payment.amount.toString()).minus(amount);
  if (right.lte(0)) return {};
  const { payment: again } = await submitPaymentInTx(tx, {
    date: payment.date.toISOString(), partyId: payment.partyId, paymentType: side === 'RECEIVABLE' ? 'Receive' : 'Pay', accountId: payment.accountId,
    amount: right.toNumber(), referenceNo: payment.referenceNo ?? input.bankReference,
    notes: `Koreksi input ${payment.paymentNumber}: ${input.reason}`,
    allocations: settled.map((a) => ({ invoiceType, invoiceId: a.invoiceId, amount: a.amount })),
  }, who.userId);
  return { resultPaymentId: again.id };
}

/** A Pay locks every open Invoice of its Supplier, so they are taken together with the settled ones. */
async function openOrSettledIds(tx: Tx, side: AllocationSide, partyId: string, settledIds: readonly string[]): Promise<string[]> {
  if (side === 'RECEIVABLE') return [...settledIds];
  const open = await tx.purchaseInvoice.findMany({ where: { partyId, status: { in: ['Submitted', 'PartiallyPaid', 'Overdue'] } }, select: { id: true } });
  return [...new Set([...settledIds, ...open.map((i) => i.id)])];
}

/** The payments whose money went over more than one cash or bank account. */
export async function splitPaymentIds(tx: Tx, paymentIds: readonly string[]): Promise<Set<string>> {
  const rows = await tx.paymentSplit.groupBy({ by: ['paymentId'], where: { paymentId: { in: [...paymentIds] } }, _count: { _all: true } });
  return new Set(rows.filter((r) => r._count._all > 1).map((r) => r.paymentId));
}

async function correct(tx: Tx, c: Case): Promise<Decided> {
  const { payment, input, now } = c;
  const { cls } = await periodStatusNoLock(tx, [payment]);
  if ((await splitPaymentIds(tx, [payment.id])).size > 0) {
    throw new BusinessError(
      cls === null
        ? `Pembayaran ${payment.paymentNumber} dibagi ke beberapa akun. Batalkan lalu catat lagi dengan pembagian yang benar.`
        : `Pembayaran ${payment.paymentNumber} dibagi ke beberapa akun, jadi akun yang salah ketik harus dipilih sendiri. Pakai "Kembalikan uangnya" dan pilih akunnya.`,
      PAYMENT_REST_CORRECT_SPLIT,
    );
  }
  if (cls === null) return recordAgain(tx, c);
  return giveBack(tx, c, { date: businessToday(now), accountId: payment.accountId, notes: `Koreksi input ${payment.paymentNumber}: ${input.reason}` });
}

const DECIDE: Readonly<Record<RestDecision, (tx: Tx, c: Case) => Promise<Decided>>> = {
  deposit: toDeposit,
  refund: (tx, c) => giveBack(tx, c, {
    date: c.input.bankMutationDate!, accountId: c.input.accountId!, notes: c.input.reason || `Pengembalian kelebihan bayar ${c.payment.paymentNumber}`,
  }),
  move: moveOn,
  correct,
  leave: async () => ({}),
};

/** POST /payments/:id/rest-decisions. */
export async function decidePaymentRestInTx(tx: Tx, paymentId: string, input: RestDecisionInput, who: DecisionMaker, now: Date = new Date()): Promise<DecidedRest> {
  if (input.bankMutationDate && input.bankMutationDate > businessToday(now)) {
    throw new BusinessError('Tanggal mutasi bank tidak boleh sesudah hari ini.', PAYMENT_REST_BANK_DATE);
  }
  const { payment, side } = await lockedPaymentInTx(tx, paymentId);
  if (side === 'RECEIVABLE') await lockRestTargetsInTx(tx, side, input.targetInvoiceId ? [input.targetInvoiceId] : []);
  const c: Case = { payment, side, amount: new Decimal(input.amount), standing: await standingInTx(tx, payment), input, who, now };
  assertWithin(c);
  const { resultPaymentId, target } = await DECIDE[input.decision](tx, c);
  const id = await recordRestDecisionInTx(tx, {
    paymentId, decision: input.decision, amount: c.amount, target, resultPaymentId,
    bankMutationDate: input.bankMutationDate ? new Date(`${input.bankMutationDate}T00:00:00.000Z`) : undefined, bankReference: input.bankReference || undefined,
    reason: input.reason || undefined, decidedBy: who.userId, decidedAt: now,
  });
  const resultPayment = resultPaymentId ? await tx.payment.findUniqueOrThrow({ where: { id: resultPaymentId }, select: { id: true, paymentNumber: true } }) : null;
  return { id, decision: input.decision, amount: c.amount.toNumber(), resultPayment };
}

type StoredDecision = Prisma.PaymentRestDecisionGetPayload<{ include: { payment: true; resultPayment: true } }>;

async function undoDeposit(tx: Tx, { payment, resultPayment }: StoredDecision, side: AllocationSide, trail: CancelTrail): Promise<void> {
  const credit = resultPayment!;
  await lockPaymentCreditsInTx(tx, payment.id);
  await assertDepositCreditReleasableInTx(tx, credit.id, { side: CREDIT_SIDE[side] });
  if (side === 'RECEIVABLE') await lockRestTargetsInTx(tx, side, []);
  const journal = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: depositJournalNumber(credit.paymentNumber) }, include: { items: true } });
  await cancelJournalsInTx(tx, [journal], { label: 'uang muka', trail });
  await releaseDepositCreditInTx(tx, credit.id, { side: CREDIT_SIDE[side], trail });
}

async function undoMove(tx: Tx, decision: StoredDecision, side: AllocationSide, trail: CancelTrail): Promise<void> {
  await lockRestTargetsInTx(tx, side, [decision.targetInvoiceId!]);
  // Two equal rows on one Invoice are the same money: the newest is the moved one.
  const row = await tx.paymentAllocation.findFirstOrThrow({
    where: {
      paymentId: decision.paymentId, invoiceType: decision.targetInvoiceType!, invoiceId: decision.targetInvoiceId!, allocatedAmount: decision.amount, isCancelled: false,
    },
    orderBy: { allocationDate: 'desc' },
  });
  await assertPeriodOpen(tx, { date: row.allocationDate }, 'pembayaran');
  if (side === 'PAYABLE') await assertRefundWithinRevisionCreditInTx(tx, row.invoiceId, new Decimal(row.allocatedAmount.toString()));
  await takeBackMovedRestInTx(tx, row, trail);
  await recalcPartyOutstanding(tx, decision.payment.partyId);
}

/** POST /payments/rest-decisions/:id/cancel: takes back the document of the decision, so the rest waits again. */
export async function cancelRestDecisionInTx(tx: Tx, decisionId: string, trail: CancelTrail, now: Date = new Date()): Promise<{ id: string; status: 'Cancelled' }> {
  const seen = await tx.paymentRestDecision.findUnique({ where: { id: decisionId }, select: { paymentId: true } });
  if (!seen) throw new BusinessError('Keputusan kelebihan bayar tidak ditemukan.');
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${seen.paymentId} FOR UPDATE`;
  const decision = await tx.paymentRestDecision.findUniqueOrThrow({ where: { id: decisionId }, include: { payment: true, resultPayment: true } });
  if (decision.cancelledAt) throw new BusinessError('Keputusan ini sudah dibatalkan.', PAYMENT_REST_DECISION_CANCELLED);
  if (decision.repairRunId) {
    throw new BusinessError('Keputusan ini dibuat perbaikan data lama. Minta operator meng-undo run perbaikannya, dengan persetujuan pemilik.', PAYMENT_REST_OF_REPAIR);
  }
  const side = allocationSideOfPayment(decision.payment.paymentType)!;
  if (decision.decision === 'deposit') await undoDeposit(tx, decision, side, trail);
  else if (decision.decision === 'move') await undoMove(tx, decision, side, trail);
  else if (decision.resultPayment) {
    if (allocationSideOfPayment(decision.resultPayment.paymentType)) {
      throw new BusinessError(
        `Pembayaran sudah dicatat ulang sebagai ${decision.resultPayment.paymentNumber}. Batalkan pembayaran itu, lalu catat lagi yang benar.`, PAYMENT_REST_REENTERED,
      );
    }
    await cancelPaymentInTx(tx, decision.resultPayment.id, trail);
  }
  if (decision.resultPaymentId) await closeRestDecisionsInTx(tx, decision.resultPaymentId, now);
  await tx.paymentRestDecision.updateMany({ where: { id: decisionId, cancelledAt: null }, data: { cancelledAt: now } });
  return { id: decisionId, status: 'Cancelled' };
}
