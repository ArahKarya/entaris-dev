// Approval gate for edits to existing documents (ProductionRunEdit, PurchaseInvoiceRevisePrice,
// SalesInvoiceCloseRemainder, DeliveryOrderCloseRemainder).
// documentId/documentNumber are set at request time; payload = original body + `_before` snapshot.

import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { assertPeriodOpen, assertPeriodsOpen } from '../utils/periodGuard';
import { sumKg } from '../utils/massUnits';
import { resolveWarehouseId } from '../utils/warehouseStock';
import { assertCostBasesHaveMass, hasManualValuation } from './production/productionCosting';
import { HPP_QUOTE_KEY, hppRule, withHppQuote } from './production/hppApproval';
import { assertConsignmentRun, onKnownVariants } from './production/consignmentRun';
import { previewEditHpp } from './production/hppEditPreview';
import type { SubmitProductionRunInput } from './productionRunSubmit';
import { assertManualHppAllowed, resolveRunConversionCosts, type ScopedRunBody } from './production/productionCostContext';
import {
  dropBackfilledOutputPrices,
  keepsHppReason,
  runValueUnchanged,
  type RunValueSnapshot,
  type RunValueSubmission,
} from './productionRunLines';
import { UpdateProductionRunSchema } from '../utils/schemas';
import type { Language } from '../utils/language';
import { LOCALES } from './comparisonWords';
import { detailRows, readEditDetails, RUN_DETAIL_SELECT, type DetailSource, type EditDetails } from './productionEditDetails';
import { approvalsLink, GATED_LABELS, type GatedDocumentType } from './approvalGate';
import { snapshotRequiredRoleInTx, type ApprovalRuleOverride } from './approvalAuthority';
import { requestOriginInTx, viaAiraNote, type RequestSession } from './approvalOrigin';
import { notifyApprovers } from './approvalNotice';
import { assertLandedLinesRevisable, assertNoExternalLanded } from './purchaseInvoiceRevise';
import { previewPurchaseInvoiceRevision } from './purchaseInvoiceRevisePreview';
import { buildDeliveryRestComparison, prepareDeliveryRestApproval, type DeliveryRestBefore, type RestRequest } from './deliveryRestRequest';
import { buildCloseRemainderComparison, prepareCloseRemainderApproval, type CloseRemainderBefore } from './arAdjustmentApproval';

export const EDIT_DOCUMENT_TYPES = ['ProductionRunEdit', 'PurchaseInvoiceRevisePrice', 'SalesInvoiceCloseRemainder', 'DeliveryOrderCloseRemainder'] as const;
export type EditDocumentType = (typeof EDIT_DOCUMENT_TYPES)[number];

export function isEditDocumentType(t: unknown): t is EditDocumentType {
  return typeof t === 'string' && (EDIT_DOCUMENT_TYPES as readonly string[]).includes(t);
}

/** Kunci snapshot di dalam payload tersimpan; dibuang sebelum validasi Zod saat approve. */
export const BEFORE_KEY = '_before';

// Tipe perbandingan (dikirim ke client apa adanya)

export type ComparisonValue = number | string | null;
export interface ComparisonRow {
  /** Names the label on the screen, which has it in both languages; `label` otherwise. */
  key?: string;
  label: string;
  before: ComparisonValue;
  after: ComparisonValue;
  /** `date`: a day as YYYY-MM-DD, which the screen writes out, or words in its place. */
  kind: 'number' | 'currency' | 'percent' | 'text' | 'date';
  changed: boolean;
  note?: string;
}
export interface ComparisonSection { key?: string; title: string; rows: ComparisonRow[] }
export interface ApprovalComparison {
  title: string;
  targetNumber: string | null;
  targetType: 'ProductionRun' | 'PurchaseInvoice' | 'SalesInvoice' | 'DeliveryOrder';
  targetId: string | null;
  amountLabel: string;
  sections: ComparisonSection[];
}

// Snapshot

interface BeforeLine { itemId: string; itemName: string; quantity: number; byProduct?: boolean }
export interface ProductionBefore {
  kind: 'ProductionRunEdit';
  runNumber: string;
  date: string;
  inputs: BeforeLine[];
  outputs: BeforeLine[];
  computedHpp: number | null;
  itemNames: Record<string, string>;
  /** Absent on a request from before these were compared. */
  details?: EditDetails;
}

interface RunLike {
  runNumber: string;
  date: Date | string;
  computedHpp?: unknown;
  items: Array<{ itemId: string; lineType: string; quantity: unknown; item?: { name?: string | null } | null }>;
}

