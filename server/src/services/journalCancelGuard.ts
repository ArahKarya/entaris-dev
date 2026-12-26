// Guard for cancelling a journal from the Journal menu (PATCH /journals/:id/cancel).
// Only hand-made journals may be cancelled there. The route first checks the source-type
// allowlist (isMenuCancellableSource); this guard is the second layer, by number, narration and
// link columns, for a hand-made source type that still belongs to a module document. Journals posted by a module (closing,
// depreciation, stock, deposits, GA, payment requests, guarantees) must be undone from
// that module, otherwise the source document stays "posted" while its ledger lines vanish.
// Journals in a closed fiscal year are never cancellable from the menu (the route rejects them first
// with assertPeriodOpen, so the client gets the PERIOD_CLOSED code; the check below is for other callers).

import type { Prisma } from '@prisma/client';
import { assertJournalNotLinkedToAsset } from './assets/assetJournalLink';
import { DEPOSIT_REFUND_MENU_MESSAGE, isDepositRefundJournal } from './depositRefundCancel';
import { isRepairSourceKey } from './ledger/journalSource';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

/** Error code: the Journal menu cancels only hand-made journals. */
export const JOURNAL_NOT_MANUAL = 'JOURNAL_NOT_MANUAL';

/** Error code: a party correction of a repair script, MANUAL by source type, is undone with its run. */
export const JOURNAL_REPAIR_USE_UNDO = 'JOURNAL_REPAIR_USE_UNDO';

export const JOURNAL_NOT_MANUAL_MESSAGE =
  'Jurnal ini tidak dibuat manual (asalnya modul lain atau tidak tercatat), jadi tidak bisa dibatalkan dari menu Jurnal. Batalkan dari dokumen sumbernya, atau buat jurnal balik manual untuk mengoreksinya.';

const MODULE_NUMBER_PREFIX = /^(CLOSE|DEP|FA)-/;
// Manual journals are numbered JV-YYYYMM-NNNN; JV-<letters>… is derived from a source document.
const DOCUMENT_NUMBER_PREFIX = /^JV-[A-Z]/;
const MODULE_NARRATION = /^(Aplikasi Uang Muka|Offset UM (Vendor|Pelanggan):)/;
// Purchase-invoice price revisions use a plain JV number and no link column.
const PRICE_REVISION_NARRATION = /^Revisi harga /;

/**
 * Returns the reason the journal cannot be cancelled from the Journal menu, or null. The acquisition
 * journal of a registered fixed asset throws with its own code (JOURNAL_LINKED_FIXED_ASSET), as a void
 * through voidJournalInTx does, and so does the journal of a repair script (JOURNAL_REPAIR_USE_UNDO).
 */
export async function journalMenuCancelBlockReason(tx: Tx, journalId: string): Promise<string | null> {
  const entry = await tx.journalEntry.findUnique({
    where: { id: journalId },
    select: {
      entryNumber: true,
      narration: true,
      sourceType: true,
      sourceKey: true,
      fiscalYear: { select: { name: true, isClosed: true } },
      payment: { select: { id: true } },
      stockMovement: { select: { id: true } },
      depositApplication: { select: { id: true } },
      customerDepositApplication: { select: { id: true } },
      gaVehicleServiceLog: { select: { id: true } },
      gaVehicleTax: { select: { id: true } },
      gaMaterialRequest: { select: { id: true } },
      paymentRequest: { select: { id: true } },
      // Also the direct link: a settlement posted by a release without the table has no row in it.
      paymentRequestSettlement: { select: { id: true } },
      paymentRequestJournal: { select: { id: true } },
      _count: { select: { depreciationEntries: true, cogsBackfillSettlements: true } },
    },
  });
  if (!entry) return null;

  if (entry.fiscalYear.isClosed) {
    return `Tahun buku ${entry.fiscalYear.name} sudah ditutup. Jurnal di tahun tertutup tidak bisa dibatalkan; buat jurnal koreksi di periode berjalan.`;
  }
  await assertJournalNotLinkedToAsset(tx, journalId);
  if (isRepairSourceKey(entry.sourceKey)) {
    throw new BusinessError(
      'Jurnal ini dibuat skrip perbaikan data lama. Membatalkannya hanya lewat undo run perbaikannya oleh operator, dengan persetujuan akuntan.',
      JOURNAL_REPAIR_USE_UNDO,
    );
  }
  if (entry.payment) {
    return 'Jurnal ini terkait pembayaran. Batalkan dari modul Pembayaran.';
  }
  if (MODULE_NUMBER_PREFIX.test(entry.entryNumber) || DOCUMENT_NUMBER_PREFIX.test(entry.entryNumber)) {
    return 'Jurnal ini dibuat otomatis dari dokumen sumber atau tutup buku. Batalkan dari modul asalnya, bukan dari Buku Besar.';
  }
  if (PRICE_REVISION_NARRATION.test(entry.narration ?? '')) {
    return 'Jurnal ini adalah revisi harga invoice pembelian. Membatalkannya dari Buku Besar membuat nilai invoice dan persediaan tidak cocok; buat jurnal koreksi atau revisi harga baru.';
  }
  if (isDepositRefundJournal(entry)) {
    return DEPOSIT_REFUND_MENU_MESSAGE;
  }
  if (MODULE_NARRATION.test(entry.narration ?? '')) {
    return 'Jurnal ini dibuat dari modul Uang Muka. Batalkan aplikasi atau offset-nya dari modul Uang Muka; bila tidak ada di sana, buat jurnal koreksi.';
  }

  const linkedToModule =
    entry.stockMovement ||
    entry.depositApplication ||
    entry.customerDepositApplication ||
    entry.gaVehicleServiceLog ||
    entry.gaVehicleTax ||
    entry.gaMaterialRequest ||
    entry.paymentRequest ||
    entry.paymentRequestSettlement ||
    entry.paymentRequestJournal ||
    entry._count.depreciationEntries > 0 ||
    entry._count.cogsBackfillSettlements > 0;
  if (linkedToModule) {
    return 'Jurnal ini terhubung ke dokumen modul lain (stok, uang muka, aset tetap, GA, atau Pengajuan Pembayaran). Batalkan dari modul asalnya.';
  }

  const [guarantees, guaranteeSettlements] = await Promise.all([
    tx.projectGuarantee.count({ where: { journalEntryId: journalId } }),
    tx.projectGuaranteeSettlement.count({ where: { journalEntryId: journalId } }),
  ]);
  if (guarantees + guaranteeSettlements > 0) {
    return 'Jurnal ini milik modul Uang Jaminan. Batalkan dari modul Uang Jaminan.';
  }

  return null;
}
