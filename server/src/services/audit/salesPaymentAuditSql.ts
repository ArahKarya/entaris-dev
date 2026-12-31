// Query builders of the sales sections of the read-only sales, payment and deposit audit
// (salesPaymentAudit.ts): delivery-billing, return-credit, sales-accounts, sales-totals, so-links and
// the purchase half of invoice-status.
// Each returns one SELECT whose columns are a RawAuditRow (key, document, date, party, amount,
// cause, detail). Pure: nothing here touches the database.
//
// "Active" = status other than Cancelled. Business days compare the stored instants shifted to
// the business offset (utils/businessDate.ts), so a document posted at 00:30 WIB is that day.

import { Prisma } from '@prisma/client';
import { sqlBusinessTs } from '../../utils/businessDate';
import type { SalesDocTable } from '../salesDocTotals';
import { OUTSTANDING_TOLERANCE } from '../salesInvoiceStatus';

const order = Prisma.sql`ORDER BY "date" NULLS LAST, document, key, cause`;

/** Wraps UNION ALL branches into one ordered SELECT. */
export const ordered = (branches: readonly Prisma.Sql[]): Prisma.Sql =>
  Prisma.sql`SELECT * FROM (${Prisma.join(branches, ' UNION ALL ')}) u ${order}`;

/** Business day of a stored instant. */
export const bday = (col: Prisma.Sql): Prisma.Sql => Prisma.sql`(${sqlBusinessTs(col)})::date`;

/** Money as text with two decimals. */
export const money = (expr: Prisma.Sql): Prisma.Sql => Prisma.sql`ROUND(${expr}, 2)::numeric(15,2)::text`;

/** Line amount by the shared rule (resolveItems in salesDocTotals.ts): qty x rate less the line discount, 2 decimals. */
const lineAmount = (t: string): Prisma.Sql =>
  Prisma.sql`ROUND(${Prisma.raw(t)}.quantity * ${Prisma.raw(t)}.rate * (1 - ${Prisma.raw(t)}.discount / 100), 2)`;

/**
 * The note was billed before notes were billed per line (step 12): one Invoice took all of it. Read through
 * to_jsonb, because the audit also runs on a database from before the column exists, where every note is one.
 */
export const BILLED_WHOLE = Prisma.sql`COALESCE(to_jsonb(dn) ->> 'cost_posted_by', 'INVOICE') = 'INVOICE'`;

/**
 * delivery-billing: lines of an old billed Surat Jalan that no invoice line picked up; invoice lines that
 * differ from their Surat Jalan line (qty, item, warehouse, unit, Customer, note on another invoice,
 * invoice dated before the note); notes made from an invoice (/from-invoice, their lines point at
 * the invoice's own stock-out) that are pending again after that invoice was cancelled; and lines of
 * pending notes without an inventory item. A note that is billed per line may be billed in parts, by
 * several invoices: its quantities differ only when more is billed than was delivered.
 */