interface ProdBody {
  date?: unknown;
  inputs?: Array<{ itemId?: unknown; quantity?: unknown }>;
  outputs?: Array<{ itemId?: unknown; quantity?: unknown; isByProduct?: unknown }>;
  costs?: Array<{ basis?: unknown; description?: unknown }>;
}
interface InvBody {
  lines?: Array<{ itemId?: unknown; newRate?: unknown }>;
  reason?: unknown;
  previewTotalDelta?: unknown;
  /** The Supplier credit part of the stored preview (PR-8.P9). */
  previewToCredit?: unknown;
  /** The part of the stored preview on PPN Masukan; absent on a request from before step 12. */
  previewToInputVat?: unknown;
  /** Per revised line, old and new terms from the queue's preview (RevisionSummaryLine). */
  previewLines?: unknown;
}
type Body = Record<string, unknown>;

const num = (v: unknown): number => (v == null ? 0 : Number(v));
const isoDay = (d: Date | string): string => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);

export function buildProductionBefore(run: RunLike, extraNames: Record<string, string> = {}): ProductionBefore {
  const itemNames: Record<string, string> = { ...extraNames };
  const inputs: BeforeLine[] = [];
  const outputs: BeforeLine[] = [];
  for (const it of run.items) {
    const name = it.item?.name ?? it.itemId;
    itemNames[it.itemId] = name;
    const line = { itemId: it.itemId, itemName: name, quantity: num(it.quantity) };
    if (it.lineType === 'Input') inputs.push(line);
    else outputs.push({ ...line, byProduct: it.lineType === 'ByProduct' });
  }
  return {
    kind: 'ProductionRunEdit',
    runNumber: run.runNumber,
    date: isoDay(run.date),
    inputs,
    outputs,
    computedHpp: run.computedHpp == null ? null : num(run.computedHpp),
    itemNames,
  };
}

export interface InvoiceBefore {
  kind: 'PurchaseInvoiceRevisePrice';
  invoiceNumber: string;
  grandTotal: number;
  lines: Array<{ itemId: string; itemName: string; quantity: number; unit: string; rate: number }>;
}

interface InvoiceLike {
  invoiceNumber: string;
  grandTotal: unknown;
  items: Array<{ id: string; itemName: string; quantity: unknown; unit: string; rate: unknown }>;
}

export function buildInvoiceBefore(inv: InvoiceLike): InvoiceBefore {
  return {
    kind: 'PurchaseInvoiceRevisePrice',
    invoiceNumber: inv.invoiceNumber,
    grandTotal: num(inv.grandTotal),
    lines: inv.items.map((l) => ({ itemId: l.id, itemName: l.itemName, quantity: num(l.quantity), unit: l.unit, rate: num(l.rate) })),
  };
}

/** Pisahkan payload tersimpan → body asli (utk Zod) + snapshot. */
export function splitStoredPayload(payload: unknown): { body: Record<string, unknown>; before: unknown } {
  const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? { ...(payload as Record<string, unknown>) } : {};
  const before: unknown = obj[BEFORE_KEY] ?? null;
  delete obj[BEFORE_KEY];
  return { body: obj, before };
}

// Comparison builders (pure)

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);

function diffRows(
  before: BeforeLine[], afterLines: Array<{ itemId: string; quantity: number; byProduct?: boolean }>,
  names: Record<string, string>, suffixByProduct: boolean,
): ComparisonRow[] {
  const keyOf = (id: string, bp?: boolean) => `${id}|${bp ? 1 : 0}`;
  const map = new Map<string, { id: string; bp: boolean; b: number; a: number }>();
  for (const l of before) {
    const k = keyOf(l.itemId, l.byProduct);
    const cur = map.get(k) ?? { id: l.itemId, bp: !!l.byProduct, b: 0, a: 0 };
    cur.b += l.quantity; map.set(k, cur);
  }
  for (const l of afterLines) {
    const k = keyOf(l.itemId, l.byProduct);
    const cur = map.get(k) ?? { id: l.itemId, bp: !!l.byProduct, b: 0, a: 0 };
    cur.a += l.quantity; map.set(k, cur);
  }
  return [...map.values()].map((e) => ({
    label: `${names[e.id] ?? e.id}${suffixByProduct && e.bp ? ' (produk sampingan)' : ''}`,
    before: round(e.b), after: round(e.a), kind: 'number' as const,
    changed: round(e.b) !== round(e.a),
  }));
}

