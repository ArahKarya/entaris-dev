/**
 * Output VAT of sales forms: the form side of server/src/services/vat/salesLineVat.ts. The company's VAT
 * status on the document's day decides, for goods of a Surat Jalan on the day of that note; the server
 * stays the judge.
 */
import { itemVatPct, purchaseVatOn, regimeOn, type CompanyVatSettings, type VatRegime } from '@/components/purchase/purchase-vat';
import type { PendingDO } from './InvoiceDOPicker';

export interface SalesVat {
  regime: VatRegime;
  /** The company's VAT rate; null while the settings lack it or the status is unset. */
  defaultPct: number | null;
  /** The Customer collects the VAT itself, so nothing is charged. */
  isWapu: boolean;
}

export interface SalesVatLine {
  itemType?: 'product' | 'service';
  inventoryItemId?: string | null;
  serviceItemId?: string | null;
  taxPct: number;
}

interface VatItem {
  id: string;
  vatStatus?: string | null;
}

export const salesVatOn = (settings: CompanyVatSettings | null | undefined, day: string, isWapu: boolean): SalesVat => {
  const { regime, defaultPct } = purchaseVatOn(settings, day);
  return { regime, defaultPct, isWapu };
};

/** The rate a line starts with once an item is picked; without a status it keeps what is typed. */
export function pickedVatPct(vatStatus: string | null | undefined, vat: SalesVat, typed: number): number {
  if (vat.isWapu || vat.regime === 'NON_PKP') return 0;
  return itemVatPct(vatStatus, { ...vat, sharedPct: null }) ?? typed;
}

/**
 * The rate a line takes over from its source document. The 0 of a day the company was Non PKP was forced,
 * nobody agreed on it, so on a PKP day the line follows its item.
 */
export function carriedVatPct(
  line: { taxPct?: number | string | null; vatStatus?: string | null },
  sourceDay: string | null | undefined,
  settings: CompanyVatSettings | null | undefined,
  vat: SalesVat,
): number {
  const pct = Number(line.taxPct) || 0;
  const forced = pct === 0 && vat.regime === 'PKP' && !!sourceDay && regimeOn(settings, sourceDay.slice(0, 10)) === 'NON_PKP';
  return forced ? pickedVatPct(line.vatStatus, vat, 0) : pct;
}

/** Non PKP forms have no VAT column. A rate that is still on a line keeps it in view, so it can be cleared. */
export const showsVat = (vat: SalesVat, lines: readonly Pick<SalesVatLine, 'taxPct'>[]): boolean =>
  vat.regime !== 'NON_PKP' || lines.some((l) => l.taxPct > 0);

export type VatHint = 'statusMissing' | 'taxableZero';

/** What a PKP company should look at on a line: the item has no VAT status, or it is taxable and billed at 0%. */
export function vatHint(line: SalesVatLine, items: readonly VatItem[] | undefined, services: readonly VatItem[] | undefined, vat: SalesVat): VatHint | null {
  if (vat.regime !== 'PKP') return null;
  const isService = line.itemType === 'service';
  const id = isService ? line.serviceItemId : line.inventoryItemId;
  const item = id ? (isService ? services : items)?.find((i) => i.id === id) : undefined;
  if (!item) return null;
  if (!item.vatStatus) return 'statusMissing';
  return item.vatStatus === 'TAXABLE' && line.taxPct === 0 && !vat.isWapu ? 'taxableZero' : null;
}

/**
 * The notes with the VAT rate each line is billed at: its order line's, the order's (0 there is no answer), the
 * one typed on the note, else its item's. Nothing is charged on a note of a day the company was not PKP. A WAPU
 * Customer is billed at the rate its order or note states, else at 0, as the server and the accrual do.
 */
export function notesWithVat(
  notes: readonly PendingDO[],
  settings: CompanyVatSettings | null | undefined,
  items: readonly VatItem[] | undefined,
  isWapu: boolean,
): PendingDO[] {
  return notes.map((note) => {
    const vat = salesVatOn(settings, note.date.slice(0, 10), isWapu);
    const untaxed = vat.regime === 'NON_PKP';
    return {
      ...note,
      items: note.items.map((line) => {
        const taxPct = line.salesOrderItem?.taxPct ?? (Number(note.salesOrder?.taxPct) || null) ?? line.priceTaxPct;
        const vatStatus = items?.find((i) => i.id === line.inventoryItemId)?.vatStatus;
        const orderDay = line.salesOrderItem?.salesOrder?.date;
        const agreed = () => (taxPct == null ? pickedVatPct(vatStatus, vat, 0) : carriedVatPct({ taxPct, vatStatus }, orderDay, settings, vat));
        return { ...line, billTaxPct: untaxed ? 0 : agreed() };
      }),
    };
  });
}

/**
 * The lines once the Customer turns out to be WAPU: a line billed from a note keeps the rate that note states
 * (the notes are already rated for a WAPU Customer), every other line is charged 0.
 */
export function wapuLineRates<L extends { deliveryOrderItemId?: string | null; taxPct: number }>(lines: readonly L[], notes: readonly PendingDO[] | undefined): L[] {
  const stated = new Map((notes ?? []).flatMap((note) => note.items.map((line): [string, number] => [line.id, line.billTaxPct ?? 0])));
  return lines.map((line) => {
    const taxPct = (line.deliveryOrderItemId && stated.get(line.deliveryOrderItemId)) || 0;
    return taxPct === line.taxPct ? line : { ...line, taxPct };
  });
}

/** Months (YYYY-MM) of the notes an Invoice bills while the company is PKP, when there is more than one. */
export function taxInvoiceMonths(notes: readonly Pick<PendingDO, 'date'>[], settings: CompanyVatSettings | null | undefined): string[] {
  const days = notes.map((n) => n.date.slice(0, 10)).filter((day) => regimeOn(settings, day) === 'PKP');
  const months = [...new Set(days.map((day) => day.slice(0, 7)))].sort();
  return months.length > 1 ? months : [];
}
