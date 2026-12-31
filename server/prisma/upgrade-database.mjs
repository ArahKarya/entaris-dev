/**
 * The one way a database gets to this version, from v4.2.5 or from an earlier start of this one. deploy.sh and both
 * container entrypoints call it before they start the app, and do not start the app when it fails:
 *   1. stops, before anything is migrated, while stock and warehouses differ (the value ledger refuses that);
 *   2. prisma migrate deploy;
 *   3. the loose SQL files (apply-loose-sql.mjs);
 *   4. checks that no stock row was written without its value after the value ledger was set up;
 *   5. puts what the step before the upgrade did on Jejak Audit > Perbaikan Data;
 *   6. warns when an account a Surat Jalan posts to is no active detail account (no reason to stop: such a Surat
 *      Jalan is refused with a clear message).
 * Safe to run again: a second run changes nothing. It does not seed.
 *
 * Usage (from server/): node prisma/upgrade-database.mjs, or with -r dotenv/config to read .env.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inTransaction, migrationApplied, migrationFailed, runMain, tableExists, withClient } from './pre-upgrade/lib/connection.mjs';
import { VALUE_LEDGER_MIGRATION, driftLine, findDrift } from './pre-upgrade/lib/drift.mjs';
import { importApprovals } from './pre-upgrade/lib/importApprovals.mjs';
import { noteAccountProblems } from './pre-upgrade/lib/noteAccounts.mjs';

const PRISMA_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = dirname(PRISMA_DIR);

const log = (line) => console.log(`[UPGRADE] ${line}`);

function run(label, command, args) {
  log(label);
  const { status, error } = spawnSync(command, args, { cwd: SERVER_DIR, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) throw new Error(`${label} gagal, lihat pesan di atas. Aplikasi tidak dinyalakan.`);
}

async function assertStockPlaced(client) {
  if (await migrationApplied(client, VALUE_LEDGER_MIGRATION) || !(await tableExists(client, 'inventory_stocks'))) return;
  const rows = await findDrift(client);
  if (rows.length > 0) {
    for (const row of rows) log(driftLine(row));
    throw new Error(`${rows.length} barang total stoknya berbeda dengan jumlah di gudang. Belum ada yang diubah. `
      + 'Jalankan node prisma/pre-upgrade/place-stock-drift.mjs (lihat MIGRATION.md, bagian upgrade dari v4.2.5), lalu ulangi.');
  }
  if (await migrationFailed(client, VALUE_LEDGER_MIGRATION)) {
    throw new Error(`Migrasi ${VALUE_LEDGER_MIGRATION} pernah gagal. Jalankan npx prisma migrate resolve --rolled-back ${VALUE_LEDGER_MIGRATION}, lalu ulangi.`);
  }
}

/** Only an app of before the value ledger that still ran after the migration writes such a row. */
async function assertStockValued(client) {
  const { rows } = await client.query(
    `SELECT COUNT(*)::int AS c FROM stock_movements m
      WHERE NOT m.is_cancelled AND m.movement_type IN ('In', 'AdjustmentIn', 'Out', 'AdjustmentOut') AND m.value_delta = 0 AND m.total_value <> 0
        AND m.created_at AT TIME ZONE 'UTC' > (SELECT MAX(finished_at) FROM _prisma_migrations WHERE migration_name = $1)`, [VALUE_LEDGER_MIGRATION],
  );
  if (rows[0].c > 0) {
    throw new Error(`${rows[0].c} baris stok tanpa nilai tertulis setelah migrasi. Aplikasi tidak dinyalakan; hubungi akuntan atau pengembang.`);
  }
}

async function finish(client) {
  await assertStockValued(client);
  const imported = await importApprovals(client);
  if (imported > 0) log(`${imported} daftar perbaikan sebelum upgrade menunggu konfirmasi Super Admin di Jejak Audit > Perbaikan Data.`);
  const { rows } = await client.query('SELECT EXISTS (SELECT 1 FROM users) AS used');
  if (!rows[0].used) return;
  const problems = await inTransaction(client, () => noteAccountProblems(client), { readOnly: true });
  for (const line of problems) log(`PERIKSA: ${line}`);
}

runMain(async () => {
  await withClient(assertStockPlaced);
  run('Migrasi database', 'npx', ['prisma', 'migrate', 'deploy']);
  run('Migrasi SQL lepas', process.execPath, [join(PRISMA_DIR, 'apply-loose-sql.mjs')]);
  await withClient(finish);
  log('Database siap.');
});