export function buildProductionEditComparison(before: ProductionBefore, rawBody: Body, lang: Language | null = null): ApprovalComparison {
  const body = rawBody as ProdBody;
  const names = before.itemNames ?? {};
  const afterInputs = (body.inputs ?? []).map((i) => ({ itemId: String(i.itemId), quantity: num(i.quantity) }));
  const afterOutputs = (body.outputs ?? []).map((o) => ({ itemId: String(o.itemId), quantity: num(o.quantity), byProduct: !!o.isByProduct }));

  const bIn = round(sum(before.inputs.map((l) => l.quantity)));
  const aIn = round(sum(afterInputs.map((l) => l.quantity)));
  const bMain = round(sum(before.outputs.filter((l) => !l.byProduct).map((l) => l.quantity)));
  const aMain = round(sum(afterOutputs.filter((l) => !l.byProduct).map((l) => l.quantity)));
  const bOut = round(sum(before.outputs.map((l) => l.quantity)));
  const aOut = round(sum(afterOutputs.map((l) => l.quantity)));
  const bYield = bIn > 0 ? round((bMain / bIn) * 100, 2) : null;
  const aYield = aIn > 0 ? round((aMain / aIn) * 100, 2) : null;
  const aDate = typeof body.date === 'string' ? body.date.slice(0, 10) : '';

  const summary: ComparisonRow[] = [
    { label: 'Tanggal produksi', before: before.date, after: aDate, kind: 'date', changed: before.date !== aDate },
    { label: 'Total input', before: bIn, after: aIn, kind: 'number', changed: bIn !== aIn },
    { label: 'Total output (termasuk sampingan)', before: bOut, after: aOut, kind: 'number', changed: bOut !== aOut },
    { label: 'Yield produk utama', before: bYield, after: aYield, kind: 'percent', changed: bYield !== aYield },
    {
      label: 'HPP terhitung (per kg produk utama)', before: before.computedHpp, after: null, kind: 'currency', changed: false,
      note: 'Dihitung ulang oleh sistem saat disetujui.',
    },
  ];
  const details = detailRows(before.details, lang);
  return {
    title: 'Ubah Data Produksi',
    targetNumber: before.runNumber,
    targetType: 'ProductionRun',
    targetId: null,
    amountLabel: 'Total input (baru)',
    sections: [
      { title: 'Ringkasan', rows: summary },
      ...(details.length > 0 ? [{ key: 'runDetails', title: 'Keterangan produksi', rows: details }] : []),
      { title: 'Bahan baku (input)', rows: diffRows(before.inputs, afterInputs, names, false) },
      { title: 'Hasil (output)', rows: diffRows(before.outputs, afterOutputs, names, true) },
    ],
  };
}

export function computeInvoiceRevise(before: InvoiceBefore, rawBody: Body) {
  const body = rawBody as InvBody;
  const byId = new Map(before.lines.map((l) => [l.itemId, l]));
  const lines = (body.lines ?? []).map((l) => {
    const old = byId.get(String(l.itemId));
    const newRate = num(l.newRate);
    return {
      itemId: String(l.itemId),
      itemName: old?.itemName ?? 'Baris tidak dikenal',
      quantity: old?.quantity ?? 0,
      unit: old?.unit ?? '',
      oldRate: old?.rate ?? 0,
      newRate,
      delta: round((newRate - (old?.rate ?? 0)) * (old?.quantity ?? 0), 2),
    };
  });
  // The stored preview (the real revision, rolled back: taxes, potongan and stock split included)
  // when the queue computed one; rate x qty for a request queued before it.
  const preview = body.previewTotalDelta == null ? null : Number(body.previewTotalDelta);
  const totalDelta = preview != null && Number.isFinite(preview) ? round(preview, 2) : round(sum(lines.map((l) => l.delta)), 2);
  return { lines, totalDelta, newTotal: round(before.grandTotal + totalDelta, 2) };
}

type PreviewTerms = Record<'rate' | 'discount' | 'taxPct' | 'pphPct' | 'potonganItem' | 'amount' | 'vatTreatment' | 'vatCredited', unknown>;
interface PreviewLine { itemId?: unknown; itemName?: unknown; old?: Partial<PreviewTerms>; new?: Partial<PreviewTerms> }

/** The terms a revision can change besides the rate (owner decision #14), shown only when they move. */
const PREVIEW_TERM_ROWS: ReadonlyArray<{ key: keyof PreviewTerms; label: string; kind: ComparisonRow['kind'] }> = [
  { key: 'discount', label: 'diskon', kind: 'percent' },
  { key: 'taxPct', label: 'PPN', kind: 'percent' },
  { key: 'pphPct', label: 'PPh', kind: 'percent' },
  { key: 'potonganItem', label: 'potongan', kind: 'currency' },
  { key: 'vatCredited', label: 'PPN dikreditkan', kind: 'currency' },
];

