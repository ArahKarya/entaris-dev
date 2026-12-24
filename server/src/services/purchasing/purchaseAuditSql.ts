// Query builders of the read-only purchase audit (purchaseAudit.ts). Each returns one SELECT whose
// columns are a RawAuditRow (key, document, date, supplier, item, quantity, amount, cause, detail),
// so every section maps its rows the same way. Pure: nothing here touches the database.
//
// "Active" invoice = status other than Cancelled; "active" STT = status other than Cancelled. An
// invoice line's quantity is its received weight when one is recorded (effectiveQuantity in
// purchaseInvoiceCalc.ts), else its quantity.

import { Prisma } from '@prisma/client';

const order = Prisma.sql`ORDER BY "date" NULLS LAST, document, key`;

/** Wraps UNION ALL branches into one ordered SELECT. */
const ordered = (branches: readonly Prisma.Sql[]): Prisma.Sql =>
  Prisma.sql`SELECT * FROM (${Prisma.join(branches, ' UNION ALL ')}) u ${order}`;

/** po-over-received: PO lines received above the ordered qty, and qty_received counters that differ from the active STT lines. */
export function poOverReceivedSql(): Prisma.Sql {
  const base = Prisma.sql`
    FROM purchase_order_items poi
    JOIN purchase_orders po ON po.id = poi.purchase_order_id
    LEFT JOIN parties p ON p.id = po.party_id
    LEFT JOIN (
      SELECT gri.purchase_order_item_id AS id, SUM(gri.quantity) AS qty
        FROM goods_receipt_items gri JOIN goods_receipts gr ON gr.id = gri.goods_receipt_id
       WHERE gri.purchase_order_item_id IS NOT NULL AND gr.status::text <> 'Cancelled'
       GROUP BY gri.purchase_order_item_id
    ) stt ON stt.id = poi.id`;
  const cols = (cause: string, detail: Prisma.Sql) => Prisma.sql`
    SELECT poi.id AS key, po.po_number AS document, po.date AS "date", p.name AS supplier, poi.item_name AS item,
           poi.qty_received::text AS quantity, NULL::text AS amount, ${cause}::text AS cause, ${detail} AS detail`;
  const facts = Prisma.sql`format('ordered %s %s, qty_received %s, active STT lines %s; PO %s%s',
    poi.quantity, poi.unit, poi.qty_received, COALESCE(stt.qty, 0), po.status, CASE WHEN po.closed_at IS NOT NULL THEN ' (closed)' ELSE '' END)`;
  return ordered([
    Prisma.sql`${cols('over-received', facts)} ${base} WHERE poi.qty_received > poi.quantity`,
    Prisma.sql`${cols('counter-drift', facts)} ${base} WHERE poi.qty_received <> COALESCE(stt.qty, 0)`,
  ]);
}

/** stt-po-mismatch: active STT lines whose item or unit differs from their PO line, STT lines on a PO line without an item, and open PO lines without an item. */
export function sttPoMismatchSql(): Prisma.Sql {
  const linked = Prisma.sql`
    SELECT gri.id AS key, gr.stt_number AS document, gr.date AS "date", p.name AS supplier, gri.item_name AS item,
           gri.quantity::text AS quantity, NULL::text AS amount, c.cause,
           format('PO %s line: item %s, unit %s; STT line: item %s, unit %s',
             po.po_number, COALESCE(pitem.code, '-'), poi.unit, COALESCE(sitem.code, '-'), gri.unit) AS detail
      FROM goods_receipt_items gri
      JOIN goods_receipts gr ON gr.id = gri.goods_receipt_id
      JOIN purchase_order_items poi ON poi.id = gri.purchase_order_item_id
      JOIN purchase_orders po ON po.id = poi.purchase_order_id
      LEFT JOIN parties p ON p.id = gr.party_id
      LEFT JOIN inventory_items pitem ON pitem.id = poi.inventory_item_id
      LEFT JOIN inventory_items sitem ON sitem.id = gri.inventory_item_id
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN poi.inventory_item_id IS NULL THEN 'po-line-no-item' END),
        (CASE WHEN poi.inventory_item_id <> gri.inventory_item_id THEN 'item-mismatch' END),
        (CASE WHEN lower(btrim(poi.unit)) <> lower(btrim(gri.unit)) THEN 'unit-mismatch' END)
      ) AS c(cause)
     WHERE gr.status::text <> 'Cancelled' AND c.cause IS NOT NULL`;
  const openNoItem = Prisma.sql`
    SELECT poi.id AS key, po.po_number AS document, po.date AS "date", p.name AS supplier, poi.item_name AS item,
           (poi.quantity - poi.qty_received)::text AS quantity, NULL::text AS amount, 'open-po-line-no-item'::text AS cause,
           format('open PO line without an inventory item: ordered %s %s, received %s', poi.quantity, poi.unit, poi.qty_received) AS detail
      FROM purchase_order_items poi
      JOIN purchase_orders po ON po.id = poi.purchase_order_id
      LEFT JOIN parties p ON p.id = po.party_id
     WHERE poi.inventory_item_id IS NULL AND po.status::text = 'Submitted' AND po.closed_at IS NULL
       AND poi.qty_received < poi.quantity`;
  return ordered([linked, openNoItem]);
}

