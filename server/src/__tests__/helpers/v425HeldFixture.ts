/**
 * Rows of a v4.2.5 database shaped like what old real data can hold, invented here:
 * - two purchase Invoices the upgrade cannot fill (one price-revised with a line without goods, one whose 2.2.3
 *   debit fits neither the STT nor the Invoice quantity: billed 20 kg short, the journal reversed 1.200.000);
 * - Surat Jalan at Rp 0 of one item family processed for one Customer (a Sales Order line at Rp 0), some in
 *   December, billed by an Invoice of Rp 0; and two of another item to another Customer.
 * Journals are balanced and have their ledger rows; no stock moves, so stock and warehouses stay as they were.
 */
import { psql } from './scratchDatabase';
import { V425 } from './v425Database';

export const HELD = { revised: 'PI-UJI-REV', short: 'PI-UJI-KURANG' } as const;
export const ZERO = { family: ['TTP-50', 'TTP-10'], other: 'UJI-3', owner: 'Customer Maklon Uji', stranger: 'Customer Lain Uji', notes: 300, december: 12 } as const;

const journal = (id: string, number: string, day: string, narration: string, lines: readonly [string, number, number, string?][]): string => `
  INSERT INTO journal_entries (id, entry_number, date, status, narration, fiscal_year_id, created_by, updated_at)
    VALUES ('${id}', '${number}', '${day}T03:00:00Z', 'Submitted', '${narration}', '${V425.yearId}', '${V425.adminId}', now());
  ${lines.map(([account, debit, credit, party], n) => `
  INSERT INTO journal_entry_accounts (id, journal_entry_id, account_id, debit, credit, party_id)
    SELECT '${id}-${n}', '${id}', id, ${debit}, ${credit}, ${party ? `'${party}'` : 'NULL'} FROM accounts WHERE "accountNumber" = '${account}';
  INSERT INTO accounting_ledger_entries (id, date, account_id, debit, credit, reference_type, reference_id, fiscal_year_id)
    SELECT '${id}-ale-${n}', '${day}T03:00:00Z', id, ${debit}, ${credit}, 'JournalEntry', '${id}', '${V425.yearId}' FROM accounts WHERE "accountNumber" = '${account}';`).join('')}`;

/** Accounts and roles the two Invoices post to. */
function purchaseAccounts(): string {
  return `
    INSERT INTO accounts (id, "accountNumber", name, "accountType", "rootType", "isGroup", "updatedAt")
      SELECT gen_random_uuid()::text, n, t, r::"AccountType", r::"RootType", false, now() FROM (VALUES
        ('2.1.1', 'Hutang Usaha', 'LIABILITY'), ('2.2.3', 'Hutang Belum Ditagih', 'LIABILITY'), ('6.90', 'Beban Angkut', 'EXPENSE')) v(n, t, r)
      ON CONFLICT ("accountNumber") DO NOTHING;
    DELETE FROM system_account_mappings WHERE role = 'ACCRUED_PAYABLE';
    INSERT INTO system_account_mappings (id, role, account_id, updated_at) SELECT gen_random_uuid()::text, 'ACCRUED_PAYABLE', id, now() FROM accounts WHERE "accountNumber" = '2.2.3';
    INSERT INTO parties (id, name, "partyType", updated_at) VALUES ('uji-supplier', 'Supplier Uji', 'Supplier', now());
    INSERT INTO goods_receipts (id, stt_number, date, party_id, status, fiscal_year_id, created_by, updated_at) VALUES
      ('uji-gr-rev', 'STT-UJI-REV', '2026-09-10T03:00:00Z', 'uji-supplier', 'Submitted', '${V425.yearId}', '${V425.adminId}', now()),
      ('uji-gr-kurang', 'STT-UJI-KURANG', '2026-12-01T03:00:00Z', 'uji-supplier', 'Submitted', '${V425.yearId}', '${V425.adminId}', now());
    INSERT INTO goods_receipt_items (id, goods_receipt_id, inventory_item_id, warehouse_id, item_name, quantity, unit, locked_unit_cost) VALUES
      ('uji-gri-rev', 'uji-gr-rev', '${V425.clean}', '${V425.main}', 'Dedak', 100, 'kg', 1000),
      ('uji-gri-kurang', 'uji-gr-kurang', '${V425.clean}', '${V425.main}', 'Dedak', 1020, 'kg', 1000);`;
}

