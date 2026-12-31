/** Which warehouses still need a count: the section "Selisih per Gudang" of the stock count page (rule 25). */
import type { Prisma } from '@prisma/client';

export interface WarehouseCountState {
  warehouseId: string;
  code: string;
  name: string;
  /** Our own items with stock in the warehouse that no posted count of it has a line for. */
  itemsNeverCounted: number;
  /** The same of goods Customers consigned to us. */
  consignedNeverCounted: number;
  /** Last count and open draft of our own goods. */
  lastCount: { id: string; opnameNumber: string; date: Date } | null;
  openDraft: { id: string; draftNumber: string } | null;
}

export async function countStateByWarehouse(db: Prisma.TransactionClient): Promise<WarehouseCountState[]> {
  const [warehouses, never] = await Promise.all([
    db.warehouse.findMany({
      where: { isActive: true }, orderBy: { code: 'asc' },
      select: {
        id: true, code: true, name: true,
        opnames: { where: { status: 'Submitted', ownerPartyId: null }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 1, select: { id: true, opnameNumber: true, date: true } },
        opnameDrafts: { where: { status: 'Draft', ownerPartyId: null }, take: 1, select: { id: true, draftNumber: true } },
      },
    }),
    db.$queryRaw<{ warehouse_id: string; own: number; consigned: number }[]>`
      SELECT s.warehouse_id,
        (COUNT(*) FILTER (WHERE i.consignment_owner_id IS NULL))::int AS own,
        (COUNT(*) FILTER (WHERE i.consignment_owner_id IS NOT NULL))::int AS consigned
      FROM inventory_stocks s JOIN inventory_items i ON i.id = s.item_id
      WHERE s.current_stock <> 0 AND NOT EXISTS (
        SELECT 1 FROM stock_opname_items l JOIN stock_opnames o ON o.id = l.stock_opname_id
        WHERE l.item_id = s.item_id AND COALESCE(l.warehouse_id, o.warehouse_id) = s.warehouse_id AND o.status = 'Submitted')
      GROUP BY s.warehouse_id`,
  ]);
  const neverIn = new Map(never.map((r) => [r.warehouse_id, r]));
  return warehouses.map(({ id, code, name, opnames, opnameDrafts }) => ({
    warehouseId: id, code, name, itemsNeverCounted: neverIn.get(id)?.own ?? 0, consignedNeverCounted: neverIn.get(id)?.consigned ?? 0, lastCount: opnames[0] ?? null, openDraft: opnameDrafts[0] ?? null,
  }));
}
