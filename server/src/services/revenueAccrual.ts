// Month-end accrual of deliveries without an Invoice (rule 13; plan section 1.4). Off while
// company_settings.delivery_accrual_from is empty. Until lane L6 fills it, nothing is accrued.
import type { Prisma, PrismaClient } from '@prisma/client';
import type { SystemAccountRole } from '../types/systemAccounts';

type Tx = Prisma.TransactionClient;

export const ACCRUAL_ROLE = 'UNBILLED_RECEIVABLE' as const satisfies SystemAccountRole;

/** The only reasons a month cannot be accrued, and so cannot be locked. */
export const ACCRUAL_REFUSAL_CODES = ['DO_PRICE_MISSING', 'DO_VAT_MISSING', 'DO_COST_PENDING', 'ACCRUAL_STALE', 'FISCAL_YEAR_MISSING'] as const;
export type AccrualRefusalCode = (typeof ACCRUAL_REFUSAL_CODES)[number];

export interface AccrualRefusal {
  code: AccrualRefusalCode;
  /** null for FISCAL_YEAR_MISSING, which is about the month. */
  deliveryOrderId: string | null;
  doNumber: string | null;
  message: string;
}

/**
 * Fixed numbers of an accrual pair, so a run takes no journal number lock. Outside the families
 * JV-<note> and JV-COGS-<note>: voiding the cost of a note never catches them. `month` = YYYY-MM.
 */
export function accrualJournalNumbers(doNumber: string, month: string, seq: number): { accrual: string; reversal: string } {
  const accrual = `JV-AKR-${doNumber}-${month.replace('-', '')}-${seq}`;
  return { accrual, reversal: `${accrual}-B` };
}

/**
 * Brings the accrual pairs of the notes in line after a change dated `fromDay`, in months that can still be
 * posted. `byPerson`: a person's document, which may use the correction window of a reopened year. Stub (L6): no-op.
 */
export async function refreshDeliveryAccrualInTx(
  _tx: Tx, _noteIds: readonly string[], _opts: { fromDay: string; byPerson: boolean; actorId: string },
): Promise<void> {}

/** Accrues `month` (YYYY-MM) in batches, each its own transaction. Never call it inside one. Stub (L6). */
export async function runMonthAccrual(_prisma: PrismaClient, _month: string, _opts: { actorId: string }): Promise<{ posted: number; refused: AccrualRefusal[] }> {
  return { posted: 0, refused: [] };
}

/** What still keeps `month` from being locked; reads only, for the lock and the year close. Stub (L6): nothing. */
export async function checkMonthAccrual(_tx: Tx, _month: string): Promise<AccrualRefusal[]> {
  return [];
}
