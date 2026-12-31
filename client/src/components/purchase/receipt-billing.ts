/**
 * Partial billing of STT lines in the purchase invoice form (E5-R12) — the form side of
 * server/src/services/purchaseBilling.ts. A line billing an STT line is either a partial billing
 * (part of the remainder, the physical quantity, no refaksi) or the final billing that closes the
 * line (refaksi allowed). The form defaults to final, as the server reads an empty mode (#13).
 * The server stays the judge; these checks only keep the form from sending what it refuses.
 */
import { defaultItem, type BillingMode, type InvoiceItem, type PoTerms } from './invoice-item';

export const DEFAULT_BILLING_MODE: BillingMode = 'final';

type Qty = string | number;

/** A line of GET /goods-receipts/pending (unbilledQty / billingStatus since 7.9c). */
export interface PendingReceiptLine {
  id: string;
  itemName?: string | null;
  inventoryItemId?: string | null;
  warehouseId?: string | null;
  description?: string | null;
  unit?: string | null;
  quantity: Qty;
  unbilledQty?: Qty | null;
  billingStatus?: string | null;
  poTerms?: PoTerms | null;
  /** An invoice that bills this line already waits for approval. */
  waitingRequest?: { id: string; requestedBy: string; requestedAt: string } | null;
}

export interface PendingReceipt {
  id: string;
  sttNumber: string;
  date: string;
  nomorMobil?: string | null;
  billingStatus?: string | null;
  items?: PendingReceiptLine[];
}

// Quantities are stored to 3 decimals; compare on that grid so 0.1 + 0.2 never reads as over.
const QTY_DP = 3;
const toQtyGrid = (v: number): number => Math.round(v * 10 ** QTY_DP);

/** What is left to bill on the STT line; older servers without unbilledQty mean the full quantity. */
export function receiptLineRemainder(line: Pick<PendingReceiptLine, 'quantity' | 'unbilledQty'>): number {
  return Number(line.unbilledQty ?? line.quantity);
}

/** Form lines for the open STT lines, the remainder prefilled as quantity, price and PPN from its PO line if there is one. */
export function receiptLinesToItems(
  stt: PendingReceipt,
  newId: () => string = () => crypto.randomUUID(),
): InvoiceItem[] {
  return (stt.items ?? []).map((line) => {
    const remainder = receiptLineRemainder(line);
    return {
      ...defaultItem('material'),
      id: newId(),
      itemName: line.itemName ?? '',
      inventoryItemId: line.inventoryItemId ?? '',
      warehouseId: line.warehouseId ?? '',
      description: line.description ?? '',
      unit: line.unit ?? 'Kg',
      timbanganDiterima: remainder,
      nomorMobil: stt.nomorMobil ?? '',
      goodsReceiptItemId: line.id,
      billingMode: DEFAULT_BILLING_MODE,
      receiptRemainder: remainder,
      rate: line.poTerms?.unitPrice ?? 0,
      taxPct: line.poTerms?.taxPct ?? 0,
      vatTreatment: line.poTerms?.vatTreatment ?? null,
      poTerms: line.poTerms ?? null,
    };
  });
}

/** The other request (not `ownRequestId`) that already bills a line of the STT, if any. */
export function waitingRequestOf(stt: PendingReceipt, ownRequestId?: string | null) {
  return (stt.items ?? []).map((l) => l.waitingRequest).find((w) => w && w.id !== ownRequestId) ?? null;
}

/** Days until the invoice is due: the payment term all PO lines agree on, else the default. */
export function invoiceTermDays(items: readonly Pick<InvoiceItem, 'poTerms'>[], fallback: number): number {
  const terms = new Set(items.flatMap((i) => (i.poTerms?.paymentTermDays != null ? [i.poTerms.paymentTermDays] : [])));
  return terms.size === 1 ? [...terms][0] : fallback;
}

/** The mode an STT line is billed with; unset = final. */
export const billingModeOf = (item: Pick<InvoiceItem, 'billingMode'>): BillingMode =>
  item.billingMode ?? DEFAULT_BILLING_MODE;

