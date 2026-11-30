/**
 * Pure helpers for Retur Pembelian (E5-R15): the shape of GET /purchase/returns/eligible/:sourceId,
 * the request body of POST /purchase/returns and the value estimate the form shows. The server
 * recomputes every value under the purchase locks (services/purchaseReturnSubmit.ts), so these only
 * mirror its rules for display:
 * - each line returns qty x apUnitValue, rounded to cents (the line that returns its last unit takes
 *   exactly what is left on the server, so the estimate can differ by a cent);
 * - from an invoice the value lowers the payable up to the outstanding, the rest becomes a Supplier
 *   credit on Uang Muka Pembelian; from an STT not billed yet it lowers Hutang Belum Ditagih.
 */
export type ReturnSourceKind = 'invoice' | 'receipt';

export interface EligibleReturnLine {
  purchaseInvoiceItemId: string | null;
  goodsReceiptItemId: string | null;
  sttNumber: string | null;
  itemName: string;
  inventoryItemId: string | null;
  warehouseId: string | null;
  warehouseName: string | null;
  unit: string;
  quantity: number;
  billedQty: number;
  alreadyReturned: number;
  remaining: number;
  apUnitValue: number;
  blockedCode: string | null;
  invoices: Array<{ id: string; invoiceNumber: string }>;
}

export interface EligibleReturnSource {
  source: {
    kind: ReturnSourceKind;
    id: string;
    number: string;
    status: string;
    date: string;
    earliestReturnDate: string;
    outstanding: number;
    supplier: { id: string; name: string };
    blockedCode: string | null;
  };
  lines: EligibleReturnLine[];
}

export interface PurchaseReturnItemBody {
  purchaseInvoiceItemId?: string;
  goodsReceiptItemId?: string;
  quantity: number;
}

export interface PurchaseReturnBody {
  date: string;
  purchaseInvoiceId?: string;
  goodsReceiptId?: string;
  reason: string | null;
  items: PurchaseReturnItemBody[];
}

export interface ReturnSummary {
  total: number;
  /** Invoice source: lowers Hutang Usaha (at most the outstanding). */
  apReduce: number;
  /** Invoice source: the part above the outstanding, a Supplier credit. */
  credit: number;
  /** STT source: lowers Hutang Belum Ditagih. */
  accrualReduce: number;
}

/** Quantities typed in the form, by line key. */
export type ReturnQtyInput = Readonly<Record<string, string | undefined>>;

const EPS = 1e-9;
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Stable key of an eligible line: the invoice line id, else the STT line id. */
export const lineKey = (l: Pick<EligibleReturnLine, 'purchaseInvoiceItemId' | 'goodsReceiptItemId'>): string =>
  l.purchaseInvoiceItemId ?? l.goodsReceiptItemId ?? '';

/** The typed quantity as a number (empty or not a number = 0). */
export function typedQty(input: ReturnQtyInput, key: string): number {
  const n = Number(input[key] ?? '');
  return Number.isFinite(n) ? n : 0;
}

/** True when the typed quantity is above what the line still allows. */
export const isOverRemaining = (line: EligibleReturnLine, qty: number): boolean => qty > line.remaining + EPS;

/** True when the return date is before the latest source date (server: PURCHASE_RETURN_BEFORE_SOURCE). */
export const isBeforeSource = (date: string, earliest: string | null | undefined): boolean =>
  !!date && !!earliest && date < earliest;

export function returnSummary(eligible: EligibleReturnSource | null | undefined, input: ReturnQtyInput): ReturnSummary {
  const empty = { total: 0, apReduce: 0, credit: 0, accrualReduce: 0 };
  if (!eligible) return empty;
  const total = round2(eligible.lines.reduce((sum, l) => {
    const qty = typedQty(input, lineKey(l));
    return qty > 0 ? sum + round2(qty * l.apUnitValue) : sum;
  }, 0));
  if (eligible.source.kind === 'receipt') return { ...empty, total, accrualReduce: total };
  const apReduce = Math.min(total, Math.max(eligible.source.outstanding, 0));
  return { ...empty, total, apReduce, credit: round2(total - apReduce) };
}

