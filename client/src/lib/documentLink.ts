/** The page where a document is seen, or its list searched on the number. */
import { can } from './permissions';
import { canOpen } from './routeAccess';

export interface DocumentRef {
  /** The Prisma model name, or a kind of the close checklist. */
  type: string;
  id: string;
  number: string;
}

const searched = (path: string) => (doc: DocumentRef) => `${path}${path.includes('?') ? '&' : '?'}q=${encodeURIComponent(doc.number)}`;
const opened = (path: string) => (doc: DocumentRef) => `${path}${encodeURIComponent(doc.id)}`;

const LINKS: Readonly<Record<string, (doc: DocumentRef) => string>> = {
  JournalEntry: searched('/gl'),
  SalesInvoice: searched('/sales'),
  PurchaseInvoice: searched('/purchase'),
  Payment: searched('/payments'),
  VendorDepositApplication: searched('/vendor-deposits'),
  CustomerDepositApplication: searched('/customer-deposits'),
  DeliveryOrder: searched('/delivery-orders'),
  GoodsReceipt: searched('/goods-receipts'),
  SalesReturn: searched('/sales-returns'),
  PurchaseReturn: searched('/purchase-returns'),
  StockTransfer: searched('/stock-transfers'),
  StockOpname: searched('/stock-opname'),
  StockOpnameDraft: opened('/stock-opname?tab=drafts&draft='),
  StockMovement: searched('/inventory?tab=movements'),
  ProductionRun: searched('/inventory?tab=production&view=data'),
  ProductionRunDraft: () => '/inventory?tab=production&view=draft',
  FixedAsset: searched('/fixed-assets'),
  DepreciationEntry: searched('/fixed-assets'),
  ProjectGuarantee: searched('/project-guarantees'),
  ProjectGuaranteeSettlement: searched('/project-guarantees'),
  CashBookDraft: opened('/cash-book-drafts/'),
  PaymentRequest: opened('/payment-requests/'),
  GaMaterialRequest: searched('/ga/material-requests'),
  GaVehicleServiceLog: searched('/ga/vehicle'),
  GaVehicleTax: searched('/ga/vehicle'),
  RecurringTemplate: () => '/recurring',
};

/** null for a kind without a page. */
export const documentLink = (doc: DocumentRef): string | null => LINKS[doc.type]?.(doc) ?? null;

/** `documentLink` for the signed-in user: null as well when the page is not theirs to open. */
export function openableDocumentLink(doc: DocumentRef): string | null {
  // The production tab is closed without this module, though the page itself opens.
  if (doc.type.startsWith('ProductionRun') && !can('production', 'view')) return null;
  const href = documentLink(doc);
  return href && canOpen(href) ? href : null;
}
