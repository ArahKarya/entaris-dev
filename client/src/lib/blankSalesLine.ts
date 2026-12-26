/** A new line of these forms starts with this quantity, so another one was typed by the user. */
export const DEFAULT_LINE_QUANTITY = 1;

export interface SalesLineEntry {
  itemName: string;
  inventoryItemId: string;
  serviceItemId?: string;
  itemType?: 'product' | 'service';
  description?: string | null;
  quantity: number;
  unit: string;
  rate?: number;
  discount?: number;
  taxPct?: number;
  pphPct?: number;
}

/**
 * A line of a delivery order, quotation or proforma that is still as it was added, or emptied again.
 * The unit counts too: with the starting quantity, "1 Ton" is a line whose item was forgotten.
 */
export function isBlankSalesLine(line: SalesLineEntry): boolean {
  const startUnit = line.itemType === 'service' ? 'Jasa' : 'Kg';
  return !line.itemName.trim() && !line.inventoryItemId && !line.serviceItemId && !line.description?.trim()
    && [0, DEFAULT_LINE_QUANTITY].includes(Number(line.quantity) || 0)
    && (!line.unit || line.unit === startUnit)
    && [line.rate, line.discount, line.taxPct, line.pphPct].every((value) => !(Number(value) > 0));
}
