/** Pure formatting + estimation helpers shared by ApprovalPanel and its detail dialog. */

import i18n from '@/i18n';
import { LOCALE } from '@/lib/format';
import { exactRupiah, type AiRequestSummary, type AmountState } from './ai-request-summary';
import { sumKg } from '@/lib/massUnits';

export const fmtNum = (n: number) => n.toLocaleString(LOCALE, { maximumFractionDigits: 3 });
export const fmtDate = (d: string) =>
  new Date(d).toLocaleDateString(LOCALE, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Request types with a translated label (`approvals:docTypes.*`). */
const REQUEST_DOC_TYPES = [
  'PurchaseInvoice',
  'ProductionRun',
  'SalesReturn',
  'DeliveryOrder',
  'PurchaseOrder',
  'ProductionRunEdit',
  'PurchaseInvoiceRevisePrice',
  'PurchaseReturn',
  'SalesInvoiceCloseRemainder',
  'DeliveryOrderCloseRemainder',
  'StockOpname',
] as const;
type RequestDocType = (typeof REQUEST_DOC_TYPES)[number];
const isRequestDocType = (t: string): t is RequestDocType => (REQUEST_DOC_TYPES as readonly string[]).includes(t);

/** Display label for a known request document type, or the raw type when unknown. */
export const docTypeLabel = (t: string): string => (isRequestDocType(t) ? i18n.t(`approvals:docTypes.${t}`) : t);

/** Pengajuan yang MENGUBAH dokumen existing (bukan membuat baru) → tampil sebagai perbandingan. */
export const isEditApprovalType = (t: string) =>
  t === 'ProductionRunEdit' || t === 'PurchaseInvoiceRevisePrice' || t === 'SalesInvoiceCloseRemainder' || t === 'DeliveryOrderCloseRemainder';

/** Permintaan dari agen AIRA lewat MCP (documentType `ai_tool:<nama>`): dijalankan sebagai pengaju saat disetujui. */
export const isAiToolApproval = (t: string) => t.startsWith('ai_tool:');

/**
 * Types whose requester can send the request in again after "Minta Edit"; any other type is closed as
 * Rejected (server: services/approvalResubmit.ts comesBackAfterRevision).
 */
const TYPES_THAT_COME_BACK: readonly string[] = ['PurchaseInvoice', 'PurchaseReturn', 'ProductionRun', 'PurchaseOrder'];
export const comesBackAfterRevision = (t: string) => TYPES_THAT_COME_BACK.includes(t);

/** An approved AIRA request whose route made a request for the document: nothing is recorded yet. */
export const isForwardedRequest = (r: { documentType: string; status: string; payload?: { result?: { status?: number } } | null }) =>
  isAiToolApproval(r.documentType) && r.status === 'Approved' && r.payload?.result?.status === 202;

/** Label tampilan tipe pengajuan (mengenali ai_tool:*). */
export const approvalTypeLabel = (t: string) => (isAiToolApproval(t) ? i18n.t('approvals:docTypes.aiTool') : docTypeLabel(t));

/** A button that lands under a finger already tapping stays inactive this long. */
export const SETTLE_MS = 1000;

/**
 * What stands for the document in a waiting request: its number, or what the server's stored text (always
 * Indonesian) says beyond the request type, in the interface language. Null when it says nothing more.
 */
export function pendingDocumentNote(documentNumber: string | null): string | null {
  // The request type is already on the row, so only the draft's number is left to say.
  const draft = /^Data Produksi (\S+)$/.exec(documentNumber ?? '')?.[1];
  if (draft) return draft;
  if (!documentNumber?.includes('(menunggu approval')) return documentNumber;
  const source = /^Retur Pembelian (.+) \(menunggu approval\)$/.exec(documentNumber)?.[1];
  if (source) return i18n.t('approvals:panel.approveDialog.fromDocument', { number: source });
  return documentNumber.includes('stok minus') ? i18n.t('approvals:panel.approveDialog.negativeStock') : null;
}

export type RequestValue = { kind: 'known'; text: string } | { kind: 'none' } | { kind: 'unknown' };

/** What an approver is told a request is worth: never a dash or Rp 0 for a value that is not known. */
export function requestValue(r: {
  documentType: string; amount: number | string | null; amountState?: AmountState | null; payload?: { summary?: AiRequestSummary } | null;
}): RequestValue {
  if (isAiToolApproval(r.documentType)) {
    if (r.amountState === 'tanpa_nilai') return { kind: 'none' };
    const total = r.payload?.summary?.total ?? r.amount;
    return r.amountState === 'rupiah' && total != null ? { kind: 'known', text: exactRupiah(String(total)) } : { kind: 'unknown' };
  }
  if (r.amount == null) return { kind: 'unknown' };
  if (r.documentType === 'ProductionRun' || r.documentType === 'ProductionRunEdit') {
    return { kind: 'known', text: i18n.t('approvals:panel.amountKgInput', { value: fmtNum(Number(r.amount)) }) };
  }
  // A delivery note has no price: it is always sent in with 0.
  if (r.documentType === 'DeliveryOrder' && Number(r.amount) === 0) return { kind: 'none' };
  return { kind: 'known', text: exactRupiah(String(r.amount)) };
}

/** 2 decimals, half-up (server: Decimal ROUND_HALF_UP). */
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Line total (hargaAkhir) of one PI line in an approval payload, mirroring server
// purchaseInvoiceCalc.computePurchaseItem: qty = timbanganDiterima when > 0, else quantity;
// subtotal = qty×rate×(1−disc%), then + PPN − PPh − potonganItem, each step rounded to 2 decimals.
// The payload has no it.amount, so it is always computed.
export function piLineTotal(it: any): number {
  const received = Number(it.timbanganDiterima ?? 0);
  const qty = received > 0 ? received : Number(it.quantity ?? 0);
  const base = qty * Number(it.rate ?? 0);
  const subtotal = round2(base - base * (Number(it.discount ?? 0) / 100));
  const ppn = round2(subtotal * (Number(it.taxPct ?? 0) / 100));
  const pph = round2(subtotal * (Number(it.pphPct ?? 0) / 100));
  return round2(subtotal + ppn - pph - Number(it.potonganItem ?? 0));
}

export interface PiTotals {
  /** Σ line totals; each line already has its potonganItem deducted. */
  subtotal: number;
  potonganItem: number;
  biayaLain: number;
  grandTotal: number;
}

/** Totals from GET /approvals/requests/:id/context; headerPotonganMismatch = approve will refuse. */
export interface ServerPiTotals extends PiTotals {
  headerPotonganMismatch: boolean;
}

// Local PI totals estimate (fallback while the context loads). grandTotal = subtotal + biayaLain;
// the header potongan only caches Σ potonganItem and is never subtracted again.
export function piTotals(payload: any): PiTotals {
  const items: any[] = payload?.items ?? [];
  const subtotal = round2(items.reduce((s, it) => s + piLineTotal(it), 0));
  const potonganItem = round2(items.reduce((s, it) => s + Number(it.potonganItem ?? 0), 0));
  const biayaLain = Number(payload?.biayaLain ?? 0);
  return { subtotal, potonganItem, biayaLain, grandTotal: round2(subtotal + biayaLain) };
}

/** Server totals when the context has them, else the local estimate. */
export function resolvePiTotals(
  ctx: { piTotals?: ServerPiTotals | null } | null | undefined,
  payload: { potongan?: unknown; items?: unknown[]; biayaLain?: unknown } | null | undefined,
): ServerPiTotals {
  if (ctx?.piTotals) return ctx.piTotals;
  const local = piTotals(payload);
  const header = Number(payload?.potongan ?? 0);
  return { ...local, headerPotonganMismatch: header > 0 && Math.abs(header - local.potonganItem) > 0.01 };
}

/** A master cost standard from the approval context (E6-R6): its current rate, side and basis. */
export interface ApprovalCostStandard {
  name: string;
  costSide: string;
  basis: string;
  defaultRate: number;
  isActive: boolean;
}

/** A production cost line as the approval will cost it; fromStandard = rate, side and basis are the standard's. */
export interface ApprovalCostLine {
  description: string;
  costSide: string;
  basis: string;
  rate: number;
  fromStandard: boolean;
}

// Cost lines of a new production run as approving it costs them (E6-R6): a line citing an active
// standard takes that standard's current rate, side and basis, whatever the payload carries; any
// other line keeps its own (an inactive or missing standard is refused when approved).
export function approvalCostLines(costs: any[] | null | undefined, standards: Record<string, ApprovalCostStandard> | null | undefined): ApprovalCostLine[] {
  return (costs ?? []).map((c) => {
    const s = c?.standardId ? standards?.[c.standardId] : undefined;
    if (s?.isActive) return { description: c.description ?? s.name, costSide: s.costSide, basis: s.basis, rate: s.defaultRate, fromStandard: true };
    return { description: c?.description ?? '', costSide: c?.costSide, basis: c?.basis, rate: Number(c?.rate ?? 0), fromStandard: false };
  });
}

// Production cost summary from the payload: conversion costs and by-product value. Material is
// valued by the server from the inventory average when the run is posted (E6-R3), so the client
// never estimates it (a picked batch traces quantity only). Per-quantity costs are per kg (E6-R5):
// `unitOf` gives each item's unit, and lines not in kg/ton/kuintal leave the basis. Cost lines
// citing a standard are costed at the standard's numbers when `standards` has them (E6-R6).
export function prodCostSummary(
  payload: any,
  unitOf: (itemId: string | null | undefined) => string,
  standards?: Record<string, ApprovalCostStandard> | null,
): { byproductValue: number; costTotal: number; mainQty: number } {
  const inputs: any[] = payload?.inputs ?? [];
  const outputs: any[] = payload?.outputs ?? [];
  const costs = approvalCostLines(payload?.costs, standards);
  const asMass = (l: { itemId?: string | null; quantity?: unknown }) => ({ unit: unitOf(l.itemId), quantity: Number(l.quantity ?? 0) });
  const mainOutputs = outputs.filter((o) => !o.isByProduct);
  const mainQty = mainOutputs.reduce((s, o) => s + Number(o.quantity ?? 0), 0);
  const inputKg = sumKg(inputs.map(asMass));
  const mainOutputKg = sumKg(mainOutputs.map(asMass));
  const byproductValue = outputs.filter((o) => o.isByProduct).reduce((s, o) => s + Number(o.quantity ?? 0) * Number(o.unitPrice ?? 0), 0);
  // Biaya: rate × basis kg (InputQty/OutputQty) atau nominal (Fixed).
  let costTotal = 0;
  for (const c of costs) {
    const rate = Number(c.rate ?? 0);
    if (c.basis === 'InputQty') costTotal += rate * inputKg;
    else if (c.basis === 'OutputQty') costTotal += rate * mainOutputKg;
    else costTotal += rate; // Fixed
  }
  return { byproductValue, costTotal: Math.round(costTotal), mainQty };
}

/** Party / item names the server resolves in GET /approvals/requests/:id/context. */
export interface ApprovalLookupContext {
  party?: { id: string; name: string } | null;
  supplier?: { name?: string | null } | null;
  items?: Record<string, { name: string; unit: string }>;
  /** Cost standards cited by production cost lines, by id. */
  costStandards?: Record<string, ApprovalCostStandard>;
  /** Purchase invoice totals by the posting formula; null for other types or an invalid payload. */
  piTotals?: ServerPiTotals | null;
}

export interface ApprovalLabels {
  partyName: (partyId: string | null | undefined) => string;
  itemName: (itemId: string | null | undefined) => string;
  itemUnit: (itemId: string | null | undefined) => string;
}

/**
 * Display labels for ids stored in an approval payload. While the context is loading the
 * placeholder is an ellipsis; a missing record falls back to a short id instead of a bare dash.
 */
export function approvalLabels(ctx: ApprovalLookupContext | null | undefined, loading: boolean): ApprovalLabels {
  const shortId = (id: string | null | undefined) => (id ? id.slice(0, 8) : '?');
  return {
    partyName: (partyId) => {
      if (!partyId) return '—';
      const name = (ctx?.party?.id === partyId ? ctx.party.name : null) ?? ctx?.supplier?.name;
      if (name) return name;
      return loading ? '…' : i18n.t('approvals:lookup.partyFallback', { id: shortId(partyId) });
    },
    itemName: (itemId) => {
      const name = itemId ? ctx?.items?.[itemId]?.name : undefined;
      if (name) return name;
      return loading ? '…' : i18n.t('approvals:lookup.itemFallback', { id: shortId(itemId) });
    },
    itemUnit: (itemId) => (itemId ? ctx?.items?.[itemId]?.unit : undefined) ?? '',
  };
}
