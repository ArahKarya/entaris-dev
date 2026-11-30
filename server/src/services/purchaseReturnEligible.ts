/**
 * What can still be returned from one source (GET /api/purchase/returns/eligible/:sourceId, E5-R15,
 * plan step 7 §2.8): the lines of a purchase invoice or an STT, each with the quantity left and its
 * payable value per unit. Read only and without locks; the submit checks the same limits again
 * under the purchase locks (services/purchaseReturnSources.ts), with the same pure rules:
 * - an invoice line: covered (receipt_qty_covered, or the line quantity without STT) less its active
 *   returns, at amount / covered; a service or cost line, or one without a warehouse, is not returnable;
 * - an STT line: the remainder not billed yet R, at the locked cost; what is billed is returned from
 *   the invoice (listed per line), and customer-owned or legacy backfill STTs are not returnable.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDay } from '../utils/periodGuard';
import { unbilledRemainder } from './purchaseBilling';
import { returnableQty } from './purchaseReturnLines';
import {
  PURCHASE_RETURN_CUSTOMER_OWNED, PURCHASE_RETURN_LEGACY_RECEIPT, PURCHASE_RETURN_NO_WAREHOUSE,
  PURCHASE_RETURN_SERVICE_LINE, PURCHASE_RETURN_SOURCE_STATUS,
} from './purchaseReturnSources';

type Db = Pick<Prisma.TransactionClient, 'purchaseInvoice' | 'goodsReceipt' | 'purchaseReturnItem' | 'purchaseInvoiceItem'>;

const ACTIVE_RETURN = { purchaseReturn: { status: { not: 'Cancelled' as const } } };
const qty = (d: Decimal) => d.toDecimalPlaces(3).toNumber();
const dec = (v: { toString(): string } | null | undefined) => new Decimal(v?.toString() ?? 0);

export interface EligibleLine {
  purchaseInvoiceItemId: string | null;
  goodsReceiptItemId: string | null;
  sttNumber: string | null;
  itemName: string;
  inventoryItemId: string | null;
  warehouseId: string | null;
  warehouseName: string | null;
  unit: string;
  /** Invoice: the physical quantity the line covers. STT: the received quantity. */
  quantity: number;
  /** STT only: quantity billed by active invoices (returned from those invoices). */
  billedQty: number;
  alreadyReturned: number;
  remaining: number;
  apUnitValue: number;
  /** Error code the submit would refuse this line with, null when it can be returned. */
  blockedCode: string | null;
  /** STT only: the active invoices billing the line. */
  invoices: Array<{ id: string; invoiceNumber: string }>;
}

export interface EligibleSource {
  source: {
    kind: 'invoice' | 'receipt';
    id: string;
    number: string;
    status: string;
    date: string;
    /** The return may not be dated before this day (latest of the STT and invoice dates). */
    earliestReturnDate: string;
    outstanding: number;
    supplier: { id: string; name: string };
    /** Error code the submit would refuse the whole source with, null when it can be returned. */
    blockedCode: string | null;
  };
  lines: EligibleLine[];
}

const latestDay = (dates: readonly Date[]) => dates.map((d) => businessDay(d)).sort().at(-1)!;

