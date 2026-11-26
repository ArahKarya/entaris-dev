/** Types and helpers of the valued stock card (ItemStockCardSheet, GET /inventory/items/:id/stock-card). */

export interface StockCardRow {
  id: string;
  date: string;
  movementNumber: string;
  movementType: string;
  warehouse: { id: string; code: string; name: string } | null;
  referenceType: string | null;
  referenceId: string | null;
  referenceNumber: string | null;
  notes: string | null;
  /** Signed quantity the movement moved. */
  qty: number;
  /** Signed value the movement moved on the item's book. */
  valueDelta: number;
  unitCost: number;
  balanceQty: number;
  /** Null on a warehouse card or before the item's opening value. */
  balanceValue: number | null;
}

export interface StockCardResponse {
  item: { id: string; code: string; name: string; unit: string };
  warehouseId: string | null;
  from: string;
  to: string;
  valueAvailableFrom: string | null;
  opening: { qty: number; value: number | null };
  closing: { qty: number; value: number | null };
  rows: StockCardRow[];
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Default range: the 1st of this month to today, as local calendar dates (YYYY-MM-DD). */
export function defaultStockCardRange(now: Date = new Date()): { from: string; to: string } {
  const month = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
  return { from: `${month}-01`, to: `${month}-${pad(now.getDate())}` };
}
