// payment_request_journals: the one list of journals a payment request posted besides its payment
// (plan step 10 §2.7). A cancelled journal keeps its row as history, so every reader goes through
// ACTIVE_REQUEST_JOURNAL or joins journal_entries.status <> 'Cancelled' itself.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { JournalLine } from './paymentRequestRules';

type Tx = Prisma.TransactionClient;

export type RequestJournalKind = 'SETTLEMENT' | 'ACCRUAL';

/** Rows whose journal is not cancelled. */
export const ACTIVE_REQUEST_JOURNAL = {
  journalEntry: { status: { not: 'Cancelled' } },
} satisfies Prisma.PaymentRequestJournalWhereInput;

/**
 * Total credited to the advance account. A settlement with a remainder credits it twice (the money
 * spent and the remainder handed back), so this is the advance cleared, not the money spent.
 */
export function advanceCredited(lines: readonly JournalLine[], advanceAccountId: string | null): Decimal {
  return lines
    .filter((l) => advanceAccountId !== null && l.accountId === advanceAccountId)
    .reduce((sum, l) => sum.plus(l.credit), new Decimal(0));
}

/** The settlement journals still in effect, in posting order: from the table, and the direct link of a release without it. */
export function activeSettlementJournals(tx: Tx, request: { id: string; settlementJournalId: string | null }) {
  return tx.journalEntry.findMany({
    where: {
      status: { not: 'Cancelled' },
      OR: [
        { paymentRequestJournal: { paymentRequestId: request.id, kind: 'SETTLEMENT' satisfies RequestJournalKind } },
        ...(request.settlementJournalId ? [{ id: request.settlementJournalId }] : []),
      ],
    },
    include: { items: true },
    orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }],
  });
}

/** The accrual journals of a reimbursement still in effect, oldest first. */
export function activeAccrualJournals(tx: Tx, requestId: string) {
  return tx.journalEntry.findMany({
    where: { status: { not: 'Cancelled' }, paymentRequestJournal: { paymentRequestId: requestId, kind: 'ACCRUAL' satisfies RequestJournalKind } },
    include: { items: true },
    orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }],
  });
}

/**
 * Locks the journals a cancel is about to void, in id order; call it before lockAccounts. Linking a fixed
 * asset to one of them takes its row first and the accounts after (plan step 10 §2.4).
 */
export async function lockRequestJournals(tx: Tx, journals: ReadonlyArray<{ id: string }>): Promise<void> {
  if (journals.length === 0) return;
  await tx.$queryRaw`SELECT id FROM journal_entries WHERE id = ANY(${journals.map((j) => j.id)}::text[]) ORDER BY id FOR UPDATE`;
}

/**
 * Records a journal just posted for the request. `originDay` is a UTC midnight business day. An
 * advance move (paymentRequest/advanceHolding.ts) clears nothing, so it is recorded with 0.
 */
export async function recordRequestJournalInTx(
  tx: Tx,
  input: { paymentRequestId: string; journalEntryId: string; kind: RequestJournalKind; originDay: Date; advanceAmount: Decimal },
) {
  return tx.paymentRequestJournal.create({ data: { ...input, advanceAmount: input.advanceAmount.toFixed(2) } });
}
