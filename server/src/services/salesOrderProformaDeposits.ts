/**
 * Customer deposits a Sales Order received through a proforma. Such a deposit carries only the
 * proforma, so it is found through the proforma's Sales Order or through the quotation both were
 * made from. When the quotation has several active Sales Orders, the deposit belongs to none of them
 * in particular: it is reported as shared and left out of the totals, so it is never counted twice.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

type Db = Prisma.TransactionClient | PrismaClient;

const DEPOSIT_SELECT = {
  id: true, paymentNumber: true, date: true, amount: true, refundedAmount: true,
  customerDepositApplications: { where: { isCancelled: false }, select: { appliedAmount: true } },
  proformaInvoice: { select: { id: true, proformaNumber: true, salesOrderId: true } },
} satisfies Prisma.PaymentSelect;

export type ProformaDeposit = Prisma.PaymentGetPayload<{ select: typeof DEPOSIT_SELECT }>;

export interface SharedProformaDeposits {
  deposits: ProformaDeposit[];
  /** The other active Sales Orders of the same quotation. */
  otherOrders: string[];
}

export async function salesOrderProformaDeposits(
  db: Db,
  so: { id: string; quotationId: string | null },
): Promise<{ counted: ProformaDeposit[]; shared: SharedProformaDeposits | null }> {
  const deposits = await db.payment.findMany({
    where: {
      paymentType: 'CustomerDeposit',
      status: { not: 'Cancelled' },
      salesOrderId: null,
      proformaInvoice: {
        OR: [
          { salesOrderId: so.id },
          // A converted proforma was billed by its own Invoice, not through this order.
          ...(so.quotationId ? [{ salesOrderId: null, quotationId: so.quotationId, status: { not: 'Converted' as const } }] : []),
        ],
      },
    },
    select: DEPOSIT_SELECT,
    orderBy: { date: 'desc' },
  });
  const own = deposits.filter((d) => d.proformaInvoice?.salesOrderId === so.id);
  const ofQuotation = deposits.filter((d) => d.proformaInvoice?.salesOrderId !== so.id);
  if (ofQuotation.length === 0) return { counted: own, shared: null };
  const others = await db.salesOrder.findMany({
    where: { quotationId: so.quotationId, id: { not: so.id }, status: { not: 'Cancelled' } },
    select: { soNumber: true },
    orderBy: { soNumber: 'asc' },
  });
  if (others.length === 0) return { counted: deposits, shared: null };
  return { counted: own, shared: { deposits: ofQuotation, otherOrders: others.map((o) => o.soNumber) } };
}
