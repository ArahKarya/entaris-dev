// Assets disposed of before disposals were posted for which nothing is left to journal, by a decision `accept` of
// e11-fixed-asset-register (step 12, number 36). Without that decision such an asset counts as still being in the
// ledger, so the list of the assets that really are there could never equal it (number 35).
import type { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import type { Day } from '../ledger/ledgerQueries';
import { loadRepairDecisions } from '../repair/repairDecisions';

/** The script that writes the decisions, and its key of an asset. */
export const FIXED_ASSET_SCRIPT = 'e11-fixed-asset-register';
export const ASSET_KEY = 'ASSET-';

/** Causes of the plan rows that offer the decision; they are stored with it. */
export const NOT_IN_LEDGER = 'not-in-ledger';
export const JOURNALLED_BY_HAND = 'journalled-by-hand';

export type SettledDisposal =
  /** Gone before the cut-over date and never in the opening balance. Depreciation posted for it is in the ledger. */
  | { cause: typeof NOT_IN_LEDGER }
  /**
   * In the ledger until this manual journal took its cost and accumulated depreciation off. `openingAccumulated`:
   * what the opening balance held of the latter, which an unconfirmed asset does not store.
   */
  | { cause: typeof JOURNALLED_BY_HAND; journalId: string; entryNumber: string; day: Day; openingAccumulated: string };

/** Which of the assets are settled. A manual journal that was cancelled or reversed since settles nothing. */
export async function settledDisposals(tx: Prisma.TransactionClient, assetIds: readonly string[]): Promise<ReadonlyMap<string, SettledDisposal>> {
  if (assetIds.length === 0) return new Map();
  const decisions = await loadRepairDecisions(tx, FIXED_ASSET_SCRIPT, { unfinished: 'ignore' });
  const accepted = assetIds.flatMap((id) => {
    const found = decisions.get(`${ASSET_KEY}${id}`);
    return found?.decision === 'accept' ? [{ id, cause: found.detail.cause, entryNumber: String(found.detail.journal ?? ''), openingAccumulated: String(found.detail.opening_accumulated ?? '0') }] : [];
  });
  const numbers = accepted.filter((a) => a.cause === JOURNALLED_BY_HAND).map((a) => a.entryNumber);
  const journals = numbers.length === 0 ? [] : await tx.journalEntry.findMany({
    where: { entryNumber: { in: numbers }, status: 'Submitted', reversedById: null }, select: { id: true, entryNumber: true, date: true },
  });
  const byNumber = new Map(journals.map((j) => [j.entryNumber, j]));
  return new Map(accepted.flatMap(({ id, cause, entryNumber, openingAccumulated }): [string, SettledDisposal][] => {
    if (cause === NOT_IN_LEDGER) return [[id, { cause }]];
    const journal = byNumber.get(entryNumber);
    return cause === JOURNALLED_BY_HAND && journal ? [[id, { cause, journalId: journal.id, entryNumber, day: businessDayOf(journal.date), openingAccumulated }]] : [];
  }));
}
