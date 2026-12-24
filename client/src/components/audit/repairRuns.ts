/** Data of the repair history (GET /audit-logs/repair-runs), read-only. */
import { useTranslation } from 'react-i18next';
import type { AuditLogEntry } from '@/components/AuditLogDetailSheet';
import type { Paginated } from '@/components/shared';
import { formatNumber } from '@/lib/format';
import type { StatusTone } from '@/lib/status';

export const REPAIR_RUNS_ENDPOINT = '/audit-logs/repair-runs';

export type RepairRunStatus = 'completed' | 'failed' | 'interrupted';

export const RUN_STATUS_TONE: Record<RepairRunStatus, StatusTone> = { completed: 'success', failed: 'danger', interrupted: 'warning' };

export interface RepairRun {
  runId: string;
  script: string;
  startedAt: string;
  /** Null while the run has no end: it is running, or it stopped halfway. */
  endedAt: string | null;
  status: RepairRunStatus;
  operator: string;
  approvedBy: string;
  approvalRef: string;
  planHash: string;
  approvalHash: string;
  classes: Record<string, number>;
  /** Plan rows the run handled, also those a decision kept as they are; null while it has no end. */
  applied: number | null;
  undo: { at: string; operator: string; approvedBy: string; approvalRef: string; items: number; left: string[] } | null;
}

export interface LegacyRepair {
  script: string;
  action: string;
  rows: number;
  firstAt: string;
  lastAt: string;
  approvedBy: string[];
}

export interface RepairRunRow extends Pick<AuditLogEntry, 'id' | 'action' | 'entityType' | 'entityId' | 'oldValues' | 'newValues' | 'createdAt'> {
  part: 'item' | 'decision' | 'undo-item';
  rowKey: string | null;
  undoKind: string | null;
}

export type RepairRunList = Paginated<RepairRun> & { legacy: LegacyRepair[] };
export type RepairRunDetail = Paginated<RepairRunRow> & { run: RepairRun };

const CLASSES = ['repair', 'irreversible', 'review', 'closed-year', 'period-locked', 'no-fiscal-year', 'handled-elsewhere'] as const;

/** "Perbaikan 4 · Tahun tertutup 2", in the order of CLASSES. */
export function useClassSummary(): (classes: Record<string, number>) => string {
  const { t } = useTranslation('shell');
  return (classes) =>
    CLASSES.filter((c) => classes[c])
      .map((c) => `${t(`auditTrail.repairs.classes.${c}`)} ${formatNumber(classes[c])}`)
      .join(' · ') || '—';
}
