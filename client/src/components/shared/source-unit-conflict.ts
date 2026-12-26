import { sameUnit } from '@/lib/purchaseOrderCalc';

/**
 * The stock unit when the source line (Sales Order or PO line) is in another unit, else ''. Such a line
 * cannot be corrected in the document made from it: its quantity counts against the source line.
 */
export function sourceUnitConflict(
  sourceUnit: string | null | undefined,
  inventoryItemId: string | null | undefined,
  stockItems: readonly { id: string; unit?: string | null }[] | null | undefined,
): string {
  const stockUnit = stockItems?.find((i) => i.id === inventoryItemId)?.unit ?? '';
  return sourceUnit && stockUnit && !sameUnit(sourceUnit, stockUnit) ? stockUnit : '';
}