export function deliveryBillingSql(): Prisma.Sql {
  const unbilled = Prisma.sql`
    SELECT doi.id AS key, dn.do_number AS document, dn.date AS "date", p.name AS party, NULL::text AS amount,
           'invoiced-line-unbilled'::text AS cause,
           format('billed on %s (%s), line %s %s %s has no invoice line', si.invoice_number, si.status, doi.item_name, doi.quantity, doi.unit) AS detail
      FROM delivery_order_items doi
      JOIN delivery_orders dn ON dn.id = doi.delivery_order_id
      JOIN sales_invoices si ON si.id = dn.invoice_id
      LEFT JOIN parties p ON p.id = dn.party_id
     WHERE dn.status::text <> 'Cancelled' AND ${BILLED_WHOLE}
       AND NOT EXISTS (SELECT 1 FROM sales_invoice_items sii JOIN sales_invoices bi ON bi.id = sii.sales_invoice_id
                        WHERE sii.delivery_order_item_id = doi.id AND bi.status::text <> 'Cancelled')`;
  const differs = Prisma.sql`
    SELECT sii.id AS key, si.invoice_number AS document, si.date AS "date", p.name AS party, sii.amount::text AS amount, c.cause,
           format('Surat Jalan %s line: %s %s %s; invoice line: %s %s %s', dn.do_number, COALESCE(di.code, '-'), doi.quantity, doi.unit,
             COALESCE(ii.code, '-'), sii.quantity, sii.unit) AS detail
      FROM sales_invoice_items sii
      JOIN sales_invoices si ON si.id = sii.sales_invoice_id
      JOIN delivery_order_items doi ON doi.id = sii.delivery_order_item_id
      JOIN delivery_orders dn ON dn.id = doi.delivery_order_id
      LEFT JOIN parties p ON p.id = si.party_id
      LEFT JOIN inventory_items di ON di.id = doi.inventory_item_id
      LEFT JOIN inventory_items ii ON ii.id = sii.inventory_item_id
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN ${BILLED_WHOLE} THEN CASE WHEN sii.quantity <> doi.quantity THEN 'qty-differs' END
              WHEN doi.quantity < (SELECT SUM(b.quantity) FROM sales_invoice_items b JOIN sales_invoices bi ON bi.id = b.sales_invoice_id
                                    WHERE b.delivery_order_item_id = doi.id AND bi.status::text <> 'Cancelled') THEN 'qty-differs' END),
        (CASE WHEN sii.inventory_item_id IS DISTINCT FROM doi.inventory_item_id THEN 'item-differs' END),
        (CASE WHEN sii.warehouse_id <> doi.warehouse_id THEN 'warehouse-differs' END),
        (CASE WHEN lower(btrim(sii.unit)) <> lower(btrim(doi.unit)) THEN 'unit-differs' END),
        (CASE WHEN si.party_id <> dn.party_id THEN 'customer-differs' END),
        (CASE WHEN dn.invoice_id IS NULL OR (${BILLED_WHOLE} AND dn.invoice_id <> si.id) THEN 'note-on-other-invoice' END),
        (CASE WHEN ${bday(Prisma.sql`si.date`)} < ${bday(Prisma.sql`dn.date`)} THEN 'invoice-before-note' END)
      ) AS c(cause)
     WHERE si.status::text <> 'Cancelled' AND c.cause IS NOT NULL`;
  const released = Prisma.sql`
    SELECT dn.id AS key, dn.do_number AS document, dn.date AS "date", p.name AS party, NULL::text AS amount,
           'from-invoice-note-released'::text AS cause,
           format('made from invoice %s (%s): its lines point at that invoice''s stock-out, yet the note is pending again',
             COALESCE(si.invoice_number, src.reference_id), COALESCE(si.status::text, 'missing')) AS detail
      FROM delivery_orders dn
      JOIN LATERAL (
        SELECT sm.reference_id FROM delivery_order_items doi JOIN stock_movements sm ON sm.id = doi.stock_movement_id
         WHERE doi.delivery_order_id = dn.id AND sm.reference_type = 'SalesInvoice'
         ORDER BY sm.reference_id LIMIT 1
      ) src ON true
      LEFT JOIN sales_invoices si ON si.id = src.reference_id
      LEFT JOIN parties p ON p.id = dn.party_id
     WHERE dn.status::text <> 'Cancelled' AND dn.invoice_id IS NULL
       AND COALESCE(to_jsonb(dn) ->> 'billing_status', 'Unbilled') <> 'NotBillable'`;
  const noItem = Prisma.sql`
    SELECT doi.id AS key, dn.do_number AS document, dn.date AS "date", p.name AS party, NULL::text AS amount,
           'pending-line-no-item'::text AS cause,
           format('pending note line %s %s %s has no inventory item', doi.item_name, doi.quantity, doi.unit) AS detail
      FROM delivery_order_items doi
      JOIN delivery_orders dn ON dn.id = doi.delivery_order_id
      LEFT JOIN parties p ON p.id = dn.party_id
     WHERE dn.status::text = 'Submitted' AND dn.invoice_id IS NULL AND doi.inventory_item_id IS NULL
       AND COALESCE(to_jsonb(dn) ->> 'note_type', 'SALES') = 'SALES'`;
  return ordered([unbilled, differs, released, noItem]);
}

/** Live allocation rows: payment not cancelled, and not soft-cancelled once allocations carry is_cancelled (8.P2). */
export const liveAllocation = (softCancel: boolean): Prisma.Sql => (softCancel
  ? Prisma.sql`p.status::text <> 'Cancelled' AND NOT pa.is_cancelled`
  : Prisma.sql`p.status::text <> 'Cancelled'`);

/**
 * return-credit: invoices whose active returns created more Customer credit than the money received
 * on them. Received = live Receive allocations to the invoice (refund rows included once they are
 * negative allocation rows) + active deposit applications, as receivedOnInvoice in salesReturnPlan.ts:
 * credit of a return applied back to its invoice is no longer owed to the Customer, so a finding
 * corrected that way (scripts/repair/e11-return-credit-excess.ts) is gone. `invoiceIds` narrows it.
 */
