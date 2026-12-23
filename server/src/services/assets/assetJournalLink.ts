// The link between a fixed asset and the journal that carries its cost (fixed_assets.
// acquisition_journal_entry_id; E8-R4, plan step 10 §2.4). While an asset points at a journal, that
// journal cannot be cancelled: its cost would leave the ledger and stay in the register.

import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';

type Tx = Prisma.TransactionClient;

/** Error code: the journal is the acquisition journal of a registered fixed asset. */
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

/**
 * Refuses (JOURNAL_LINKED_FIXED_ASSET, naming the assets) while an asset that is not Cancelled points
 * at the journal; taking a registration back sets that status first. Called by voidJournalInTx and,
 * because the Journal menu reverses a journal without it, by journalMenuCancelBlockReason.
 *
 * The caller must hold the journal row (its cancel claim). A registration locks the same row before it
 * links the journal, so of a link and a cancel running together the later one sees the other.
 */
export async function assertJournalNotLinkedToAsset(tx: Tx, journalId: string): Promise<void> {
  const assets = await tx.fixedAsset.findMany({
    where: { acquisitionJournalEntryId: journalId, status: { not: ASSET_CANCELLED } },
    select: { assetNumber: true },
    orderBy: { assetNumber: 'asc' },
  });
  if (assets.length === 0) return;
  throw new BusinessError(
    `Jurnal ini adalah jurnal perolehan aset tetap ${assetNumbersText(assets)}, jadi tidak bisa dibatalkan selama asetnya masih terdaftar.`,
    JOURNAL_LINKED_FIXED_ASSET,
  );
}