const TREATMENT_WORDS: Record<Language, Readonly<Record<string, string>>> = {
  id: { CREDITABLE: 'Dikreditkan', NON_CREDITABLE: 'Tidak dikreditkan', SHARED: 'Dipakai bersama' },
  en: { CREDITABLE: 'Creditable', NON_CREDITABLE: 'Not creditable', SHARED: 'Shared' },
};

/** The input VAT treatment of a line, only when the revision changes it. */
function treatmentRows(name: string, line: PreviewLine, lang: Language): ComparisonRow[] {
  const [before, after] = [line.old?.vatTreatment ?? null, line.new?.vatTreatment ?? null];
  if (before === after) return [];
  const words = (value: unknown) => (value === null ? null : TREATMENT_WORDS[lang][String(value)] ?? String(value));
  return [{ label: `${name} · PPN masukan`, before: words(before), after: words(after), kind: 'text', changed: true }];
}

/**
 * Per-line rows from the stored preview: rate and amount of every revised line (the amount the
 * revision computes, taxes and potongan included) and each other term that changes, so the approver
 * sees a PPN or potongan change even when the rate stays.
 */
function previewLineRows(before: InvoiceBefore, previewLines: readonly PreviewLine[], lang: Language) {
  const locale = LOCALES[lang];
  const byId = new Map(before.lines.map((l) => [l.itemId, l]));
  const pair = (a: unknown, b: unknown) => ({ before: num(a), after: num(b), changed: num(a) !== num(b) });
  const rateRows: ComparisonRow[] = [];
  const valueRows: ComparisonRow[] = [];
  for (const l of previewLines) {
    const stored = byId.get(String(l.itemId));
    const name = String(l.itemName ?? stored?.itemName ?? 'Baris tidak dikenal');
    rateRows.push({ label: `${name} · harga per ${stored?.unit || 'unit'}`, kind: 'currency', ...pair(l.old?.rate, l.new?.rate) });
    for (const term of PREVIEW_TERM_ROWS) {
      const row = pair(l.old?.[term.key], l.new?.[term.key]);
      if (row.changed) rateRows.push({ label: `${name} · ${term.label}`, kind: term.kind, ...row });
    }
    rateRows.push(...treatmentRows(name, l, lang));
    const qty = stored ? ` (${stored.quantity.toLocaleString(locale)} ${stored.unit})` : '';
    valueRows.push({ label: `${name} · nilai${qty}`.trim(), kind: 'currency', ...pair(l.old?.amount, l.new?.amount) });
  }
  return { rateRows, valueRows };
}

/**
 * The Supplier credit part of the stored preview (PR-8.P9): the part of a decrease beyond the
 * outstanding at request time. Approval is refused when the revision would make another credit.
 */
function creditRows(body: InvBody): ComparisonRow[] {
  if (body.previewToCredit == null) return [];
  const credit = round(num(body.previewToCredit), 2);
  return [{
    label: 'Menjadi kredit Supplier', before: 0, after: credit, kind: 'currency', changed: credit !== 0,
    note: 'Bagian penurunan yang melebihi sisa hutang saat diajukan; persetujuan ditolak bila sisa hutang berubah dan kreditnya ikut berubah.',
  }];
}

/** What moves on PPN Masukan (1.5.3). The total can stay 0 while the whole VAT moves into the cost, or out of it. */
function inputVatRows(body: InvBody): ComparisonRow[] {
  const toInputVat = round(num(body.previewToInputVat), 2);
  if (toInputVat === 0) return [];
  return [{
    label: 'Ke PPN Masukan (1.5.3)', before: 0, after: toInputVat, kind: 'currency', changed: true,
    note: 'Sisa selisih masuk harga barang (persediaan, 5.11 atau akun baris); persetujuan ditolak bila bagian PPN ini berubah.',
  }];
}

/** The PPN Masukan part the approver saw, which the revision must reach; null on a request from before it was stored. */
export function previewedInputVat(body: Body): number | null {
  const stored = (body as InvBody).previewToInputVat;
  return stored == null ? null : num(stored);
}

