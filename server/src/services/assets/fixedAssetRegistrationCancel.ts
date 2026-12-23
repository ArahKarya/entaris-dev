// Taking back the registration of a fixed asset (E8-R4, plan step 10 §2.4, PR-10.A4c): the way out of a
// typing error, because cost, accounts and schedule of a registered asset cannot be edited and disposing
// of it would book a loss that never happened. Only before its first depreciation is posted.

import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { STALE_STATUS, type CancelTrail } from '../../utils/cancelClaim';
import { voidJournalInTx } from '../../utils/journalCancel';
import { businessDay } from '../../utils/periodGuard';
import { FIXED_ASSET_NOT_ACTIVE } from '../fixedAssetDepreciationCancel';
import { sourceKeys } from '../ledger/journalSource';
import { ASSET_CANCELLED } from './assetJournalLink';

type Tx = Prisma.TransactionClient;

/** Error code: a depreciation month of the asset is posted; un-post it first. */
export const FIXED_ASSET_HAS_DEPRECIATION = 'FIXED_ASSET_HAS_DEPRECIATION';
/** Audit action of a registration taken back; the asset's old links are only there. */
export const CANCEL_ASSET_REGISTRATION_ACTION = 'CANCEL_ASSET_REGISTRATION';

export interface CancelRegistrationResult {
  id: string;
  assetNumber: string;
  /** Number of the acquisition or opening journal that was voided; null when the registration had posted none. */
  voidedJournal: string | null;
}

/**
 * Sets the asset to Cancelled, removes its schedule and its links to a journal, a Purchase Invoice and an
 * EAM asset (that link is unique, so it would block registering the asset again), and voids the journal
 * the registration itself posted. A linked journal stays: another document recorded that purchase.
 *
 * Refuses an asset that is not Active (STALE_STATUS when cancelled already, FIXED_ASSET_NOT_ACTIVE), one
 * with a posted depreciation month (FIXED_ASSET_HAS_DEPRECIATION), and a journal in a closed or locked
 * period. The route requires doc.cancel.
 */
export async function cancelRegistrationInTx(tx: Tx, assetId: string, trail: CancelTrail): Promise<CancelRegistrationResult> {
  await tx.$queryRaw`SELECT id FROM fixed_assets WHERE id = ${assetId} FOR UPDATE`;
  const asset = await tx.fixedAsset.findUnique({
    where: { id: assetId },
    include: { depreciationEntries: { orderBy: { seq: 'asc' } }, acquisitionJournalEntry: { include: { items: true } } },
  });
  if (!asset) throw new BusinessError('Aset tidak ditemukan.');
  if (asset.status === ASSET_CANCELLED) {
    throw new BusinessError('Pendaftaran aset ini sudah dibatalkan. Muat ulang halaman.', STALE_STATUS);
  }
  if (asset.status !== 'Active') {
    throw new BusinessError('Aset ini sudah dilepas, jadi pendaftarannya tidak bisa dibatalkan.', FIXED_ASSET_NOT_ACTIVE);
  }
  const posted = asset.depreciationEntries.filter((e) => e.isPosted);
  if (posted.length > 0) {
    const [first, last] = [posted[0], posted[posted.length - 1]].map((e) => businessDay(e.periodDate).slice(0, 7));
    throw new BusinessError(
      `Penyusutan aset ini sudah diposting (${posted.length} bulan, ${first} s.d. ${last}). Batalkan posting penyusutannya dulu, mulai dari bulan terakhir.`,
      FIXED_ASSET_HAS_DEPRECIATION,
    );
  }

  await tx.depreciationEntry.deleteMany({ where: { fixedAssetId: asset.id } });
  // Before the void: assertJournalNotLinkedToAsset refuses a journal a registered asset points at.
  await tx.fixedAsset.update({
    where: { id: asset.id },
    data: {
      status: ASSET_CANCELLED,
      acquisitionJournalEntryId: null,
      acquisitionPurchaseInvoiceId: null,
      gaAssetId: null,
      // An old asset may hold a salvage value above its cost; the CHECK on that refuses every update of the row.
      ...(asset.salvageValue.greaterThan(asset.acquisitionCost) ? { salvageValue: asset.acquisitionCost } : {}),
    },
  });
  const journal = asset.acquisitionJournalEntry;
  const isOwn = journal !== null && journal.sourceKey === sourceKeys.assetAcquisition(asset.id) && journal.status !== 'Cancelled';
  const voided = isOwn && (await voidJournalInTx(tx, journal, 'jurnal', trail));

  await tx.auditLog.create({
    data: {
      userId: trail.cancelledById,
      action: CANCEL_ASSET_REGISTRATION_ACTION,
      entityType: 'fixed-assets',
      entityId: asset.id,
      oldValues: {
        status: asset.status,
        acquisitionSource: asset.acquisitionSource,
        acquisitionJournalEntryId: asset.acquisitionJournalEntryId,
        acquisitionPurchaseInvoiceId: asset.acquisitionPurchaseInvoiceId,
        gaAssetId: asset.gaAssetId,
        salvageValue: asset.salvageValue.toFixed(2),
        scheduleEntries: asset.depreciationEntries.length,
      },
      newValues: { status: ASSET_CANCELLED, reason: trail.cancelReason, voidedJournal: voided ? journal.entryNumber : null },
    },
  });
  return { id: asset.id, assetNumber: asset.assetNumber, voidedJournal: voided ? journal.entryNumber : null };
}