export function returnCreditSql(opts: { softCancel: boolean; invoiceIds?: readonly string[] }): Prisma.Sql {
  const only = opts.invoiceIds ? Prisma.sql`AND sales_invoice_id = ANY(${[...opts.invoiceIds]}::text[])` : Prisma.empty;
  return Prisma.sql`
    WITH r AS (
      SELECT sales_invoice_id AS id, SUM(credit_created_amount) AS credit, string_agg(return_number, ' ' ORDER BY return_number) AS numbers
        FROM sales_returns WHERE status <> 'Cancelled' AND credit_created_amount > 0 ${only} GROUP BY sales_invoice_id
    ), alloc AS (
      SELECT pa.invoice_id AS id, SUM(pa.allocated_amount) AS amount
        FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id
       WHERE pa.invoice_type = 'SalesInvoice' AND ${liveAllocation(opts.softCancel)} GROUP BY pa.invoice_id
    ), apps AS (
      SELECT a.sales_invoice_id AS id, SUM(a.applied_amount) AS amount
        FROM customer_deposit_applications a
       WHERE NOT a.is_cancelled GROUP BY a.sales_invoice_id
    )
    SELECT si.id AS key, si.invoice_number AS document, si.date AS "date", p.name AS party,
           ${money(Prisma.sql`r.credit - COALESCE(alloc.amount, 0) - COALESCE(apps.amount, 0)`)} AS amount,
           'credit-above-received'::text AS cause,
           format('return credit %s (%s) above money received %s (allocations %s, deposit applications %s); invoice %s',
             r.credit, r.numbers, COALESCE(alloc.amount, 0) + COALESCE(apps.amount, 0), COALESCE(alloc.amount, 0), COALESCE(apps.amount, 0), si.status) AS detail
      FROM r
      JOIN sales_invoices si ON si.id = r.id
      LEFT JOIN parties p ON p.id = si.party_id
      LEFT JOIN alloc ON alloc.id = r.id
      LEFT JOIN apps ON apps.id = r.id
     WHERE r.credit > COALESCE(alloc.amount, 0) + COALESCE(apps.amount, 0)
     ${order}`;
}

/** Causes of an account that a revenue line may not use (SALES_LINE_RULE, 8.F3): not REVENUE, a group, inactive. */
const revenueCauses = (prefix: string) => Prisma.sql`
  CROSS JOIN LATERAL (VALUES
    (CASE WHEN a."rootType"::text <> 'REVENUE' THEN ${`${prefix}-not-revenue`} END),
    (CASE WHEN a."isGroup" THEN ${`${prefix}-group`} END),
    (CASE WHEN NOT a."isActive" THEN ${`${prefix}-inactive`} END)
  ) AS c(cause)`;

/** sales-accounts: lines of active invoices, and service items, on an account that is not an active detail REVENUE account. */
export function salesAccountsSql(): Prisma.Sql {
  const lines = Prisma.sql`
    SELECT sii.id AS key, si.invoice_number AS document, si.date AS "date", p.name AS party, sii.amount::text AS amount, c.cause::text AS cause,
           format('line %s on %s %s (%s)', sii.item_name, a."accountNumber", a.name, a."rootType") AS detail
      FROM sales_invoice_items sii
      JOIN sales_invoices si ON si.id = sii.sales_invoice_id
      JOIN accounts a ON a.id = sii.account_id
      LEFT JOIN parties p ON p.id = si.party_id
      ${revenueCauses('line-account')}
     WHERE si.status::text <> 'Cancelled' AND c.cause IS NOT NULL`;
  const services = Prisma.sql`
    SELECT s.id AS key, s.code AS document, NULL::timestamp AS "date", NULL::text AS party, NULL::text AS amount, c.cause::text AS cause,
           format('service item %s%s on %s %s (%s)', s.name, CASE WHEN s.is_active THEN '' ELSE ' (inactive)' END, a."accountNumber", a.name, a."rootType") AS detail
      FROM service_items s
      JOIN accounts a ON a.id = s.account_id
      ${revenueCauses('service-account')}
     WHERE c.cause IS NOT NULL`;
  return ordered([lines, services]);
}

/** PPN rate of a Sales Order line: its own, else the order's. Read through to_jsonb: the audit also runs on a database from before the column. */
const ORDER_LINE_TAX = Prisma.sql`COALESCE((to_jsonb(l) ->> 'tax_pct')::numeric, h.tax_pct)`;

