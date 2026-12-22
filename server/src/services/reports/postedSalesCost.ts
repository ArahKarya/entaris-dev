// COGS and margin per SKU from the values the sales actually posted (E3-R14, plan step 9 PR-9.H1;
// GET /reports/hpp and /reports/profitability-per-sku). Owner default #7:
// - COGS of an invoice line = the value its delivery note's active Out movement took out of the book
//   (−value_delta), the amount the invoice's COGS journal debited. A legacy direct-sale invoice (no
//   note line) takes the active Out movements it owns itself ('SalesInvoice'), per item.
// - Revenue of a line = its DPP neto: amount plus its share of biaya lain − potongan
//   (postedInvoiceAdjustments, services/salesInvoiceMath.ts), without PPN or PPh.
// - An active sales return dated in the period takes back its DPP neto (net_amount) and the value of
//   its restock In movement, in the return's period, not the invoice's.
// Nothing is re-priced at today's average, so the report of a closed month no longer moves when the
// average does. The response also carries the COGS-role accounts' ledger movement of the period by
// origin, so a COGS not from a sale (production rest, true-up, stock count, manual) shows as a
// difference row instead of silently disagreeing with the GL. No unit_cost_loaded backfill (#7).
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { systemAccounts } from '../systemAccounts';
import { allocateInvoiceAdjustments, postedInvoiceAdjustments } from '../salesInvoiceMath';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'inventoryItem'>;

/** Half-open report window from reportRange (utils/businessDate.ts). */
export interface CostRange {
  gte: Date;
  lt: Date;
}

/** One invoice line of an active invoice in the period, with the cost its sale posted. */
export interface PostedLineRow {
  invoice_id: string;
  invoice_number: string;
  potongan: Prisma.Decimal | string;
  biaya_lain: Prisma.Decimal | string;
  header_tax_pct: Prisma.Decimal | string;
  grand_total: Prisma.Decimal | string;
  amount: Prisma.Decimal | string;
  tax_pct: Prisma.Decimal | string;
  pph_pct: Prisma.Decimal | string;
  quantity: Prisma.Decimal | string;
  inventory_item_id: string | null;
  /** −value_delta of the note line's active Out movement; null without one. */
  note_cost: Prisma.Decimal | string | null;
  /** A line without a note whose invoice owns an active Out movement of its item (legacy). */
  legacy_posted: boolean;
}

export interface ItemMovementRow {
  item_id: string;
  quantity: Prisma.Decimal | string;
  revenue: Prisma.Decimal | string;
  cost: Prisma.Decimal | string;
}

export interface PostedCostItem {
  itemId: string;
  soldQty: Decimal;
  returnedQty: Decimal;
  salesRevenue: Decimal;
  returnRevenue: Decimal;
  salesCogs: Decimal;
  returnCogs: Decimal;
  totalLines: number;
  postedLines: number;
}

export interface GlCogsSource {
  /** 'SalesInvoice', 'SalesReturn', the stock movement's reference type, or 'Other'. */
  source: string;
  amount: Decimal;
}

export interface PostedSalesCost {
  items: Array<PostedCostItem & {
    itemCode: string; itemName: string; unit: string; category: string; averageCost: Decimal;
  }>;
  /** Invoices whose lines do not add up to their grand total; their revenue is the plain split. */
  invoiceTotalMismatch: string[];
  gl: { total: Decimal; sales: Decimal; sources: GlCogsSource[] };
}

const ZERO = new Decimal(0);
const dec = (v: unknown): Decimal => new Decimal(v == null ? 0 : String(v));

function emptyItem(itemId: string): PostedCostItem {
  return {
    itemId, soldQty: ZERO, returnedQty: ZERO, salesRevenue: ZERO, returnRevenue: ZERO,
    salesCogs: ZERO, returnCogs: ZERO, totalLines: 0, postedLines: 0,
  };
}

/** Groups the lines by invoice, in the order the query returned them. */
function byInvoice(lines: PostedLineRow[]): PostedLineRow[][] {
  const groups = new Map<string, PostedLineRow[]>();
  for (const line of lines) groups.set(line.invoice_id, [...(groups.get(line.invoice_id) ?? []), line]);
  return [...groups.values()];
}

/**
 * Per item: revenue (DPP neto of each invoice's lines, split over all its lines, service lines
 * included), cost (note movements per line, legacy movements per item), returns. Pure.
 */
