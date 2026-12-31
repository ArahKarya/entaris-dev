// COGS and margin per SKU from the values the sales actually posted (E3-R14, plan step 9 PR-9.H1;
// GET /reports/hpp and /reports/profitability-per-sku). Owner default #7:
// - COGS of a delivery note = what its cost journal took out of the book (−value_delta of the note's own
//   active movements), in the period of that journal, billed or not (step 12, rule 13). Cost that the
//   transition posted to retained earnings, and that of samples, donations and replacements, is no COGS.
// - An Invoice from before step 12 posted the cost of its notes itself (cost_posted_by INVOICE): that cost
//   stays on the Invoice line, in the Invoice's period. A legacy direct-sale invoice takes the active Out
//   movements it owns itself ('SalesInvoice'), each once, per item: also when a note was later made
//   from it (/from-invoice links that note's lines to the invoice's movements, not always one each).
// - Revenue of a line = its DPP neto: amount plus its share of biaya lain − potongan
//   (allocateInvoiceAdjustments, services/salesInvoiceMath.ts), without PPN or PPh (default #6). An
//   invoice from before per-line PPN posted its header PPN as revenue (postedInvoiceAdjustments): the
//   report leaves it out and lists the invoice with that amount (headerTaxInRevenue).
// - What the month-end accrual posted as revenue counts too, by item, in the month of its journals
//   (accruedSales.ts): goods delivered in November and billed in December have revenue and cost in November.
//   Months before the accrual starts keep the rule of the Invoice date; accrualFrom names that day.
// - An active sales return dated in the period takes back its DPP neto (net_amount, without the header
//   PPN share for such an invoice) and the value of its restock In movement, in the return's period.
// Nothing is re-priced at today's average, so the report of a closed month no longer moves when the
// average does. The response also carries the COGS-role accounts' ledger movement of the period by
// origin, so a COGS not from a sale (production rest, true-up, stock count, manual) shows as a
// difference row instead of silently disagreeing with the GL. No unit_cost_loaded backfill (#7).
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { systemAccounts } from '../systemAccounts';
import { documentNetsSql } from '../ledger/ledgerQueries';
import { allocateInvoiceAdjustments, postedInvoiceAdjustments } from '../salesInvoiceMath';
import { accrualStartDay, accruedItemRows, type AccruedItemRow } from './accruedSales';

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
  line_id?: string;
  potongan: Prisma.Decimal | string;
  biaya_lain: Prisma.Decimal | string;
  header_tax_pct: Prisma.Decimal | string;
  grand_total: Prisma.Decimal | string;
  amount: Prisma.Decimal | string;
  tax_pct: Prisma.Decimal | string;
  pph_pct: Prisma.Decimal | string;
  quantity: Prisma.Decimal | string;
  inventory_item_id: string | null;
  /** −value_delta of the note's own active Out movement when the Invoice posted its cost; else null. */
  note_cost: Prisma.Decimal | string | null;
  /** The note posted the cost itself, or the invoice owns an active Out movement of the item (legacy). */
  posted_elsewhere: boolean;
}

export interface ItemMovementRow {
  item_id: string;
  /** Set only for a return of an invoice with a header PPN %: the invoice line it returns. */
  invoice_line_id?: string | null;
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
  /** Delivered and not billed at a month end, less what earlier months accrued; negative when they were billed. */
  accruedQty: Decimal;
  accruedRevenue: Decimal;
  salesCogs: Decimal;
  returnCogs: Decimal;
  totalLines: number;
  postedLines: number;
}

export interface GlCogsSource {
  /** 'DeliveryOrder', 'DeliveryRestVat', 'SalesInvoice', 'SalesReturn', 'InventoryTrueUp', 'ProductionRun', a reference type, or 'Other'. */
  source: string;
  amount: Decimal;
}

/** An invoice from before per-line PPN whose header PPN its journal posted as revenue. */
export interface HeaderTaxInRevenue {
  invoiceNumber: string;
  /** Grand total − (the lines' DPP neto + PPN − PPh): left out of the report revenue. */
  amount: Decimal;
}

