// The links between a fixed asset and journals of others: the one that carries its cost (fixed_assets.
// acquisition_journal_entry_id; E8-R4, plan step 10 §2.4), and the one that booked the money of an old sale
// (step 12, number 36), named at the end of disposal_proof by receiptRef. While an asset relies on a journal,
// that journal cannot be cancelled: the cost would leave the ledger and stay in the register, or the catch-up
// would give back proceeds that are no longer there.

import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { sourceKeys } from '../ledger/journalSource';

type Tx = Prisma.TransactionClient;

/** Error code: a fixed asset relies on the journal, for its cost or for the money of its sale. */
export const JOURNAL_LINKED_FIXED_ASSET = 'JOURNAL_LINKED_FIXED_ASSET';

/** fixed_assets.status of a registration that was taken back: it no longer claims a journal. */
export const ASSET_CANCELLED = 'Cancelled';

/** Asset numbers named in a message; more are counted. */
const MAX_NAMED = 5;

/** The numbers of `assets` for a message, the first few by name. */
export function assetNumbersText(assets: ReadonlyArray<{ assetNumber: string }>): string {
  const named = assets.slice(0, MAX_NAMED).map((a) => a.assetNumber).join(', ');
  return assets.length > MAX_NAMED ? `${named} (+${assets.length - MAX_NAMED})` : named;
}

/** Ends the proof of a caught-up disposal whose money was booked before: that journal and the account it credited. */
export const receiptRef = ({ entryNumber, accountNumber }: { entryNumber: string; accountNumber: string }): string => `(${entryNumber}@${accountNumber})`;

/** Assets whose disposal was caught up with the money of this journal, while the catch-up is in force. */
async function assetsPaidBy(tx: Tx, journalId: string): Promise<{ assetNumber: string }[]> {
  const journal = await tx.journalEntry.findUnique({ where: { id: journalId }, select: { entryNumber: true } });
  if (!journal) return [];
  const start = `(${journal.entryNumber}@`;
  const named = await tx.fixedAsset.findMany({
    where: { disposalProof: { contains: start }, disposalJournalEntry: { status: { not: 'Cancelled' } } },
    select: { id: true, assetNumber: true, disposalProof: true, disposalJournalEntry: { select: { sourceKey: true } } },
    orderBy: { assetNumber: 'asc' },
  });
  // Anyone can type the proof of an ordinary disposal; only a catch-up ends it with the reference.
  return named.filter((a) => a.disposalJournalEntry?.sourceKey === sourceKeys.assetDisposalCatchUp(a.id) && a.disposalProof?.split(' ').at(-1)?.startsWith(start));
}

/**
 * Refuses (JOURNAL_LINKED_FIXED_ASSET, naming the assets) while an asset that is not Cancelled points
 * at the journal (taking a registration back sets that status first), or while a caught-up disposal took its
 * proceeds from it (the undo of that catch-up frees it). Called by voidJournalInTx and,
 * because the Journal menu reverses a journal without it, by journalMenuCancelBlockReason.
 *
 * The caller must hold the journal row (its cancel claim). A registration locks the same row before it
 * links the journal, and a catch-up before it relies on a receipt, so of a link and a cancel running
 * together the later one sees the other.
 */
export async function assertJournalNotLinkedToAsset(tx: Tx, journalId: string): Promise<void> {
  const assets = await tx.fixedAsset.findMany({
    where: { acquisitionJournalEntryId: journalId, status: { not: ASSET_CANCELLED } },
    select: { assetNumber: true },
    orderBy: { assetNumber: 'asc' },
  });
  if (assets.length > 0) {
    throw new BusinessError(
      `Jurnal ini adalah jurnal perolehan aset tetap ${assetNumbersText(assets)}, jadi tidak bisa dibatalkan selama asetnya masih terdaftar.`,
      JOURNAL_LINKED_FIXED_ASSET,
    );
  }
  const paid = await assetsPaidBy(tx, journalId);
  if (paid.length === 0) return;
  throw new BusinessError(
    `Jurnal ini mencatat uang hasil jual aset tetap ${assetNumbersText(paid)}, dan jurnal pelepasan susulannya memakai jurnal ini. Koreksi dengan jurnal baru, atau minta operator membatalkan perbaikan aset itu dulu.`,
    JOURNAL_LINKED_FIXED_ASSET,
  );
}
