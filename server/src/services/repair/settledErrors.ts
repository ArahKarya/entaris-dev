// Which settlements of the old COGS queue took a part of an error along (plan step 11 PR-11.I1 with 11.I3 and
// 11.S4). e11-cogs-queue-legacy settles at the average of that moment, so an error in it went to COGS in
// part. One corrected at that moment, whose correction was undone later, was not in it. Reads only.
import { findRepairSettlements, type RepairSettlement } from '../inventory/legacyCogsQueue';
import type { Tx } from './repairPlan';

/** A correction by a repair script that was in force for a while, `id` as in its source key. */
interface UndoneCorrection {
  id: string;
  from: Date;
  until: Date;
}

async function undoneCorrections(tx: Tx, script: string): Promise<UndoneCorrection[]> {
  const journals = await tx.journalEntry.findMany({
    where: { sourceKey: { startsWith: `REPAIR:${script}:` }, status: 'Cancelled', cancelledAt: { not: null } }, select: { sourceKey: true, createdAt: true, cancelledAt: true },
  });
  return journals.map(({ sourceKey, createdAt, cancelledAt }) => ({ id: sourceKey!.slice(sourceKey!.lastIndexOf(':') + 1), from: createdAt, until: cancelledAt! }));
}

/** The settlements of an item while an error was in its average, oldest first; `correctionId` is the id `script` corrects the error under. */
export type SettledErrors = (itemId: string, correctionId: string) => RepairSettlement[];

export async function loadSettledErrors(tx: Tx, script: string, itemIds: readonly string[]): Promise<SettledErrors> {
  const settlements = await findRepairSettlements(tx, itemIds);
  const undone = settlements.length > 0 ? await undoneCorrections(tx, script) : [];
  return (itemId, correctionId) => {
    const corrected = undone.filter((c) => c.id === correctionId);
    return settlements.filter((s) => s.itemId === itemId && !corrected.some((c) => c.from < s.at && s.at < c.until));
  };
}
