/** Filters of GET /api/payments (a refund looks up the payment it gives back here, whatever its age). */
import { DocumentStatus, PaymentType, type Prisma } from '@prisma/client';
import { firstString } from '../utils/listQuery';

const TYPES = new Set<string>(Object.values(PaymentType));
const STATUSES = new Set<string>(Object.values(DocumentStatus));

export type PaymentWhereResult = { ok: true; where: Prisma.PaymentWhereInput } | { ok: false; error: string };

export function buildPaymentWhere(query: Record<string, unknown>): PaymentWhereResult {
  const partyId = firstString(query.partyId);
  const paymentType = firstString(query.paymentType);
  const status = firstString(query.status);
  const search = firstString(query.search);
  if (paymentType && !TYPES.has(paymentType)) return { ok: false, error: 'Tipe pembayaran tidak dikenal.' };
  if (status && !STATUSES.has(status)) return { ok: false, error: 'Status pembayaran tidak dikenal.' };
  return {
    ok: true,
    where: {
      ...(partyId && { partyId }),
      ...(paymentType && { paymentType: paymentType as PaymentType }),
      ...(status && { status: status as DocumentStatus }),
      ...(search && {
        OR: [
          { paymentNumber: { contains: search, mode: 'insensitive' } },
          { referenceNo: { contains: search, mode: 'insensitive' } },
        ],
      }),
    },
  };
}