export interface PostedSalesCost {
  items: Array<PostedCostItem & {
    itemCode: string; itemName: string; unit: string; category: string; averageCost: Decimal;
  }>;
  /** Invoices whose lines do not add up to their grand total; their revenue is the plain split. */
  invoiceTotalMismatch: string[];
  headerTaxInRevenue: HeaderTaxInRevenue[];
  accrualFrom: string | null;
  gl: { total: Decimal; sales: Decimal; sources: GlCogsSource[] };
}

const ZERO = new Decimal(0);
const dec = (v: unknown): Decimal => new Decimal(v == null ? 0 : String(v));

function emptyItem(itemId: string): PostedCostItem {
  return {
    itemId, soldQty: ZERO, returnedQty: ZERO, salesRevenue: ZERO, returnRevenue: ZERO,
    accruedQty: ZERO, accruedRevenue: ZERO,
    salesCogs: ZERO, returnCogs: ZERO, totalLines: 0, postedLines: 0,
  };
}

/** Groups the lines by invoice, in the order the query returned them. */
function byInvoice(lines: PostedLineRow[]): PostedLineRow[][] {
  const groups = new Map<string, PostedLineRow[]>();
  for (const line of lines) groups.set(line.invoice_id, [...(groups.get(line.invoice_id) ?? []), line]);
  return [...groups.values()];
}

/** One invoice's lines split without (dpp) and with (posted) what its revenue journal also posted. */
function splitInvoice(invoiceLines: PostedLineRow[]) {
  const head = invoiceLines[0]!;
  const input = {
    lines: invoiceLines.map((l) => ({ amount: dec(l.amount), taxPct: dec(l.tax_pct), pphPct: dec(l.pph_pct) })),
    potongan: dec(head.potongan),
    biayaLain: dec(head.biaya_lain),
  };
  const dpp = allocateInvoiceAdjustments(input);
  const posted = postedInvoiceAdjustments({ ...input, headerTaxPct: dec(head.header_tax_pct), grandTotal: dec(head.grand_total) });
  return { head, dpp, posted, headerTax: posted ? dec(head.grand_total).minus(dpp.grandTotal) : ZERO };
}

/**
 * Per invoice line id of a header-PPN invoice: its DPP neto ÷ the value its revenue journal posted,
 * the part of a return's net_amount (split from the posted value) that is DPP.
 */
function dppRatios(invoiceLines: PostedLineRow[]): Map<string, Decimal> {
  const ratios = new Map<string, Decimal>();
  for (const group of byInvoice(invoiceLines)) {
    const { dpp, posted } = splitInvoice(group);
    group.forEach((line, i) => {
      const postedNet = posted?.lines[i]!.netAmount;
      if (line.line_id && postedNet && !postedNet.isZero()) ratios.set(line.line_id, dpp.lines[i]!.netAmount.div(postedNet));
    });
  }
  return ratios;
}

/** A return row's DPP neto: its net_amount, scaled to DPP for a line of a header-PPN invoice. */
function returnDpp(row: { invoice_line_id?: string | null; revenue: Prisma.Decimal | string }, ratios: Map<string, Decimal>): Decimal {
  const ratio = row.invoice_line_id ? ratios.get(row.invoice_line_id) : undefined;
  return ratio ? dec(row.revenue).times(ratio).toDecimalPlaces(2) : dec(row.revenue);
}

/**
 * Per item: revenue (DPP neto of each invoice's lines, split over all its lines, service lines
 * included), cost (old Invoices per line; `posted` per item: notes and legacy movements), returns, accrual. `returnInvoices`:
 * every line of the header-PPN invoices the returns come from. Pure.
 */
