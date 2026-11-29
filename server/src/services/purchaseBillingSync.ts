/**
 * Writes the billing state of STTs from their active purchase invoice lines (E5-R12, plan §2.4):
 * goods_receipt_items.qty_invoiced = Σ receipt_qty_covered of the lines whose invoice is not
 * Cancelled, goods_receipts.billing_status from its lines (receiptBillingStatus, the rule the
 * migration 20261130500000_purchase_partial_billing applied), and the display link
 * goods_receipts.invoice_id / invoiced_at = the first active invoice (by date, then number), or none.
 *
 * Recounted rather than incremented, so the invoice submit (the new lines are active) and the
 * invoice cancel (the claimed invoice is Cancelled already) share one writer. The caller holds the
 * STT header locks and the locks of the lines whose quantity changes (steps 1b and 1c of the
 * purchase lock order, services/inventory/stockLocks.ts); a line whose qty_invoiced stays the same is
 * not written.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { receiptBillingStatus, type ReceiptLineQuantities } from './purchaseBilling';

type Tx = Prisma.TransactionClient;

const ACTIVE_INVOICE = { status: { not: 'Cancelled' as const } };

export async function syncReceiptBillingInTx(tx: Tx, goodsReceiptIds: readonly string[]): Promise<void> {
  const ids = [...new Set(goodsReceiptIds)];
  if (ids.length === 0) return;
  const rows = await tx.goodsReceiptItem.findMany({
    where: { goodsReceiptId: { in: ids } },
    select: { id: true, goodsReceiptId: true, quantity: true, qtyInvoiced: true, qtyReturnedUnbilled: true },
    orderBy: { id: 'asc' },
  });
  const covered = await tx.purchaseInvoiceItem.groupBy({
    by: ['goodsReceiptItemId'],
    where: { goodsReceiptItemId: { in: rows.map((r) => r.id) }, purchaseInvoice: ACTIVE_INVOICE },
    _sum: { receiptQtyCovered: true },
  });
  const coveredById = new Map(covered.map((c) => [c.goodsReceiptItemId, new Decimal(c._sum.receiptQtyCovered?.toString() ?? 0)]));

  const linesByReceipt = new Map<string, ReceiptLineQuantities[]>(ids.map((id) => [id, []]));
  for (const row of rows) {
    const line: ReceiptLineQuantities = {
      quantity: new Decimal(row.quantity.toString()),
      qtyInvoiced: coveredById.get(row.id) ?? new Decimal(0),
      qtyReturnedUnbilled: new Decimal(row.qtyReturnedUnbilled.toString()),
    };
    // The hard match rule keeps every billing within the remainder under these locks.
    if (line.qtyInvoiced.plus(line.qtyReturnedUnbilled).gt(line.quantity)) {
      throw new Error(`syncReceiptBillingInTx: goods receipt line ${row.id} is billed past its quantity`);
    }
    if (!line.qtyInvoiced.eq(row.qtyInvoiced.toString())) {
      await tx.goodsReceiptItem.update({ where: { id: row.id }, data: { qtyInvoiced: line.qtyInvoiced.toString() } });
    }
    linesByReceipt.get(row.goodsReceiptId)!.push(line);
  }

  for (const [goodsReceiptId, lines] of linesByReceipt) {
    const first = await tx.purchaseInvoiceItem.findFirst({
      where: { goodsReceiptItem: { goodsReceiptId }, purchaseInvoice: ACTIVE_INVOICE },
      select: { purchaseInvoice: { select: { id: true, date: true } } },
      orderBy: [{ purchaseInvoice: { date: 'asc' } }, { purchaseInvoice: { invoiceNumber: 'asc' } }],
    });
    await tx.goodsReceipt.update({
      where: { id: goodsReceiptId },
      data: {
        billingStatus: receiptBillingStatus(lines),
        invoiceId: first?.purchaseInvoice.id ?? null,
        invoicedAt: first?.purchaseInvoice.date ?? null,
      },
    });
  }
}
