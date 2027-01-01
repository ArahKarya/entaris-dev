/**
 * Purchase Invoices the upgrade will hold for the accountant instead of filling (migrations 20261130100000 and
 * 20261130500000, table purchase_upgrade_holds): the same conditions, read on the v4.2.5 database. Read-only.
 */
import { tableExists } from './connection.mjs';

const rupiah = (value) => `Rp ${Number(value).toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function hasColumn(client, table, column) {
  const { rowCount } = await client.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2', [table, column],
  );
  return rowCount > 0;
}

/** Price-revised Invoices with item lines and landed cost: the cost each item line took cannot be read back. */
async function revisedWithLandedCost(client, offset) {
  const bySourceKey = (await hasColumn(client, 'journal_entries', 'source_key'))
    ? `starts_with(je.source_key, 'PURCHASE_REVISION:' || i.id || ':') OR` : '';
  const { rows } = await client.query(
    `WITH i AS (
       SELECT pi.id, pi.invoice_number AS number, (pi.date + $1::interval)::date::text AS day, p.name AS party,
              pi.biaya_lain + COALESCE(SUM(l.amount) FILTER (WHERE l.inventory_item_id IS NULL), 0) AS pool,
              COUNT(*) FILTER (WHERE l.inventory_item_id IS NOT NULL) AS items, bool_or(l.inventory_item_id IS NULL) AS plain
         FROM purchase_invoices pi JOIN purchase_invoice_items l ON l.purchase_invoice_id = pi.id JOIN parties p ON p.id = pi.party_id
        WHERE pi.status::text <> 'Cancelled' GROUP BY pi.id, p.name)
     SELECT number, day, party, pool FROM i
      WHERE items > 0 AND (pool <> 0 OR plain)
        AND EXISTS (SELECT 1 FROM journal_entries je WHERE ${bySourceKey} starts_with(je.narration, 'Revisi harga ' || i.number || ' ('))
      ORDER BY day, number`, [offset],
  );
  return rows.map((r) => `${r.day} ${r.number} ${r.party}: pernah direvisi harganya dan punya biaya tambahan ${rupiah(r.pool)} (biaya lain atau baris tanpa barang); `
    + 'bagian biaya itu per baris barang tidak bisa dibaca ulang');
}

/** Invoices whose 2.2.3 debit is neither STT quantity nor Invoice quantity x locked cost. */
async function accrualMatchesNoBasis(client, offset) {
  if (!(await hasColumn(client, 'purchase_invoice_items', 'goods_receipt_item_id'))) return [];
  const moved = (await tableExists(client, 'system_account_role_moves'))
    ? "UNION SELECT from_account_id FROM system_account_role_moves WHERE role = 'ACCRUED_PAYABLE'" : '';
  const { rows } = await client.query(
    `WITH l AS (
       SELECT pi.id, pi.invoice_number AS number, (pi.date + $1::interval)::date::text AS day, p.name AS party,
              CASE WHEN gr.is_legacy_backfill OR pi.is_legacy_stock_flow THEN 0 ELSE ROUND(gri.quantity * gri.locked_unit_cost, 2) END AS by_stt,
              CASE WHEN gr.is_legacy_backfill OR pi.is_legacy_stock_flow THEN 0 ELSE ROUND(pii.quantity * gri.locked_unit_cost, 2) END AS by_invoice
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id AND pi.status::text <> 'Cancelled'
         JOIN parties p ON p.id = pi.party_id
         JOIN goods_receipt_items gri ON gri.id = pii.goods_receipt_item_id
         JOIN goods_receipts gr ON gr.id = gri.goods_receipt_id),
     i AS (SELECT id, number, day, party, SUM(by_stt) AS by_stt, SUM(by_invoice) AS by_invoice FROM l GROUP BY id, number, day, party),
     posted AS (
       SELECT je.entry_number, SUM(ja.debit - ja.credit) AS amount
         FROM journal_entries je JOIN journal_entry_accounts ja ON ja.journal_entry_id = je.id
        WHERE je.status::text <> 'Cancelled'
          AND ja.account_id IN (SELECT account_id FROM system_account_mappings WHERE role = 'ACCRUED_PAYABLE' ${moved})
        GROUP BY je.entry_number)
     SELECT i.number, i.day, i.party, COALESCE(p.amount, 0) AS posted, i.by_stt, i.by_invoice
       FROM i LEFT JOIN posted p ON p.entry_number = 'JV-' || i.number
      WHERE COALESCE(p.amount, 0) <> i.by_stt AND COALESCE(p.amount, 0) <> i.by_invoice
      ORDER BY i.day, i.number`, [offset],
  );
  return rows.map((r) => `${r.day} ${r.number} ${r.party}: debit Hutang Belum Ditagih di jurnalnya ${rupiah(r.posted)}, bukan qty STT x harga terkunci `
    + `(${rupiah(r.by_stt)}) dan bukan qty Invoice x harga terkunci (${rupiah(r.by_invoice)})`);
}

export async function heldPurchases(client, { offset }) {
  const lines = [...(await revisedWithLandedCost(client, offset)), ...(await accrualMatchesNoBasis(client, offset))];
  return {
    title: `Invoice Pembelian yang ditahan upgrade untuk diputuskan akuntan: ${lines.length}`
      + (lines.length > 0 ? ' (upgrade tidak berhenti; jurnalnya tidak diubah. Sesudah upgrade akuntan memilih lewat e12-purchase-upgrade-holds, '
        + 'dengan memo dan persetujuan Super Admin. Sampai itu Invoice-nya tidak bisa direvisi, dibatalkan, atau diretur, dan bulannya tidak bisa dikunci)' : ''),
    lines,
  };
}