function heldInvoices(): string {
  const item = (id: string, invoice: string, quantity: number, rate: number, gri: string | null) => `
    INSERT INTO purchase_invoice_items (id, purchase_invoice_id, item_name, quantity, unit, rate, amount, account_id, inventory_item_id, warehouse_id, goods_receipt_item_id)
      SELECT '${id}', '${invoice}', ${gri ? "'Dedak'" : "'Angkut'"}, ${quantity}, 'kg', ${rate}, ${quantity * rate}, id,
             ${gri ? `'${V425.clean}'` : 'NULL'}, ${gri ? `'${V425.main}'` : 'NULL'}, ${gri ? `'${gri}'` : 'NULL'}
        FROM accounts WHERE "accountNumber" = '${gri ? '1.4.0' : '6.90'}';`;
  return `
    INSERT INTO purchase_invoices (id, invoice_number, date, party_id, status, grand_total, outstanding, fiscal_year_id, created_by, updated_at) VALUES
      ('uji-pi-rev', '${HELD.revised}', '2026-09-18T03:00:00Z', 'uji-supplier', 'Paid', 105000, 0, '${V425.yearId}', '${V425.adminId}', now()),
      ('uji-pi-kurang', '${HELD.short}', '2026-12-03T03:00:00Z', 'uji-supplier', 'Paid', 1000000, 0, '${V425.yearId}', '${V425.adminId}', now());
    ${item('uji-pii-rev', 'uji-pi-rev', 100, 1050, 'uji-gri-rev')} ${item('uji-pii-rev-angkut', 'uji-pi-rev', 100, 0, null)}
    ${item('uji-pii-kurang', 'uji-pi-kurang', 1000, 1000, 'uji-gri-kurang')}
    ${journal('uji-je-pi-rev', `JV-${HELD.revised}`, '2026-09-18', 'Invoice pembelian', [['2.2.3', 100000, 0], ['2.1.1', 0, 100000, 'uji-supplier']])}
    ${journal('uji-je-rev', 'JV-UJI-REV-1', '2026-09-23', `Revisi harga ${HELD.revised} (Supplier Uji): harga final`, [['6.90', 5000, 0], ['2.1.1', 0, 5000, 'uji-supplier']])}
    ${journal('uji-je-pi-kurang', `JV-${HELD.short}`, '2026-12-03', 'Invoice pembelian', [['2.2.3', 1200000, 0], ['2.1.1', 0, 1000000, 'uji-supplier'], ['6.90', 0, 200000]])}`;
}