export function aggregatePostedCost(
  lines: PostedLineRow[],
  posted: Array<{ item_id: string; cost: Prisma.Decimal | string }>,
  returns: ItemMovementRow[],
  returnInvoices: PostedLineRow[] = [],
  accrued: AccruedItemRow[] = [],
): { items: Map<string, PostedCostItem>; invoiceTotalMismatch: string[]; headerTaxInRevenue: HeaderTaxInRevenue[] } {
  const items = new Map<string, PostedCostItem>();
  const update = (itemId: string, fn: (i: PostedCostItem) => PostedCostItem) =>
    items.set(itemId, fn(items.get(itemId) ?? emptyItem(itemId)));
  const invoiceTotalMismatch: string[] = [];
  const headerTaxInRevenue: HeaderTaxInRevenue[] = [];

  for (const invoiceLines of byInvoice(lines)) {
    const { head, dpp, posted: split, headerTax } = splitInvoice(invoiceLines);
    if (!split) invoiceTotalMismatch.push(head.invoice_number);
    if (!headerTax.isZero()) headerTaxInRevenue.push({ invoiceNumber: head.invoice_number, amount: headerTax });
    invoiceLines.forEach((line, i) => {
      if (!line.inventory_item_id) return;
      const isPosted = line.note_cost != null || line.posted_elsewhere;
      update(line.inventory_item_id, (it) => ({
        ...it,
        soldQty: it.soldQty.plus(dec(line.quantity)),
        salesRevenue: it.salesRevenue.plus(dpp.lines[i]!.netAmount),
        salesCogs: it.salesCogs.plus(dec(line.note_cost)),
        totalLines: it.totalLines + 1,
        postedLines: it.postedLines + (isPosted ? 1 : 0),
      }));
    });
  }
  for (const row of posted) update(row.item_id, (it) => ({ ...it, salesCogs: it.salesCogs.plus(dec(row.cost)) }));
  const ratios = dppRatios(returnInvoices);
  for (const row of returns) {
    const revenue = returnDpp(row, ratios);
    update(row.item_id, (it) => ({
      ...it,
      returnedQty: it.returnedQty.plus(dec(row.quantity)),
      returnRevenue: it.returnRevenue.plus(revenue),
      returnCogs: it.returnCogs.plus(dec(row.cost)),
    }));
  }
  for (const row of accrued) {
    update(row.item_id, (it) => ({ ...it, accruedQty: it.accruedQty.plus(dec(row.quantity)), accruedRevenue: it.accruedRevenue.plus(dec(row.revenue)) }));
  }
  return { items, invoiceTotalMismatch, headerTaxInRevenue };
}

const ACTIVE_INVOICE = Prisma.sql`s.status::text NOT IN ('Draft', 'Cancelled')`;
const INVOICE_LINE_COLUMNS = Prisma.sql`
  s.id AS invoice_id, s.invoice_number, si.id AS line_id, s.potongan, s.biaya_lain, s.tax_pct AS header_tax_pct,
  s.grand_total, si.amount, si.tax_pct, si.pph_pct, si.quantity, si.inventory_item_id`;

/**
 * Lines of the active invoices in the period that bill at least one inventory line. Which (invoice,
 * item) owns a legacy movement is one set-wise pass over the period's 'SalesInvoice' Outs (no index
 * on reference_id), not a lookup per line; MATERIALIZED, because on tables without statistics the planner
 * repeats that pass for every line.
 */
function lineRows(db: Db, r: CostRange): Promise<PostedLineRow[]> {
  return db.$queryRaw<PostedLineRow[]>`
    WITH legacy AS MATERIALIZED (
      SELECT DISTINCT lm.reference_id AS invoice_id, lm.item_id
        FROM stock_movements lm
        JOIN sales_invoices s ON s.id = lm.reference_id
       WHERE lm.reference_type = 'SalesInvoice' AND lm.movement_type::text = 'Out' AND NOT lm.is_cancelled
         AND ${ACTIVE_INVOICE} AND s.date >= ${r.gte} AND s.date < ${r.lt})
    SELECT ${INVOICE_LINE_COLUMNS},
           CASE WHEN dn.cost_posted_by = 'INVOICE' THEN -sm.value_delta END AS note_cost,
           (sm.id IS NOT NULL AND dn.cost_posted_by IS NOT NULL) OR (sm.id IS NULL AND lg.invoice_id IS NOT NULL) AS posted_elsewhere
      FROM sales_invoices s
      JOIN sales_invoice_items si ON si.sales_invoice_id = s.id
      LEFT JOIN delivery_order_items doi ON doi.id = si.delivery_order_item_id
      LEFT JOIN delivery_orders dn ON dn.id = doi.delivery_order_id
      LEFT JOIN stock_movements sm ON sm.id = doi.stock_movement_id AND NOT sm.is_cancelled
                                  AND sm.reference_type = 'DeliveryOrder' AND sm.reference_id = doi.delivery_order_id
      LEFT JOIN legacy lg ON lg.invoice_id = s.id AND lg.item_id = si.inventory_item_id
     WHERE ${ACTIVE_INVOICE} AND s.date >= ${r.gte} AND s.date < ${r.lt}
       AND EXISTS (SELECT 1 FROM sales_invoice_items x WHERE x.sales_invoice_id = s.id AND x.inventory_item_id IS NOT NULL)
     ORDER BY s.id, si.id`;
}

