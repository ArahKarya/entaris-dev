// The line arithmetic of a purchase invoice price revision (E5-R13, plan §2.6), pure. A revised
// line takes a new rate and optionally a new discount, PPN %, PPh % and potonganItem (owner decision
// #14; the quantity is never revised: a quantity correction goes through a return or the STT), and
// its amount is computed again with computePurchaseItem, the formula the submit used. Its delta is
// the new effective value minus the old one, where the effective value of a goods line is its
// amount plus the landed-cost share stored at posting (landed_share). The old value is never
// recomputed with today's weights: an invoice from before PR-7.7a2 spread its pool by amount, so a
// recomputed old value would move value between lines nobody revised (review R1-4).
//
// The landed-cost pool (the landed-cost lines and a biayaLain without account) cannot change in a
// revision yet: a landed-cost line is refused (PI_REVISE_LANDED_LINE, until the allocation table of
// PR-7.11a) and biayaLain is not revisable, so every line keeps the share it was posted with and a
// line that is not revised has delta 0. The shares are not spread again by the new DPP either, so
// after a price change they can differ from what a cancel + resubmit would spread (plan §2.6 and
// the PR-7.10b acceptance disagree here; Review log 7.10b-1 records the open accountant ruling).
// PR-7.11a spreads a pool change with allocateLandedCost.

import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { computePurchaseItem } from './purchaseInvoiceCalc';

/** Error code (400): a landed-cost line cannot be revised yet (until the allocation table, 7.11a). */
export const PI_REVISE_LANDED_LINE = 'PI_REVISE_LANDED_LINE';
/**
 * Error code (400): a revised line's stored amount is not what its own stored terms compute. The
 * revision code before 7.10b moved the amount by (new rate − old rate) × qty only, leaving PPN, PPh
 * and the discount out; recomputing such a line would post that old gap as part of the new delta.
 */
export const PI_REVISE_AMOUNT_DRIFT = 'PI_REVISE_AMOUNT_DRIFT';

/** Largest gap between a stored amount and its recomputed terms that is still rounding. */
const AMOUNT_DRIFT_TOLERANCE = new Decimal('0.01');

interface ReviseTargetLine { id: string; itemName: string; isLandedCost: boolean }

/**
 * Refuses (PI_REVISE_LANDED_LINE) a revision that names a landed-cost line of the invoice: its
 * value sits in the STT lines' landed shares (landed_share), which a revision keeps as posted;
 * revising it needs the allocation table of 7.11a. Shared by the post and the approval queue, so
 * an approver never receives a revision bound to fail. Ids not on the invoice are left to the caller.
 */
export function assertNoLandedLineRevised(
  items: readonly ReviseTargetLine[],
  lines: ReadonlyArray<{ itemId?: unknown }>,
): void {
  const byId = new Map(items.map((it) => [it.id, it]));
  for (const ln of lines) {
    const item = byId.get(String(ln.itemId));
    if (item?.isLandedCost) {
      throw new BusinessError(
        `Baris biaya perolehan "${item.itemName}" belum bisa direvisi harganya. Batalkan Invoice lalu buat ulang.`,
        PI_REVISE_LANDED_LINE,
      );
    }
  }
}

export interface ReviseLineInput {
  /** PurchaseInvoiceItem.id */
  itemId: string;
  /** New price per unit (rate). */
  newRate: number;
  /** New line discount in percent; the stored one when omitted. */
  discount?: number;
  /** New PPN % of the line; the stored one when omitted. */
  taxPct?: number;
  /** New PPh % of the line; the stored one when omitted. */
  pphPct?: number;
  /** New potonganItem in rupiah; the stored one when omitted. */
  potonganItem?: number;
}

type Num = Decimal.Value | { toString(): string };

/** A stored invoice line as the revision reads it. */
export interface StoredRevisionLine {
  id: string;
  itemName: string;
  inventoryItemId: string | null;
  goodsReceiptItemId: string | null;
  isLandedCost: boolean;
  quantity: Num;
  rate: Num;
  discount: Num;
  taxPct: Num;
  pphPct: Num;
  potonganItem: Num;
  amount: Num;
  landedShare: Num | null;
}

/** receipt = billed from an STT line; inventory = goods without STT (old invoice); account = a service or cost line. */
export type RevisionLineKind = 'receipt' | 'inventory' | 'account';

export interface RevisionLineTerms {
  rate: Decimal;
  discount: Decimal;
  taxPct: Decimal;
  pphPct: Decimal;
  potonganItem: Decimal;
  amount: Decimal;
  landedShare: Decimal;
}

export interface PlannedRevisionLine {
  line: StoredRevisionLine;
  /** null for a landed-cost line (never revised here, its value is in the receipt lines' shares). */
  kind: RevisionLineKind | null;
  /** Named in the request. */
  revised: boolean;
  old: RevisionLineTerms;
  next: RevisionLineTerms;
  /** (next.amount + next.landedShare) − (old.amount + old.landedShare), 2 dp. */
  delta: Decimal;
}

export interface RevisionPlan {
  /** Every invoice line, in the order given. */
  lines: PlannedRevisionLine[];
  /** Σ delta: the change of the invoice's grand total and payable. */
  totalDelta: Decimal;
  /** Σ potonganItem after the revision (the header `potongan` cache). */
  potonganTotal: Decimal;
}

const dec = (v: Num | null | undefined): Decimal => new Decimal(v == null ? 0 : v.toString());

function kindOf(line: StoredRevisionLine): RevisionLineKind | null {
  if (line.goodsReceiptItemId) return 'receipt';
  if (line.inventoryItemId) return 'inventory';
  return line.isLandedCost ? null : 'account';
}