/** Active invoice lines linked to an STT line, with that line and its PO line (CTE `l`). */
const activeLinkedLines = Prisma.sql`
  l AS (
    SELECT pii.id, pii.item_name, pii.unit, pii.rate, pii.discount, pii.inventory_item_id, pii.warehouse_id,
           CASE WHEN pii.timbangan_diterima > 0 THEN pii.timbangan_diterima ELSE pii.quantity END AS qty,
           pi.invoice_number, pi.date AS pi_date, pi.party_id,
           gri.inventory_item_id AS gr_item, gri.warehouse_id AS gr_wh, gri.quantity AS gr_qty, gri.unit AS gr_unit,
           gri.purchase_order_item_id, gr.stt_number
      FROM purchase_invoice_items pii
      JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
      JOIN goods_receipt_items gri ON gri.id = pii.goods_receipt_item_id
      JOIN goods_receipts gr ON gr.id = gri.goods_receipt_id
     WHERE pi.status::text <> 'Cancelled'
  )`;

/**
 * pi-stt-mismatch: active invoice lines whose item or warehouse differs from their STT line or
 * whose qty exceeds it; PO lines billed above the ordered qty across active invoices; and net
 * prices above the PO net price + `pricePct` %.
 */
export function piSttMismatchSql(pricePct: number): Prisma.Sql {
  const line = (cause: string, detail: Prisma.Sql, where: Prisma.Sql, amount: Prisma.Sql = Prisma.sql`NULL::text`) => Prisma.sql`
    SELECT l.id AS key, l.invoice_number AS document, l.pi_date AS "date", p.name AS supplier, l.item_name AS item,
           l.qty::text AS quantity, ${amount} AS amount, ${cause}::text AS cause, ${detail} AS detail
      FROM l
      LEFT JOIN parties p ON p.id = l.party_id
      LEFT JOIN purchase_order_items poi ON poi.id = l.purchase_order_item_id
      LEFT JOIN purchase_orders po ON po.id = poi.purchase_order_id
      LEFT JOIN inventory_items ia ON ia.id = l.inventory_item_id
      LEFT JOIN inventory_items ib ON ib.id = l.gr_item
      LEFT JOIN warehouses wa ON wa.id = l.warehouse_id
      LEFT JOIN warehouses wb ON wb.id = l.gr_wh
     WHERE ${where}`;
  const piNet = Prisma.sql`(l.rate * (1 - l.discount / 100))`;
  const poNet = Prisma.sql`(poi.estimated_rate * (1 - poi.discount / 100))`;
  const pct = Prisma.sql`${pricePct}::numeric`;
  const overBilled = Prisma.sql`
    SELECT poi.id AS key, po.po_number AS document, po.date AS "date", p.name AS supplier, poi.item_name AS item,
           SUM(l.qty)::text AS quantity, NULL::text AS amount, 'po-over-billed'::text AS cause,
           format('ordered %s %s, billed %s on active invoices %s', poi.quantity, poi.unit, SUM(l.qty),
             string_agg(DISTINCT l.invoice_number, ' ' ORDER BY l.invoice_number)) AS detail
      FROM l
      JOIN purchase_order_items poi ON poi.id = l.purchase_order_item_id
      JOIN purchase_orders po ON po.id = poi.purchase_order_id
      LEFT JOIN parties p ON p.id = po.party_id
     GROUP BY poi.id, po.po_number, po.date, p.name, poi.item_name, poi.quantity, poi.unit
    HAVING SUM(l.qty) > poi.quantity`;
  return Prisma.sql`WITH ${activeLinkedLines}
    SELECT * FROM (${Prisma.join([
      line('item-mismatch', Prisma.sql`format('STT %s line item %s, invoice line item %s', l.stt_number, COALESCE(ib.code, '-'), COALESCE(ia.code, '-'))`,
        Prisma.sql`l.inventory_item_id IS DISTINCT FROM l.gr_item`),
      line('warehouse-mismatch', Prisma.sql`format('STT %s line warehouse %s, invoice line warehouse %s', l.stt_number, COALESCE(wb.code, '-'), COALESCE(wa.code, '-'))`,
        Prisma.sql`l.warehouse_id IS DISTINCT FROM l.gr_wh`),
      line('qty-over-receipt', Prisma.sql`format('invoice qty %s %s, STT %s qty %s %s', l.qty, l.unit, l.stt_number, l.gr_qty, l.gr_unit)`,
        Prisma.sql`l.qty > l.gr_qty`),
      overBilled,
      line('price-over-po',
        Prisma.sql`format('net price %s per %s, PO %s net price %s per %s, %s%% allowed', ROUND(${piNet}, 2), l.unit, po.po_number, ROUND(${poNet}, 2), poi.unit, ${pct})`,
        Prisma.sql`${poNet} > 0 AND ${piNet} > ${poNet} * (1 + ${pct} / 100) + 0.005`,
        Prisma.sql`ROUND((${piNet} - ${poNet}) * l.qty, 2)::text`),
    ], ' UNION ALL ')}) u ${order}`;
}