export function buildInvoiceReviseComparison(before: InvoiceBefore, body: Body, lang: Language | null = null): ApprovalComparison {
  const locale = LOCALES[lang ?? 'id'];
  const { lines, totalDelta, newTotal } = computeInvoiceRevise(before, body);
  const previewLines = (body as InvBody).previewLines;
  const { rateRows, valueRows } = Array.isArray(previewLines)
    ? previewLineRows(before, previewLines as PreviewLine[], lang ?? 'id')
    : {
      // A request queued before the preview: rate x qty only (approval refuses it, REVISION_PREVIEW_MISSING).
      rateRows: lines.map((l): ComparisonRow => ({
        label: `${l.itemName} · harga per ${l.unit || 'unit'}`,
        before: l.oldRate, after: l.newRate, kind: 'currency', changed: l.oldRate !== l.newRate,
      })),
      valueRows: lines.map((l): ComparisonRow => ({
        label: `${l.itemName} · nilai (${l.quantity.toLocaleString(locale)} ${l.unit})`.trim(),
        before: round(l.oldRate * l.quantity, 2), after: round(l.newRate * l.quantity, 2), kind: 'currency',
        changed: l.oldRate !== l.newRate,
      })),
    };
  return {
    title: 'Revisi Harga Invoice Pembelian',
    targetNumber: before.invoiceNumber,
    targetType: 'PurchaseInvoice',
    targetId: null,
    amountLabel: 'Total invoice (baru)',
    sections: [
      {
        title: 'Ringkasan',
        rows: [
          { label: 'Total invoice', before: before.grandTotal, after: newTotal, kind: 'currency', changed: totalDelta !== 0, note: (body as InvBody).previewTotalDelta == null ? 'Estimasi dari selisih harga × qty; pajak/potongan dihitung sistem.' : 'Pratinjau sistem saat diajukan (pajak dan potongan ikut dihitung); persetujuan ditolak bila hasilnya berubah.' },
          { label: 'Selisih harga', before: 0, after: totalDelta, kind: 'currency', changed: totalDelta !== 0 },
          ...inputVatRows(body as InvBody),
          ...creditRows(body as InvBody),
          { label: 'Alasan revisi', before: null, after: String((body as InvBody).reason ?? ''), kind: 'text', changed: false },
        ],
      },
      { title: 'Harga dan syarat per baris', rows: rateRows },
      { title: 'Nilai per baris', rows: valueRows },
    ],
  };
}

/** Dispatcher untuk endpoint detail; null bila bukan tipe edit / snapshot hilang. `lang`: whose words the values are in. */
export function buildApprovalComparison(
  request: { documentType: string; documentId: string | null; documentNumber: string | null; payload: unknown },
  lang: Language | null = null,
): ApprovalComparison | null {
  if (!isEditDocumentType(request.documentType)) return null;
  const { body, before } = splitStoredPayload(request.payload);
  if (!before) return null;
  const cmp = request.documentType === 'ProductionRunEdit'
    ? buildProductionEditComparison(before as ProductionBefore, body, lang)
    : request.documentType === 'SalesInvoiceCloseRemainder'
      ? buildCloseRemainderComparison(before as CloseRemainderBefore, body, lang)
      : request.documentType === 'DeliveryOrderCloseRemainder'
        ? buildDeliveryRestComparison(before as DeliveryRestBefore, body, lang)
        : buildInvoiceReviseComparison(before as InvoiceBefore, body, lang);
  return { ...cmp, targetId: request.documentId, targetNumber: request.documentNumber ?? cmp.targetNumber };
}

// Antrian

type Db = Prisma.TransactionClient | typeof import('../lib/prisma').prisma;

const EDIT_QUEUED_MESSAGES: Record<EditDocumentType, string> = {
  ProductionRunEdit: 'Perubahan data produksi menunggu persetujuan manajer sebelum diproses.',
  PurchaseInvoiceRevisePrice: 'Revisi harga menunggu persetujuan manajer sebelum diproses.',
  SalesInvoiceCloseRemainder: 'Tutup sisa tagihan menunggu persetujuan manajer sebelum diproses.',
  DeliveryOrderCloseRemainder: 'Sisa Surat Jalan menunggu persetujuan manajer sebelum diproses.',
};

export const PENDING_EXISTS_MESSAGE = 'Sudah ada pengajuan yang menunggu persetujuan untuk dokumen ini. Tunggu keputusan manajer terlebih dahulu.';

/** `replacing`: the request the new one takes the place of (services/approvalOrigin.ts closes it). */
export async function findPendingForTarget(db: Db, documentType: EditDocumentType, documentId: string, replacing?: string) {
  return db.approvalRequest.findFirst({
    where: { documentType, documentId, status: 'Pending', ...(replacing ? { id: { not: replacing } } : {}) },
    select: { id: true, createdAt: true, requestedBy: true },
  });
}