/** Totals by the shared formula (computeTotals in salesDocTotals.ts) from the lines as stored, per document (CTE). `linePph`: the lines have pph_pct. */
const sharedTotals = (name: string, table: string, fk: string, { headerTaxPct, linePph }: { headerTaxPct: boolean; linePph: boolean }): Prisma.Sql => {
  const amount = lineAmount('l');
  const tax = headerTaxPct ? Prisma.sql`SUM(${amount} * ${ORDER_LINE_TAX} / 100)` : Prisma.sql`SUM(${amount} * l.tax_pct / 100)`;
  const pph = linePph ? Prisma.sql`SUM(${amount} * l.pph_pct / 100)` : Prisma.sql`0`;
  const header = headerTaxPct ? Prisma.sql`JOIN sales_orders h ON h.id = l.${Prisma.raw(fk)}` : Prisma.empty;
  return Prisma.sql`${Prisma.raw(name)} AS (
    SELECT l.${Prisma.raw(fk)} AS id, SUM(${amount}) AS sub, ROUND(${tax}, 2) AS tax, ROUND(${pph}, 2) AS pph
      FROM ${Prisma.raw(table)} l ${header} GROUP BY l.${Prisma.raw(fk)}
  )`;
};

const SALES_DOCUMENTS: Record<SalesDocTable, { kind: string; numberCol: string }> = {
  sales_invoices: { kind: 'Invoice', numberCol: 'invoice_number' },
  sales_orders: { kind: 'Sales Order', numberCol: 'so_number' },
  quotations: { kind: 'Quotation', numberCol: 'quotation_number' },
  proforma_invoices: { kind: 'Proforma', numberCol: 'proforma_number' },
};

/** Active documents of one table with a negative grand total: those its CHECK constraint refuses (e11-sales-total-validate). */
export function negativeTotalSql(table: SalesDocTable): Prisma.Sql {
  const { kind, numberCol } = SALES_DOCUMENTS[table];
  return Prisma.sql`
    SELECT d.id AS key, d.${Prisma.raw(numberCol)} AS document, d.date AS "date", p.name AS party, d.grand_total::text AS amount,
           'negative-total'::text AS cause, format('%s %s grand total %s', ${kind}::text, d.status, d.grand_total) AS detail
      FROM ${Prisma.raw(table)} d LEFT JOIN parties p ON p.id = d.party_id
     WHERE d.grand_total < 0 AND d.status::text <> 'Cancelled'`;
}

/**
 * sales-totals: active invoices, Sales Orders, quotations and proformas with a negative grand total;
 * Sales Order lines whose stored amount is not qty x rate less discount; and Sales Orders,
 * quotations and proformas whose grand total changes under the shared formula of 8.V2 (PPN on the
 * lines before the header discount, owner decision #32). `orderPph`: sales_order_items has pph_pct;
 * data from before that column has no PPh on a Sales Order.
 */
export function salesTotalsSql({ orderPph }: { orderPph: boolean }): Prisma.Sql {
  const soLine = Prisma.sql`
    SELECT l.id AS key, so.so_number AS document, so.date AS "date", p.name AS party, ${money(Prisma.sql`${lineAmount('l')} - l.amount`)} AS amount,
           'so-line-amount-differs'::text AS cause,
           format('line %s: %s x %s less %s%% = %s, stored %s', l.item_name, l.quantity, l.rate, l.discount, ${lineAmount('l')}, l.amount) AS detail
      FROM sales_order_items l
      JOIN sales_orders so ON so.id = l.sales_order_id
      LEFT JOIN parties p ON p.id = so.party_id
     WHERE so.status::text <> 'Cancelled' AND l.amount <> ${lineAmount('l')}`;
  const changed = (kind: string, table: string, numberCol: string, cte: string) => {
    const calc = Prisma.sql`(t.sub + t.tax - t.pph - d.potongan + d.biaya_lain)`;
    return Prisma.sql`
      SELECT d.id AS key, d.${Prisma.raw(numberCol)} AS document, d.date AS "date", p.name AS party, ${money(Prisma.sql`${calc} - d.grand_total`)} AS amount,
             'total-changes-shared-formula'::text AS cause,
             format('%s %s: stored %s, shared formula %s (lines %s, PPN %s, PPh %s, potongan %s, biaya lain %s)',
               ${kind}::text, d.status, d.grand_total, ROUND(${calc}, 2), t.sub, t.tax, t.pph, d.potongan, d.biaya_lain) AS detail
        FROM ${Prisma.raw(table)} d
        JOIN ${Prisma.raw(cte)} t ON t.id = d.id
        LEFT JOIN parties p ON p.id = d.party_id
       WHERE d.status::text <> 'Cancelled' AND ROUND(${calc}, 2) <> d.grand_total`;
  };
  return Prisma.sql`
    WITH ${sharedTotals('so_t', 'sales_order_items', 'sales_order_id', { headerTaxPct: true, linePph: orderPph })},
         ${sharedTotals('qt_t', 'quotation_items', 'quotation_id', { headerTaxPct: false, linePph: true })},
         ${sharedTotals('pf_t', 'proforma_invoice_items', 'proforma_id', { headerTaxPct: false, linePph: true })}
    ${ordered([
      negativeTotalSql('sales_invoices'),
      negativeTotalSql('sales_orders'),
      negativeTotalSql('quotations'),
      negativeTotalSql('proforma_invoices'),
      soLine,
      changed('Sales Order', 'sales_orders', 'so_number', 'so_t'),
      changed('Quotation', 'quotations', 'quotation_number', 'qt_t'),
      changed('Proforma', 'proforma_invoices', 'proforma_number', 'pf_t'),
    ])}`;
}

