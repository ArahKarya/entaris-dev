// The lines of a Sales Order as they are stored: PPN and PPh per line, amounts and totals.
import type { Prisma, VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { assertNotConsigned } from './inventory/consignmentGuard';
import { assertStockUnits } from './inventory/stockUnit';
import { computeTotals, lineAmount } from './salesDocTotals';
import { resolveLinePph, sameItem } from './salesOrderPph';
import { sourcesByItem, withSalesVat, type SourceLine } from './vat/salesLineVat';
import { VAT_NOT_PKP } from './vat/lineRate';
import { vatRegimeOn } from './vat/regime';
import { businessDay } from '../utils/periodGuard';

type Tx = Prisma.TransactionClient;
type Num = Prisma.Decimal | number;

/** Error code (400): a stock line of a new Sales Order is priced at Rp0. */
export const SO_ZERO_PRICE = 'SO_ZERO_PRICE';

export interface SalesOrderLineInput {
  inventoryItemId?: string | null;
  itemName: string;
  quantity: number;
  unit: string;
  rate: number;
  discount: number;
  pphPct?: number | null;
  taxPct?: number | null;
  description?: string | null;
}

export interface SalesOrderInput {
  date: string;
  partyId: string;
  items: readonly SalesOrderLineInput[];
  potongan: number;
  biayaLain: number;
  taxPct?: number;
}

export interface OrderSourceLine extends SourceLine {
  pphPct?: Num | null;
  rate?: Num;
  discount?: Num;
}

/** What the order's lines come from: its quotation, or the order itself when it is edited. */
export interface OrderSource {
  lines: readonly OrderSourceLine[];
  /** The order's own rate, for lines from before step 12; only on an edit. */
  headerPct?: Num;
  /** Day of that document. */
  date?: Date;
}

const isFree = (line: { rate?: Num; discount?: Num }): boolean => lineAmount(1, String(line.rate ?? 0), String(line.discount ?? 0)).lte(0);

/** Goods are not sold at Rp0 (rule 10); an old order that has such a line keeps it. */
function assertPriced(lines: readonly SalesOrderLineInput[], stored: readonly OrderSourceLine[]): void {
  const refused = lines.find((l) => l.inventoryItemId && isFree(l) && !stored.some((s) => sameItem(l, s) && isFree(s)));
  if (!refused) return;
  throw new BusinessError(
    `Harga '${refused.itemName}' tidak boleh Rp0. Untuk barang yang diberikan gratis, buat Surat Jalan jenis Sampel, Sumbangan atau Pengganti, tanpa Sales Order.`,
    SO_ZERO_PRICE,
  );
}

/** The rate stored on the order itself: the one all its lines with a value share, 0 when they differ. */
function headerRate(sent: number | undefined, lines: readonly { taxPct: number; amount: number }[]): number {
  if (lines.every((l) => l.amount <= 0)) return sent ?? 0;
  const rates = [...new Set(lines.filter((l) => l.amount > 0).map((l) => l.taxPct))];
  return rates.length === 1 ? rates[0]! : 0;
}

async function assertHeaderAllowed(tx: Tx, body: SalesOrderInput): Promise<void> {
  if (!body.taxPct || (await vatRegimeOn(tx, businessDay(new Date(body.date)))) !== 'NON_PKP') return;
  throw new BusinessError('Perusahaan belum berstatus PKP pada tanggal ini, jadi PPN harus 0.', VAT_NOT_PKP);
}

/**
 * Lines and totals of a Sales Order; a line `amount` sent by the client is ignored. A line without a rate
 * takes that of its source, else the order's, else its item's. An order rate that differs from the stored
 * one is a new rate for all lines, as older callers mean it. A stored 0 sent back is not a rate: it also
 * stands for lines that differ (headerRate), so a new line follows its item.
 */
export async function salesOrderLines(tx: Tx, body: SalesOrderInput, source: OrderSource, stored: readonly OrderSourceLine[] = []) {
  assertPriced(body.items, stored);
  await assertNotConsigned(tx, body.items.map((i) => i.inventoryItemId), 'Sales Order');
  await assertStockUnits(tx, body.items);
  await assertHeaderAllowed(tx, body);
  const items = resolveLinePph(body.items, source.lines);
  const newHeader = body.taxPct !== undefined && (source.headerPct === undefined || !new Decimal(source.headerPct.toString()).eq(body.taxPct));
  const headerPct = newHeader || body.taxPct !== 0 ? body.taxPct : undefined;
  const sources = newHeader ? [] : sourcesByItem(items, source.lines, { headerPct: source.headerPct, agreedOn: source.date });
  const rated = await withSalesVat(tx, { date: new Date(body.date), partyId: body.partyId, headerPct }, items, sources);
  const lines = rated.map((i): StoredOrderLine => ({
    inventoryItemId: i.inventoryItemId ?? null,
    itemName: i.itemName,
    quantity: i.quantity,
    unit: i.unit,
    rate: i.rate,
    discount: i.discount,
    pphPct: i.pphPct,
    taxPct: i.taxPct,
    vatStatus: i.vatStatus,
    amount: lineAmount(i.quantity, i.rate, i.discount).toNumber(),
    description: i.description ?? null,
  }));
  const { subtotal, grandTotal } = computeTotals(lines, body.potongan, body.biayaLain);
  return { lines, subtotal, grandTotal, taxPct: headerRate(body.taxPct, lines) };
}

interface StoredOrderLine {
  inventoryItemId: string | null;
  itemName: string;
  quantity: number;
  unit: string;
  rate: number;
  discount: number;
  pphPct: number;
  taxPct: number;
  vatStatus: VatStatus | null;
  amount: number;
  description: string | null;
}
