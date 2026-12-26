/** Stock goods are billed from their Surat Jalan: the server refuses an Invoice made straight from such a line. */
export const hasStockLine = (items: readonly { inventoryItemId?: string | null }[] | null | undefined): boolean =>
  (items ?? []).some((item) => !!item.inventoryItemId);
