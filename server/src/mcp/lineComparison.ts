// The lines of a document as they are now, next to those a waiting AIRA request wants to put there
// (UI/UX 44). Like presentValues.ts: read when the request is opened, for a reader who may open the
// document, and never stored. The new lines hold text of the agent; the screen says so.

import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { linesWithUnsurePrice, pairNoteLines, type NoteLineData } from '../services/deliveryOrderLines';
import { resolveLinePph, type PphLine } from '../services/salesOrderPph';
import { mayCompare, updateCall, type Call, type UpdateCall } from './presentValues';
import { ids, oneLine, warehouseNames } from './requestFamilies';
import { CHOICES } from './requestTitleWords';

/** Documents whose update replaces all `items`, with the column that holds the price of a line. */
const LINE_PRICE: Readonly<Record<string, string>> = {
  'sales-orders': 'rate', quotations: 'rate', 'proforma-invoices': 'rate', 'purchase-orders': 'estimatedRate', inquiries: 'estimatedPrice', 'delivery-orders': 'price',
};
const LINES = 'items';
const MAX_LINES = 30;

export interface ComparedLine {
  nama?: string;
  qty?: string;
  satuan?: string;
  harga?: string;
  diskon?: string;
  ppn?: string;
  pph?: string;
  gudang?: string;
  keterangan?: string;
  /** No line on the other side holds the same. */
  differs?: true;
}
export interface LineComparison {
  lines?: { now: ComparedLine[]; next: ComparedLine[]; nowMore?: number; nextMore?: number };
  /** Lists of the request whose present content is not shown. */
  notCompared: string[];
}

type Row = Record<string, unknown>;

function decimal(value: unknown, places: number): Decimal | undefined {
  try {
    return value === null || value === undefined || value === '' ? undefined : new Decimal(value as Decimal.Value).toDecimalPlaces(places);
  } catch {
    return undefined;
  }
}
const percent = (value: unknown): string | undefined => {
  const found = decimal(value, 2);
  return found && !found.isZero() ? found.toString() : undefined;
};
const words = (value: unknown): string | undefined => (typeof value === 'string' ? oneLine(value) || undefined : undefined);
const vatTreatmentWords = (value: unknown): string | undefined => (typeof value === 'string' && Object.hasOwn(CHOICES, value) ? CHOICES[value].id : undefined);
const idOf = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

function toLine(row: Row, priceColumn: string, warehouses: Map<string, string>, units: Map<string, string>): ComparedLine {
  const warehouseId = idOf(row.warehouseId);
  const line: Record<string, string | undefined> = {
    nama: words(row.itemName),
    qty: decimal(row.quantity, 3)?.toString(),
    satuan: words(row.unit) ?? units.get(idOf(row.inventoryItemId) ?? ''),
    harga: decimal(row[priceColumn], 2)?.toFixed(2),
    diskon: percent(row.discount ?? row.priceDiscount),
    ppn: percent(row.taxPct ?? row.priceTaxPct),
    pph: percent(row.pphPct),
    gudang: warehouseId && (warehouses.get(warehouseId) ?? `#${oneLine(warehouseId, 8)}`),
    keterangan: [words(row.description), vatTreatmentWords(row.vatTreatment)].filter(Boolean).join('; ') || undefined,
  };
  return Object.fromEntries(Object.entries(line).filter(([, value]) => value !== undefined));
}

const NOTE_PRICE = ['price', 'priceDiscount', 'priceTaxPct'] as const;
type PricedLine = Parameters<typeof linesWithUnsurePrice>[0][number];

const noteLine = (row: Row): NoteLineData => ({
  inventoryItemId: idOf(row.inventoryItemId) ?? null, warehouseId: idOf(row.warehouseId) ?? null, itemName: String(row.itemName ?? ''),
  quantity: Number(row.quantity), unit: String(row.unit ?? ''), description: null, stockMovementId: null, salesOrderItemId: null,
});

/**
 * A Surat Jalan line sent without a price keeps the price of the line the route pairs it with
 * (deliveryOrderLines.ts), unless the route cannot tell which price that was; a new line gets none.
 */
