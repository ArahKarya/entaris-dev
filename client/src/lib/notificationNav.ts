import { can, cap } from './permissions';

// Route for a clicked notification. Approvals go to /approvals for Admin/Accountant and for whoever
// decides the waiting request, otherwise to the module's approval tab. GA/EAM types map to /ga/*
// although the backend does not emit them yet.

export interface NotifItem {
  type: string;
  metadata?: any;
}

export function notificationLink(n: NotifItem, role: string | undefined): string | null {
  const meta = n.metadata ?? {};
  if (meta.link) return meta.link; // override eksplisit

  switch (n.type) {
    case 'approval_pending':
    case 'approval_approved':
    case 'approval_rejected':
    case 'approval_revision':
    case 'approval_failed':
    case 'approval_expired': {
      if (role === 'Admin' || role === 'Accountant' || (n.type === 'approval_pending' && cap('approval.decide') && can('approvals'))) return '/approvals';
      // Pengaju non-admin → ke modul (tab approval ada di sana).
      return meta.documentType === 'ProductionRun' ? '/inventory' : '/purchase';
    }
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
export function bellLink(n: NotifItem, role: string | undefined): string | null {
  return n.type === AIRA_SUMMARY_TYPE ? `/notifications?type=${AIRA_SUMMARY_TYPE}` : notificationLink(n, role);
}

export function currentUserRole(): string | undefined {
  try { return JSON.parse(localStorage.getItem('user') || 'null')?.role; } catch { return undefined; }
}