async function invoiceEligible(db: Db, id: string): Promise<EligibleSource | null> {
  const pi = await db.purchaseInvoice.findUnique({
    where: { id },
    include: {
      supplier: { select: { id: true, name: true } },
      items: {
        include: {
          warehouse: { select: { name: true } },
          goodsReceiptItem: {
            select: {
              id: true, quantity: true, unit: true, warehouseId: true, inventoryItemId: true,
              warehouse: { select: { name: true } }, goodsReceipt: { select: { sttNumber: true, date: true } },
            },
          },
        },
      },
    },
  });
  if (!pi) return null;
  const prior = await db.purchaseReturnItem.groupBy({
    by: ['purchaseInvoiceItemId'],
    where: { purchaseInvoiceItemId: { in: pi.items.map((it) => it.id) }, ...ACTIVE_RETURN },
    _sum: { quantity: true },
  });
  const returned = new Map(prior.map((r) => [r.purchaseInvoiceItemId!, dec(r._sum.quantity)]));
  const lines = pi.items.map((it): EligibleLine => {
    const gr = it.goodsReceiptItem;
    const covered = gr ? dec(it.receiptQtyCovered ?? gr.quantity) : dec(it.quantity);
    const done = returned.get(it.id) ?? new Decimal(0);
    const itemId = gr?.inventoryItemId ?? it.inventoryItemId;
    const warehouseId = gr?.warehouseId ?? it.warehouseId;
    const blockedCode = !itemId ? PURCHASE_RETURN_SERVICE_LINE : !warehouseId ? PURCHASE_RETURN_NO_WAREHOUSE : null;
    return {
      purchaseInvoiceItemId: it.id, goodsReceiptItemId: gr?.id ?? null, sttNumber: gr?.goodsReceipt.sttNumber ?? null,
      itemName: it.itemName, inventoryItemId: itemId, warehouseId, warehouseName: gr?.warehouse.name ?? it.warehouse?.name ?? null,
      unit: gr?.unit ?? it.unit, quantity: qty(covered), billedQty: 0, alreadyReturned: qty(done),
      remaining: blockedCode ? 0 : qty(returnableQty(covered, done)),
      apUnitValue: covered.gt(0) ? dec(it.amount).div(covered).toDecimalPlaces(6).toNumber() : 0,
      blockedCode, invoices: [],
    };
  });
  const sttDates = pi.items.flatMap((it) => (it.goodsReceiptItem ? [it.goodsReceiptItem.goodsReceipt.date] : []));
  return {
    source: {
      kind: 'invoice', id: pi.id, number: pi.invoiceNumber, status: pi.status, date: businessDay(pi.date),
      earliestReturnDate: latestDay([pi.date, ...sttDates]), outstanding: dec(pi.outstanding).toNumber(), supplier: pi.supplier,
      blockedCode: pi.status === 'Draft' || pi.status === 'Cancelled' ? PURCHASE_RETURN_SOURCE_STATUS : null,
    },
    lines,
  };
}

function receiptBlock(stt: { status: string; isCustomerOwned: boolean; isLegacyBackfill: boolean }): string | null {
  if (stt.status !== 'Submitted') return PURCHASE_RETURN_SOURCE_STATUS;
  if (stt.isCustomerOwned) return PURCHASE_RETURN_CUSTOMER_OWNED;
  return stt.isLegacyBackfill ? PURCHASE_RETURN_LEGACY_RECEIPT : null;
}

async function receiptEligible(db: Db, id: string): Promise<EligibleSource | null> {
  const stt = await db.goodsReceipt.findUnique({
    where: { id },
    include: { supplier: { select: { id: true, name: true } }, items: { include: { warehouse: { select: { name: true } } } } },
  });
  if (!stt) return null;
  const billing = await db.purchaseInvoiceItem.findMany({
    where: { goodsReceiptItemId: { in: stt.items.map((l) => l.id) }, purchaseInvoice: { status: { not: 'Cancelled' } } },
    select: { goodsReceiptItemId: true, purchaseInvoice: { select: { id: true, invoiceNumber: true } } },
  });
  const blockedCode = receiptBlock(stt);
  const lines = stt.items.map((gr): EligibleLine => {
    const remainder = unbilledRemainder({ quantity: dec(gr.quantity), qtyInvoiced: dec(gr.qtyInvoiced), qtyReturnedUnbilled: dec(gr.qtyReturnedUnbilled) });
    return {
      purchaseInvoiceItemId: null, goodsReceiptItemId: gr.id, sttNumber: stt.sttNumber, itemName: gr.itemName,
      inventoryItemId: gr.inventoryItemId, warehouseId: gr.warehouseId, warehouseName: gr.warehouse.name, unit: gr.unit,
      quantity: qty(dec(gr.quantity)), billedQty: qty(dec(gr.qtyInvoiced)), alreadyReturned: qty(dec(gr.qtyReturnedUnbilled)),
      remaining: blockedCode ? 0 : qty(Decimal.max(remainder, 0)), apUnitValue: dec(gr.lockedUnitCost).toNumber(), blockedCode: null,
      invoices: billing.filter((b) => b.goodsReceiptItemId === gr.id).map((b) => b.purchaseInvoice),
    };
  });
  return {
    source: {
      kind: 'receipt', id: stt.id, number: stt.sttNumber, status: stt.status, date: businessDay(stt.date),
      earliestReturnDate: businessDay(stt.date), outstanding: 0, supplier: stt.supplier, blockedCode,
    },
    lines,
  };
}

/** The returnable lines of the invoice or STT with this id; null when neither exists. */
export async function purchaseReturnEligible(db: Db, sourceId: string): Promise<EligibleSource | null> {
  return (await invoiceEligible(db, sourceId)) ?? receiptEligible(db, sourceId);
}
