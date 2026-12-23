// How much of the value a finding put into stock never reached the ledger (plan step 11 PR-11.I3): that part
// sits in the difference between ledger and value book, which 11.I2 aligns. The documents whose journal and
// movements differ are the classes B of inventoryGlAudit.ts. The inventory-components section of
// e11-legacy-inventory-audit holds the same components but names only the first few documents of each, so
// they are read here from the finder it uses.
import Decimal from 'decimal.js';
import { findInventoryGlAuditRows } from '../inventory/inventoryGlAudit';
import { inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { findDocumentJournals } from '../ledger/cancelJournals';
import { findBatchCostRuns, type OutputAboveCostFinding, type OutputExcess } from '../production/productionAudit';
import type { Tx } from './repairPlan';

/** Rupiah a difference may come to by the rounding of old documents; it neither hides an error nor makes one. */
export const ROUNDING = new Decimal(1);
const ZERO = new Decimal(0);

export interface LedgerGap {
  /** By how much the ledger holds less than the movements on the account, for the document of these numbers (0 or more). */
  short(numbers: readonly string[], accountId: string | null): Decimal;
}

export async function loadLedgerGap(tx: Tx): Promise<LedgerGap> {
  const accounts = new Map((await inventoryAccountSet(tx)).map((a) => [a.id, a.accountNumber]));
  // Numbers of the journals and movements of a row; of a journal also the number of its document.
  const rows = (await findInventoryGlAuditRows(tx)).filter((r) => r.class === 'B').map((r) => ({
    accountNumber: r.accountNumber, amount: r.amount,
    numbers: new Set(`${r.reference} ${r.note.replace(/[(),]/g, ' ')}`.split(/\s+/).flatMap((n) => [n, n.replace(/^JV-(COGS-)?/, '').replace(/(-(CXL|CORR|R\d+))+$/, '')])),
  }));
  return {
    short: (numbers, accountId) => {
      const own = rows.filter((r) => accountId !== null && r.accountNumber === accounts.get(accountId) && numbers.some((n) => r.numbers.has(n)));
      return Decimal.max(own.reduce((sum, r) => sum.minus(r.amount), ZERO), 0);
    },
  };
}

/** Per run, what its inputs left the value book at less than the batch cost they were posted at (E6-R3): that much of its output is no error of its own. */
async function batchCostLeft(tx: Tx): Promise<ReadonlyMap<string, Decimal>> {
  const inputs = (await findBatchCostRuns(tx)).filter((r) => !new Decimal(r.difference).isZero());
  const values = new Map((await tx.stockMovement.findMany({ where: { id: { in: inputs.map((r) => r.movementId) } }, select: { id: true, valueDelta: true } }))
    .map((m) => [m.id, m.valueDelta.toString()]));
  return inputs.reduce((sums, r) => new Map([...sums, [r.runId, (sums.get(r.runId) ?? ZERO).plus(r.totalValue).plus(values.get(r.movementId) ?? 0)]]), new Map<string, Decimal>());
}

export interface GappedExcess extends OutputExcess {
  /** The part of `excess` 11.I2 deals with. */
  inGap: Decimal;
  /** True when an input costed at its batch is a reason for it. */
  batch: boolean;
}

/**
 * Splits off the part of each output's excess that is in the gap. `outputs` are all excess rows of the runs
 * they belong to. The gap of a run may as well come from its inputs, so on the account of an output it
 * counts only up to what the journal of the run debited less than the outputs carry.
 */
export async function outputExcessInGap(tx: Tx, gap: LedgerGap, runs: readonly OutputAboveCostFinding[], outputs: readonly OutputExcess[]): Promise<GappedExcess[]> {
  const batches = await batchCostLeft(tx);
  const result: GappedExcess[] = [];
  for (const { runId, runNumber } of runs) {
    const own = outputs.filter((o) => o.runId === runId);
    if (own.length === 0) continue;
    const inbound = await tx.stockMovement.findMany({
      where: { referenceType: 'ProductionRun', referenceId: runId, isCancelled: false, movementType: { in: ['In', 'AdjustmentIn'] } },
      select: { id: true, movementNumber: true, valueDelta: true, item: { select: { accountId: true } } },
    });
    const rows = await Promise.all(inbound.map(async (m) => ({ ...m, accountId: await inventoryAccountFor(tx, m.item) })));
    const debits = (await findDocumentJournals(tx, `JV-${runNumber}`)).filter((j) => j.status === 'Submitted').flatMap((j) => j.items);
    const sum = (values: readonly { toString(): string }[]) => values.reduce<Decimal>((s, v) => s.plus(v.toString()), ZERO);
    const shareOf = (part: Decimal, whole: readonly OutputExcess[]) => (part.gt(ROUNDING) ? part.div(sum(whole.map((o) => o.excess))) : ZERO);
    const batchShare = shareOf(batches.get(runId) ?? ZERO, own);
    for (const accountId of new Set(rows.map((r) => r.accountId))) {
      const onAccount = rows.filter((r) => r.accountId === accountId);
      const above = own.filter((o) => onAccount.some((r) => r.id === o.movementId));
      const notDebited = sum(onAccount.map((r) => r.valueDelta)).minus(sum(debits.filter((l) => l.accountId === accountId).map((l) => l.debit)));
      const short = Decimal.min(gap.short([runNumber, ...onAccount.map((r) => r.movementNumber)], accountId), notDebited);
      const share = Decimal.min(batchShare.plus(shareOf(short, above)), 1);
      result.push(...above.map((o) => ({ ...o, inGap: o.excess.times(share), batch: batchShare.gt(0) })));
    }
  }
  return result;
}