/** Notes at Rp 0 of the family for one Customer, `december` of them in December, billed together at Rp 0. */
function zeroNotes(): string {
  const { notes, december } = ZERO;
  return `
    INSERT INTO inventory_items (id, code, name, unit, current_stock, average_cost, updated_at) VALUES
      ('uji-ttp-50', '${ZERO.family[0]}', 'Beras Titipan 50 Kg', 'kg', 0, 0, now()), ('uji-ttp-10', '${ZERO.family[1]}', 'Beras Titipan 10 Kg', 'kg', 0, 0, now());
    INSERT INTO parties (id, name, "partyType", updated_at) VALUES ('uji-maklon', '${ZERO.owner}', 'Customer', now()), ('uji-lain', '${ZERO.stranger}', 'Both', now());
    INSERT INTO sales_orders (id, so_number, date, party_id, status, subtotal, grand_total, fiscal_year_id, created_by, updated_at)
      VALUES ('uji-so-free', 'SO-UJI-FREE', '2026-06-01T03:00:00Z', 'uji-maklon', 'FullyDelivered', 0, 0, '${V425.yearId}', '${V425.adminId}', now()),
             ('uji-so-lain', 'SO-UJI-LAIN', '2026-06-01T03:00:00Z', 'uji-lain', 'FullyDelivered', 0, 0, '${V425.yearId}', '${V425.adminId}', now());
    INSERT INTO sales_order_items (id, sales_order_id, item_name, quantity, unit, rate, amount, inventory_item_id) VALUES
      ('uji-soi-50', 'uji-so-free', 'Beras Titipan 50 Kg', 100000, 'kg', 0, 0, 'uji-ttp-50'),
      ('uji-soi-10', 'uji-so-free', 'Beras Titipan 10 Kg', 100000, 'kg', 0, 0, 'uji-ttp-10'),
      ('uji-soi-lain', 'uji-so-lain', 'Dedak', 100, 'kg', 0, 0, '${V425.clean}');
    INSERT INTO sales_invoices (id, invoice_number, date, party_id, grand_total, outstanding, status, fiscal_year_id, created_by, updated_at)
      VALUES ('uji-si-free', 'SI-UJI-FREE', '2026-12-28T03:00:00Z', 'uji-maklon', 0, 0, 'Paid', '${V425.yearId}', '${V425.adminId}', now()),
             ('uji-si-lain', 'SI-UJI-LAIN', '2026-12-28T03:00:00Z', 'uji-lain', 0, 0, 'Paid', '${V425.yearId}', '${V425.adminId}', now());
    INSERT INTO delivery_orders (id, do_number, date, party_id, status, invoice_id, sales_order_id, fiscal_year_id, created_by, updated_at)
      SELECT 'uji-ttpn-' || n, 'SJ-UJI-T' || lpad(n::text, 4, '0'),
             CASE WHEN n <= ${december} THEN date '2026-12-01' + n ELSE date '2026-06-01' + (n % 150) END + time '03:00',
             'uji-maklon', 'Submitted', 'uji-si-free', 'uji-so-free', '${V425.yearId}', '${V425.adminId}', now()
        FROM generate_series(1, ${notes}) n;
    INSERT INTO delivery_order_items (id, delivery_order_id, inventory_item_id, warehouse_id, item_name, quantity, unit, sales_order_item_id)
      SELECT 'uji-ttpi-' || n, 'uji-ttpn-' || n, CASE WHEN n % 3 = 0 THEN 'uji-ttp-10' ELSE 'uji-ttp-50' END, '${V425.main}',
             CASE WHEN n % 3 = 0 THEN 'Beras Titipan 10 Kg' ELSE 'Beras Titipan 50 Kg' END, 50, 'kg', CASE WHEN n % 3 = 0 THEN 'uji-soi-10' ELSE 'uji-soi-50' END
        FROM generate_series(1, ${notes}) n;
    INSERT INTO delivery_orders (id, do_number, date, party_id, status, invoice_id, sales_order_id, fiscal_year_id, created_by, updated_at)
      SELECT 'uji-lain-' || n, 'SJ-UJI-L' || n, ('2026-07-0' || n || ' 03:00')::timestamp, 'uji-lain', 'Submitted', 'uji-si-lain', 'uji-so-lain', '${V425.yearId}', '${V425.adminId}', now()
        FROM generate_series(1, 2) n;
    INSERT INTO delivery_order_items (id, delivery_order_id, inventory_item_id, warehouse_id, item_name, quantity, unit, sales_order_item_id)
      SELECT 'uji-laini-' || n, 'uji-lain-' || n, '${V425.clean}', '${V425.main}', 'Dedak', 5, 'kg', 'uji-soi-lain' FROM generate_series(1, 2) n;`;
}

export function fillV425Held(url: string): void {
  psql(url, `${purchaseAccounts()} ${heldInvoices()} ${zeroNotes()}`);
}
