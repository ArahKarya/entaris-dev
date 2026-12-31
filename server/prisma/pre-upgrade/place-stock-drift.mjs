/**
 * Step before the upgrade from v4.2.5: gives stock that no warehouse holds a warehouse, "Gudang Selisih".
 * Only the warehouse row changes: the item total, its value and the ledger stay. No journal. When the
 * warehouses hold more than the item total, the quantity there is negative.
 * After the upgrade the goods are settled on screen: found ones by a stock transfer out of Gudang Selisih,
 * a negative quantity by a transfer into it, missing ones by a stock count of that warehouse.
 *
 * Usage (from server/, DATABASE_URL set, app stopped for --apply):
 *   node prisma/pre-upgrade/place-stock-drift.mjs                      lists the items and the hash, writes nothing
 *   node prisma/pre-upgrade/place-stock-drift.mjs --apply --memo <number> --approved-by <username> --hash <hash>
 * --approved-by is an active Super Admin; --hash is the hash of the approved list, 12 characters or more.
 * One audit_trail row per item. Runs on the v4.2.5 schema, so it uses plain SQL and no Prisma.
 */
import { randomUUID } from 'node:crypto';
import { inTransaction, migrationApplied, migrationFailed, runMain, withClient } from './lib/connection.mjs';
import { PLACE_DRIFT_ACTION, VALUE_LEDGER_MIGRATION, driftHash, driftLine, findDrift } from './lib/drift.mjs';

const WAREHOUSE = { code: 'SELISIH', name: 'Gudang Selisih' };
const HASH_MIN = 12;
const VALUE_FLAGS = ['--memo', '--approved-by', '--hash'];
const NOW = `timezone('UTC', clock_timestamp())`;

function parseArgs(argv) {
  let apply = false;
  let values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--apply') {
      apply = true;
    } else if (VALUE_FLAGS.includes(flag)) {
      i += 1;
      const value = argv[i]?.trim();
      if (!value || value.startsWith('--')) throw new Error(`${flag} butuh isian.`);
      values = { ...values, [flag]: value };
    } else {
      throw new Error(`Pilihan tidak dikenal: ${flag}`);
    }
  }
  const missing = VALUE_FLAGS.filter((flag) => !values[flag]);
  if (apply && missing.length > 0) throw new Error(`--apply butuh ${missing.join(', ')}. Tidak ada yang diubah.`);
  if (apply && values['--hash'].length < HASH_MIN) throw new Error(`--hash butuh sedikitnya ${HASH_MIN} karakter pertama dari hash daftar.`);
  return { apply, memo: values['--memo'], approvedBy: values['--approved-by'], hash: values['--hash']?.toLowerCase() };
}

async function superAdmin(client, username) {
  const { rows } = await client.query(
    `SELECT u.id, u.username, u.full_name AS "fullName" FROM users u JOIN roles r ON r.key = u.role
      WHERE u.username = $1 AND u.is_active AND r.is_active AND r.is_super_admin`, [username],
  );
  if (rows.length === 0) throw new Error(`--approved-by ${username} bukan username Super Admin yang aktif. Tidak ada yang diubah.`);
  return rows[0];
}

/** The id of Gudang Selisih; made when it is not there. */
async function driftWarehouse(client) {
  const { rows } = await client.query('SELECT id, name, is_active FROM warehouses WHERE code = $1', [WAREHOUSE.code]);
  if (rows.length === 0) {
    const id = randomUUID();
    await client.query(
      `INSERT INTO warehouses (id, code, name, description, is_active, is_default, sort_order, created_at, updated_at)
       VALUES ($1, $2, $3, 'Stok yang belum ada di gudang mana pun saat upgrade. Kosongkan lewat pindah gudang atau stok opname.', true, false, 999, ${NOW}, ${NOW})`,
      [id, WAREHOUSE.code, WAREHOUSE.name],
    );
    return id;
  }
  if (rows[0].name !== WAREHOUSE.name || !rows[0].is_active) {
    throw new Error(`Kode gudang ${WAREHOUSE.code} sudah dipakai "${rows[0].name}" atau nonaktif. Ganti kodenya dulu. Tidak ada yang diubah.`);
  }
  return rows[0].id;
}

