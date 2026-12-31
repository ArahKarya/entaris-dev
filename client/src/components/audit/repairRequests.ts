/** Data of the repair approvals (GET /audit-logs/repair-runs/approvals). */
import type { Paginated } from '@/components/shared';
import type { StatusTone } from '@/lib/status';

export const REPAIR_APPROVALS_ENDPOINT = '/audit-logs/repair-runs/approvals';

export type ApprovalStatus = 'Pending' | 'Approved' | 'Rejected' | 'Revoked' | 'Used' | 'Expired';

export interface RepairApproval {
  id: string;
  script: string;
  action: 'run' | 'undo' | 'close';
  status: ApprovalStatus;
  /** 'upgrade': a repair of the application upgrade, to be confirmed while Pending. */
  source: string;
  summary: string;
  rowCount: number;
  totalAmount: string | null;
  requestedBy: string;
  requestedAt: string;
  memoNumber: string | null;
  note: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  expiresAt: string | null;
}

export interface RepairManifest {
  rows?: { key: string; action: string; document?: string | null; amount?: string | null; decision?: string | null; detail?: string | null }[];
  omitted?: number;
  accounts?: { account: string; name: string; debit: string; credit: string }[];
}

export type RepairApprovalList = Paginated<RepairApproval>;
export type RepairApprovalDetail = RepairApproval & { manifest: RepairManifest | null };

export const isUnconfirmed = (a: RepairApproval): boolean => a.source === 'upgrade' && a.status === 'Pending';
export const statusKey = (a: RepairApproval): ApprovalStatus | 'unconfirmed' => (isUnconfirmed(a) ? 'unconfirmed' : a.status);

export const APPROVAL_TONE: Record<ApprovalStatus | 'unconfirmed', StatusTone> = {
  Pending: 'warning', unconfirmed: 'warning', Approved: 'info', Used: 'success', Rejected: 'danger', Revoked: 'neutral', Expired: 'neutral',
};
