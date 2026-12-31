/**
 * What the invoice form is told about an STT line that can still be billed (GET /goods-receipts/pending):
 * - poTerms: number, payment term, net unit price, PPN % and PPN treatment of its PO line, by the rule the three-way match compares
 *   with (threeWayMatchLoad.ts): only in the unit of the PO line, and no price when the PO has none;
 * - waitingRequest: a purchase invoice waiting for approval that already bills the line. It changes no
 *   quantity: the remainder is only taken when the invoice is posted.
 */
import type { Prisma, VatTreatment } from '@prisma/client';
import type { prisma } from '../../lib/prisma';
import { businessDayOf } from '../../utils/businessDate';
import { stillWaiting } from '../approvalOrigin';
import { poNetUnitPrice, sameUnit } from './poPricing';

type Db = Prisma.TransactionClient | typeof prisma;

/** purchase_invoice_items.rate keeps 2 decimals. */
const RATE_DP = 2;

export const PO_BILLING_TERMS_SELECT = {
  unit: true, estimatedRate: true, discount: true, taxPct: true, vatTreatment: true, purchaseOrder: { select: { poNumber: true, date: true, paymentTermDays: true } },
} satisfies Prisma.PurchaseOrderItemSelect;

type PoLine = Prisma.PurchaseOrderItemGetPayload<{ select: typeof PO_BILLING_TERMS_SELECT }>;

export interface PoTerms {
  poNumber: string;
  /** After the line discount, before PPN; null when the PO line has no price. */
  unitPrice: number | null;
  taxPct: number;
  /** YYYY-MM-DD. On a day the company was not PKP nobody chose the treatment: it is then no suggestion for a PKP Invoice. */
  poDate: string;
  /** What the PO stored; the form offers it, the server never takes it over by itself. */
  vatTreatment: VatTreatment | null;
  paymentTermDays: number | null;
}

export interface WaitingInvoiceRequest {
  id: string;
  requestedBy: string;
  requestedAt: Date;
}

export function poTermsOf(line: { unit: string; purchaseOrderItem: PoLine | null }): PoTerms | null {
  const po = line.purchaseOrderItem;
  if (!po || !sameUnit(po.unit, line.unit)) return null;
  const net = poNetUnitPrice(po).toDecimalPlaces(RATE_DP);
  const { poNumber, date, paymentTermDays } = po.purchaseOrder;
  return {
    poNumber, poDate: businessDayOf(date), unitPrice: net.gt(0) ? net.toNumber() : null, taxPct: Number(po.taxPct),
    vatTreatment: po.vatTreatment, paymentTermDays,
  };
}

/** STT line ids of a queued invoice; anything else in the stored JSON is ignored. */
function receiptLineIds(payload: unknown): string[] {
  const items = (payload as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  return items.map((i) => (i as { goodsReceiptItemId?: unknown } | null)?.goodsReceiptItemId).filter((id): id is string => typeof id === 'string');
}

/** The oldest waiting invoice request per STT line of this Supplier. */
export async function waitingInvoiceRequests(db: Db, partyId: string): Promise<Map<string, WaitingInvoiceRequest>> {
  const requests = await db.approvalRequest.findMany({
    where: { ...stillWaiting(new Date()), documentType: 'PurchaseInvoice', payload: { path: ['partyId'], equals: partyId } },
    select: { id: true, payload: true, createdAt: true, requester: { select: { fullName: true } } },
    orderBy: { createdAt: 'desc' },
  });
  return new Map(requests.flatMap((r) => receiptLineIds(r.payload).map((lineId) => [
    lineId, { id: r.id, requestedBy: r.requester.fullName, requestedAt: r.createdAt },
  ] as const)));
}

type HintedLine = { id: string; unit: string; purchaseOrderItem: PoLine | null };

/** The STT with both hints on each line, in place of the PO line itself. */
export function withInvoiceHints<L extends HintedLine, T extends { items: L[] }>(
  stt: T,
  waiting: ReadonlyMap<string, WaitingInvoiceRequest>,
) {
  return {
    ...stt,
    items: stt.items.map(({ purchaseOrderItem, ...line }) => ({
      ...line, poTerms: poTermsOf({ unit: line.unit, purchaseOrderItem }), waitingRequest: waiting.get(line.id) ?? null,
    })),
  };
}
