import i18n from '@/i18n';
import type approvalsId from '@/locales/id/approvals.json';
import { formatDate, formatNumber, formatRupiah, EMPTY_VALUE } from '@/lib/format';

export type ComparisonValue = number | string | null;
export interface ComparisonRow {
  /** `comparison.rows.<key>`; `label` when absent or newer than this screen. */
  key?: string;
  label: string;
  before: ComparisonValue;
  after: ComparisonValue;
  kind: 'number' | 'currency' | 'percent' | 'text' | 'date';
  changed: boolean;
  note?: string;
}
export interface ComparisonSection { key?: string; title: string; rows: ComparisonRow[] }
export interface ApprovalComparison {
  title: string;
  targetNumber: string | null;
  targetType: 'ProductionRun' | 'PurchaseInvoice' | 'SalesInvoice' | 'DeliveryOrder';
  targetId: string | null;
  amountLabel: string;
  sections: ComparisonSection[];
}

export function formatComparisonValue(v: ComparisonValue, kind: ComparisonRow['kind']): string {
  if (v === null || v === '') return EMPTY_VALUE;
  // A day that is not known yet comes as words.
  if (kind === 'date' && /^\d{4}-\d{2}-\d{2}/.test(String(v))) return formatDate(v);
  if (kind === 'text' || kind === 'date') return String(v);
  if (kind === 'currency') return formatRupiah(v, { decimals: 0 });
  if (kind === 'percent') return `${formatNumber(v, { maxDecimals: 2 })}%`;
  return formatNumber(v, { maxDecimals: 3 });
}


type Texts = (typeof approvalsId)['comparison'];
const labelOr = (group: 'rows' | 'sections', key: string | undefined, fallback: string): string => {
  const path = `approvals:comparison.${group}.${key}`;
  return key && i18n.exists(path) ? i18n.t(path as `approvals:comparison.rows.${keyof Texts['rows']}`) : fallback;
};
export const rowLabel = (row: ComparisonRow): string => labelOr('rows', row.key, row.label);
export const sectionTitle = (section: ComparisonSection): string => labelOr('sections', section.key, section.title);