function storedTerms(line: StoredRevisionLine): RevisionLineTerms {
  return {
    rate: dec(line.rate), discount: dec(line.discount), taxPct: dec(line.taxPct), pphPct: dec(line.pphPct),
    potonganItem: dec(line.potonganItem), amount: dec(line.amount), landedShare: dec(line.landedShare),
  };
}

type LineTermsInput = Pick<RevisionLineTerms, 'rate' | 'discount' | 'taxPct' | 'pphPct' | 'potonganItem'>;

/** The line amount (hargaAkhir) these terms give for the line's quantity, by the submit's formula. */
function amountOf(line: StoredRevisionLine, t: LineTermsInput): Decimal {
  return computePurchaseItem({
    quantity: dec(line.quantity).toNumber(), rate: t.rate.toNumber(), discount: t.discount.toNumber(),
    taxPct: t.taxPct.toNumber(), pphPct: t.pphPct.toNumber(), potonganItem: t.potonganItem.toNumber(),
  }).hargaAkhir;
}

/**
 * Refuses (PI_REVISE_AMOUNT_DRIFT) a revised line whose stored amount differs from what its stored
 * terms compute by more than 0.01, so a revision never books an old gap the approver cannot see.
 */
function assertNoAmountDrift(line: StoredRevisionLine, old: RevisionLineTerms): void {
  const expected = amountOf(line, old);
  if (expected.minus(old.amount).abs().lte(AMOUNT_DRIFT_TOLERANCE)) return;
  throw new BusinessError(
    `Nilai baris "${line.itemName}" tersimpan Rp ${old.amount.toFixed(2)}, tidak sama dengan hitungan harga, diskon, PPN, PPh dan potongannya (Rp ${expected.toFixed(2)}), sisa revisi harga versi lama. Baris ini tidak bisa direvisi; minta akuntan membuat jurnal koreksi.`,
    PI_REVISE_AMOUNT_DRIFT,
  );
}

function revisedTerms(line: StoredRevisionLine, old: RevisionLineTerms, input: ReviseLineInput): RevisionLineTerms {
  const rate = new Decimal(input.newRate);
  if (rate.isNegative()) throw new BusinessError('Harga baru tidak boleh negatif.');
  assertNoAmountDrift(line, old);
  const terms: LineTermsInput = {
    rate,
    discount: input.discount == null ? old.discount : new Decimal(input.discount),
    taxPct: input.taxPct == null ? old.taxPct : new Decimal(input.taxPct),
    pphPct: input.pphPct == null ? old.pphPct : new Decimal(input.pphPct),
    potonganItem: input.potonganItem == null ? old.potonganItem : new Decimal(input.potonganItem),
  };
  return { ...terms, amount: amountOf(line, terms), landedShare: old.landedShare };
}

/**
 * The revised values of every line of an invoice. Refuses a line id not on the invoice, a line
 * named twice, a landed-cost line (PI_REVISE_LANDED_LINE), a revised line whose stored amount no
 * longer matches its own terms (PI_REVISE_AMOUNT_DRIFT) and a revision that changes nothing.
 */
export function planPurchaseInvoiceRevision(
  stored: readonly StoredRevisionLine[],
  input: readonly ReviseLineInput[],
): RevisionPlan {
  const byId = new Map(stored.map((l) => [l.id, l]));
  const requested = new Map<string, ReviseLineInput>();
  for (const ln of input) {
    if (!byId.has(ln.itemId)) throw new BusinessError(`Baris invoice ${ln.itemId} tidak ditemukan di PI ini.`);
    if (requested.has(ln.itemId)) throw new BusinessError(`Baris invoice ${ln.itemId} disebut lebih dari sekali dalam revisi.`);
    requested.set(ln.itemId, ln);
  }
  assertNoLandedLineRevised(stored, input);

  const lines = stored.map((line): PlannedRevisionLine => {
    const old = storedTerms(line);
    const request = requested.get(line.id);
    const next = request ? revisedTerms(line, old, request) : old;
    const delta = next.amount.plus(next.landedShare).minus(old.amount.plus(old.landedShare)).toDecimalPlaces(2);
    return { line, kind: kindOf(line), revised: !!request, old, next, delta };
  });
  if (lines.every((l) => l.delta.isZero())) {
    throw new BusinessError('Tidak ada perubahan harga (semua baris sama dengan harga lama).');
  }
  return {
    lines,
    totalDelta: lines.reduce((sum, l) => sum.plus(l.delta), new Decimal(0)),
    potonganTotal: lines.reduce((sum, l) => sum.plus(l.next.potonganItem), new Decimal(0)),
  };
}

/** A stock-in movement an old invoice wrote for its own goods (referenceType 'PurchaseInvoice', type In). */
export interface OwnReceiptMovement { id: string; itemId: string; warehouseId: string | null; quantity: Num }

/**
 * Pairs each goods line without STT of an old invoice with the stock-in movement it wrote: same
 * item, same warehouse (when the line has one) and same quantity, each movement used once, in the
 * order given. Lines without a match are absent from the result. Pure.
 */
export function matchOwnReceiptMovements(
  lines: ReadonlyArray<{ id: string; inventoryItemId: string | null; warehouseId: string | null; quantity: Num }>,
  movements: readonly OwnReceiptMovement[],
): Map<string, string> {
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const line of lines) {
    const match = movements.find((m) => !used.has(m.id)
      && m.itemId === line.inventoryItemId
      && (!line.warehouseId || m.warehouseId === line.warehouseId)
      && dec(m.quantity).eq(dec(line.quantity)));
    if (!match) continue;
    used.add(match.id);
    out.set(line.id, match.id);
  }
  return out;
}
