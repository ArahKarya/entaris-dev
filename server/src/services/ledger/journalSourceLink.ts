/** The document a journal was posted for, as GET /journals/:id names it to the reader (finding 48). */
import type { Prisma, PrismaClient } from '@prisma/client';
import { findJournalSourceDocuments, type SourceDocumentType } from '../repair/journalSourceDocument';

export interface JournalSourceLink {
  type: SourceDocumentType;
  id: string;
  number: string;
}

/** null for a journal without a document, one whose document cannot be told, and one whose document is gone. */
export async function journalSourceLink(db: Prisma.TransactionClient | PrismaClient, journalId: string): Promise<JournalSourceLink | null> {
  const source = (await findJournalSourceDocuments(db, [journalId])).get(journalId);
  if (!source || source.type === 'Unknown' || !source.id || !source.number) return null;
  if (source.type !== 'ArAdjustment') return { type: source.type, id: source.id, number: source.number };
  // A write-off has no page of its own: it is seen on the invoice it settles.
  const { salesInvoice } = await db.arAdjustment.findUniqueOrThrow({
    where: { id: source.id }, select: { salesInvoice: { select: { id: true, invoiceNumber: true } } },
  });
  return { type: 'SalesInvoice', id: salesInvoice.id, number: salesInvoice.invoiceNumber };
}