/** Accounts in the group the INVENTORY role account sits in (the account itself when it has no parent), CTE `inv_tree`. */
const inventoryTree = Prisma.sql`
  inv_root AS (
    SELECT COALESCE(a."parentId", a.id) AS id
      FROM system_account_mappings m JOIN accounts a ON a.id = m.account_id
     WHERE m.role = 'INVENTORY'
     ORDER BY m.sort_order, m.created_at
     LIMIT 1
  ),
  inv_tree AS (
    SELECT id FROM inv_root
    UNION
    SELECT c.id FROM accounts c JOIN inv_tree t ON c."parentId" = t.id
  )`;

/** pi-service-lines: active invoice lines without an item and without an STT line whose account is in the inventory subtree. */
export function piServiceLinesSql(): Prisma.Sql {
  return Prisma.sql`WITH RECURSIVE ${inventoryTree},
    ppv AS (
      SELECT a."accountNumber" AS num FROM system_account_mappings m JOIN accounts a ON a.id = m.account_id
       WHERE m.role = 'PURCHASE_PRICE_VARIANCE' ORDER BY m.sort_order, m.created_at LIMIT 1
    )
    SELECT pii.id AS key, pi.invoice_number AS document, pi.date AS "date", p.name AS supplier, pii.item_name AS item,
           pii.quantity::text AS quantity, pii.amount::text AS amount, 'inventory-account'::text AS cause,
           format('account %s %s, item_type %s; invoice %s%s; journal %s; ledger net on this account %s; a price revision of this line posts to %s, not to the line account',
             a."accountNumber", a.name, pii.item_type, pi.status, CASE WHEN pi.is_dummy THEN ' (dummy)' ELSE '' END,
             COALESCE(je.entry_number || ' ' || je.status::text, 'none'), COALESCE(ale.net, 0),
             COALESCE((SELECT num FROM ppv), 'the PURCHASE_PRICE_VARIANCE account (not mapped)')) AS detail,
           COALESCE(ale.net, 0)::text AS ledger_net
      FROM purchase_invoice_items pii
      JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
      JOIN accounts a ON a.id = pii.account_id
      LEFT JOIN parties p ON p.id = pi.party_id
      LEFT JOIN journal_entries je ON je.entry_number = 'JV-' || pi.invoice_number
      LEFT JOIN LATERAL (
        SELECT SUM(e.debit - e.credit) AS net FROM accounting_ledger_entries e
         WHERE e.reference_type = 'JournalEntry' AND e.reference_id = je.id AND e.account_id = pii.account_id AND NOT e.is_cancelled
      ) ale ON true
     WHERE pii.inventory_item_id IS NULL AND pii.goods_receipt_item_id IS NULL AND pi.status::text <> 'Cancelled'
       AND pii.account_id IN (SELECT id FROM inv_tree)
     ORDER BY pi.date, pi.invoice_number, pii.id`;
}

