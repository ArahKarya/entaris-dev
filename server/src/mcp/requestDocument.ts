// The document an approved AIRA request ended in, which takes over the files attached to the request
// (services/requestAttachments.ts).

import { getTool } from '../ai/registry';
import type { AttachmentRefType } from '../services/attachmentAccess';
import { handOnFromCall } from '../services/requestAttachments';
import type { AttachmentRef } from '../services/transactionAttachments';
import { pickRef, type QueuedToolPayload } from './queue';
import { documentRequestOf } from './resultFormat';

/** Path of a tool's route -> the document it is about: `:id` right after the path, or a new one. */
const DOCUMENT_PATHS: ReadonlyArray<[path: string, type: AttachmentRefType]> = [
  ['/api/payments', 'payment'],
  ['/api/journals', 'journal'],
  ['/api/purchase/invoices', 'purchase_invoice'],
  ['/api/purchase/returns', 'purchase_return'],
  ['/api/purchase-orders', 'purchase_order'],
  ['/api/sales/invoices', 'sales_invoice'],
  ['/api/sales-returns', 'sales_return'],
  ['/api/sales-orders', 'sales_order'],
  ['/api/delivery-orders', 'delivery_order'],
  ['/api/goods-receipts', 'goods_receipt'],
  ['/api/quotations', 'quotation'],
  ['/api/proforma-invoices', 'proforma_invoice'],
  ['/api/stock-transfers', 'stock_transfer'],
  ['/api/stock-opname', 'stock_opname'],
  ['/api/inventory/production-runs', 'production_run'],
  ['/api/fixed-assets', 'fixed_asset'],
];

const ref = (type: AttachmentRefType, id: unknown): AttachmentRef | null => (typeof id === 'string' && id ? { type, id } : null);

/** The columns of a paid payment request: the Payment of one that pays an invoice owns its journal. */
interface PaidRequest { journalEntryId?: string | null; paymentId?: string | null }
interface PostedDraft { journals?: { journalEntryId: string }[] }

/** Tools whose document is not the one their path is about. An answer from the database may lack any part. */
const OTHER_DOCUMENTS: Readonly<Record<string, (answer: unknown) => AttachmentRef | null>> = {
  do_from_invoice: (a) => ref('delivery_order', pickRef(a).id),
  so_generate_do: (a) => ref('delivery_order', pickRef(a).id),
  prod_draft_post: (a) => ref('production_run', pickRef(a).id),
  payreq_pay: (a) => {
    const { journalEntryId, paymentId } = (a ?? {}) as PaidRequest;
    return ref('journal', journalEntryId) ?? ref('payment', paymentId);
  },
  // One journal per row; the receipt of a row belongs on the row itself.
  kas_draft_posting: (a) => {
    const { journals } = (a ?? {}) as PostedDraft;
    return journals?.length === 1 ? ref('journal', journals[0].journalEntryId) : null;
  },
};

/** The document an AIRA request ended in, from its tool, arguments and the answer of the route. */
export function documentOfCall(tool: string, args: Record<string, unknown>, answer: unknown): AttachmentRef | null {
  const request = documentRequestOf(answer);
  if (request) return { type: 'approval_request', id: request };
  if (Object.hasOwn(OTHER_DOCUMENTS, tool)) return OTHER_DOCUMENTS[tool](answer);
  const [method, path = ''] = (getTool(tool)?.handler ?? '').split(' ');
  const [base, type] = DOCUMENT_PATHS.find(([p]) => path === p || path.startsWith(`${p}/`)) ?? [];
  if (!base || !type) return null;
  if (path === base) return method === 'POST' ? ref(type, pickRef(answer).id) : null;
  return path === `${base}/:id` || path.startsWith(`${base}/:id/`) ? ref(type, args.id) : null;
}

/** Hands the files of an AIRA request on, after `answer` told what its call recorded. Never throws. */
export const handOnRequestFiles = (requestId: string, call: Partial<QueuedToolPayload> | null, answer: unknown): Promise<void> =>
  handOnFromCall(requestId, () => (call?.tool ? documentOfCall(call.tool, call.args ?? {}, answer) : null));
