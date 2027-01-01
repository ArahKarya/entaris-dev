/** Lists of a v4.2.5 database for the owner and the accountant. Read-only; each is { title, lines }. */
import { driftLine, findDrift } from './drift.mjs';
import { heldPurchases } from './heldPurchases.mjs';
import { foundAccounts, mappedByHand, takenNumbers } from './noteAccounts.mjs';

/** A Submitted note that took goods out of stock, with the day the goods left and their cost. $1 = UTC offset. */
const NOTES = `
  SELECT n.id, n.do_number AS number, n.invoice_id, n.sales_order_id, p.name AS party,
         (MIN(m.date) + $1::interval)::date AS day, SUM(m.total_value) AS cost
    FROM delivery_orders n
    JOIN parties p ON p.id = n.party_id
    JOIN delivery_order_items l ON l.delivery_order_id = n.id
    JOIN stock_movements m ON m.id = l.stock_movement_id AND NOT m.is_cancelled
   WHERE n.status = 'Submitted'
   GROUP BY n.id, p.name`;

const rupiah = (value) => `Rp ${Number(value).toLocaleString('id-ID', { maximumFractionDigits: 2 })}`;

async function waitingNotes(client, { offset }) {
  const { rows } = await client.query(
    `SELECT number, party, day::text, cost, sales_order_id IS NULL AS "noOrder" FROM (${NOTES}) n WHERE invoice_id IS NULL ORDER BY day, number`, [offset],
  );
  const years = [...new Set(rows.map((r) => r.day.slice(0, 4)))];
  return {
    title: `Surat Jalan belum ditagih: ${rows.length}`,
    lines: [
      ...years.map((y) => `${y}: ${rows.filter((r) => r.day.startsWith(y)).length} Surat Jalan`),
      ...rows.map((r) => `${r.day} ${r.number} ${r.party}, HPP ${rupiah(r.cost)}${r.noOrder ? ', tanpa Sales Order: harganya harus diisi' : ''}`),
    ],
  };
}

/**
 * Notes delivered up to the end of the year whose Invoice, and so its v4.2.5 cost journal, is dated after it.
 * e12-delivery-cost-transition restates them by delivery day: a note of the year to its last day, an earlier one
 * through 3.2 Laba Ditahan. `earlier` picks which of the two.
 */
async function billedAfterYear(client, { year, offset }, earlier) {
  const { rows } = await client.query(
    `SELECT n.number, n.party, n.day::text, n.cost, i.invoice_number AS invoice, (i.date + $1::interval)::date::text AS "invoiceDay"
       FROM (${NOTES}) n JOIN sales_invoices i ON i.id = n.invoice_id AND i.status NOT IN ('Draft', 'Cancelled')
      WHERE ${earlier ? 'n.day < make_date($2, 1, 1)' : 'n.day BETWEEN make_date($2, 1, 1) AND make_date($2, 12, 31)'}
        AND (i.date + $1::interval)::date > make_date($2, 12, 31) ORDER BY n.day, n.number`, [offset, year],
  );
  const where = earlier ? `HPP-nya masuk 3.2 Laba Ditahan, bukan HPP ${year}` : `HPP-nya pindah ke 31 Desember ${year}`;
  return {
    title: `Surat Jalan ${earlier ? 'sebelum ' : ''}${year} yang Invoice-nya bertanggal sesudah ${year}: ${rows.length} (${where})`,
    lines: rows.map((r) => `${r.day} ${r.number} ${r.party}, ${r.invoice} tanggal ${r.invoiceDay}, HPP ${rupiah(r.cost)}`),
  };
}

const billedAfterInYear = (client, scope) => billedAfterYear(client, scope, false);
const billedAfterFromEarlier = (client, scope) => billedAfterYear(client, scope, true);

async function zeroPriceOrders(client, { offset }) {
  const { rows } = await client.query(
    `SELECT o.so_number AS number, (o.date + $1::interval)::date::text AS day, p.name AS party, string_agg(l.item_name, ', ' ORDER BY l.item_name) AS items
       FROM sales_orders o JOIN sales_order_items l ON l.sales_order_id = o.id JOIN parties p ON p.id = o.party_id
      WHERE l.inventory_item_id IS NOT NULL AND l.rate = 0
        AND (o.status NOT IN ('Cancelled', 'FullyDelivered')
          OR EXISTS (SELECT 1 FROM delivery_orders n WHERE n.sales_order_id = o.id AND n.status = 'Submitted' AND n.invoice_id IS NULL))
      GROUP BY o.id, p.name ORDER BY day, number`, [offset],
  );
  return { title: `Sales Order dengan barang seharga Rp 0 yang belum selesai: ${rows.length}`, lines: rows.map((r) => `${r.day} ${r.number} ${r.party}: ${r.items}`) };
}