/** STT line ids billed by an active invoice line (CTE `billed`, one row per line and invoice line). */
const billedLines = Prisma.sql`
  billed AS (
    SELECT pii.goods_receipt_item_id AS id, pi.invoice_number
      FROM purchase_invoice_items pii JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
     WHERE pii.goods_receipt_item_id IS NOT NULL AND pi.status::text <> 'Cancelled'
  )`;

/**
 * stt-billing, three queries: STTs that become Partial after the billing-status migration (some
 * lines billed, some not), STT lines billed by more than one active invoice line (must be none),
 * and per Supplier the ledger balance of the ACCRUED_PAYABLE accounts against the accrual of the
 * unbilled lines of active own-goods STTs (quantity x locked unit cost, 2 dp per line).
 */
export function sttBillingSql(): Prisma.Sql[] {
  const partial = Prisma.sql`WITH ${billedLines},
    per_stt AS (
      SELECT gri.goods_receipt_id AS id, COUNT(*) AS lines, COUNT(b.id) AS billed_lines,
             SUM(CASE WHEN b.id IS NULL THEN ROUND(gri.quantity * gri.locked_unit_cost, 2) ELSE 0 END) AS unbilled_value
        FROM goods_receipt_items gri LEFT JOIN (SELECT DISTINCT id FROM billed) b ON b.id = gri.id
       GROUP BY gri.goods_receipt_id
    )
    SELECT gr.id AS key, gr.stt_number AS document, gr.date AS "date", p.name AS supplier, NULL::text AS item,
           NULL::text AS quantity, s.unbilled_value::text AS amount, 'will-be-partial'::text AS cause,
           format('%s of %s lines billed by an active invoice; header invoice %s; amount is the accrual of the unbilled lines',
             s.billed_lines, s.lines, COALESCE(inv.invoice_number, 'none')) AS detail
      FROM per_stt s
      JOIN goods_receipts gr ON gr.id = s.id
      LEFT JOIN parties p ON p.id = gr.party_id
      LEFT JOIN purchase_invoices inv ON inv.id = gr.invoice_id
     WHERE gr.status::text <> 'Cancelled' AND NOT gr.is_customer_owned AND s.billed_lines > 0 AND s.billed_lines < s.lines
     ORDER BY gr.date, gr.stt_number`;
  const twice = Prisma.sql`WITH ${billedLines}
    SELECT gri.id AS key, gr.stt_number AS document, gr.date AS "date", p.name AS supplier, gri.item_name AS item,
           gri.quantity::text AS quantity, NULL::text AS amount, 'line-billed-twice'::text AS cause,
           format('billed by %s active invoice lines: %s', COUNT(*), string_agg(b.invoice_number, ' ' ORDER BY b.invoice_number)) AS detail
      FROM billed b
      JOIN goods_receipt_items gri ON gri.id = b.id
      JOIN goods_receipts gr ON gr.id = gri.goods_receipt_id
      LEFT JOIN parties p ON p.id = gr.party_id
     GROUP BY gri.id, gr.stt_number, gr.date, p.name, gri.item_name, gri.quantity
    HAVING COUNT(*) > 1
     ORDER BY gr.date, gr.stt_number`;
  const accrual = Prisma.sql`WITH ${billedLines},
    accr AS (
      SELECT m.account_id, a."accountNumber" AS num FROM system_account_mappings m JOIN accounts a ON a.id = m.account_id
       WHERE m.role = 'ACCRUED_PAYABLE'
    ),
    gl AS (
      SELECT COALESCE(e.party_id, '') AS party, SUM(e.credit - e.debit) AS bal
        FROM accounting_ledger_entries e
       WHERE e.account_id IN (SELECT account_id FROM accr) AND NOT e.is_cancelled
       GROUP BY 1
    ),
    book AS (
      SELECT gr.party_id AS party, SUM(ROUND(gri.quantity * gri.locked_unit_cost, 2)) AS bal, COUNT(*) AS lines
        FROM goods_receipt_items gri JOIN goods_receipts gr ON gr.id = gri.goods_receipt_id
       WHERE gr.status::text <> 'Cancelled' AND NOT gr.is_customer_owned
         AND NOT EXISTS (SELECT 1 FROM billed b WHERE b.id = gri.id)
       GROUP BY gr.party_id
    )
    SELECT COALESCE(NULLIF(COALESCE(gl.party, book.party), ''), '(no supplier)') AS key,
           COALESCE((SELECT string_agg(num, ' ' ORDER BY num) FROM accr), 'ACCRUED_PAYABLE (not mapped)') AS document,
           NULL::timestamp AS "date", p.name AS supplier, NULL::text AS item, NULL::text AS quantity,
           (COALESCE(gl.bal, 0) - COALESCE(book.bal, 0))::text AS amount, 'accrual-gl-diff'::text AS cause,
           format('ledger balance %s, accrual of unbilled STT lines %s (%s lines); amount = ledger - STT', COALESCE(gl.bal, 0), COALESCE(book.bal, 0), COALESCE(book.lines, 0)) AS detail
      FROM gl FULL JOIN book ON book.party = gl.party
      LEFT JOIN parties p ON p.id = COALESCE(NULLIF(gl.party, ''), book.party)
     WHERE COALESCE(gl.bal, 0) <> COALESCE(book.bal, 0)
     ORDER BY p.name NULLS FIRST, key`;
  return [partial, twice, accrual];
}

