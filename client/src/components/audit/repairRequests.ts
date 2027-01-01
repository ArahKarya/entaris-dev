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

/** ISO time as stored by an undo or close request (its run's start). */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/**
 * A code of a repair row (step, cause, decision, setting) as a reader sees it: its label when the screen knows it,
 * else the code with spaces. Document numbers and other text pass unchanged.
 */
export function readableCode(code: string, label: (key: string, fallback: string) => string, time: (iso: string) => string): string {
  if (ISO_TIME.test(code)) return time(code);
  if (!/^[A-Za-z][A-Za-z_-]*$/.test(code) || !/[-_]|^[a-z]+$/.test(code)) return code;
  return label(`approvals.codes.${code}`, code.replace(/[-_]+/g, ' '));
}
