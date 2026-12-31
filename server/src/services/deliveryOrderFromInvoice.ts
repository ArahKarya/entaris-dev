import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { logger } from '../lib/logger';
import { syncDeliveryBillingInTx } from './deliveryBillingSync';
import { lockArThenSalesInvoiceInTx } from './salesInvoiceStatus';

type Tx = Prisma.TransactionClient;

/** The invoice did not move stock itself: it was billed from notes, or its movements are gone (400). */
export const DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE = 'DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE';

export interface CreateDOFromInvoiceInput {
  invoiceId: string;
  date: string;
  nomorMobil?: string | null;
  driverName?: string | null;
  recipientName?: string | null;
  notes?: string | null;
}

/**
 * Create a Surat Jalan for an invoice that already moved stock and posted COGS (direct sale).
 * Refused (DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE) for an invoice without an active Out movement of
 * its own or with a line billed from a note: since PR-8.S1 only old direct sales qualify.
 * DO items point at the invoice's existing stock movements; non-inventory lines are skipped.
 * No stock change, no new movements, no GL impact (a normal DO submit would double the stock out).
 * The invoice is locked (AR row, then the invoice, as its cancel takes them) before its status and
 * existing note are read: a cancel either waits for the new note and cancels it with the invoice
 * (S-30), or commits first and this call is refused.
 */
export async function createDeliveryOrderFromInvoiceInTx(
  tx: Tx,
  body: CreateDOFromInvoiceInput,
  userId: string,
) {
  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');

  await lockArThenSalesInvoiceInTx(tx, body.invoiceId);
  const invoice = await tx.salesInvoice.findUnique({
    where: { id: body.invoiceId },
    include: {
      items: true,
      customer: true,
    },
  });
  if (!invoice) throw new BusinessError('Invoice tidak ditemukan.');
  if (invoice.status === 'Cancelled') {
    throw new BusinessError(`Invoice ${invoice.invoiceNumber} sudah dibatalkan.`);
  }

  // Guard against making a second DO for the same invoice.
  const existingDO = await tx.deliveryOrder.findFirst({
    where: { invoiceId: invoice.id, status: { not: 'Cancelled' } },
    select: { id: true, doNumber: true },
  });
  if (existingDO) {
    throw new BusinessError(
      `Invoice ${invoice.invoiceNumber} sudah punya surat jalan: ${existingDO.doNumber}.`,
    );
  }

  // Only inventory product lines become DO rows. Service lines are skipped.
  const inventoryLines = invoice.items.filter((it) => it.inventoryItemId);
  if (inventoryLines.length === 0) {
    throw new BusinessError(
      `Invoice ${invoice.invoiceNumber} tidak punya baris barang fisik untuk dikirim.`,
    );
  }

  // Only an old direct-sale invoice that moved the stock itself (plan step 8 decision #8). An
  // invoice billed from notes moved nothing: its goods left on those notes.
  if (invoice.items.some((it) => it.deliveryOrderItemId)) {
    throw new BusinessError(
      `Invoice ${invoice.invoiceNumber} ditagih dari Surat Jalan; Surat Jalan tidak bisa dibuat dari invoice ini.`,
      DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE,
    );
  }
  const ownMovements = await tx.stockMovement.count({
    where: { referenceType: 'SalesInvoice', referenceId: invoice.id, movementType: 'Out', isCancelled: false },
  });
  if (ownMovements === 0) {
    throw new BusinessError(
      `Invoice ${invoice.invoiceNumber} tidak punya mutasi stok keluar aktif sendiri; Surat Jalan dari invoice hanya untuk invoice penjualan langsung lama. Buat Surat Jalan biasa lalu tagih dari Surat Jalan itu.`,
      DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE,
    );
  }

  const fiscalYear = await getOpenFiscalYear(tx, parsedDate);
  const doNumber = await generateDocumentNumber(tx, 'DO', parsedDate, fiscalYear.id);

  const deliveryOrder = await tx.deliveryOrder.create({
    data: {
      doNumber,
      date: parsedDate,
      partyId: invoice.partyId,
      status: 'Submitted',
      notes: body.notes || null,
      nomorMobil: body.nomorMobil || null,
      driverName: body.driverName || null,
      recipientName: body.recipientName || null,
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      invoiceId: invoice.id,
      invoicedAt: invoice.date,
      costPostedBy: 'INVOICE',
    },
  });

  // For each inventory line on the invoice: find its existing Out movement
  // (the one created at invoice submit time) and link a new DO item to it.
  for (const line of inventoryLines) {
    const sm = await tx.stockMovement.findFirst({
      where: {
        referenceType: 'SalesInvoice',
        referenceId: invoice.id,
        itemId: line.inventoryItemId!,
        movementType: 'Out',
        isCancelled: false,
        // unique-ish: same line should match by (item, qty); good enough as
        // a per-line locator since invoice submit creates one SM per line.
        quantity: line.quantity,
      },
      select: { id: true },
    });

    const doItem = await tx.deliveryOrderItem.create({
      data: {
        deliveryOrderId: deliveryOrder.id,
        inventoryItemId: line.inventoryItemId!,
        warehouseId: line.warehouseId,
        itemName: line.itemName,
        quantity: line.quantity,
        unit: line.unit,
        description: line.description,
        stockMovementId: sm?.id ?? null,
      },
    });

    // Back-link the invoice line so the invoice drawer shows the new DO.
    await tx.salesInvoiceItem.update({
      where: { id: line.id },
      data: { deliveryOrderItemId: doItem.id },
    });
  }

  await syncDeliveryBillingInTx(tx, [deliveryOrder.id]);

  logger.info(
    { doId: deliveryOrder.id, doNumber, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, lines: inventoryLines.length },
    'Delivery order created retroactively from existing invoice',
  );

  return deliveryOrder;
}