const DATED = [
  ['Surat Jalan', 'delivery_orders', 'do_number', 'created_by'], ['Invoice Penjualan', 'sales_invoices', 'invoice_number', 'created_by'],
  ['Retur Penjualan', 'sales_returns', 'return_number', 'created_by'], ['STT', 'goods_receipts', 'stt_number', 'created_by'],
  ['Invoice Pembelian', 'purchase_invoices', 'invoice_number', 'created_by'], ['Pembayaran', 'payments', 'payment_number', 'created_by'],
  ['Produksi', 'production_runs', 'run_number', 'created_by_id'], ['Stok Opname', 'stock_opnames', 'opname_number', 'created_by_id'],
  ['Pindah Gudang', 'stock_transfers', 'transfer_number', 'created_by'], ['Jurnal', 'journal_entries', 'entry_number', 'created_by'],
];

/** Dated on the last day of the year but entered later: perhaps only because the next year was missing. */
async function heldOnLastDay(client, { year, offset }) {
  const parts = DATED.map(([label, table, number, user]) => `
    SELECT '${label}' AS label, d.${number} AS number, (d.created_at + $1::interval)::date::text AS "enteredOn", COALESCE(u.full_name, '-') AS "enteredBy"
      FROM ${table} d LEFT JOIN users u ON u.id = d.${user}
     WHERE (d.date + $1::interval)::date = make_date($2, 12, 31) AND (d.created_at + $1::interval)::date > make_date($2, 12, 31)`);
  const { rows } = await client.query(`${parts.join(' UNION ALL ')} ORDER BY 3, 1, 2`, [offset, year]);
  return {
    title: `Dokumen bertanggal 31 Desember ${year} yang dimasukkan sesudahnya: ${rows.length} (tanyakan tanggal sebenarnya)`,
    lines: rows.map((r) => `${r.label} ${r.number}, dimasukkan ${r.enteredOn} oleh ${r.enteredBy}`),
  };
}

/** Runs whose HPP was typed: what the system had worked out, what was typed, and where the difference went. */
async function typedHpp(client, { offset }) {
  const { rows } = await client.query(
    `SELECT r.run_number AS number, (r.date + $1::interval)::date::text AS day, o.items, r.computed_hpp AS typed, s.hpp AS system, ROUND((r.computed_hpp - s.hpp) * o.qty, 2) AS difference,
            (SELECT string_agg(DISTINCT a."accountNumber" || ' ' || a.name, ', ') FROM journal_entries j JOIN journal_entry_accounts l ON l.journal_entry_id = j.id JOIN accounts a ON a.id = l.account_id
              WHERE j.entry_number = 'JV-' || r.run_number AND a."rootType" = 'EXPENSE') AS accounts
       FROM production_runs r
       JOIN LATERAL (SELECT SUM(l.quantity) AS qty, string_agg(DISTINCT i.code, ', ') AS items FROM production_run_items l JOIN inventory_items i ON i.id = l.item_id
                      WHERE l.production_run_id = r.id AND l.line_type = 'Output' AND NOT l.is_by_product) o ON o.qty > 0
      CROSS JOIN LATERAL (SELECT ROUND(GREATEST(COALESCE(r.total_material_cost, 0) + COALESCE(r.total_cost_input_side, 0) + COALESCE(r.total_cost_output_side, 0)
                                               - COALESCE(r.total_byproduct_value, 0), 0) / o.qty, 4) AS hpp) s
      WHERE r.hpp_manual_override AND NOT r.is_cancelled ORDER BY r.date, r.run_number`, [offset],
  );
  return {
    title: `HPP manual sebelum v5: ${rows.length} (untuk diketahui, tidak dijurnal ulang)`,
    lines: rows.map((r) => `${r.day} ${r.number} ${r.items}: hitungan sistem ${rupiah(r.system)}, diketik ${rupiah(r.typed)} per satuan, selisih ${rupiah(r.difference)}, akun ${r.accounts ?? '-'}`),
  };
}

async function drift(client) {
  const rows = await findDrift(client);
  return { title: `Barang yang stoknya berbeda dengan jumlah di gudang: ${rows.length}${rows.length > 0 ? ' (jalankan place-stock-drift.mjs di hari rilis)' : ''}`, lines: rows.map(driftLine) };
}

async function numbers(client) {
  const lines = await takenNumbers(client);
  return { title: `Nomor akun baru v5 yang sudah dipakai: ${lines.length} (dibiarkan; upgrade memakai nomor kosong berikutnya)`, lines };
}

/** Which account each role stands on; a group account for COGS is a GAGAL above, with its fix. */
async function roleAccounts(client) {
  const lines = await foundAccounts(client);
  return { title: 'Akun per peran Surat Jalan yang ditemukan (dipetakan menurut artinya, bukan nomornya)', lines };
}

async function byHand(client) {
  const lines = await mappedByHand(client);
  return { title: `Akun sistem yang harus dipetakan dengan tangan segera setelah upgrade: ${lines.length}`, lines };
}

const LISTS = [drift, waitingNotes, billedAfterInYear, billedAfterFromEarlier, zeroPriceOrders, heldPurchases, heldOnLastDay, typedHpp, roleAccounts, numbers, byHand];

export async function lists(client, scope) {
  return LISTS.reduce(async (before, list) => [...(await before), await list(client, scope)], Promise.resolve([]));
}