export type QueueEditResult =
  | { ok: true; status: 202; body: { pendingApproval: true; request: unknown; message: string } }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; code?: string };

/**
 * Validasi target di waktu request + tolak duplikat Pending + simpan antrian
 * + notifikasi admin. Tidak mengeksekusi apa pun.
 */
export async function queueEditApproval(
  db: typeof import('../lib/prisma').prisma,
  params: { documentType: EditDocumentType; targetId: string; body: Body; rawBody: unknown; userId: string; session?: RequestSession },
): Promise<QueueEditResult> {
  const { documentType, targetId, body, rawBody, userId, session } = params;
  let prepared: { number: string; before: object; amount: number; summary: string; stored?: Record<string, unknown>; rule?: ApprovalRuleOverride };
  try {
    prepared = documentType === 'ProductionRunEdit'
      ? await prepareProductionEdit(db, targetId, body, userId)
      : documentType === 'SalesInvoiceCloseRemainder'
        ? await prepareCloseRemainderApproval(db, targetId, body)
        : documentType === 'DeliveryOrderCloseRemainder'
          ? await prepareDeliveryRestApproval(db, targetId, body as unknown as RestRequest)
          : await prepareInvoiceRevise(db, targetId, body, userId);
  } catch (e) {
    if (e instanceof BusinessError) {
      // A missing fiscal year is a 400 with its code, not a missing target.
      const notFound = !e.code && /tidak ditemukan/i.test(e.message);
      const status = e.status === 403 ? 403 : notFound ? 404 : 400;
      return { ok: false, status, error: e.message, ...(e.code ? { code: e.code } : {}) };
    }
    throw e;
  }

  const request = await db.$transaction(async (tx) => {
    if (await findPendingForTarget(tx, documentType, targetId, session?.mcpReplaces)) return null;
    return tx.approvalRequest.create({
      data: {
        documentType,
        documentId: targetId,
        documentNumber: prepared.number,
        amount: prepared.amount,
        payload: { ...(rawBody as object), ...prepared.stored, [BEFORE_KEY]: prepared.before } as Prisma.InputJsonValue,
        requestedBy: userId,
        requiredRole: await snapshotRequiredRoleInTx(tx, documentType, prepared.amount, undefined, prepared.rule),
        status: 'Pending',
        ...(await requestOriginInTx(tx, session, userId)),
      },
    });
  });
  if (!request) return { ok: false, status: 409, error: PENDING_EXISTS_MESSAGE };

  const requester = await db.user.findUnique({ where: { id: userId }, select: { fullName: true } });
  const link = approvalsLink(request.id);
  await notifyApprovers(request, {
    title: `🔔 Persetujuan: ${GATED_LABELS[documentType as GatedDocumentType]}`,
    message: `${GATED_LABELS[documentType as GatedDocumentType]} ${prepared.number} (${prepared.summary}) dari ${requester?.fullName ?? 'staf'}${viaAiraNote(session)} menunggu persetujuan Anda.${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`,
  });
  return {
    ok: true,
    status: 202,
    body: {
      pendingApproval: true,
      request,
      message: EDIT_QUEUED_MESSAGES[documentType],
    },
  };
}

