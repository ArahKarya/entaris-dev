/** Module whose `view` right opens the list each gated record type comes from. */
const GATED_TYPES = {
  salesInvoices: 'sales_invoice',
  purchaseInvoices: 'purchase_invoice',
  payments: 'payment',
  journals: 'journal',
  salesOrders: 'sales_order',
  deliveryOrders: 'delivery_order',
  quotations: 'quotation',
  salesReturns: 'sales_return',
  purchaseOrders: 'purchase_order',
  goodsReceipts: 'goods_receipt',
  purchaseReturns: 'purchase_return',
} as const;

type GatedType = keyof typeof GATED_TYPES;

export type SearchScope = Record<'parties' | 'accounts' | 'items' | 'paymentRequests' | GatedType, boolean>;

/**
 * Decide which record types global search may return for the caller.
 * Mirrors the gates on each resource's own list endpoint (server/src/index.ts and
 * routes/inventory/index.ts): parties, COA and inventory items are mounted with requireWrite (GET open
 * to every user), the rest with requirePerm(module). Payment requests have no module gate either: every
 * user may search them, and the rows are limited to the ones on the caller's own tabs (listedWhere in
 * services/paymentRequestRules). A failing permission check denies (fail closed).
 */
export async function resolveSearchScope(
  canView: (module: string) => Promise<boolean>,
): Promise<SearchScope> {
  const safe = async (module: string): Promise<boolean> => {
    try {
      return await canView(module);
    } catch {
      return false;
    }
  };

  const gated = Object.fromEntries(
    await Promise.all(Object.entries(GATED_TYPES).map(async ([type, module]) => [type, await safe(module)] as const)),
  ) as Record<GatedType, boolean>;

  return { parties: true, accounts: true, items: true, paymentRequests: true, ...gated };
}
