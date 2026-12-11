// Purchase invoice status follows its outstanding amount, as on the sales side
// (services/salesInvoiceStatus.ts, one derivation rule). setPurchaseInvoiceOutstandingInTx is the one
// writer for a change of a purchase invoice's outstanding: price revision, purchase return, and
// since PR-8.P3b Pay, its cancel and the vendor refund. The deposit apply, apply cancel and offset
// writers move to it with PR-8.D1a / PR-8.D2; purchaseInvoiceOutstandingWriters.test.ts keeps any
// other writer out. Nothing is clamped: a result outside [0, grand total] is refused.

import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import {
  INVOICE_OUTSTANDING_RANGE,
  OUTSTANDING_TOLERANCE,
  deriveSalesInvoiceStatus,
  type DerivedSalesInvoiceStatus,
} from './salesInvoiceStatus';

type Tx = Prisma.TransactionClient;

export type DerivedPurchaseInvoiceStatus = DerivedSalesInvoiceStatus;

/**
 * Moves a purchase invoice's outstanding by `delta` (negative = settled or reduced, positive =
 * reopened or increased) and, with `grandTotalDelta`, its grand total, then writes the status
 * derived from both (Paid at or below 0.01, Submitted while nothing is settled, else
 * PartiallyPaid). The row is locked and read again first. Refused with INVOICE_OUTSTANDING_RANGE
 * when the invoice is Draft or Cancelled, or when the outstanding would fall outside
 * [-0.01, grand total + 0.01]; a result within the tolerance below 0 is stored as 0.
 */
export async function setPurchaseInvoiceOutstandingInTx(
  tx: Tx,
  invoiceId: string,
  change: { delta: Decimal.Value; grandTotalDelta?: Decimal.Value },
): Promise<{ outstanding: Decimal; grandTotal: Decimal; status: DerivedPurchaseInvoiceStatus }> {
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${invoiceId} FOR UPDATE`;
  const inv = await tx.purchaseInvoice.findUnique({
    where: { id: invoiceId },
    select: { id: true, invoiceNumber: true, status: true, outstanding: true, grandTotal: true },
  });
  if (!inv) throw new BusinessError('Invoice pembelian tidak ditemukan.');
  if (inv.status === 'Draft' || inv.status === 'Cancelled') {
    throw new BusinessError(
      `Invoice ${inv.invoiceNumber} berstatus ${inv.status}, sisa hutangnya tidak bisa diubah.`,
      INVOICE_OUTSTANDING_RANGE,
    );
  }
  const grandTotal = new Decimal(inv.grandTotal.toString()).plus(new Decimal(change.grandTotalDelta ?? 0)).toDecimalPlaces(2);
  const next = new Decimal(inv.outstanding.toString()).plus(new Decimal(change.delta)).toDecimalPlaces(2);
  if (next.lt(OUTSTANDING_TOLERANCE.neg()) || next.gt(grandTotal.plus(OUTSTANDING_TOLERANCE))) {
    throw new BusinessError(
      `Sisa hutang Invoice ${inv.invoiceNumber} akan menjadi Rp ${next.toFixed(2)}, di luar rentang Rp 0 sampai Rp ${grandTotal.toFixed(2)}. Periksa data Invoice ini.`,
      INVOICE_OUTSTANDING_RANGE,
    );
  }
  const outstanding = Decimal.max(next, 0);
  const status = deriveSalesInvoiceStatus(outstanding, grandTotal);
  await tx.purchaseInvoice.update({
    where: { id: inv.id },
    data: { outstanding: outstanding.toNumber(), grandTotal: grandTotal.toNumber(), status },
  });
  return { outstanding, grandTotal, status };
}
