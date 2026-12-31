/** Which warehouses still need a count: the section "Selisih per Gudang" of the stock count page (rule 25). */
import type { Prisma } from '@prisma/client';

export interface WarehouseCountState {
  warehouseId: string;
  code: string;
  name: string;
  /** Items with stock in the warehouse that no posted count of it has a line for. */
  itemsNeverCounted: number;
  lastCount: { id: string; opnameNumber: string; date: Date } | null;
  openDraft: { id: string; draftNumber: string } | null;
}

export async function countStateByWarehouse(db: Prisma.TransactionClient): Promise<WarehouseCountState[]> {
  const [warehouses, never] = await Promise.all([
    db.warehouse.findMany({
      where: { isActive: true }, orderBy: { code: 'asc' },
      select: {
        id: true, code: true, name: true,
        opnames: { where: { status: 'Submitted' }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 1, select: { id: true, opnameNumber: true, date: true } },
        opnameDrafts: { where: { status: 'Draft' }, take: 1, select: { id: true, draftNumber: true } },
      },
    }),
    db.$queryRaw<{ warehouse_id: string; items: number }[]>`
      SELECT s.warehouse_id, COUNT(*)::int AS items FROM inventory_stocks s
      WHERE s.current_stock <> 0 AND NOT EXISTS (
        SELECT 1 FROM stock_opname_items l JOIN stock_opnames o ON o.id = l.stock_opname_id
        WHERE l.item_id = s.item_id AND COALESCE(l.warehouse_id, o.warehouse_id) = s.warehouse_id AND o.status = 'Submitted')
      GROUP BY s.warehouse_id`,
  ]);
  const neverIn = new Map(never.map((r) => [r.warehouse_id, r.items]));
  return warehouses.map(({ id, code, name, opnames, opnameDrafts }) => ({
    warehouseId: id, code, name, itemsNeverCounted: neverIn.get(id) ?? 0, lastCount: opnames[0] ?? null, openDraft: opnameDrafts[0] ?? null,
  }));
}
