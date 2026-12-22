import { Prisma } from '@prisma/client';
import { applyAccountImpacts } from './accountBalance';
import { journalFamilyWhere } from './journalFamily';
import { assertPeriodOpen, type PeriodGuardOptions, type PeriodLabel } from './periodGuard';
import { cancelTrailData, tryClaimCancel, type CancelTrail } from './cancelClaim';
import { assertJournalNotLinkedToAsset } from '../services/assets/assetJournalLink';

type Tx = Prisma.TransactionClient;
type JournalWithItems = Prisma.JournalEntryGetPayload<{ include: { items: true } }>;

/**
 * Void one journal in place: status Cancelled, its ledger entries isCancelled, account balances
 * reversed per journal item. Never adds a reversal journal; mirrored [BATAL] rows next to live
 * originals would double ALE totals and break the ALE vs JournalItem health check.
 *
 * Throws PERIOD_CLOSED when the journal's own fiscal year is closed, even when the journal is
 * already cancelled, so satellites, auto-settle and action-dated journals cannot be voided in a
 * closed year through a document that sits in an open one. `label` names the document in the
 * error message. Returns false when the journal was already cancelled.
 *
 * The status flip is a conditional claim on the row, so of two concurrent voids only one
 * reverses the balances; `journal.status` read earlier by the caller may be stale. `trail` (the
 * user and reason of a user-initiated cancel) is stored on the journal; system voids omit it.
 * A journal that a registered fixed asset points at is refused (JOURNAL_LINKED_FIXED_ASSET), whatever
 * document it came from; checked after the claim, which holds the row a new link would lock.
 * `periodOptions` goes to the period guard (default: the lock date applies); see cancelJournalsInTx.
 */
export async function voidJournalInTx(
  tx: Tx,
  journal: JournalWithItems,
  label: PeriodLabel = 'jurnal',
  trail?: CancelTrail,
  periodOptions?: PeriodGuardOptions,
): Promise<boolean> {
  await assertPeriodOpen(tx, { fiscalYearId: journal.fiscalYearId, date: journal.date }, label, periodOptions);
  if (journal.status === 'Cancelled') return false;

  const claimed = await tryClaimCancel(tx.journalEntry, journal.id, {
    status: 'Cancelled',
    cancelledAt: new Date(),
    ...cancelTrailData(trail),
  });
  if (!claimed) return false;
  await assertJournalNotLinkedToAsset(tx, journal.id);
  await tx.accountingLedgerEntry.updateMany({
    where: { referenceId: journal.id, isCancelled: false },
    data: { isCancelled: true },
  });
  // Reversed in account id order, like postJournal (plan step 8 §2.2 step 4): a void that took its
  // rows in line order could deadlock against a posting of the same accounts in id order.
  await applyAccountImpacts(tx, journal.items.map((ji) => ({ accountId: ji.accountId, debit: ji.credit, credit: ji.debit })));
  return true;
}

/**
 * voidJournalInTx by id. A missing journal is a no-op (returns false), like an already
 * cancelled one; documents whose journal was never posted still cancel.
 */
export async function voidJournalByIdInTx(
  tx: Tx,
  journalEntryId: string,
  label: PeriodLabel = 'jurnal',
  trail?: CancelTrail,
): Promise<boolean> {
  const journal = await tx.journalEntry.findUnique({
    where: { id: journalEntryId },
    include: { items: true },
  });
  if (!journal) return false;
  return voidJournalInTx(tx, journal, label, trail);
}

/**
 * Cancel every active journal that belongs to a document: the exact numbers in `baseNumbers`
 * plus their satellites `<base>-…` (e.g. JV-SI-202604-0038-CORR, -CORR-PPN, -WAPU). The dash
 * boundary keeps JV-SI-202604-0038 from matching JV-SI-202604-00380. Ledger entries are marked
 * cancelled and account balances reversed per journal item. Each journal's own fiscal year
 * must be open (see voidJournalInTx). `trail` is stored on each voided journal.
 *
 * @returns entry numbers that were cancelled, in posting order
 */
export async function cancelDocumentJournals(
  tx: Tx,
  baseNumbers: string[],
  trail?: CancelTrail,
): Promise<string[]> {
  const journals = await tx.journalEntry.findMany({
    where: {
      status: { not: 'Cancelled' },
      OR: baseNumbers.flatMap((base) => journalFamilyWhere(base).OR ?? []),
    },
    include: { items: true },
    orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }],
  });

  for (const journal of journals) {
    await voidJournalInTx(tx, journal, 'jurnal', trail);
  }

  return journals.map((j) => j.entryNumber);
}
