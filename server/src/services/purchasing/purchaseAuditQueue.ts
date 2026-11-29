// approval-queue section of the purchase audit (purchaseAudit.ts): which queued purchase invoice
// requests would fail the hard rules that later step-7 PRs add, read from the stored payload (the
// original request body, executed as is on approve, services/approvalDecision.ts). Pure apart from
// the two reads in runApprovalQueue. Causes, one row per request and cause:
//   service-line-no-account   a line with neither an item nor an STT line has no account (7.7a2)
//   item-line-without-receipt a line with an item but no STT line (refused already today)
//   receipt-line-missing      the STT line does not exist or its STT is cancelled
//   receipt-item-mismatch     the line's item or warehouse differs from its STT line (7.8a)
//   qty-over-receipt          the line's qty exceeds its STT line's qty (7.8a)
//   receipt-line-billed       an active invoice already bills the STT line (7.9b)
//   revise-price-requeue      every queued price revision: refused with "submit again" from 7.10b on

import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { approvalQueueSql, queuedReceiptLinesSql } from './purchaseAuditSql';
import type { PurchaseAuditRow, Tx } from './purchaseAuditTypes';

export interface QueuedReceiptLine {
  id: string;
  inventoryItemId: string;
  warehouseId: string;
  quantity: string;
  sttNumber: string;
  status: string;
  billed: boolean;
}

