// Archive of detail rows an edit replaces (E7-R14). document_revisions is append-only (trigger,
// migration 20261201900000_document_revisions): a revision is written once and never changed, so
// what a document looked like before each edit stays readable after its rows were deleted.
import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export const DOCUMENT_REVISION_TYPES = {
  productionRun: 'ProductionRun',
} as const;

export type DocumentRevisionType = (typeof DOCUMENT_REVISION_TYPES)[keyof typeof DOCUMENT_REVISION_TYPES];

export interface ArchiveRevisionInput {
  documentType: DocumentRevisionType;
  documentId: string;
  /** The rows as read before the edit; Decimal and Date are stored the way the API returns them. */
  rows: Record<string, unknown>;
  /** The user whose edit replaces the rows. */
  createdBy: string;
}

/**
 * Writes the next revision of a document (1, 2, ... per document). The caller holds the document's
 * row lock, so two edits of one document cannot take the same number; the unique index refuses it
 * if one ever does.
 */
export async function archiveDocumentRevisionInTx(tx: Tx, input: ArchiveRevisionInput): Promise<{ revisionNo: number }> {
  const last = await tx.documentRevision.aggregate({
    where: { documentType: input.documentType, documentId: input.documentId },
    _max: { revisionNo: true },
  });
  const revisionNo = (last._max.revisionNo ?? 0) + 1;
  await tx.documentRevision.create({
    data: {
      documentType: input.documentType,
      documentId: input.documentId,
      revisionNo,
      // JSON round-trip: Decimal becomes its string, Date its ISO text.
      rows: JSON.parse(JSON.stringify(input.rows)) as Prisma.InputJsonValue,
      createdBy: input.createdBy,
    },
  });
  return { revisionNo };
}