/** Legacy direct sales: every active Out movement an invoice of the period owns, once, per item. */
function legacyCostRows(db: Db, r: CostRange): Promise<Array<{ item_id: string; cost: Prisma.Decimal }>> {
  return db.$queryRaw`
    SELECT lm.item_id, SUM(-lm.value_delta) AS cost
      FROM stock_movements lm
      JOIN sales_invoices s ON s.id = lm.reference_id
     WHERE lm.reference_type = 'SalesInvoice' AND lm.movement_type::text = 'Out' AND NOT lm.is_cancelled
       AND ${ACTIVE_INVOICE} AND s.date >= ${r.gte} AND s.date < ${r.lt}
     GROUP BY lm.item_id`;
}

/** The cost journal of the note `dn` debits an expense account, not retained earnings (transition of an old year). */
const COST_IN_EXPENSE = Prisma.sql`EXISTS (
  SELECT 1 FROM journal_entry_accounts jx JOIN accounts ax ON ax.id = jx.account_id
   WHERE jx.journal_entry_id = dn.cogs_journal_id AND ax."rootType" = 'EXPENSE')`;
/** Notes whose cost is cost of goods sold (NOTE_COST_ROLE, services/deliveryCost.ts). */
const COGS_NOTE = Prisma.sql`dn.note_type IN ('SALES', 'CONSIGNMENT_RETURN')`;

/** Notes that posted their own cost, by the date of that journal, per item. A true-up row has its own journal. */
function noteCostRows(db: Db, r: CostRange): Promise<Array<{ item_id: string; cost: Prisma.Decimal }>> {
  return db.$queryRaw`
    WITH notes AS MATERIALIZED (
      SELECT dn.id
        FROM delivery_orders dn
        JOIN journal_entries je ON je.id = dn.cogs_journal_id
       WHERE je.date >= ${r.gte} AND je.date < ${r.lt} AND ${COGS_NOTE} AND ${COST_IN_EXPENSE})
    SELECT sm.item_id, SUM(-sm.value_delta) AS cost
      FROM notes
      JOIN stock_movements sm ON sm.reference_type = 'DeliveryOrder' AND sm.reference_id = notes.id
                             AND NOT sm.is_cancelled AND sm.journal_entry_id IS NULL
     GROUP BY sm.item_id`;
}

/**
 * Active sales returns dated in the period, per item: quantity and DPP neto of returned sales, restocked
 * value. A return before billing (no Invoice) gives back cost only; a return of a note whose cost is not
 * COGS gives back none here.
 */
function returnRows(db: Db, r: CostRange): Promise<ItemMovementRow[]> {
  return db.$queryRaw<ItemMovementRow[]>`
    SELECT ri.inventory_item_id AS item_id, CASE WHEN s.tax_pct <> 0 THEN ri.sales_invoice_item_id END AS invoice_line_id,
           COALESCE(SUM(ri.quantity) FILTER (WHERE s.id IS NOT NULL), 0) AS quantity,
           COALESCE(SUM(ri.net_amount) FILTER (WHERE s.id IS NOT NULL), 0) AS revenue,
           COALESCE(SUM(sm.value_delta) FILTER (WHERE dn.cogs_journal_id IS NULL OR (${COGS_NOTE} AND ${COST_IN_EXPENSE})), 0) AS cost
      FROM sales_return_items ri
      JOIN sales_returns sr ON sr.id = ri.sales_return_id
      LEFT JOIN sales_invoices s ON s.id = sr.sales_invoice_id
      LEFT JOIN sales_invoice_items sii ON sii.id = ri.sales_invoice_item_id
      LEFT JOIN delivery_order_items doi ON doi.id = COALESCE(ri.delivery_order_item_id, sii.delivery_order_item_id)
      LEFT JOIN delivery_orders dn ON dn.id = doi.delivery_order_id
      LEFT JOIN stock_movements sm ON sm.id = ri.stock_movement_id AND NOT sm.is_cancelled
     WHERE sr.status <> 'Cancelled' AND sr.date >= ${r.gte} AND sr.date < ${r.lt} AND ri.inventory_item_id IS NOT NULL
     GROUP BY 1, 2`;
}

