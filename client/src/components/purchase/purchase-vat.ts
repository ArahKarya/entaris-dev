/**
 * Input VAT of purchase forms: the form side of server/src/services/purchasing/purchaseLineVat.ts and
 * services/vat/regime.ts. The company's VAT status on the document's own date decides; the server stays the judge.
 */
import { round2 } from '@/lib/purchaseOrderCalc';

export type VatTreatment = 'CREDITABLE' | 'NON_CREDITABLE' | 'SHARED';
/** UNSET: the company has not answered yet, and everything stays as it was. */
export type VatRegime = 'PKP' | 'NON_PKP' | 'UNSET';

/** The VAT fields of GET /settings/company. */
export interface CompanyVatSettings {
  taxStatus?: 'PKP' | 'NON_PKP' | null;
  pkpSince?: string | null;
  pkpUntil?: string | null;
  defaultVatPct?: string | number | null;
  sharedVatCreditPct?: string | number | null;
}

export interface PurchaseVat {
  regime: VatRegime;
  /** The part of shared VAT that is credited; null while the settings lack it. */
  sharedPct: number | null;
  /** The company's VAT rate; null while the settings lack it or the status is unset. */
  defaultPct: number | null;
}

/** Fields of a form line the VAT rules read. `ppn` is its VAT in rupiah. */
export interface VatLine {
  ppn: number;
  vatTreatment?: VatTreatment | null;
}

const dayPart = (value: string | null | undefined): string | null => value?.slice(0, 10) ?? null;
const numberOf = (value: string | number | null | undefined): number | null => (value == null ? null : Number(value));

/** The regime of a document dated `day` (YYYY-MM-DD). */
export function regimeOn(settings: CompanyVatSettings | null | undefined, day: string): VatRegime {
  if (!settings?.taxStatus) return 'UNSET';
  const since = dayPart(settings.pkpSince);
  const until = dayPart(settings.pkpUntil);
  if (settings.taxStatus === 'PKP') return since !== null && day >= since ? 'PKP' : 'NON_PKP';
  return since !== null && until !== null && day >= since && day <= until ? 'PKP' : 'NON_PKP';
}

export function purchaseVatOn(settings: CompanyVatSettings | null | undefined, day: string): PurchaseVat {
  const regime = regimeOn(settings, day);
  return {
    regime,
    sharedPct: numberOf(settings?.sharedVatCreditPct),
    defaultPct: regime === 'UNSET' ? null : numberOf(settings?.defaultVatPct),
  };
}

/**
 * The treatment a stored document dated `day` can suggest for a new one. On a day the company was not PKP the
 * server stored it by itself, so nobody chose it and a PKP document asks again.
 */
export const chosenTreatment = (settings: CompanyVatSettings | null | undefined, day: string, stored: VatTreatment | null | undefined): VatTreatment | null =>
  regimeOn(settings, day) === 'PKP' ? (stored ?? null) : null;

/** A treatment has to be chosen: VAT on the line, and the company is PKP on that day. */
export const asksTreatment = (regime: VatRegime, ppn: number): boolean => regime === 'PKP' && ppn !== 0;

/** vatTreatment of a payload line: only where it is asked for, so a choice left behind by other values is not sent. */
export const treatmentPayload = (regime: VatRegime, line: VatLine): VatTreatment | null =>
  asksTreatment(regime, line.ppn) ? (line.vatTreatment ?? null) : null;

/** Index of the first line without the choice it needs, or -1. */
export const firstWithoutTreatment = (regime: VatRegime, lines: readonly VatLine[]): number =>
  lines.findIndex((l) => asksTreatment(regime, l.ppn) && !l.vatTreatment);

/** The credited part of a line's VAT. */
export function creditedVat(line: VatLine, vat: Pick<PurchaseVat, 'regime' | 'sharedPct'>): number {
  if (!asksTreatment(vat.regime, line.ppn)) return 0;
  if (line.vatTreatment === 'CREDITABLE') return line.ppn;
  return line.vatTreatment === 'SHARED' ? round2((line.ppn * (vat.sharedPct ?? 0)) / 100) : 0;
}

/** What goes to 1.5.3 and what goes into the cost of the goods; null while a line still lacks its choice. */
export function vatTotals(lines: readonly VatLine[], vat: Pick<PurchaseVat, 'regime' | 'sharedPct'>): { credited: number; inCost: number } | null {
  if (firstWithoutTreatment(vat.regime, lines) !== -1) return null;
  const total = lines.reduce((sum, l) => sum + l.ppn, 0);
  const credited = round2(lines.reduce((sum, l) => sum + creditedVat(l, vat), 0));
  return { credited, inCost: round2(total - credited) };
}

interface StoredVatLine {
  vatAmount?: string | number | null;
  vatCredited?: string | number | null;
}

/** The split a posted purchase Invoice stored; null when it has no VAT or was posted without a split. */
export function storedVatTotals(lines: readonly StoredVatLine[] | null | undefined): { credited: number; inCost: number } | null {
  const split = (lines ?? []).filter((l) => l.vatAmount != null && Number(l.vatAmount) !== 0);
  if (split.length === 0) return null;
  const credited = round2(split.reduce((sum, l) => sum + Number(l.vatCredited ?? 0), 0));
  return { credited, inCost: round2(split.reduce((sum, l) => sum + Number(l.vatAmount), 0) - credited) };
}

/** The rate a line starts with when no document gives one; undefined keeps what is typed. */
export function itemVatPct(vatStatus: string | null | undefined, vat: PurchaseVat): number | undefined {
  if (!vatStatus || vat.regime === 'UNSET') return undefined;
  return vatStatus === 'TAXABLE' ? (vat.defaultPct ?? undefined) : 0;
}

/** The VAT fields of a Purchase Order line (GET /purchase-orders/:id). */
export interface OrderVatLine {
  taxPct?: string | number | null;
  vatTreatment?: VatTreatment | null;
  vatSharePct?: string | number | null;
}

/**
 * Price of a receipt line from its PO line: the net price plus the PPN that is not credited. Mirrors
 * server/src/services/purchasing/poPricing.ts poReceiptUnitCost; an order without a treatment adds nothing.
 */
export function orderReceiptPrice(net: number, line: OrderVatLine, regime: VatRegime): number {
  if (regime === 'UNSET' || !line.vatTreatment) return net;
  const credited = regime === 'NON_PKP' || line.vatTreatment === 'NON_CREDITABLE' ? 0
    : line.vatTreatment === 'SHARED' ? Number(line.vatSharePct ?? 0) : 100;
  const price = net * (1 + (Number(line.taxPct ?? 0) / 100) * (1 - credited / 100));
  return Math.round(price * 1e6) / 1e6;
}
