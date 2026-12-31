// The account role and the journal numbers of accrual pairs.
import type { SystemAccountRole } from '../../types/systemAccounts';

export const ACCRUAL_ROLE = 'UNBILLED_RECEIVABLE' as const satisfies SystemAccountRole;

/**
 * Fixed numbers of an accrual pair, so a run takes no journal number lock. Outside the families
 * JV-<note> and JV-COGS-<note>: voiding the cost of a note never catches them. `month` = YYYY-MM.
 */
export function accrualJournalNumbers(doNumber: string, month: string, seq: number): { accrual: string; reversal: string } {
  const accrual = `JV-AKR-${doNumber}-${month.replace('-', '')}-${seq}`;
  return { accrual, reversal: `${accrual}-B` };
}