export interface QueueFinding {
  cause: string;
  /** 1-based line numbers of the payload the cause applies to. */
  lines: number[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

function decimalOf(v: unknown): Decimal | null {
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  try {
    const d = new Decimal(v);
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

/** The received weight when one above 0 is given, else the quantity (effectiveQuantity in purchaseInvoiceCalc.ts). */
function lineQty(line: Record<string, unknown>): Decimal | null {
  const weighed = decimalOf(line.timbanganDiterima);
  return weighed && weighed.gt(0) ? weighed : decimalOf(line.quantity);
}

/** Lines of a queued purchase invoice payload; anything that is not an object is skipped. */
export function payloadLines(payload: unknown): Record<string, unknown>[] {
  if (!isRecord(payload) || !Array.isArray(payload.items)) return [];
  return payload.items.filter(isRecord);
}

/** STT line ids named by a payload. */
export function payloadReceiptLineIds(payload: unknown): string[] {
  return payloadLines(payload).map((l) => text(l.goodsReceiptItemId)).filter((id): id is string => id !== null);
}

function lineCauses(line: Record<string, unknown>, receipts: ReadonlyMap<string, QueuedReceiptLine>): string[] {
  const itemId = text(line.inventoryItemId);
  const receiptId = text(line.goodsReceiptItemId);
  if (!receiptId) {
    if (itemId) return ['item-line-without-receipt'];
    return text(line.accountId) ? [] : ['service-line-no-account'];
  }
  const gr = receipts.get(receiptId);
  if (!gr || gr.status === 'Cancelled') return ['receipt-line-missing'];
  const causes: string[] = [];
  const warehouseId = text(line.warehouseId);
  if ((itemId && itemId !== gr.inventoryItemId) || (warehouseId && warehouseId !== gr.warehouseId)) causes.push('receipt-item-mismatch');
  const qty = lineQty(line);
  if (qty && qty.gt(gr.quantity)) causes.push('qty-over-receipt');
  if (gr.billed) causes.push('receipt-line-billed');
  return causes;
}

/** Hard-rule failures of one queued purchase invoice payload, grouped by cause in first-seen order. */
export function queuedInvoiceFindings(payload: unknown, receipts: ReadonlyMap<string, QueuedReceiptLine>): QueueFinding[] {
  const byCause = new Map<string, number[]>();
  payloadLines(payload).forEach((line, idx) => {
    for (const cause of lineCauses(line, receipts)) byCause.set(cause, [...(byCause.get(cause) ?? []), idx + 1]);
  });
  return [...byCause].map(([cause, lines]) => ({ cause, lines }));
}

interface QueuedRequest {
  id: string;
  documentType: string;
  status: string;
  documentId: string | null;
  documentNumber: string | null;
  createdAt: Date;
  payload: Prisma.JsonValue;
  requester: string | null;
}

interface Names {
  suppliers: Map<string, string>;
  invoices: Map<string, { invoiceNumber: string; supplier: string | null }>;
}

async function loadNames(tx: Tx, requests: readonly QueuedRequest[]): Promise<Names> {
  const partyIds = [...new Set(requests.map((r) => (isRecord(r.payload) ? text(r.payload.partyId) : null)).filter((id): id is string => !!id))];
  const invoiceIds = [...new Set(requests.filter((r) => r.documentType === 'PurchaseInvoiceRevisePrice' && r.documentId).map((r) => r.documentId!))];
  const [parties, invoices] = await Promise.all([
    partyIds.length ? tx.party.findMany({ where: { id: { in: partyIds } }, select: { id: true, name: true } }) : [],
    invoiceIds.length
      ? tx.purchaseInvoice.findMany({ where: { id: { in: invoiceIds } }, select: { id: true, invoiceNumber: true, supplier: { select: { name: true } } } })
      : [],
  ]);
  return {
    suppliers: new Map(parties.map((p) => [p.id, p.name])),
    invoices: new Map(invoices.map((i) => [i.id, { invoiceNumber: i.invoiceNumber, supplier: i.supplier.name }])),
  };
}

function requestRow(r: QueuedRequest, cause: string, supplier: string | null, detail: string): PurchaseAuditRow {
  return {
    section: 'approval-queue',
    cause,
    key: r.id,
    // A queued new invoice has no number yet (document_number holds the queue label).
    document: r.documentType === 'PurchaseInvoice' ? r.id : r.documentNumber ?? r.id,
    date: businessDayOf(r.createdAt),
    supplier,
    item: null,
    quantity: null,
    amount: null,
    detail: `${r.documentType} ${r.status}, requested by ${r.requester ?? '-'}; ${detail}`,
  };
}

/** Runs the approval-queue section over the caller's transaction. */
export async function runApprovalQueue(tx: Tx): Promise<PurchaseAuditRow[]> {
  const requests = await tx.$queryRaw<QueuedRequest[]>(approvalQueueSql());
  const ids = [...new Set(requests.flatMap((r) => (r.documentType === 'PurchaseInvoice' ? payloadReceiptLineIds(r.payload) : [])))];
  const lines = ids.length ? await tx.$queryRaw<QueuedReceiptLine[]>(queuedReceiptLinesSql(ids)) : [];
  const receipts = new Map(lines.map((l) => [l.id, l]));
  const names = await loadNames(tx, requests);

  return requests.flatMap((r) => {
    if (r.documentType === 'PurchaseInvoiceRevisePrice') {
      const inv = r.documentId ? names.invoices.get(r.documentId) : undefined;
      return [requestRow(r, 'revise-price-requeue', inv?.supplier ?? null,
        `invoice ${inv?.invoiceNumber ?? r.documentId ?? '-'}: refused with "submit again" once full price revision ships`)];
    }
    const partyId = isRecord(r.payload) ? text(r.payload.partyId) : null;
    const supplier = partyId ? names.suppliers.get(partyId) ?? null : null;
    return queuedInvoiceFindings(r.payload, receipts).map((f) => {
      const stt = f.lines
        .map((n) => text(payloadLines(r.payload)[n - 1]?.goodsReceiptItemId))
        .map((id) => (id ? receipts.get(id)?.sttNumber : undefined))
        .filter((s): s is string => !!s);
      return requestRow(r, f.cause, supplier, `line(s) ${f.lines.join(', ')}${stt.length ? `; STT ${[...new Set(stt)].join(' ')}` : ''}`);
    });
  });
}