export function aggregatePostedCost(
  lines: PostedLineRow[],
  legacy: Array<{ item_id: string; cost: Prisma.Decimal | string }>,
  returns: ItemMovementRow[],
): { items: Map<string, PostedCostItem>; invoiceTotalMismatch: string[] } {
  const items = new Map<string, PostedCostItem>();
  const update = (itemId: string, fn: (i: PostedCostItem) => PostedCostItem) =>
    items.set(itemId, fn(items.get(itemId) ?? emptyItem(itemId)));
  const invoiceTotalMismatch: string[] = [];

  for (const invoiceLines of byInvoice(lines)) {
    const head = invoiceLines[0]!;
    const input = {
      lines: invoiceLines.map((l) => ({ amount: dec(l.amount), taxPct: dec(l.tax_pct), pphPct: dec(l.pph_pct) })),
      potongan: dec(head.potongan),
      biayaLain: dec(head.biaya_lain),
    };
    const posted = postedInvoiceAdjustments({ ...input, headerTaxPct: dec(head.header_tax_pct), grandTotal: dec(head.grand_total) });
    if (!posted) invoiceTotalMismatch.push(head.invoice_number);
    const split = posted ?? allocateInvoiceAdjustments(input);
    invoiceLines.forEach((line, i) => {
      if (!line.inventory_item_id) return;
      const isPosted = line.note_cost != null || line.legacy_posted;
      update(line.inventory_item_id, (it) => ({
        ...it,
        soldQty: it.soldQty.plus(dec(line.quantity)),
        salesRevenue: it.salesRevenue.plus(split.lines[i]!.netAmount),
        salesCogs: it.salesCogs.plus(dec(line.note_cost)),
        totalLines: it.totalLines + 1,
        postedLines: it.postedLines + (isPosted ? 1 : 0),
      }));
    });
  }
  for (const row of legacy) update(row.item_id, (it) => ({ ...it, salesCogs: it.salesCogs.plus(dec(row.cost)) }));
  for (const row of returns) {
    update(row.item_id, (it) => ({
      ...it,
      returnedQty: it.returnedQty.plus(dec(row.quantity)),
      returnRevenue: it.returnRevenue.plus(dec(row.revenue)),
      returnCogs: it.returnCogs.plus(dec(row.cost)),
    }));
  }
  return { items, invoiceTotalMismatch };
}

const ACTIVE_INVOICE = Prisma.sql`s.status::text NOT IN ('Draft', 'Cancelled')`;

/** Lines of the active invoices in the period that bill at least one inventory line. */
function lineRows(db: Db, r: CostRange): Promise<PostedLineRow[]> {
  return db.$queryRaw<PostedLineRow[]>`
    SELECT s.id AS invoice_id, s.invoice_number, s.potongan, s.biaya_lain, s.tax_pct AS header_tax_pct, s.grand_total,
           si.amount, si.tax_pct, si.pph_pct, si.quantity, si.inventory_item_id,
           CASE WHEN sm.id IS NOT NULL THEN -sm.value_delta END AS note_cost,
           (si.delivery_order_item_id IS NULL AND si.inventory_item_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM stock_movements lm
               WHERE lm.reference_type = 'SalesInvoice' AND lm.reference_id = s.id AND lm.item_id = si.inventory_item_id
                 AND lm.movement_type::text = 'Out' AND NOT lm.is_cancelled)) AS legacy_posted
      FROM sales_invoices s
      JOIN sales_invoice_items si ON si.sales_invoice_id = s.id
      LEFT JOIN delivery_order_items doi ON doi.id = si.delivery_order_item_id
      LEFT JOIN stock_movements sm ON sm.id = doi.stock_movement_id AND NOT sm.is_cancelled
     WHERE ${ACTIVE_INVOICE} AND s.date >= ${r.gte} AND s.date < ${r.lt}
       AND EXISTS (SELECT 1 FROM sales_invoice_items x WHERE x.sales_invoice_id = s.id AND x.inventory_item_id IS NOT NULL)
     ORDER BY s.id, si.id`;
}

/** Legacy direct sales: active Out movements an invoice of the period owns that no note line bills. */
function legacyCostRows(db: Db, r: CostRange): Promise<Array<{ item_id: string; cost: Prisma.Decimal }>> {
  return db.$queryRaw`
    SELECT lm.item_id, SUM(-lm.value_delta) AS cost
      FROM stock_movements lm
      JOIN sales_invoices s ON s.id = lm.reference_id
     WHERE lm.reference_type = 'SalesInvoice' AND lm.movement_type::text = 'Out' AND NOT lm.is_cancelled
       AND ${ACTIVE_INVOICE} AND s.date >= ${r.gte} AND s.date < ${r.lt}
       AND NOT EXISTS (
         SELECT 1 FROM delivery_order_items doi JOIN sales_invoice_items x ON x.delivery_order_item_id = doi.id
          WHERE doi.stock_movement_id = lm.id)
     GROUP BY lm.item_id`;
}