/** POST /purchase/returns body: one source and the lines with a quantity > 0. */
export function buildReturnBody(
  eligible: EligibleReturnSource,
  input: ReturnQtyInput,
  meta: { date: string; reason: string },
): PurchaseReturnBody {
  const isInvoice = eligible.source.kind === 'invoice';
  const items = eligible.lines.flatMap((l): PurchaseReturnItemBody[] => {
    const quantity = typedQty(input, lineKey(l));
    if (quantity <= 0) return [];
    return [isInvoice ? { purchaseInvoiceItemId: l.purchaseInvoiceItemId!, quantity } : { goodsReceiptItemId: l.goodsReceiptItemId!, quantity }];
  });
  const reason = meta.reason.trim();
  return {
    date: meta.date,
    ...(isInvoice ? { purchaseInvoiceId: eligible.source.id } : { goodsReceiptId: eligible.source.id }),
    reason: reason || null,
    items,
  };
}

/** The payable value a posted return took back: Hutang Usaha + Hutang Belum Ditagih + Supplier credit. */
export function returnTotal(r: { apReducedAmount: string | number; accrualReducedAmount: string | number; creditCreatedAmount: string | number }): number {
  return round2(Number(r.apReducedAmount || 0) + Number(r.accrualReducedAmount || 0) + Number(r.creditCreatedAmount || 0));
}

/** Invoice statuses a return can start from (server: not Draft or Cancelled). */
export const RETURNABLE_INVOICE_STATUSES: ReadonlySet<string> = new Set(['Submitted', 'PartiallyPaid', 'Paid', 'Overdue']);

/** Line hint keys (purchasing:purchaseReturnForm.blocked.*) for the codes the eligible route sends. */
const BLOCKED_HINTS = [
  'PURCHASE_RETURN_SERVICE_LINE',
  'PURCHASE_RETURN_NO_WAREHOUSE',
  'PURCHASE_RETURN_SOURCE_STATUS',
  'PURCHASE_RETURN_CUSTOMER_OWNED',
  'PURCHASE_RETURN_LEGACY_RECEIPT',
] as const;
export type BlockedHint = (typeof BLOCKED_HINTS)[number];

export const blockedHint = (code: string | null | undefined): BlockedHint | null =>
  code && (BLOCKED_HINTS as readonly string[]).includes(code) ? (code as BlockedHint) : null;

/** The form state a queued return sent back for revision reopens with (PUT /approvals/requests/:id/resubmit). */
export interface ReturnResubmitDraft {
  kind: ReturnSourceKind;
  sourceId: string;
  date: string;
  reason: string;
  notes: string | null;
  qty: Record<string, string>;
}

/**
 * Reads a PurchaseReturn approval payload (CreatePurchaseReturnSchema) back into form state. The qty
 * map uses lineKey: the invoice line id for an invoice source, the STT line id for an STT source.
 * null = the payload names no source, so there is nothing to reopen.
 */
export function returnResubmitDraft(payload: unknown): ReturnResubmitDraft | null {
  const p = (payload ?? {}) as Partial<PurchaseReturnBody> & { notes?: string | null; purchaseInvoiceId?: string | null; goodsReceiptId?: string | null };
  const kind: ReturnSourceKind | null = p.purchaseInvoiceId ? 'invoice' : p.goodsReceiptId ? 'receipt' : null;
  const sourceId = p.purchaseInvoiceId ?? p.goodsReceiptId;
  if (!kind || !sourceId) return null;
  const qty = Object.fromEntries((Array.isArray(p.items) ? p.items : []).flatMap((item): Array<[string, string]> => {
    const key = kind === 'invoice' ? item?.purchaseInvoiceItemId : item?.goodsReceiptItemId;
    return key && Number(item.quantity) > 0 ? [[key, String(item.quantity)]] : [];
  }));
  return {
    kind,
    sourceId,
    date: typeof p.date === 'string' ? p.date : '',
    reason: typeof p.reason === 'string' ? p.reason : '',
    notes: typeof p.notes === 'string' ? p.notes : null,
    qty,
  };
}
