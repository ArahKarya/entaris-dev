import type { CloseCheck } from '../fiscalYearCloseTypes';

export interface LaneChecks {
  /** On the year-close checklist, and through it also on the month-end check. */
  yearClose: readonly CloseCheck[];
  /** On the month-end check only; always severity 'warn'. */
  monthEnd: readonly CloseCheck[];
}