/** Active sales returns dated in the period, per item: quantity, DPP neto, restocked value. */
function returnRows(db: Db, r: CostRange): Promise<ItemMovementRow[]> {
  return db.$queryRaw<ItemMovementRow[]>`
    SELECT ri.inventory_item_id AS item_id, SUM(ri.quantity) AS quantity, SUM(ri.net_amount) AS revenue,
           COALESCE(SUM(sm.value_delta), 0) AS cost
      FROM sales_return_items ri
      JOIN sales_returns sr ON sr.id = ri.sales_return_id
      LEFT JOIN stock_movements sm ON sm.id = ri.stock_movement_id AND NOT sm.is_cancelled
     WHERE sr.status <> 'Cancelled' AND sr.date >= ${r.gte} AND sr.date < ${r.lt} AND ri.inventory_item_id IS NOT NULL
     GROUP BY ri.inventory_item_id`;
}

/**
 * Debit − credit of the active ledger rows on the COGS-role accounts (matched by id) in the period,
 * by origin: a sale's or a return's COGS journal (JV-COGS-<number>), the stock movement whose
 * journal it is (its reference type), a row not written by a journal (its reference type), else
 * 'Other'. Detail of the self-check only; the rows sum to the GL movement of those accounts.
 */
async function glCogsSources(db: Db, r: CostRange, accountIds: string[]): Promise<GlCogsSource[]> {
  if (accountIds.length === 0) return [];
  const rows = await db.$queryRaw<Array<{ source: string; amount: Prisma.Decimal }>>`
    SELECT CASE
             WHEN ale.reference_type <> 'JournalEntry' THEN ale.reference_type
             WHEN je.entry_number LIKE 'JV-COGS-%'
                  AND EXISTS (SELECT 1 FROM sales_invoices s WHERE s.invoice_number = substr(je.entry_number, 9)) THEN 'SalesInvoice'
             WHEN je.entry_number LIKE 'JV-COGS-%'
                  AND EXISTS (SELECT 1 FROM sales_returns sr WHERE sr.return_number = substr(je.entry_number, 9)) THEN 'SalesReturn'
             ELSE COALESCE(sm.reference_type, 'Other')
           END AS source,
           SUM(ale.debit - ale.credit) AS amount
      FROM accounting_ledger_entries ale
      LEFT JOIN journal_entries je ON ale.reference_type = 'JournalEntry' AND je.id = ale.reference_id
      LEFT JOIN stock_movements sm ON sm.journal_entry_id = je.id
     WHERE NOT ale.is_cancelled AND ale.account_id = ANY(${accountIds}::text[])
       AND ale.date >= ${r.gte} AND ale.date < ${r.lt}
     GROUP BY 1
     ORDER BY 1`;
  return rows.map((row) => ({ source: row.source, amount: dec(row.amount) })).filter((row) => !row.amount.isZero());
}

/** COGS, revenue and margin per SKU of the period from posted values, with the GL self-check. */
export async function postedSalesCost(db: Db, range: CostRange): Promise<PostedSalesCost> {
  const cogsAccountIds = await systemAccounts.getAccountIds('COGS');
  // One after the other: the caller may pass a transaction, whose connection runs one query at a time.
  const lines = await lineRows(db, range);
  const legacy = await legacyCostRows(db, range);
  const returns = await returnRows(db, range);
  const sources = await glCogsSources(db, range, cogsAccountIds);
  const { items, invoiceTotalMismatch } = aggregatePostedCost(lines, legacy, returns);
  const info = await db.inventoryItem.findMany({
    where: { id: { in: [...items.keys()] } },
    select: { id: true, code: true, name: true, unit: true, category: true, averageCost: true },
  });
  const infoById = new Map(info.map((i) => [i.id, i]));
  const rows = [...items.values()].map((it) => {
    const item = infoById.get(it.itemId);
    return {
      ...it,
      itemCode: item?.code ?? '', itemName: item?.name ?? '', unit: item?.unit ?? '',
      category: item?.category ?? 'Lainnya', averageCost: dec(item?.averageCost),
    };
  });
  const net = (r: PostedCostItem) => r.salesRevenue.minus(r.returnRevenue);
  rows.sort((a, b) => net(b).comparedTo(net(a)) || a.itemCode.localeCompare(b.itemCode));
  const isSale = (s: GlCogsSource) => s.source === 'SalesInvoice' || s.source === 'SalesReturn';
  return {
    items: rows,
    invoiceTotalMismatch,
    gl: {
      total: sources.reduce((s, r) => s.plus(r.amount), ZERO),
      sales: sources.filter(isSale).reduce((s, r) => s.plus(r.amount), ZERO),
      sources,
    },
  };
}
