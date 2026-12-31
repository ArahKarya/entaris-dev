/**
 * Items whose total stock differs from the sum of their warehouses. The value ledger migration refuses
 * to run while one is left; place-stock-drift.mjs puts the difference in the warehouse "Gudang Selisih".
 */
import { createHash } from 'node:crypto';

export const VALUE_LEDGER_MIGRATION = '20261112200000_inventory_value_ledger';

/** audit_trail.action of one placed item; importApprovals.mjs reads the rows back after the upgrade. */
export const PLACE_DRIFT_ACTION = 'pre-upgrade-stock-drift';

export async function findDrift(client) {
  const { rows } = await client.query(`
    SELECT i.id, i.code, i.name, i.unit, i.current_stock::text AS "itemQty", COALESCE(w.qty, 0)::text AS "warehouseQty",
           (i.current_stock - COALESCE(w.qty, 0))::numeric(20,3)::text AS drift,
           ROUND((i.current_stock - COALESCE(w.qty, 0)) * i.average_cost, 2)::text AS value
      FROM inventory_items i
      LEFT JOIN (SELECT item_id, SUM(current_stock) AS qty FROM inventory_stocks GROUP BY item_id) w ON w.item_id = i.id
     WHERE i.current_stock <> COALESCE(w.qty, 0)
     ORDER BY i.code`);
  return rows;
}

/** Stands for exactly these items and quantities: what the memo approves. */
export function driftHash(rows) {
  const lines = rows.map((r) => `${r.id}|${r.code}|${r.drift}`).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

export const driftLine = (r) => `${r.code} ${r.name}: total ${r.itemQty}, di gudang ${r.warehouseQty}, selisih ${r.drift} ${r.unit} (nilai Rp ${r.value})`;