/**
 * The line with another mode. A partial billing bills the physical quantity, so its refaksi is
 * cleared; with a truck weight the received weight follows it again (the form derives
 * received = truck − refaksi only when a truck weight is entered).
 */
export function withBillingMode(item: InvoiceItem, mode: BillingMode): InvoiceItem {
  if (mode === 'final' || item.refaksi === 0) return { ...item, billingMode: mode };
  const timbanganDiterima = item.timbanganTruk > 0 ? item.timbanganTruk : item.timbanganDiterima;
  return { ...item, billingMode: mode, refaksi: 0, timbanganDiterima };
}

/** billingMode of the payload line: always sent on an STT line (#13), null elsewhere. */
export function billingModePayload(item: Pick<InvoiceItem, 'goodsReceiptItemId' | 'billingMode'>): { billingMode: BillingMode | null } {
  return { billingMode: item.goodsReceiptItemId ? billingModeOf(item) : null };
}

/** overRemainder: PI_QTY_OVER_RECEIPT; partialRefaksi: PI_PARTIAL_REFAKSI. */
export type ReceiptBillingIssue = 'overRemainder' | 'partialRefaksi';

type IssueFields = Pick<InvoiceItem, 'goodsReceiptItemId' | 'billingMode' | 'refaksi' | 'timbanganDiterima' | 'receiptRemainder'>;

/** Why the server would refuse this STT line, or null; an unknown remainder is left to the server. */
export function receiptBillingIssue(item: IssueFields): ReceiptBillingIssue | null {
  if (!item.goodsReceiptItemId) return null;
  if (billingModeOf(item) === 'partial' && item.refaksi > 0) return 'partialRefaksi';
  const remainder = item.receiptRemainder;
  if (remainder != null && toQtyGrid(item.timbanganDiterima) > toQtyGrid(remainder)) return 'overRemainder';
  return null;
}

/** A partial billing of the whole remainder closes the STT line all the same. */
export function partialClosesLine(item: IssueFields): boolean {
  return (
    !!item.goodsReceiptItemId &&
    billingModeOf(item) === 'partial' &&
    item.receiptRemainder != null &&
    toQtyGrid(item.timbanganDiterima) === toQtyGrid(item.receiptRemainder)
  );
}

/** Context of an STT line in the approval dialog (GET /approvals/requests/:id/context sttLines). */
export interface ApprovalReceiptLine {
  quantity: Qty;
  unbilledQty?: Qty | null;
}

/**
 * The quantity of a queued invoice line does not fit its STT line: a final billing should add up
 * (with refaksi) to the remainder, a partial billing must stay within it. Half a unit of slack on
 * the final billing, as the dialog had before partial billing.
 */
export function approvalReceiptQtyMismatch(
  line: { qty: number; refaksi: number; billingMode?: string | null },
  stt: ApprovalReceiptLine,
): boolean {
  const remainder = receiptLineRemainder(stt);
  if (line.billingMode === 'partial') return toQtyGrid(line.qty) > toQtyGrid(remainder);
  return Math.abs(line.qty + line.refaksi - remainder) > 0.5;
}

/**
 * Badge status of an STT in the list: Submitted splits into Invoiced (Billed) / Partial /
 * CustomerOwned / Uninvoiced. Rows without billingStatus (older servers) fall back to the
 * invoice link, as before partial billing.
 */
export function goodsReceiptDisplayStatus(row: {
  status: string;
  isCustomerOwned: boolean;
  billingStatus?: string | null;
  invoice?: unknown;
}): string {
  if (row.status !== 'Submitted') return row.status;
  const billing = row.billingStatus ?? (row.invoice ? 'Billed' : 'Unbilled');
  if (billing === 'Billed') return 'Invoiced';
  if (billing === 'Partial') return 'Partial';
  return row.isCustomerOwned ? 'CustomerOwned' : 'Uninvoiced';
}
