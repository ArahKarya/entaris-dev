/**
 * Form state of the purchase invoice price revision (E5-R13): per line the price and, optionally,
 * discount %, PPN %, PPh % and deduction (owner decision #14; the quantity is never revised). The
 * server recomputes everything; this only turns the form into the request lines.
 */

export const REVISE_FIELDS = ['rate', 'discount', 'taxPct', 'pphPct', 'potonganItem'] as const;
export type ReviseField = (typeof REVISE_FIELDS)[number];
export type ReviseLineForm = Record<ReviseField, string>;
export type ReviseForm = Record<string, ReviseLineForm>;

/** The stored terms of an invoice line (API numbers arrive as numbers or decimal strings). */
export interface ReviseSourceLine {
  id: string;
  rate: number | string;
  discount?: number | string | null;
  taxPct?: number | string | null;
  pphPct?: number | string | null;
  potonganItem?: number | string | null;
  /** A landed-cost line cannot be revised yet (PI_REVISE_LANDED_LINE). */
  isLandedCost?: boolean | null;
}

/** One line of POST /purchase/invoices/:id/revise-price[/preview]; a term left out keeps its stored value. */
export interface ReviseRequestLine {
  itemId: string;
  newRate: number;
  discount?: number;
  taxPct?: number;
  pphPct?: number;
  potonganItem?: number;
}

export type ReviseLinesResult = { ok: true; lines: ReviseRequestLine[] } | { ok: false; invalidLineIds: string[] };

/** Percent fields are capped at 100 like the server schema. */
const PERCENT_FIELDS: ReadonlySet<ReviseField> = new Set(['discount', 'taxPct', 'pphPct']);

const stored = (line: ReviseSourceLine, field: ReviseField): number => Number(line[field] ?? 0);

export const isRevisable = (line: ReviseSourceLine): boolean => !line.isLandedCost;

/** The form prefilled with every revisable line's stored terms. */
export function initialReviseForm(lines: readonly ReviseSourceLine[]): ReviseForm {
  return Object.fromEntries(lines.filter(isRevisable).map((line) => [
    line.id,
    Object.fromEntries(REVISE_FIELDS.map((f) => [f, String(stored(line, f))])) as ReviseLineForm,
  ]));
}

/** A copy of the form with one field of one line changed. */
export function setReviseField(form: ReviseForm, lineId: string, field: ReviseField, value: string): ReviseForm {
  const current = form[lineId];
  return current ? { ...form, [lineId]: { ...current, [field]: value } } : form;
}

function parseField(field: ReviseField, raw: string): number | null {
  if (raw.trim() === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  if (PERCENT_FIELDS.has(field) && value > 100) return null;
  return value;
}

/**
 * The request lines of the changed lines only (any term differs from the stored one), with the
 * price always and each other term only when changed. A line with an empty, negative or > 100%
 * value makes the whole form invalid.
 */
export function buildReviseLines(lines: readonly ReviseSourceLine[], form: ReviseForm): ReviseLinesResult {
  const out: ReviseRequestLine[] = [];
  const invalidLineIds: string[] = [];
  for (const line of lines) {
    const entry = form[line.id];
    if (!entry || !isRevisable(line)) continue;
    const parsed = REVISE_FIELDS.map((f) => [f, parseField(f, entry[f])] as const);
    if (parsed.some(([, v]) => v === null)) {
      invalidLineIds.push(line.id);
      continue;
    }
    const changed = parsed.filter(([f, v]) => v !== stored(line, f));
    if (changed.length === 0) continue;
    const values = Object.fromEntries(parsed) as Record<ReviseField, number>;
    const extra = Object.fromEntries(
      changed.flatMap(([f]) => (f === 'rate' ? [] : [[f, values[f]]])),
    ) as Omit<ReviseRequestLine, 'itemId' | 'newRate'>;
    out.push({ itemId: line.id, newRate: values.rate, ...extra });
  }
  return invalidLineIds.length > 0 ? { ok: false, invalidLineIds } : { ok: true, lines: out };
}

/** Old and new terms of a revised line, as the server returns them (decimal strings). */
export interface RevisionLineTerms {
  rate: string;
  discount: string;
  taxPct: string;
  pphPct: string;
  potonganItem: string;
  amount: string;
}

/** POST .../revise-price/preview and the `revision` of a posted revision (server RevisionSummary). */
export interface RevisionPreview {
  seq: number;
  entryNumber: string | null;
  totalDelta: string;
  toStock: string;
  toVariance: string;
  toLineAccounts: string;
  /** Part of a decrease beyond the outstanding that becomes a Supplier credit (absent in an older stored preview). */
  toCredit?: string;
  /** PAY number of that credit, or null. */
  creditPaymentNumber?: string | null;
  grandTotal: string;
  outstanding: string;
  lines: { itemId: string; itemName: string; old: RevisionLineTerms; new: RevisionLineTerms; delta: string }[];
}

/** Largest difference between a stored and a fresh preview the approval accepts (owner decision #14). */
export const PREVIEW_TOLERANCE = 0.01;

/** True when the fresh preview total differs from the stored one by more than Rp 0,01 (approve would refuse). */
export function previewChanged(storedTotalDelta: number | null | undefined, latestTotalDelta: string | number): boolean {
  if (storedTotalDelta == null || !Number.isFinite(Number(storedTotalDelta))) return true;
  return Math.abs(Number(latestTotalDelta) - Number(storedTotalDelta)) > PREVIEW_TOLERANCE + 1e-9;
}

const OPTIONAL_LINE_TERMS = ['discount', 'taxPct', 'pphPct', 'potonganItem'] as const;

/** The request lines of a queued payload (only the fields the revision reads); a malformed line is dropped. */
export function queuedRevisionLines(lines: unknown): ReviseRequestLine[] {
  if (!Array.isArray(lines)) return [];
  return lines.flatMap((l: Record<string, unknown>) => {
    if (typeof l?.itemId !== 'string' || !Number.isFinite(Number(l.newRate))) return [];
    const extra = Object.fromEntries(OPTIONAL_LINE_TERMS.flatMap((k) => (l[k] == null ? [] : [[k, Number(l[k])]])));
    return [{ itemId: l.itemId, newRate: Number(l.newRate), ...extra }];
  });
}