/** Every line of the invoices the given lines belong to (the header-PPN invoices returns came from). */
async function invoiceLinesOf(db: Pick<Db, '$queryRaw'>, lineIds: string[]): Promise<PostedLineRow[]> {
  if (lineIds.length === 0) return [];
  return db.$queryRaw<PostedLineRow[]>`
    SELECT ${INVOICE_LINE_COLUMNS}, NULL AS note_cost, false AS posted_elsewhere
      FROM sales_invoices s
      JOIN sales_invoice_items si ON si.sales_invoice_id = s.id
     WHERE s.id IN (SELECT x.sales_invoice_id FROM sales_invoice_items x WHERE x.id = ANY(${lineIds}::text[]))
     ORDER BY s.id, si.id`;
}

/**
 * Expense accounts outside `current` that a JV-COGS journal of the period posted to: the COGS account
 * the role was mapped to then. The role moves without a reclass and without a move history
 * (systemAccountRemap.ts), so the journals are what tells. An account used as an item's inventory
 * account is the other side of such a journal, never its COGS side.
 */
async function formerCogsAccounts(db: Db, r: CostRange, current: string[]): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT DISTINCT a.id
      FROM journal_entries je
      JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
      JOIN accounts a ON a.id = ji.account_id
     WHERE je.entry_number LIKE 'JV-COGS-%' AND je.date >= ${r.gte} AND je.date < ${r.lt}
       AND a."rootType" = 'EXPENSE' AND a.id <> ALL(${current}::text[])
       AND NOT EXISTS (SELECT 1 FROM inventory_items i WHERE i.account_id = a.id)`;
  return rows.map((row) => row.id);
}

/**
 * DPP neto of every active sales return dated in the period, service lines included: the one
 * return-revenue rule of this report (net_amount, without the header PPN share of an invoice from
 * before per-line PPN), for the daily report's revenue (PR-9.D2, owner default #6).
 */
export async function returnDppInRange(db: Pick<Db, '$queryRaw'>, r: CostRange): Promise<Decimal> {
  const rows = await db.$queryRaw<Array<{ invoice_line_id: string | null; revenue: Prisma.Decimal }>>`
    SELECT CASE WHEN s.tax_pct <> 0 THEN ri.sales_invoice_item_id END AS invoice_line_id, SUM(ri.net_amount) AS revenue
      FROM sales_return_items ri
      JOIN sales_returns sr ON sr.id = ri.sales_return_id
      JOIN sales_invoices s ON s.id = sr.sales_invoice_id
     WHERE sr.status <> 'Cancelled' AND sr.date >= ${r.gte} AND sr.date < ${r.lt}
     GROUP BY 1`;
  const ratios = dppRatios(await invoiceLinesOf(db, rows.flatMap((row) => (row.invoice_line_id ? [row.invoice_line_id] : []))));
  return rows.reduce((s, row) => s.plus(returnDpp(row, ratios)), ZERO);
}

/**
 * Debit − credit of the active ledger rows on the COGS-role accounts (matched by id) in the period,
 * and of the JV-COGS journals on the account the role had when they were posted (formerCogsAccounts),
 * by origin: the cost journal of a delivery note (its source key); the COGS journal of an old Invoice or of a
 * return (JV-COGS-<number>); the VAT of a delivered rest that is not charged (services/deliveryClose.ts); the value true-up / sweep of a
 * cancel or edit (source key INVENTORY_TRUE_UP, 'InventoryTrueUp': its movement carries the reversed
 * document's reference type, a cancelled sale or return is not a sale of the period); a production
 * run's journal (JV-<run number>[-R<n>], linked to no movement); the stock movement whose journal it
 * is (its reference type); a row not written by a journal (its reference type); else 'Other'.
 * Detail of the self-check only; the rows sum to the GL movement of those rows.
 */
async function glCogsSources(db: Db, r: CostRange, current: string[]): Promise<GlCogsSource[]> {
  const accountIds = [...current, ...await formerCogsAccounts(db, r, current)];
  if (accountIds.length === 0) return [];
  const ofRoleOrSale = Prisma.sql`(ale.account_id = ANY(${current}::text[]) OR EXISTS (
    SELECT 1 FROM journal_entries cj
     WHERE ale.reference_type = 'JournalEntry' AND cj.id = ale.reference_id AND cj.entry_number LIKE 'JV-COGS-%'))`;
  const rows = await db.$queryRaw<Array<{ source: string; amount: Prisma.Decimal }>>`
    SELECT CASE
             WHEN doc.reference_type <> 'JournalEntry' THEN doc.reference_type
             WHEN je.entry_number LIKE 'JV-COGS-%' AND je.source_key LIKE 'DELIVERY_COST:%' THEN 'DeliveryOrder'
             WHEN je.entry_number LIKE 'JV-COGS-%'
                  AND EXISTS (SELECT 1 FROM sales_invoices s WHERE s.invoice_number = substr(je.entry_number, 9)) THEN 'SalesInvoice'
             WHEN je.entry_number LIKE 'JV-COGS-%'
                  AND EXISTS (SELECT 1 FROM sales_returns sr WHERE sr.return_number = substr(je.entry_number, 9)) THEN 'SalesReturn'
             WHEN je.source_key LIKE 'DELIVERY_CLOSE_VAT:%' OR je.source_key LIKE 'DELIVERY_CLOSE_VAT_BACK:%' THEN 'DeliveryRestVat'
             WHEN je.source_key LIKE 'INVENTORY_TRUE_UP:%' THEN 'InventoryTrueUp'
             WHEN pr.id IS NOT NULL THEN 'ProductionRun'
             ELSE COALESCE(sm.reference_type, 'Other')
           END AS source,
           SUM(doc.net) AS amount
      FROM (${documentNetsSql(r, { accountIds }, [ofRoleOrSale])}) doc
      LEFT JOIN journal_entries je ON doc.reference_type = 'JournalEntry' AND je.id = doc.reference_id
      LEFT JOIN stock_movements sm ON sm.journal_entry_id = je.id
      LEFT JOIN production_runs pr ON je.entry_number LIKE 'JV-%'
                                  AND pr.run_number = substr(regexp_replace(je.entry_number, '-R[0-9]+$', ''), 4)
     GROUP BY 1
     ORDER BY 1`;
  return rows.map((row) => ({ source: row.source, amount: dec(row.amount) })).filter((row) => !row.amount.isZero());
}

/** COGS, revenue and margin per SKU of the period from posted values, with the GL self-check. */
export async function postedSalesCost(db: Db, range: CostRange): Promise<PostedSalesCost> {
  const cogsAccountIds = await systemAccounts.getAccountIds('COGS');
  // One after the other: the caller may pass a transaction, whose connection runs one query at a time.
  const lines = await lineRows(db, range);
  const posted = [...await noteCostRows(db, range), ...await legacyCostRows(db, range)];
  const returns = await returnRows(db, range);
  const returnInvoices = await invoiceLinesOf(db, returns.flatMap((r) => (r.invoice_line_id ? [r.invoice_line_id] : [])));
  const accrued = await accruedItemRows(db, range);
  const accrualFrom = await accrualStartDay(db);
  const sources = await glCogsSources(db, range, cogsAccountIds);
  const { items, invoiceTotalMismatch, headerTaxInRevenue } = aggregatePostedCost(lines, posted, returns, returnInvoices, accrued);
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
  const net = (r: PostedCostItem) => r.salesRevenue.plus(r.accruedRevenue).minus(r.returnRevenue);
  rows.sort((a, b) => net(b).comparedTo(net(a)) || a.itemCode.localeCompare(b.itemCode));
  const isSale = (s: GlCogsSource) => ['DeliveryOrder', 'SalesInvoice', 'SalesReturn'].includes(s.source);
  return {
    items: rows,
    invoiceTotalMismatch,
    headerTaxInRevenue,
    accrualFrom,
    gl: {
      total: sources.reduce((s, r) => s.plus(r.amount), ZERO),
      sales: sources.filter(isSale).reduce((s, r) => s.plus(r.amount), ZERO),
      sources,
    },
  };
}
