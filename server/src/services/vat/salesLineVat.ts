// VAT rate and status of the lines of a sales document (rule 1), shared by the Quotation, Proforma, Sales
// Order and Invoice. The rate itself is decided by services/vat/lineRate.ts.
import type { Prisma, VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDay } from '../../utils/periodGuard';
import { sameItem } from '../salesOrderPph';
import { resolveLineVat } from './lineRate';
import { loadVatSettings, regimeOf, type VatRegime, type VatSettings } from './regime';

type Tx = Prisma.TransactionClient;
type Pct = Prisma.Decimal | number;

export interface SalesVatLine {
  inventoryItemId?: string | null;
  serviceItemId?: string | null;
  itemName: string;
  /** Undefined or null: not sent. */
  taxPct?: number | null;
}

/** The line this one comes from: of the quotation, the order or the note, or the stored line of an edit. */
export interface VatSource {
  /** Its own rate; null for a line from before step 12, whose rate is `headerPct`. */
  pct: Pct | null;
  status: VatStatus | null;
  headerPct?: Pct | null;
  /** The day of the source document: on a Non PKP day its 0 was forced, nobody agreed on it. */
  agreedOn?: Date;
  /** The day that decides about PKP instead of the document's: goods are taxed on the day of their Surat Jalan. */
  date?: Date;
}

export interface SourceLine {
  inventoryItemId?: string | null;
  itemName: string;
  taxPct?: Pct | null;
  vatStatus?: VatStatus | null;
}

/** What the source document gives to all its lines. */
export interface SourceHeader {
  headerPct?: Pct | null;
  agreedOn?: Date;
}

export interface SalesVatDocument {
  date: Date;
  partyId: string;
  /** One rate for all lines that name none (orders, older callers). */
  headerPct?: number | null;
}

const EMPTY: VatSource = { pct: null, status: null };
const decimalOf = (pct: Pct | null | undefined): Decimal | null => (pct === null || pct === undefined ? null : new Decimal(pct.toString()));

/**
 * The source of each line: the line of the same item at the same place, else the only rate of that item.
 * An item the source has at two rates gives none, so the line follows its item.
 */
export function sourcesByItem(lines: readonly SalesVatLine[], stored: readonly SourceLine[], header: SourceHeader = {}): VatSource[] {
  const sourceOf = (s: SourceLine): VatSource => ({ pct: s.taxPct ?? null, status: s.vatStatus ?? null, ...header });
  return lines.map((line, i) => {
    const samePlace = stored[i];
    if (samePlace && sameItem(line, samePlace)) return sourceOf(samePlace);
    const matches = stored.filter((s) => sameItem(line, s));
    return matches.length > 0 && new Set(matches.map((m) => String(m.taxPct ?? ''))).size === 1 ? sourceOf(matches[0]!) : EMPTY;
  });
}

async function itemStatuses(tx: Tx, lines: readonly SalesVatLine[]): Promise<Map<string, VatStatus | null>> {
  const itemIds = [...new Set(lines.flatMap((l) => l.inventoryItemId || []))];
  const serviceIds = [...new Set(lines.flatMap((l) => l.serviceItemId || []))];
  const [items, services] = await Promise.all([
    itemIds.length === 0 ? [] : tx.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, vatStatus: true } }),
    serviceIds.length === 0 ? [] : tx.serviceItem.findMany({ where: { id: { in: serviceIds } }, select: { id: true, vatStatus: true } }),
  ]);
  return new Map([...items, ...services].map((i) => [i.id, i.vatStatus]));
}

/** The rate agreed on the source line. The 0 of a Non PKP day says nothing about a PKP day, so that line follows its item. */
function agreedPct(source: VatSource, regime: VatRegime, settings: VatSettings): Decimal | null {
  const pct = decimalOf(source.pct ?? source.headerPct);
  const forced = regime === 'PKP' && !!pct?.isZero() && !!source.agreedOn && regimeOf(settings, businessDay(source.agreedOn)) === 'NON_PKP';
  return forced ? null : pct;
}

/**
 * Every line with the rate and status it is stored with. A rate equal to that of its source counts as
 * taken over: the item may have changed since, and an open order keeps what was agreed. At a PKP company a
 * customer that collects the VAT itself (WAPU) is charged 0 when neither the request nor a source has a rate.
 */
export async function withSalesVat<L extends SalesVatLine>(
  tx: Tx, doc: SalesVatDocument, lines: readonly L[], sources: readonly VatSource[] = [],
): Promise<(L & { taxPct: number; vatStatus: VatStatus | null })[]> {
  const [settings, statuses, party] = await Promise.all([
    loadVatSettings(tx), itemStatuses(tx, lines), tx.party.findUnique({ where: { id: doc.partyId }, select: { isWapu: true } }),
  ]);
  return lines.map((line, i) => {
    const source = sources[i] ?? EMPTY;
    const regime = regimeOf(settings, businessDay(source.date ?? doc.date));
    const sourcePct = agreedPct(source, regime, settings);
    const wapuPct = regime === 'PKP' && party?.isWapu && sourcePct === null && (doc.headerPct ?? null) === null ? 0 : null;
    const sent = line.taxPct ?? wapuPct;
    const takenOver = regime === 'PKP' && sent !== null && sourcePct !== null && sourcePct.eq(sent);
    const vat = resolveLineVat({
      sentPct: takenOver ? null : sent,
      sourcePct,
      sourceStatus: source.status,
      headerPct: doc.headerPct,
      itemStatus: statuses.get(line.inventoryItemId || line.serviceItemId || '') ?? null,
      regime,
      defaultPct: settings.defaultVatPct,
    });
    return { ...line, taxPct: vat.pct.toNumber(), vatStatus: vat.status };
  });
}
