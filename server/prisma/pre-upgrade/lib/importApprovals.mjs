/**
 * After the upgrade: puts every list place-stock-drift.mjs carried out on Jejak Audit > Perbaikan Data, where a
 * Super Admin confirms it (repair_approvals, source 'upgrade', Pending). Each list once, however often it runs.
 */
import { randomUUID } from 'node:crypto';
import { inTransaction } from './connection.mjs';
import { PLACE_DRIFT_ACTION } from './drift.mjs';

/** One row of the stored manifest, in the shape of scripts/repair/lib/approvalRequest.ts. */
const manifestRow = ({ entityId, before, after }) => ({
  key: entityId, action: 'assign', document: `${before.code} ${before.name}`, amount: after.value, detail: `${after.quantity} ${before.unit} ke ${after.warehouse}`,
});

async function placedLists(client) {
  const { rows } = await client.query(
    `SELECT a.via_meta->>'listHash' AS hash, MIN(a.via_meta->>'memo') AS memo, MIN(a.via_meta->>'approvedBy') AS "approvedBy", MIN(a.created_at) AS at,
            json_agg(json_build_object('entityId', a.entity_id, 'before', a.old_values, 'after', a.new_values) ORDER BY a.old_values->>'code') AS items
       FROM audit_trail a
      WHERE a.entity_type = 'InventoryItem' AND a.action = $1
        AND NOT EXISTS (SELECT 1 FROM repair_approvals r WHERE r.source = 'upgrade' AND r.approval_hash = a.via_meta->>'listHash')
      GROUP BY 1`, [PLACE_DRIFT_ACTION],
  );
  return rows;
}

/** Returns how many lists were put on the screen. */
export async function importApprovals(client) {
  return inTransaction(client, async () => {
    const lists = await placedLists(client);
    for (const { hash, memo, approvedBy, at, items } of lists) {
      const manifest = { rows: items.map(manifestRow), omitted: 0, accounts: [] };
      await client.query(
        `INSERT INTO repair_approvals (id, memo_number, script, action, plan_hash, approval_hash, row_count, total_amount, summary, manifest, status, source, requested_by, requested_at)
         VALUES ($1, $2, 'place-stock-drift', 'run', $3, $3, $4, 0, $5, $6, 'Pending', 'upgrade', $7, $8)`,
        [randomUUID(), memo, hash, items.length, `${items.length} barang dicatat di Gudang Selisih sebelum upgrade, tanpa jurnal. Memo disetujui ${approvedBy}.`, JSON.stringify(manifest), 'Petugas upgrade', at],
      );
    }
    return lists.length;
  });
}