async function prepareProductionEdit(db: typeof import('../lib/prisma').prisma, runId: string, rawBody: Body, userId: string) {
  const body = rawBody as ProdBody;
  const run = await db.productionRun.findUnique({
    where: { id: runId },
    select: {
      runNumber: true, date: true, fiscalYearId: true, isCancelled: true, computedHpp: true,
      hppOverridden: true, hppOverrideReason: true, ...RUN_DETAIL_SELECT,
      items: {
        select: {
          itemId: true, lineType: true, quantity: true, unitPrice: true, isByProduct: true, priceIsManual: true,
          sourceMovementId: true, warehouseId: true,
          item: { select: { name: true } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      runCosts: { select: { standardId: true, description: true, costSide: true, basis: true, rate: true, costAccountId: true } },
    },
  });
  if (!run) throw new BusinessError('Data proses produksi tidak ditemukan.');
  if (run.isCancelled) throw new BusinessError('Proses produksi yang sudah dibatalkan tidak bisa diubah.');
  // Same period check as editProductionRunInTx, so an edit of a closed period never enters the
  // queue; the edit checks again when the request is approved.
  await assertPeriodsOpen(db, [{ date: run.date }, { fiscalYearId: run.fiscalYearId, date: run.date }], 'produksi');
  const newDate = new Date(String(body.date ?? ''));
  if (!isNaN(newDate.getTime())) await assertPeriodOpen(db, { date: newDate }, 'produksi');

  const consignmentOwnerId = rawBody.consignmentOwnerId === undefined ? run.consignmentOwnerId : (rawBody.consignmentOwnerId as string | null);
  // Its outputs on the Customer's items, as the edit books them.
  const owned: Body = {
    ...rawBody, consignmentOwnerId, outputs: await onKnownVariants(db as Prisma.TransactionClient, (rawBody.outputs ?? []) as { itemId: string }[], consignmentOwnerId),
  };
  await assertEditOwner(db as Prisma.TransactionClient, { ...run, lines: run.items }, owned);

  const ids = Array.from(new Set([...(body.inputs ?? []), ...(body.outputs ?? [])].map((l) => String(l.itemId))));
  const inv = ids.length ? await db.inventoryItem.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, unit: true } }) : [];
  const snapshot = buildProductionBefore(run as RunLike, Object.fromEntries(inv.map((i) => [i.id, i.name])));
  // The approval amount is the input in kg (E6-R5): lines in another unit are left out.
  const unitOf = new Map(inv.map((i) => [i.id, i.unit]));
  // Standards and the sender's production.cost_adhoc right (E6-R6); the approval checks the
  // approver's. A stored cost line sent back unchanged keeps its rate, as the edit does.
  const resolved = await resolveRunConversionCosts(db, rawBody as unknown as ScopedRunBody, {
    actingUserId: userId,
    storedCosts: run.runCosts,
  });
  // A per-kg cost with no kg on its side would be refused at approval; refuse it now instead, on
  // the basis the approval costs with (the standard's or the stored one, not the one sent).
  assertCostBasesHaveMass({
    inputs: (body.inputs ?? []).map((i) => ({ unit: unitOf.get(String(i.itemId)) ?? null, quantity: num(i.quantity) })),
    outputs: (body.outputs ?? []).map((o) => ({ unit: unitOf.get(String(o.itemId)) ?? null, quantity: num(o.quantity), isByProduct: o.isByProduct === true })),
    costs: resolved.costs,
  });
  const recosted = await assertEditManualHpp(db, {
    date: run.date, lines: run.items, costs: run.runCosts, hppOverridden: run.hppOverridden,
    computedHpp: run.computedHpp, hppOverrideReason: run.hppOverrideReason,
  }, owned, { userId, costs: resolved.costs });
  const manual = parsedHppOverride(rawBody);
  const before: ProductionBefore = {
    ...snapshot,
    details: await readEditDetails(db as Prisma.TransactionClient, {
      ...run, warehouseId: await resolveWarehouseId(db as Prisma.TransactionClient, run.items.find((l) => l.warehouseId)?.warehouseId), processIds: (run.runProcesses ?? []).map((p) => p.processId), costs: run.runCosts,
      hppOverride: run.hppOverridden ? run.computedHpp : null,
    }, { ...(rawBody as DetailSource), consignmentOwnerId, warehouseId: await resolveWarehouseId(db as Prisma.TransactionClient, rawBody.warehouseId as string | null | undefined), costs: resolved.costs, hppOverride: manual }),
  };
  const amount = round(sumKg((body.inputs ?? []).map((i) => ({ unit: unitOf.get(String(i.itemId)), quantity: num(i.quantity) }))).toNumber());
  const lowered = recosted && await previewEditHpp(db, runId, recosted, userId);
  const below = lowered && lowered.gt(0) ? `, HPP di bawah hitungan sistem Rp ${lowered.toNumber().toLocaleString('id-ID')}` : '';
  return {
    number: run.runNumber, before, amount, summary: `${amount.toLocaleString('id-ID')} kg input baru${below}`,
    stored: { [HPP_QUOTE_KEY]: undefined, ...withHppQuote({}, lowered) }, rule: hppRule(lowered ?? 0),
  };
}

const parsedHppOverride = (body: Body): number | null => (body.hppOverride == null || body.hppOverride === '' ? null : num(body.hppOverride));

/** Whose goods the edit takes and makes, as editProductionRunInTx checks it: a price filled in by the system and sent back is no typed price. */
async function assertEditOwner(db: Prisma.TransactionClient, run: Pick<RunValueSnapshot, 'lines' | 'computedHpp'>, rawBody: Body): Promise<void> {
  const parsed = UpdateProductionRunSchema.safeParse(rawBody);
  if (!parsed.success) return;
  await assertConsignmentRun(db, { ...parsed.data, outputs: withoutBackfilledPrices(run, parsed.data.outputs) });
}