/**
 * legacy-revisions: price revision journals without a source key (both narration formats,
 * 'Revisi harga <PI> (' and 'Revisi harga <PI> —'), and revision journals still active on a
 * cancelled invoice (keyed or not).
 */
export function legacyRevisionsSql(): Prisma.Sql {
  return Prisma.sql`
    SELECT je.id AS key, je.entry_number AS document, je.date AS "date", p.name AS supplier, NULL::text AS item, NULL::text AS quantity,
           (SELECT COALESCE(SUM(ji.debit), 0) FROM journal_entry_accounts ji WHERE ji.journal_entry_id = je.id)::text AS amount,
           CASE WHEN pi.status::text = 'Cancelled' AND je.status::text <> 'Cancelled' THEN 'cancelled-invoice-active-revision' ELSE 'legacy-revision' END AS cause,
           format('invoice %s %s; journal %s, %s; %s', pi.invoice_number, pi.status, je.status,
             CASE WHEN je.source_key IS NULL THEN 'no source key (legacy)' ELSE 'source key ' || je.source_key END, je.narration) AS detail,
           pi.id AS invoice_id
      FROM journal_entries je
      JOIN purchase_invoices pi
        ON je.narration LIKE 'Revisi harga ' || pi.invoice_number || ' (%'
        OR je.narration LIKE 'Revisi harga ' || pi.invoice_number || ' —%'
      LEFT JOIN parties p ON p.id = pi.party_id
     WHERE je.narration LIKE 'Revisi harga %'
       AND (je.source_key IS NULL OR (pi.status::text = 'Cancelled' AND je.status::text <> 'Cancelled'))
     ORDER BY je.date, je.entry_number`;
}

/** Account ids mapped to the payable roles a return to a Supplier would touch (CTE `payable`). */
const payableAccounts = Prisma.sql`
  payable AS (SELECT account_id FROM system_account_mappings WHERE role IN ('AP', 'ACCRUED_PAYABLE', 'VENDOR_DEPOSIT'))`;

/**
 * return-like, two queries: active manual stock-outs (Out / AdjustmentOut without a document);
 * those whose notes mention a return or whose offset is a payable account are flagged
 * 'manual-stock-out-return'. And manual journals not cancelled whose narration or a line mentions
 * "retur" and that touch a Supplier or a payable account.
 */