/**
 * so-links: active note lines linked to a Sales Order line whose order has another line of the same
 * item (the relink picks the first one), lines linked to a line of another order than the note's,
 * and notes whose Customer differs from their Sales Order's.
 */
export function soLinksSql(): Prisma.Sql {
  const lines = Prisma.sql`
    SELECT doi.id AS key, dn.do_number AS document, dn.date AS "date", p.name AS party, NULL::text AS amount, c.cause,
           format('note line %s %s %s on %s line %s', doi.item_name, doi.quantity, doi.unit, so.so_number, soi.item_name) AS detail
      FROM delivery_order_items doi
      JOIN delivery_orders dn ON dn.id = doi.delivery_order_id
      JOIN sales_order_items soi ON soi.id = doi.sales_order_item_id
      JOIN sales_orders so ON so.id = soi.sales_order_id
      LEFT JOIN parties p ON p.id = dn.party_id
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN soi.inventory_item_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM sales_order_items o
           WHERE o.sales_order_id = soi.sales_order_id AND o.id <> soi.id AND o.inventory_item_id = soi.inventory_item_id
        ) THEN 'so-line-ambiguous-item' END),
        (CASE WHEN dn.sales_order_id IS DISTINCT FROM soi.sales_order_id THEN 'line-on-other-so' END)
      ) AS c(cause)
     WHERE dn.status::text <> 'Cancelled' AND c.cause IS NOT NULL`;
  const customer = Prisma.sql`
    SELECT dn.id AS key, dn.do_number AS document, dn.date AS "date", p.name AS party, NULL::text AS amount,
           'note-customer-differs-from-so'::text AS cause, format('Sales Order %s belongs to %s', so.so_number, sp.name) AS detail
      FROM delivery_orders dn
      JOIN sales_orders so ON so.id = dn.sales_order_id
      LEFT JOIN parties p ON p.id = dn.party_id
      LEFT JOIN parties sp ON sp.id = so.party_id
     WHERE dn.status::text <> 'Cancelled' AND so.party_id <> dn.party_id`;
  return ordered([lines, customer]);
}

/**
 * Purchase half of invoice-status: open purchase invoices whose outstanding is outside
 * [0, grand total] (8.P3b refuses every payment on them) or whose status differs from the one the
 * outstanding derives (deriveSalesInvoiceStatus, the rule the purchase side takes over).
 */
export function purchaseInvoiceStatusSql(): Prisma.Sql {
  const derived = Prisma.sql`CASE WHEN d.outstanding <= ${OUTSTANDING_TOLERANCE.toString()}::numeric THEN 'Paid' WHEN d.outstanding >= d.grand_total THEN 'Submitted' ELSE 'PartiallyPaid' END`;
  const base = Prisma.sql`FROM purchase_invoices d LEFT JOIN parties pt ON pt.id = d.party_id`;
  const cols = (cause: string, detail: Prisma.Sql) => Prisma.sql`
    SELECT d.id AS key, d.invoice_number AS document, d.date AS "date", pt.name AS party, d.outstanding::text AS amount, ${cause}::text AS cause, ${detail} AS detail`;
  return ordered([
    Prisma.sql`${cols('pi-outstanding-out-of-range', Prisma.sql`format('%s: outstanding %s outside 0..%s', d.status, d.outstanding, d.grand_total)`)}
      ${base} WHERE d.status::text NOT IN ('Draft', 'Cancelled') AND (d.outstanding < 0 OR d.outstanding > d.grand_total)`,
    Prisma.sql`${cols('pi-status-mismatch', Prisma.sql`format('status %s, outstanding %s of %s derives %s', d.status, d.outstanding, d.grand_total, ${derived})`)}
      ${base} WHERE d.status::text NOT IN ('Draft', 'Cancelled') AND d.status::text <> ${derived}`,
  ]);
}
