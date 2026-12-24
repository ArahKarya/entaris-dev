/**
 * Files on the rows of a Draft Buku Kas (the receipt behind a row). They are transaction attachments of
 * the row until it is posted, then of its journal, and are gone with a discarded draft.
 */
import type { Prisma } from '@prisma/client';
import { moveAttachments } from './transactionAttachments';

type Tx = Prisma.TransactionClient;

export interface RowAttachment { id: string; rowId: string; fileName: string; mimeType: string; fileSize: number }

/** The files of the rows as one list: of the row itself, or of its journal once it is posted. */
export async function rowAttachments(db: Tx, rows: ReadonlyArray<{ id: string; journalEntryId: string | null }>): Promise<RowAttachment[]> {
  const rowOf = new Map(rows.flatMap((r) => [[r.id, r.id], ...(r.journalEntryId ? [[r.journalEntryId, r.id]] : [])] as Array<[string, string]>));
  const files = await db.transactionAttachment.findMany({
    where: { referenceType: { in: ['cash_book_draft_row', 'journal'] }, referenceId: { in: [...rowOf.keys()] } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, referenceId: true, fileName: true, mimeType: true, fileSize: true },
  });
  return files.map(({ referenceId, ...file }) => ({ ...file, rowId: rowOf.get(referenceId) as string }));
}

/** Hands the files of posted rows to their journals, in the transaction that posts them. */
export async function moveRowAttachmentsInTx(tx: Tx, posted: ReadonlyArray<{ rowId: string; journalEntryId: string }>): Promise<void> {
  const journalOf = new Map(posted.map((p) => [p.rowId, p.journalEntryId]));
  const withFiles = await tx.transactionAttachment.findMany({
    where: { referenceType: 'cash_book_draft_row', referenceId: { in: [...journalOf.keys()] } }, distinct: ['referenceId'], select: { referenceId: true },
  });
  for (const { referenceId } of withFiles) {
    await moveAttachments(tx, { type: 'cash_book_draft_row', id: referenceId }, { type: 'journal', id: journalOf.get(referenceId) as string });
  }
}

/** Removes the attachments of a draft's rows. Returns the paths of their files. */
export async function removeDraftAttachmentsInTx(tx: Tx, draftId: string): Promise<string[]> {
  const rows = await tx.cashBookDraftRow.findMany({ where: { draftId }, select: { id: true } });
  const where = { referenceType: 'cash_book_draft_row', referenceId: { in: rows.map((r) => r.id) } };
  const files = await tx.transactionAttachment.findMany({ where, select: { filePath: true } });
  await tx.transactionAttachment.deleteMany({ where });
  return files.map((f) => f.filePath);
}
