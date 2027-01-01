/**
 * Surat Jalan of goods at Rp 0. Version 5 refuses a sales note at Rp 0, so the owner decides per item before the
 * release day, in a small file given with --consignment-items (one line per item, `;` between the columns):
 *   <item code>;<Customer name>   goods of that Customer processed for them (titipan maklon); repeat the line per
 *                                 Customer. e12-consignment-conversion reads the same file after the upgrade.
 *   <item code>;gratis            the old notes were goods given away; new ones go as Sampel, Sumbangan or Pengganti.
 * Lines starting with # are left out. Read-only.
 */
import { readFileSync } from 'node:fs';

export const FREE = 'gratis';

/** The owner's file: [{ code, owner }], owner null for `gratis`. Throws on a line it cannot read. */
export function parseOwnerItems(text) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#')).map((line, n) => {
    const [code, owner, ...rest] = line.split(';').map((part) => part.trim());
    if (!code || !owner || rest.length > 0) throw new Error(`Berkas barang titipan baris ${n + 1}: tulis "<kode barang>;<nama Customer>" atau "<kode barang>;${FREE}".`);
    return { code, owner: owner.toLowerCase() === FREE ? null : owner };
  });
}

export const readOwnerItems = (path) => (path ? parseOwnerItems(readFileSync(path, 'utf8')) : []);

/**
 * Lines of Submitted notes whose goods went at Rp 0: a Sales Order price of 0, or no order and billed only on Invoices
 * of Rp 0 (an old Invoice line may show 0 while the Invoice bills the goods in another line, so its total decides).
 * $1 = UTC offset.
 */
const ZERO_LINES = `
  SELECT i.id AS item_id, i.code, i.name, n.id AS note_id, n.party_id, p.name AS party, to_char(n.date + $1::interval, 'YYYY-MM-DD') AS day, n.invoice_id IS NULL AS unbilled
    FROM delivery_orders n
    JOIN parties p ON p.id = n.party_id
    JOIN delivery_order_items l ON l.delivery_order_id = n.id
    JOIN inventory_items i ON i.id = l.inventory_item_id
    LEFT JOIN sales_order_items o ON o.id = l.sales_order_item_id
   WHERE n.status::text = 'Submitted'
     AND (o.rate * (100 - o.discount) = 0
       OR (o.id IS NULL
           AND EXISTS (SELECT 1 FROM sales_invoice_items s JOIN sales_invoices v ON v.id = s.sales_invoice_id AND v.status::text NOT IN ('Draft', 'Cancelled')
                        WHERE s.delivery_order_item_id = l.id)
           AND NOT EXISTS (SELECT 1 FROM sales_invoice_items s JOIN sales_invoices v ON v.id = s.sales_invoice_id AND v.status::text NOT IN ('Draft', 'Cancelled')
                            WHERE s.delivery_order_item_id = l.id AND v.grand_total > 0)))`;

async function zeroLines(client, offset) {
  const { rows } = await client.query(ZERO_LINES, [offset]);
  return rows;
}

/** Problems of the file itself: unknown item codes, and Customers that do not exist as Customer. */
async function fileProblems(client, decided) {
  const codes = [...new Set(decided.map((d) => d.code))];
  const { rows: items } = await client.query('SELECT code FROM inventory_items WHERE code = ANY($1)', [codes]);
  const known = new Set(items.map((i) => i.code));
  const owners = [...new Set(decided.flatMap((d) => (d.owner ? [d.owner] : [])))];
  const { rows: parties } = await client.query(
    `SELECT lower(name) AS name, COUNT(*)::int AS n FROM parties WHERE lower(name) = ANY($1) AND "partyType"::text IN ('Customer', 'Both') GROUP BY 1`,
    [owners.map((o) => o.toLowerCase())],
  );
  const found = new Map(parties.map((p) => [p.name, p.n]));
  return [
    ...codes.filter((c) => !known.has(c)).map((c) => `Berkas barang titipan: kode barang "${c}" tidak ada.`),
    ...owners.filter((o) => found.get(o.toLowerCase()) !== 1).map((o) => `Berkas barang titipan: Customer "${o}" ${found.has(o.toLowerCase()) ? 'ada lebih dari satu' : 'tidak ada sebagai Customer'}.`),
  ];
}

const monthOf = (day) => day.slice(0, 7);

/** The gate: every item with Rp 0 notes is decided in the owner's file. One { ok, text } per problem, or one LULUS. */
export async function zeroNoteGate(client, { offset, year, ownerItems = [] }) {
  const lines = await zeroLines(client, offset);
  const problems = ownerItems.length > 0 ? await fileProblems(client, ownerItems) : [];
  const decided = new Set(ownerItems.map((d) => d.code));
  const byItem = new Map();
  for (const l of lines) {
    if (decided.has(l.code)) continue;
    const found = byItem.get(l.code) ?? { name: l.name, notes: new Set(), parties: new Set(), december: new Set(), unbilled: new Set() };
    found.notes.add(l.note_id);
    found.parties.add(l.party_id);
    if (monthOf(l.day) === `${year}-12`) found.december.add(l.note_id);
    if (l.unbilled) found.unbilled.add(l.note_id);
    byItem.set(l.code, found);
  }
  const open = [...byItem].map(([code, f]) => `Surat Jalan Rp 0 barang ${code} ${f.name} belum diputuskan pemilik: ${f.notes.size} Surat Jalan, ${f.parties.size} Customer, `
    + `${f.december.size} di Desember ${year}, ${f.unbilled.size} belum ditagih. Versi 5 menolak Surat Jalan penjualan Rp 0: tulis barang ini di berkas `
    + `--consignment-items sebagai titipan Customer ("<kode>;<nama Customer>"), atau "<kode>;${FREE}" bila memang barang gratis (sesudah upgrade pakai jenis Sampel, Sumbangan atau Pengganti).`);
  const all = [...problems, ...open].map((text) => ({ ok: false, text }));
  if (all.length > 0) return all;
  const titipan = ownerItems.filter((d) => d.owner).length;
  return [{ ok: true, text: lines.length === 0 ? 'Tidak ada Surat Jalan penjualan Rp 0.'
    : `Surat Jalan Rp 0 sudah diputuskan pemilik per barang (${titipan} baris titipan Customer). Sesudah upgrade jalankan e12-consignment-conversion dengan berkas yang sama.` }];
}
