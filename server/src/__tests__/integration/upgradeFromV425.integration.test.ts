/**
 * The upgrade from v4.2.5 on a database of its own, with the real scripts: stock that no warehouse holds stops it,
 * the step before the upgrade places that stock with an approved memo, the books come out unchanged, and the goods
 * are settled afterwards by a transfer and a count. The cases run in order on one database.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { psql, scratchDatabase, scratchSupport } from '../helpers/scratchDatabase';
import { booksOf, fillV425, migrateToV425, runOn, SERVER_DIR, V425, type Ran } from '../helpers/v425Database';

const support = scratchSupport('upgradeFromV425');
const d = support.createDb ? describe : describe.skip;
const TIMEOUT = 300_000;
const LEDGER = '20261112200000_inventory_value_ledger';
const PLACE = 'prisma/pre-upgrade/place-stock-drift.mjs';
const MEMO = 'MEMO/UJI/001';

const old = scratchDatabase('entaris_ci_upgrade');
const fresh = scratchDatabase('entaris_ci_fresh');
const node = (script: string, ...args: string[]): Ran => runOn(old.url, process.execPath, [script, ...args]);
const upgrade = (url = old.url): Ran => runOn(url, process.execPath, ['prisma/upgrade-database.mjs']);
const one = (sql: string): string => psql(old.url, sql);
const place = (flags: Record<string, string>): Ran => node(PLACE, '--apply', ...Object.entries(flags).flat());
const driftRows = () => one(`SELECT COUNT(*) FROM inventory_items i WHERE i.current_stock <> (SELECT SUM(current_stock) FROM inventory_stocks WHERE item_id = i.id)`);

afterAll(() => {
  old.drop();
  fresh.drop();
});

d('upgrade from v4.2.5 with stock that no warehouse holds', () => {
  let before: Record<string, string>;
  let hash: string;
  beforeAll(() => {
    old.create();
    migrateToV425(old.url);
    fillV425(old.url);
    before = booksOf(old.url);
  }, TIMEOUT);

  it('names every condition that is not met yet, and writes nothing', () => {
    const r = node('prisma/pre-upgrade/check-before-upgrade.mjs', '--year', '2026');
    expect(r.status, r.output).toBe(1);
    expect(r.output).toContain('GAGAL  Tahun buku 2027 belum ada');
    expect(r.output).toContain('HPP (COGS): 5 Beban Pokok Penjualan adalah akun grup');
    expect(r.output).toContain('tidak ada akun 6.18 "Beban Sumbangan Sosial"');
    expect(r.output).toMatch(/berbeda dengan jumlah di gudang: 2/);
    expect(booksOf(old.url)).toEqual(before);
  });

  it('lists notes billed after the year by the year of delivery: only those of the year move to its last day', () => {
    const note = (n: number, delivered: string, billed: string) => `
      INSERT INTO sales_invoices (id, invoice_number, date, party_id, grand_total, outstanding, status, fiscal_year_id, created_by, updated_at)
        VALUES ('uji-inv-${n}', 'INV-UJI-${n}', '${billed}T03:00:00Z', 'uji-customer', 1000, 1000, 'Submitted', '${V425.yearId}', '${V425.adminId}', now());
      INSERT INTO stock_movements (id, movement_number, date, item_id, warehouse_id, movement_type, quantity, unit_cost, total_value, fiscal_year_id, created_by_id, updated_at)
        VALUES ('uji-sm-${n}', 'SM-SJ-UJI-${n}', '${delivered}T03:00:00Z', '${V425.clean}', '${V425.main}', 'Out', 1, 500, 500, '${V425.yearId}', '${V425.adminId}', now());
      INSERT INTO delivery_orders (id, do_number, date, party_id, status, invoice_id, fiscal_year_id, created_by, updated_at)
        VALUES ('uji-sj-${n}', 'SJ-UJI-${n}', '${delivered}T03:00:00Z', 'uji-customer', 'Submitted', 'uji-inv-${n}', '${V425.yearId}', '${V425.adminId}', now());
      INSERT INTO delivery_order_items (id, delivery_order_id, item_name, quantity, unit, stock_movement_id)
        VALUES ('uji-sji-${n}', 'uji-sj-${n}', 'Dedak', 1, 'kg', 'uji-sm-${n}');`;
    one(`INSERT INTO parties (id, name, "partyType", updated_at) VALUES ('uji-customer', 'Customer Uji', 'Customer', now());
      ${note(1, '2026-12-20', '2027-01-05')} ${note(2, '2025-12-15', '2027-01-05')} ${note(3, '2026-11-02', '2028-02-03')} ${note(4, '2026-12-01', '2026-12-28')}`);
    try {
      const r = node('prisma/pre-upgrade/check-before-upgrade.mjs', '--year', '2026');
      const section = (title: string) => r.output.split('\n\n').find((s) => s.startsWith(title)) ?? '';
      const thisYear = section('Surat Jalan 2026 yang Invoice-nya bertanggal sesudah 2026');
      expect(thisYear, r.output).toContain(': 2 (HPP-nya pindah ke 31 Desember 2026)');
      expect(thisYear).toContain('2026-11-02 SJ-UJI-3 Customer Uji, INV-UJI-3 tanggal 2028-02-03');
      expect(thisYear).toContain('2026-12-20 SJ-UJI-1 Customer Uji, INV-UJI-1 tanggal 2027-01-05');
      const earlier = section('Surat Jalan sebelum 2026 yang Invoice-nya bertanggal sesudah 2026');
      expect(earlier, r.output).toContain(': 1 (HPP-nya masuk 3.2 Laba Ditahan, bukan HPP 2026)');
      expect(earlier).toContain('2025-12-15 SJ-UJI-2 Customer Uji, INV-UJI-2 tanggal 2027-01-05');
      expect(r.output).not.toContain('SJ-UJI-4');
    } finally {
      one(`DELETE FROM delivery_order_items WHERE id LIKE 'uji-sji-%'; DELETE FROM delivery_orders WHERE id LIKE 'uji-sj-%';
        DELETE FROM stock_movements WHERE id LIKE 'uji-sm-%'; DELETE FROM sales_invoices WHERE id LIKE 'uji-inv-%'; DELETE FROM parties WHERE id = 'uji-customer'`);
    }
    expect(booksOf(old.url)).toEqual(before);
  });

  it('stops before anything is migrated', () => {
    one(`INSERT INTO accounts (id, "accountNumber", name, "accountType", "rootType", "isGroup", "parentId", "updatedAt")
      SELECT gen_random_uuid()::text, '6.18', 'Beban Sumbangan Sosial', 'EXPENSE', 'EXPENSE', false, id, now() FROM accounts WHERE "accountNumber" = '6'`);
    const migrations = one('SELECT COUNT(*) FROM _prisma_migrations');
    const r = upgrade();
    expect(r.status).toBe(1);
    expect(r.output).toContain('UJI-1 Beras: total 100.000, di gudang 90.000, selisih 10.000 kg');
    expect(r.output).toContain('place-stock-drift.mjs');
    expect(one('SELECT COUNT(*) FROM _prisma_migrations')).toBe(migrations);
  }, TIMEOUT);

  it('without the script the value ledger migration itself stops too', () => {
    const r = runOn(old.url, 'npx', ['prisma', 'migrate', 'deploy']);
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('value ledger: item stock differs');
  }, TIMEOUT);

  it('places nothing without a memo, a Super Admin and the hash of the list', () => {
    const list = node(PLACE);
    expect(list.status, list.output).toBe(0);
    hash = /Hash daftar: ([0-9a-f]{64})/.exec(list.output)?.[1] ?? '';
    expect(hash).not.toBe('');
    const all = { '--memo': MEMO, '--approved-by': 'pemilik', '--hash': hash };
    const refused: [Record<string, string>, string][] = [
      [{ '--approved-by': 'pemilik', '--hash': hash }, '--memo'],
      [{ ...all, '--approved-by': 'akuntan' }, 'bukan username Super Admin'],
      [{ ...all, '--hash': '0'.repeat(64) }, 'sudah berubah sejak disetujui'],
    ];
    for (const [flags, reason] of refused) {
      const r = place(flags);
      expect(r.status).toBe(1);
      expect(r.output).toContain(reason);
    }
    expect(driftRows()).toBe('2');
    expect(one(`SELECT COUNT(*) FROM warehouses WHERE code = 'SELISIH'`)).toBe('0');
  });

  it('with them only the warehouse rows change, a shortage as a negative quantity', () => {
    const r = place({ '--memo': MEMO, '--approved-by': 'pemilik', '--hash': hash.slice(0, 12) });
    expect(r.status, r.output).toBe(0);
    expect(r.output).toContain(`migrate resolve --rolled-back ${LEDGER}`);
    expect(driftRows()).toBe('0');
    expect(one(`SELECT i.code, s.current_stock FROM inventory_stocks s JOIN warehouses w ON w.id = s.warehouse_id JOIN inventory_items i ON i.id = s.item_id
      WHERE w.code = 'SELISIH' ORDER BY 1`)).toBe('UJI-1|10.000\nUJI-2|-10.000');
    expect(one(`SELECT COUNT(*) FROM audit_trail WHERE action = 'pre-upgrade-stock-drift' AND via_meta->>'memo' = '${MEMO}'`)).toBe('2');
    expect(booksOf(old.url)).toEqual(before);
  });

  it('finishes, with the same balances, stock and number of rows; running it again changes nothing', () => {
    expect(upgrade().output).toContain(`migrate resolve --rolled-back ${LEDGER}`);
    expect(runOn(old.url, 'npx', ['prisma', 'migrate', 'resolve', '--rolled-back', LEDGER]).status).toBe(0);
    for (const time of ['first', 'second']) {
      const r = upgrade();
      expect(r.status, `${time}: ${r.output}`).toBe(0);
      expect(booksOf(old.url)).toEqual(before);
    }
    expect(one(`SELECT memo_number, script, status, source, row_count FROM repair_approvals`)).toBe(`${MEMO}|place-stock-drift|Pending|upgrade|2`);
    expect(one(`SELECT c."accountNumber", p."accountNumber" FROM accounts c JOIN accounts p ON p.id = c."parentId" WHERE c."accountNumber" IN ('5.12', '6.41') ORDER BY 1`)).toBe('5.12|5\n6.41|6');
  }, TIMEOUT);

  it('the account check fails while cost of sales is on a group, and passes after it is mapped to 5.1', () => {
    const check = () => node('prisma/pre-upgrade/check-accounts.mjs');
    const failed = check();
    expect(failed.status).toBe(1);
    expect(failed.output).toContain('petakan ke 5.1 Harga Pokok Penjualan');
    one(`UPDATE system_account_mappings SET account_id = (SELECT id FROM accounts WHERE "accountNumber" = '5.1') WHERE role = 'COGS'`);
    const passed = check();
    expect(passed.status, passed.output).toBe(0);
  });

  it('a transfer settles found goods without a journal; only the count changes ledger and stock value, by the same amount', async () => {
    const pool = new Pool({ connectionString: old.url, max: 3 });
    const prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
    vi.doMock('../../lib/prisma', () => ({ prisma }));
    const { submitStockTransferInTx } = await import('../../services/stockTransfer');
    const { submitOpnameInTx } = await import('../../services/inventory/opnameSubmit');
    const { findInventoryGlDiffs, isInventoryGlBreak } = await import('../../services/inventory/inventoryGlCheck');
    const selisih = one(`SELECT id FROM warehouses WHERE code = 'SELISIH'`);
    const move = (itemId: string, fromWarehouseId: string, toWarehouseId: string, quantity: number) => prisma.$transaction(
      (tx) => submitStockTransferInTx(tx, { date: '2026-12-30', fromWarehouseId, toWarehouseId, items: [{ itemId, quantity }] } as never, V425.adminId));
    const inventory = () => one(`SELECT balance::numeric(18,2) FROM accounts WHERE "accountNumber" = '1.4.0'`);
    try {
      await move(V425.lost, selisih, V425.main, 10);
      await move(V425.over, V425.main, selisih, 4);
      expect(booksOf(old.url).accounts).toBe(before.accounts);
      expect(booksOf(old.url).stock).toBe(before.stock);

      await prisma.$transaction((tx) => submitOpnameInTx(tx, {
        date: '2026-12-31', warehouseId: selisih,
        items: [{ itemId: V425.over, actualStock: 0, expectedSystemStock: -6, reason: 'Selisih lama ditemukan saat hitung' }],
      } as never, V425.adminId));
      expect(inventory()).toBe('121200.00');
      expect(one(`SELECT stock_value::numeric(18,2) FROM inventory_items WHERE code = 'UJI-2'`)).toBe('11200.00');
      expect((await findInventoryGlDiffs(prisma as never)).accounts.filter(isInventoryGlBreak)).toEqual([]);
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  }, TIMEOUT);
});

d('an empty database', () => {
  it('goes through the same path, twice', () => {
    fresh.create();
    for (const time of ['first', 'second']) {
      const r = upgrade(fresh.url);
      expect(r.status, `${time}: ${r.output}`).toBe(0);
    }
    expect(psql(fresh.url, 'SELECT COUNT(*) FROM _prisma_migrations WHERE finished_at IS NULL')).toBe('0');
  }, TIMEOUT);

  it('stops when a loose SQL file fails, so that the app is not started', () => {
    psql(fresh.url, `DELETE FROM _loose_sql_migrations WHERE filename = '20261231200000_orphan_expense_parents.sql'`);
    psql(fresh.url, 'ALTER TABLE accounts RENAME TO accounts_hidden');
    const r = upgrade(fresh.url);
    expect(r.status).toBe(1);
    expect(r.output).toContain('Migrasi SQL lepas gagal');
    expect(r.output).not.toContain('Database siap');
  }, TIMEOUT);

  it('is the only thing every way to start the app relies on', () => {
    for (const file of ['deploy.sh', 'docker-entrypoint.sh', 'docker-app-entrypoint.sh']) {
      const script = readFileSync(join(SERVER_DIR, '..', file), 'utf8');
      expect(script, file).toContain('prisma/upgrade-database.mjs');
      expect(script, file).not.toMatch(/^[^#]*(migrate deploy|apply-loose-sql)/m);
    }
  });
});
