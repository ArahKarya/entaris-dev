/**
 * A quotation made from an inquiry: the Customer of a prospect is added when the quotation is saved,
 * in the same transaction, so an abandoned form leaves nothing behind.
 */
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

/** Error code (400): the inquiry already has a quotation, or is lost or closed. */
export const INQUIRY_NOT_CONVERTIBLE = 'INQUIRY_NOT_CONVERTIBLE';

export interface InquirySource {
  id: string;
  /** The Customer of the quotation: the one chosen, else the inquiry's, else the prospect just added. */
  partyId: string;
}

/** Locks the inquiry, checks that it can still become a quotation, and resolves the Customer. */
export async function resolveInquiryCustomer(tx: Tx, inquiryId: string, chosenPartyId?: string | null): Promise<InquirySource> {
  await tx.$queryRaw`SELECT id FROM inquiries WHERE id = ${inquiryId} FOR UPDATE`;
  const inquiry = await tx.inquiry.findUnique({ where: { id: inquiryId } });
  if (!inquiry) throw new BusinessError('Pertanyaan Customer tidak ditemukan.');
  if (inquiry.quotationId || !['Baru', 'Diproses'].includes(inquiry.status)) {
    throw new BusinessError(
      `Pertanyaan Customer ${inquiry.inquiryNumber} sudah punya penawaran atau sudah ditutup.`,
      INQUIRY_NOT_CONVERTIBLE,
    );
  }
  const known = chosenPartyId || inquiry.partyId;
  if (known) return { id: inquiry.id, partyId: known };
  const customer = await tx.party.create({
    data: { name: inquiry.prospectName, partyType: 'Customer', phone: inquiry.prospectPhone, email: inquiry.prospectEmail },
    select: { id: true },
  });
  return { id: inquiry.id, partyId: customer.id };
}

/** Marks the inquiry as converted by the quotation; a prospect takes the quotation's Customer. */
export async function linkInquiryToQuotation(tx: Tx, source: InquirySource, quotationId: string): Promise<void> {
  await tx.inquiry.updateMany({ where: { id: source.id, partyId: null }, data: { partyId: source.partyId } });
  await tx.inquiry.update({ where: { id: source.id }, data: { quotationId, status: 'Dikonversi', convertedAt: new Date() } });
}