export function returnLikeSql(): Prisma.Sql[] {
  const stock = Prisma.sql`WITH ${payableAccounts}
    SELECT m.id AS key, m.movement_number AS document, m.date AS "date", NULL::text AS supplier, i.code || ' ' || i.name AS item,
           m.quantity::text AS quantity, m.total_value::text AS amount,
           CASE WHEN m.notes ~* 'retur|return' OR m.offset_account_id IN (SELECT account_id FROM payable)
                THEN 'manual-stock-out-return' ELSE 'manual-stock-out' END AS cause,
           format('%s; offset %s; reference %s; notes %s', m.movement_type, COALESCE(oa."accountNumber", '-'),
             COALESCE(m.reference_number, '-'), COALESCE(m.notes, '-')) AS detail
      FROM stock_movements m
      JOIN inventory_items i ON i.id = m.item_id
      LEFT JOIN accounts oa ON oa.id = m.offset_account_id
     WHERE m.movement_type::text IN ('Out', 'AdjustmentOut') AND NOT m.is_cancelled AND m.reference_id IS NULL
       AND COALESCE(m.reference_type, '') NOT IN ('OpeningBalance', 'StockDriftRepair', 'ValuationBaseline')
     ORDER BY m.date, m.movement_number`;
  const journal = Prisma.sql`WITH ${payableAccounts}
    SELECT je.id AS key, je.entry_number AS document, je.date AS "date",
           string_agg(DISTINCT p.name, ', ') FILTER (WHERE p."partyType"::text IN ('Supplier', 'Both')) AS supplier,
           NULL::text AS item, NULL::text AS quantity, SUM(ji.debit)::text AS amount, 'manual-journal-return'::text AS cause,
           format('journal %s; %s', je.status, COALESCE(je.narration, '-')) AS detail
      FROM journal_entries je
      JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
      LEFT JOIN parties p ON p.id = ji.party_id
     WHERE je.source_type::text = 'MANUAL' AND je.status::text <> 'Cancelled'
     GROUP BY je.id, je.entry_number, je.date, je.status, je.narration
    HAVING (je.narration ~* 'retur' OR bool_or(ji.description ~* 'retur'))
       AND bool_or(p."partyType"::text IN ('Supplier', 'Both') OR ji.account_id IN (SELECT account_id FROM payable))
     ORDER BY je.date, je.entry_number`;
  return [stock, journal];
}

/** po-discount: open PO lines with a discount (STT provisional price moves to the net PO price); amount = discount on the qty still to receive. */
export function poDiscountSql(): Prisma.Sql {
  return Prisma.sql`
    SELECT poi.id AS key, po.po_number AS document, po.date AS "date", p.name AS supplier, poi.item_name AS item,
           (poi.quantity - poi.qty_received)::text AS quantity,
           ROUND(poi.estimated_rate * poi.discount / 100 * (poi.quantity - poi.qty_received), 2)::text AS amount,
           'open-discounted-line'::text AS cause,
           format('rate %s per %s, discount %s%%, net %s; ordered %s, received %s; PO %s%s', poi.estimated_rate, poi.unit, poi.discount,
             ROUND(poi.estimated_rate * (1 - poi.discount / 100), 2), poi.quantity, poi.qty_received, po.status,
             CASE WHEN po.approval_status IS NOT NULL THEN ' (approval ' || po.approval_status || ')' ELSE '' END) AS detail
      FROM purchase_order_items poi
      JOIN purchase_orders po ON po.id = poi.purchase_order_id
      LEFT JOIN parties p ON p.id = po.party_id
     WHERE poi.discount > 0 AND poi.qty_received < poi.quantity AND po.closed_at IS NULL
       AND (po.status::text = 'Submitted' OR (po.status::text = 'Draft' AND po.approval_status = 'Pending'))
     ORDER BY po.date, po.po_number, poi.id`;
}

/** approval-queue: purchase invoice and price revision requests still waiting (Pending / NeedsRevision). */
export function approvalQueueSql(): Prisma.Sql {
  return Prisma.sql`
    SELECT ar.id, ar.document_type AS "documentType", ar.status, ar.document_id AS "documentId", ar.document_number AS "documentNumber",
           ar.created_at AS "createdAt", ar.payload, u.full_name AS requester
      FROM approval_requests ar
      LEFT JOIN users u ON u.id = ar.requested_by
     WHERE ar.document_type IN ('PurchaseInvoice', 'PurchaseInvoiceRevisePrice') AND ar.status IN ('Pending', 'NeedsRevision')
     ORDER BY ar.created_at, ar.id`;
}

/** The STT lines named by queued invoice payloads, with their STT and whether an active invoice line bills them. */
export function queuedReceiptLinesSql(ids: readonly string[]): Prisma.Sql {
  return Prisma.sql`
    SELECT gri.id, gri.inventory_item_id AS "inventoryItemId", gri.warehouse_id AS "warehouseId", gri.quantity::text AS quantity,
           gr.stt_number AS "sttNumber", gr.status::text AS status,
           EXISTS (
             SELECT 1 FROM purchase_invoice_items pii JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
              WHERE pii.goods_receipt_item_id = gri.id AND pi.status::text <> 'Cancelled'
           ) AS billed
      FROM goods_receipt_items gri JOIN goods_receipts gr ON gr.id = gri.goods_receipt_id
     WHERE gri.id IN (${Prisma.join(ids)})`;
}
