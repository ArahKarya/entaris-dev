import { can } from './permissions';
import { canOpen } from './routeAccess';

// Route for a clicked notification. Approvals open the request itself on /approvals, or on the module's
// approval tab for whoever has no right on that page. GA/EAM types map to /ga/* although the backend
// does not emit them yet.

export interface NotifItem {
  type: string;
  metadata?: any;
}

/** The approval tab of the module a request belongs to, opened on the request; there it can be edited and sent in again. */
export function moduleApprovalLink(documentType: string | undefined, requestId?: string): string {
  const page = documentType?.startsWith('ProductionRun') ? '/inventory?tab=production&view=approval' : '/purchase?tab=approval';
  return requestId ? `${page}&request=${encodeURIComponent(requestId)}` : page;
}

/** The number a request carries when it was made by posting a production draft (server: productionRunDraft.ts). */
const FROM_DRAFT = /^Data Produksi DPR-/;

/**
 * Where a requester corrects a request that came back and has no form of its own to send it in again: the
 * Purchase Order itself, or the production draft the request was made from.
 */
export function correctionLink(
  request: { documentType: string; documentId: string | null; documentNumber: string | null; status: string },
): { to: string; label: 'openPurchaseOrder' | 'openProductionDraft' } | null {
  const { documentType, documentId, documentNumber, status } = request;
  if (documentType === 'PurchaseOrder' && documentId && (status === 'NeedsRevision' || status === 'Rejected')) {
    const to = `/purchase-orders?po=${encodeURIComponent(documentId)}`;
    return canOpen(to) ? { to, label: 'openPurchaseOrder' } : null;
  }
  // Sent back or rejected, the request is closed as Rejected and the draft can be edited again.
  if (documentType === 'ProductionRun' && status === 'Rejected' && FROM_DRAFT.test(documentNumber ?? '')) {
    const to = '/inventory?tab=production&view=draft';
    return canOpen(to) && can('production', 'view') ? { to, label: 'openProductionDraft' } : null;
  }
  return null;
}

export function notificationLink(n: NotifItem): string | null {
  const meta = n.metadata ?? {};
  if (meta.link) return meta.link; // override eksplisit

  switch (n.type) {
    case 'approval_pending':
    case 'approval_approved':
    case 'approval_rejected':
    case 'approval_revision':
    case 'approval_failed':
    case 'approval_expired':
      if (!canOpen('/approvals')) return moduleApprovalLink(meta.documentType, meta.requestId);
      return meta.requestId ? `/approvals?request=${encodeURIComponent(meta.requestId)}` : '/approvals';
    // Only on /approvals does the requester find Jalankan, whatever their role.
    case 'approval_confirm':
      return meta.requestId ? `/approvals?request=${encodeURIComponent(meta.requestId)}` : '/approvals';
    case 'invoice_overdue':
      return meta.invoiceType === 'purchase' ? '/purchase' : '/sales';
    case 'low_stock':
      return '/inventory';
    case 'quotation_expiring':
      return '/quotations';
    case 'payment_request_pending':
    case 'payment_request_approved':
    case 'payment_request_rejected':
    case 'payment_request_revision':
    case 'payment_request_paid':
    case 'payment_request_cancelled':
    case 'payment_request_settlement_due':
      return meta.paymentRequestId ? `/payment-requests/${encodeURIComponent(meta.paymentRequestId)}` : '/payment-requests';
    case 'cash_book_draft':
      return meta.draftId ? `/cash-book-drafts/${encodeURIComponent(meta.draftId)}` : '/cash-book-drafts';
    case 'guarantee_due':
      return '/project-guarantees';
    case 'po_overdue':
      return meta.purchaseOrderId ? `/purchase-orders?po=${encodeURIComponent(meta.purchaseOrderId)}` : '/purchase-orders';

    // GA / EAM
    case 'wo_overdue':
    case 'wo_assigned':
    case 'wo_completed':
      return '/ga/maintenance';
    case 'mr_pending':
    case 'mr_approved':
    case 'mr_rejected':
      return '/ga/material-requests';
    case 'calibration_due':
      return '/ga/equipment';
    case 'document_expiring':
      return '/ga/documents';
    case 'rental_expiring':
      return '/ga/building';
    default:
      return null;
  }
}

/** Many lines: read in full on the notifications page, which then links to the call history. */
export const AIRA_SUMMARY_TYPE = 'aira_daily_summary';

/** The bell shows two lines of a message, so the daily summary opens its full text first. */
export function bellLink(n: NotifItem): string | null {
  return n.type === AIRA_SUMMARY_TYPE ? `/notifications?type=${AIRA_SUMMARY_TYPE}` : notificationLink(n);
}