const withoutBackfilledPrices = <T extends { itemId: string; unitPrice?: number | null; isByProduct?: boolean }>(
  run: Pick<RunValueSnapshot, 'lines' | 'computedHpp'>, outputs: T[],
): T[] => dropBackfilledOutputPrices(
  outputs, run.lines.map((l) => ({ ...l, unitPrice: l.unitPrice == null ? null : Number(l.unitPrice) })), run.computedHpp == null ? null : Number(run.computedHpp),
);

type StoredRunValuation = Pick<RunValueSnapshot, 'date' | 'lines' | 'costs' | 'hppOverridden' | 'computedHpp'> & {
  hppOverrideReason: string | null;
};

// The sender's reason and production.hpp_override for a manual HPP or typed main price (E6-R7), as
// the edit itself checks them: back-filled prices sent back are dropped first, and only a run whose
// value is kept as stored (runValueUnchanged), sent with its stored reason or none, needs no new
// check. The approval checks the approver's right again. Returns the edit when it values the run by
// hand anew, else null.
async function assertEditManualHpp(
  db: Db,
  run: StoredRunValuation,
  rawBody: Body,
  sent: { userId: string; costs: NonNullable<RunValueSubmission['costs']> },
): Promise<SubmitProductionRunInput | null> {
  const parsed = UpdateProductionRunSchema.safeParse(rawBody);
  if (!parsed.success) return null;
  const body = { ...parsed.data, outputs: withoutBackfilledPrices(run, parsed.data.outputs) };
  if (!hasManualValuation(body)) return null;
  const warehouseId = await resolveWarehouseId(db as Prisma.TransactionClient, body.warehouseId);
  const date = new Date(body.date);
  const valueKept = warehouseId != null && !isNaN(date.getTime()) && runValueUnchanged(run, {
    date, warehouseId, inputs: body.inputs, outputs: body.outputs, costs: sent.costs, hppOverride: body.hppOverride,
  });
  if (valueKept && keepsHppReason(body.hppOverrideReason, run.hppOverrideReason)) return null;
  await assertManualHppAllowed(db, body, sent.userId);
  return parsed.data;
}

/**
 * Checks a revision request and previews it (previewPurchaseInvoiceRevision: the revision run and
 * rolled back), so a request bound to fail never enters the queue, and stores the preview total as
 * previewTotalDelta, its Supplier credit part as previewToCredit and its PPN Masukan part as
 * previewToInputVat: the approval posts only when it computes the same three (owner decision #14, PR-8.P9).
 */
async function prepareInvoiceRevise(db: typeof import('../lib/prisma').prisma, invoiceId: string, rawBody: Body, userId: string) {
  const body = rawBody as InvBody;
  const inv = await db.purchaseInvoice.findUnique({
    where: { id: invoiceId },
    select: {
      id: true, invoiceNumber: true, status: true, grandTotal: true,
      items: {
        select: {
          id: true, itemName: true, quantity: true, unit: true, rate: true, isLandedCost: true, inventoryItemId: true, goodsReceiptItemId: true,
        },
      },
    },
  });
  if (!inv) throw new BusinessError('Invoice pembelian tidak ditemukan.');
  if (inv.status === 'Cancelled') throw new BusinessError('Invoice sudah dibatalkan, tidak bisa direvisi.');
  if (inv.status === 'Draft') throw new BusinessError('Invoice masih Draft. Ubah langsung, bukan revisi harga.');
  const known = new Set(inv.items.map((i) => i.id));
  for (const l of body.lines ?? []) {
    if (!known.has(String(l.itemId))) throw new BusinessError('Ada baris revisi yang bukan bagian dari invoice ini.');
  }
  await assertNoExternalLanded(db, inv);
  assertLandedLinesRevisable(inv.items, body.lines ?? []);
  const before = buildInvoiceBefore(inv as InvoiceLike);
  const preview = await previewPurchaseInvoiceRevision(db, {
    invoiceId, lines: (rawBody as { lines: never }).lines, reason: String(body.reason ?? ''),
  }, userId);
  const previewTotalDelta = Number(preview.totalDelta);
  const previewToCredit = Number(preview.toCredit);
  const credit = previewToCredit > 0 ? `, menjadi kredit Supplier Rp ${previewToCredit.toLocaleString('id-ID')}` : '';
  return {
    number: inv.invoiceNumber, before, amount: Number(preview.grandTotal),
    summary: `selisih Rp ${previewTotalDelta.toLocaleString('id-ID')}${credit}`,
    stored: { previewTotalDelta, previewToCredit, previewToInputVat: Number(preview.toInputVat), previewLines: preview.lines },
  };
}
