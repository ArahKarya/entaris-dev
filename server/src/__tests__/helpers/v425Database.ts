/**
 * A database of its own as v4.2.5 left it: only the migrations of that version, run by the real tools from a
 * temporary folder, and a small set of books written with SQL. For the test of the upgrade path.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { psql } from './scratchDatabase';

export const SERVER_DIR = join(__dirname, '../../..');
const PRISMA_DIR = join(SERVER_DIR, 'prisma');

/** The last migration of v4.2.5 by name; one older name was added later. */
const LAST_OF_V425 = '2026102100000_proforma_invoices.sql';
const ADDED_LATER = '2026102100000_crm_tahap1.sql';
const isV425 = (name: string): boolean => name === 'migration_lock.toml' || (name <= LAST_OF_V425 && name !== ADDED_LATER);

export interface Ran { status: number | null; output: string }

/** Runs a command on the database at `url`; a failure is an answer here, not an exception. */
export function runOn(url: string, command: string, args: readonly string[], cwd = SERVER_DIR): Ran {
  const r = spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, DATABASE_URL: url, NO_COLOR: '1' } });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

/** Migrates the empty database at `url` to v4.2.5, folders and loose files. */
export function migrateToV425(url: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'entaris-v425-'));
  try {
    mkdirSync(join(dir, 'prisma/migrations'), { recursive: true });
    for (const name of readdirSync(join(PRISMA_DIR, 'migrations')).filter(isV425)) {
      cpSync(join(PRISMA_DIR, 'migrations', name), join(dir, 'prisma/migrations', name), { recursive: true });
    }
    for (const file of ['schema.prisma', 'apply-loose-sql.mjs']) cpSync(join(PRISMA_DIR, file), join(dir, 'prisma', file));
    cpSync(join(SERVER_DIR, 'prisma.config.ts'), join(dir, 'prisma.config.ts'));
    symlinkSync(join(SERVER_DIR, 'node_modules'), join(dir, 'node_modules'));
    const env = { ...process.env, DATABASE_URL: url };
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], { cwd: dir, env, stdio: 'pipe' });
    execFileSync(process.execPath, ['prisma/apply-loose-sql.mjs'], { cwd: dir, env, stdio: 'pipe' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const V425 = {
  adminId: '00000000-0000-4000-8000-000000000001', main: '00000000-0000-4000-8000-000000000010', yearId: '00000000-0000-4000-8000-000000000020',
  /** Item total 100, warehouse 90. */
  lost: '00000000-0000-4000-8000-000000000031',
  /** Item total 50, warehouse 60. */
  over: '00000000-0000-4000-8000-000000000032',
  /** Item total and warehouse 20. */
  clean: '00000000-0000-4000-8000-000000000033',
} as const;

/**
 * Books of 2026: three goods received against capital, two of them with a total that their warehouse does not
 * hold, and COGS still mapped to the group account 5, as some installations have it.
 */
export function fillV425(url: string): void {
  psql(url, `
    INSERT INTO roles (id, key, name, is_super_admin, is_active, updated_at) VALUES
      (gen_random_uuid()::text, 'Admin', 'Admin', true, true, now()), (gen_random_uuid()::text, 'Accountant', 'Akuntan', false, true, now())
      ON CONFLICT (key) DO UPDATE SET is_super_admin = EXCLUDED.is_super_admin, is_active = true;
    INSERT INTO users (id, username, full_name, email, password_hash, role, is_active, updated_at) VALUES
      ('${V425.adminId}', 'pemilik', 'Pemilik Uji', 'pemilik@example.test', 'x', 'Admin', true, now()),
      (gen_random_uuid()::text, 'akuntan', 'Akuntan Uji', 'akuntan@example.test', 'x', 'Accountant', true, now());
    INSERT INTO fiscal_years (id, name, start_date, end_date, is_closed) VALUES ('${V425.yearId}', '2026', '2026-01-01', '2026-12-31', false);

    INSERT INTO accounts (id, "accountNumber", name, "accountType", "rootType", "isGroup", "updatedAt")
      SELECT gen_random_uuid()::text, n, t, r::"AccountType", r::"RootType", g, now() FROM (VALUES
        ('1', 'Aset', 'ASSET', true), ('1.2', 'Piutang', 'ASSET', true), ('1.4', 'Persediaan', 'ASSET', true), ('1.4.0', 'Persediaan (Umum)', 'ASSET', false),
        ('2', 'Liabilitas', 'LIABILITY', true), ('2.2', 'Hutang Lancar', 'LIABILITY', true), ('2.2.1', 'PPN Keluaran', 'LIABILITY', false),
        ('3', 'Ekuitas', 'EQUITY', true), ('3.1', 'Modal', 'EQUITY', false), ('4', 'Pendapatan', 'REVENUE', true), ('4.1', 'Penjualan', 'REVENUE', false),
        ('5', 'Beban Pokok Penjualan', 'EXPENSE', true), ('5.1', 'Harga Pokok Penjualan', 'EXPENSE', false), ('6', 'Beban Operasional', 'EXPENSE', true),
        ('6.38', 'Selisih Persediaan', 'EXPENSE', false), ('8', 'Lain-lain', 'EXPENSE', true), ('8.8', 'Pembulatan', 'EXPENSE', false)) v(n, t, r, g)
      ON CONFLICT ("accountNumber") DO NOTHING;
    UPDATE accounts c SET "parentId" = p.id FROM accounts p
     WHERE c."parentId" IS NULL AND p."accountNumber" = regexp_replace(c."accountNumber", '\\.[^.]+$', '') AND p.id <> c.id AND c."accountNumber" NOT IN ('5.12', '6.41');
    DELETE FROM system_account_mappings WHERE role IN ('INVENTORY', 'COGS', 'TAX_OUTPUT', 'SALES', 'INVENTORY_VARIANCE', 'ROUNDING_ACCOUNT');
    INSERT INTO system_account_mappings (id, role, account_id, updated_at)
      SELECT gen_random_uuid()::text, v.role, a.id, now() FROM (VALUES ('INVENTORY', '1.4.0'), ('COGS', '5'), ('TAX_OUTPUT', '2.2.1'), ('SALES', '4.1'),
        ('INVENTORY_VARIANCE', '6.38'), ('ROUNDING_ACCOUNT', '8.8')) v(role, n) JOIN accounts a ON a."accountNumber" = v.n;

    INSERT INTO warehouses (id, code, name, is_default, updated_at) VALUES ('${V425.main}', 'UTAMA-UJI', 'Gudang Uji', false, now());
    INSERT INTO inventory_items (id, code, name, unit, current_stock, average_cost, updated_at) VALUES
      ('${V425.lost}', 'UJI-1', 'Beras', 'kg', 100, 1000, now()), ('${V425.over}', 'UJI-2', 'Sekam', 'kg', 50, 200, now()), ('${V425.clean}', 'UJI-3', 'Dedak', 'kg', 20, 500, now());
    INSERT INTO inventory_stocks (id, item_id, warehouse_id, current_stock, updated_at) VALUES
      (gen_random_uuid()::text, '${V425.lost}', '${V425.main}', 90, now()), (gen_random_uuid()::text, '${V425.over}', '${V425.main}', 60, now()),
      (gen_random_uuid()::text, '${V425.clean}', '${V425.main}', 20, now());
    INSERT INTO stock_movements (id, movement_number, date, item_id, warehouse_id, movement_type, quantity, unit_cost, total_value, fiscal_year_id, created_by_id, updated_at)
      SELECT gen_random_uuid()::text, 'SM-' || code, '2026-10-01', id, '${V425.main}', 'In', current_stock, average_cost, current_stock * average_cost, '${V425.yearId}', '${V425.adminId}', now()
        FROM inventory_items;

    INSERT INTO journal_entries (id, entry_number, date, status, fiscal_year_id, created_by, updated_at)
      VALUES ('uji-jurnal', 'JV-UJI-1', '2026-10-01', 'Submitted', '${V425.yearId}', '${V425.adminId}', now());
    INSERT INTO journal_entry_accounts (id, journal_entry_id, account_id, debit, credit)
      SELECT gen_random_uuid()::text, 'uji-jurnal', id, CASE "accountNumber" WHEN '1.4.0' THEN 120000 ELSE 0 END, CASE "accountNumber" WHEN '3.1' THEN 120000 ELSE 0 END
        FROM accounts WHERE "accountNumber" IN ('1.4.0', '3.1');
    INSERT INTO accounting_ledger_entries (id, date, account_id, debit, credit, reference_type, reference_id, fiscal_year_id)
      SELECT gen_random_uuid()::text, '2026-10-01', account_id, debit, credit, 'JournalEntry', 'uji-jurnal', '${V425.yearId}' FROM journal_entry_accounts WHERE journal_entry_id = 'uji-jurnal';
    UPDATE accounts SET balance = 120000 WHERE "accountNumber" IN ('1.4.0', '3.1');`);
}

const valueColumn = (url: string): string =>
  (psql(url, `SELECT COUNT(*) FROM information_schema.columns WHERE table_name = 'inventory_items' AND column_name = 'stock_value'`) === '1' ? 'stock_value' : 'current_stock * average_cost');

/** What an upgrade may not change: account balances with their ledger sums, stock with its value, and the number of rows. */
export const booksOf = (url: string): Record<string, string> => ({
  accounts: psql(url, `SELECT a."accountNumber", a.balance::numeric(18,2), SUM(e.debit)::numeric(18,2), SUM(e.credit)::numeric(18,2) FROM accounts a
    JOIN accounting_ledger_entries e ON e.account_id = a.id AND NOT e.is_cancelled GROUP BY a.id ORDER BY 1`),
  stock: psql(url, `SELECT code, current_stock::numeric(18,3), (${valueColumn(url)})::numeric(18,2) FROM inventory_items ORDER BY code`),
  rows: psql(url, `SELECT (SELECT COUNT(*) FROM journal_entries), (SELECT COUNT(*) FROM accounting_ledger_entries), (SELECT COUNT(*) FROM stock_movements WHERE movement_type::text <> 'Revaluation')`),
});
