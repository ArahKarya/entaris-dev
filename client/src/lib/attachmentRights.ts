import { can } from './permissions';

/** Module right that lets a user add or delete files, per document type. Mirrors the server's services/attachmentAccess.ts. */
const EDIT_MODULES: Record<string, readonly string[]> = {
  // The files of a deposit payment are also managed from its deposit module; the server knows which one it is.
  payment: ['payment', 'customer_deposit', 'vendor_deposit'],
  journal: ['journal'],
  purchase_invoice: ['purchase_invoice'],
  sales_invoice: ['sales_invoice'],
  sales_order: ['sales_order'],
  delivery_order: ['delivery_order'],
  goods_receipt: ['goods_receipt'],
  cash_book_draft_row: ['journal'],
};

export const canEditAttachments = (referenceType: string): boolean =>
  (EDIT_MODULES[referenceType] ?? []).some((module) => can(module, 'edit'));
