/** The screen where an open item of the close checklist or the month check is handled. */

interface LinkedItem {
  /** The id, or `<kind>:<id>`. */
  key: string;
  kind: string;
  /** The document number, some with a name after it ("FA-0001 Mesin giling"). */
  label: string;
}

const idOf = (item: LinkedItem): string => encodeURIComponent(item.key.split(':')[1] ?? item.key);
const numberOf = (item: LinkedItem): string => encodeURIComponent(item.label.split(' ')[0]);
const searched = (path: string) => (item: LinkedItem) => `${path}?q=${numberOf(item)}`;

const LINKS: Readonly<Record<string, (item: LinkedItem) => string>> = {
  JournalEntry: searched('/gl'),
  SalesInvoice: searched('/sales'),
  PurchaseInvoice: searched('/purchase'),
  Payment: searched('/payments'),
  DeliveryOrder: searched('/delivery-orders'),
  GoodsReceipt: searched('/goods-receipts'),
  StockTransfer: searched('/stock-transfers'),
  StockOpname: searched('/stock-opname'),
  StockOpnameDraft: (item) => `/stock-opname?tab=drafts&draft=${idOf(item)}`,
  DepreciationEntry: searched('/fixed-assets'),
  CashBookDraft: (item) => `/cash-book-drafts/${idOf(item)}`,
  PaymentRequest: (item) => `/payment-requests/${idOf(item)}`,
  ProductionRunDraft: () => '/inventory?tab=production&view=draft',
  RecurringTemplate: () => '/recurring',
};

export const closeCheckLink = (item: LinkedItem): string | null => LINKS[item.kind]?.(item) ?? null;