async function placeItem(client, row, { warehouseId, approver, viaMeta }) {
  await client.query(
    `INSERT INTO inventory_stocks (id, item_id, warehouse_id, current_stock, created_at, updated_at)
     VALUES ($1, $2, $3, $4, ${NOW}, ${NOW})
     ON CONFLICT (item_id, warehouse_id) DO UPDATE SET current_stock = inventory_stocks.current_stock + EXCLUDED.current_stock, updated_at = EXCLUDED.updated_at`,
    [randomUUID(), row.id, warehouseId, row.drift],
  );
  await client.query(
    `INSERT INTO audit_trail (id, user_id, action, entity_type, entity_id, old_values, new_values, via, via_meta, created_at)
     VALUES ($1, $2, $3, 'InventoryItem', $4, $5, $6, 'repair', $7, ${NOW})`,
    [
      randomUUID(), approver.id, PLACE_DRIFT_ACTION, row.id,
      JSON.stringify({ code: row.code, name: row.name, unit: row.unit, currentStock: row.itemQty, warehouseQty: row.warehouseQty }),
      JSON.stringify({ warehouse: WAREHOUSE.name, quantity: row.drift, value: row.value }),
      JSON.stringify(viaMeta),
    ],
  );
}

async function apply(client, { memo, approvedBy, hash }) {
  return inTransaction(client, async () => {
    const approver = await superAdmin(client, approvedBy);
    await client.query('LOCK TABLE inventory_items, inventory_stocks IN SHARE ROW EXCLUSIVE MODE');
    const rows = await findDrift(client);
    if (rows.length === 0) return 0;
    const listHash = driftHash(rows);
    if (!listHash.startsWith(hash)) throw new Error('Daftar selisih sudah berubah sejak disetujui. Buat daftar dan persetujuan baru. Tidak ada yang diubah.');
    const warehouseId = await driftWarehouse(client);
    const viaMeta = { script: 'place-stock-drift', memo, approvedBy: approver.fullName, listHash };
    for (const row of rows) await placeItem(client, row, { warehouseId, approver, viaMeta });
    const left = await findDrift(client);
    if (left.length > 0) throw new Error(`Masih ada selisih pada ${left.map((r) => r.code).join(', ')}. Tidak ada yang diubah.`);
    return rows.length;
  });
}

async function report(client) {
  const rows = await findDrift(client);
  console.log(`HANYA MEMBACA: ${rows.length} barang yang total stoknya berbeda dengan jumlah di gudang.`);
  for (const row of rows) console.log(`  ${driftLine(row)}`);
  if (rows.length === 0) return;
  console.log(`Hash daftar: ${driftHash(rows)}`);
  console.log('Setelah daftar ini disetujui dengan nomor memo dan aplikasi dihentikan, jalankan:');
  console.log(`  node prisma/pre-upgrade/place-stock-drift.mjs --apply --memo <nomor memo> --approved-by <username Super Admin> --hash ${driftHash(rows).slice(0, HASH_MIN)}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  await withClient(async (client) => {
    if (await migrationApplied(client, VALUE_LEDGER_MIGRATION)) {
      throw new Error('Buku nilai stok sudah terpasang di database ini. Selesaikan selisih lewat stok opname.');
    }
    if (!options.apply) return report(client);
    const placed = await apply(client, options);
    console.log(placed === 0 ? 'Tidak ada selisih, tidak ada yang diubah.' : `SELESAI: ${placed} barang dicatat di ${WAREHOUSE.name}. Tidak ada jurnal dan nilai stok tidak berubah.`);
    if (await migrationFailed(client, VALUE_LEDGER_MIGRATION)) {
      console.log(`Migrasi yang tadi berhenti perlu ditandai dulu: npx prisma migrate resolve --rolled-back ${VALUE_LEDGER_MIGRATION}`);
    }
  });
}

runMain(main);