function withKeptPrices(now: readonly Row[], next: readonly Row[]): Row[] {
  const olds = now as unknown as PricedLine[];
  const news = next.map(noteLine);
  const pairs = pairNoteLines(olds, news, new Map());
  const unsure = linesWithUnsurePrice(olds, news, pairs);
  const byId = new Map(now.map((row) => [row.id, row]));
  return next.map((line, index) => {
    const old = byId.get(pairs.get(index));
    if (NOTE_PRICE.some((column) => line[column] !== undefined) || !old || unsure.has(index)) return line;
    return { ...line, ...Object.fromEntries(NOTE_PRICE.map((column) => [column, old[column]])) };
  });
}

/** The requested lines as the route will store them: an order line without pphPct keeps the PPh it has, a Surat Jalan line its price. */
function asStored(resource: string, now: readonly Row[], next: readonly Row[]): Row[] {
  if (resource === 'delivery-orders') return withKeptPrices(now, next);
  if (resource !== 'sales-orders') return [...next];
  try {
    return resolveLinePph(next.map((row) => ({ ...row, itemName: words(row.itemName) ?? '' }) as Row & PphLine), now as unknown as (Row & PphLine)[]);
  } catch {
    return [...next]; // the route refuses these lines: shown as they were sent
  }
}

/** Marks the lines that have no equal on the other side; two equal lines need two there. */
function marked(lines: readonly ComparedLine[], others: readonly ComparedLine[]): ComparedLine[] {
  const left = others.map((line) => JSON.stringify(line));
  return lines.map((line) => {
    const at = left.indexOf(JSON.stringify(line));
    if (at < 0) return { ...line, differs: true };
    left.splice(at, 1);
    return line;
  });
}

async function readLines({ delegate, resource, id, args }: UpdateCall): Promise<LineComparison['lines']> {
  // An inquiry sent without items loses the ones it has (routes/inquiries.ts).
  const requested = args[LINES] ?? (resource === 'inquiries' ? [] : undefined);
  if (!Object.hasOwn(LINE_PRICE, resource) || !Array.isArray(requested)) return undefined;
  const document = await delegate.findUnique({ where: { id }, select: { [LINES]: true } });
  if (!document) return undefined;
  const now = document[LINES] as Row[];
  const next = asStored(resource, now, requested.filter((row): row is Row => typeof row === 'object' && row !== null));
  const [warehouses, items] = await Promise.all([
    warehouseNames(ids([...now, ...next].map((row) => idOf(row.warehouseId)))),
    prisma.inventoryItem.findMany({ where: { id: { in: ids(next.map((row) => idOf(row.inventoryItemId))) } }, select: { id: true, unit: true } }),
  ]);
  const units = new Map(items.map((item) => [item.id, item.unit]));
  const lines = (rows: readonly Row[]) => rows.map((row) => toLine(row, LINE_PRICE[resource], warehouses, units));
  const [nowLines, nextLines] = [lines(now), lines(next)];
  if (nowLines.length + nextLines.length === 0) return undefined;
  return {
    now: marked(nowLines, nextLines).slice(0, MAX_LINES),
    next: marked(nextLines, nowLines).slice(0, MAX_LINES),
    ...(nowLines.length > MAX_LINES ? { nowMore: nowLines.length - MAX_LINES } : {}),
    ...(nextLines.length > MAX_LINES ? { nextMore: nextLines.length - MAX_LINES } : {}),
  };
}

/** The lines of the document now and as requested, and the lists for which there is no such comparison. */
export async function lineComparison(payload: Call | null, reader: { role: string }): Promise<LineComparison> {
  const call = updateCall(payload);
  if (!call) return { notCompared: [] };
  const lists = (call.tool.params ?? []).map((p) => p.name).filter((name) => Array.isArray(call.args[name]));
  try {
    const lines = (await mayCompare(call, reader)) ? await readLines(call) : undefined;
    return { ...(lines ? { lines } : {}), notCompared: lists.filter((name) => !(lines && name === LINES)) };
  } catch (error) {
    logger.warn({ error, tool: call.tool.name }, 'Baris saat ini untuk permintaan AIRA tidak terbaca');
    return { notCompared: lists };
  }
}
