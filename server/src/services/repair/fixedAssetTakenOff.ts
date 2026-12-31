// A manual journal the accountant names as the one that took old assets off the ledger (answer JOURNALLED with
// the column `journal`). It is checked before the decision `accept` is offered, because from that journal's day
// on the assets no longer count (assets/settledDisposals.ts).
import Decimal from 'decimal.js';
import { JOURNALLED_BY_HAND, settledDisposals } from '../assets/settledDisposals';
import { NotReady, type AssetAnswers } from './fixedAssetAnswers';
import type { OldDisposal } from './fixedAssetCatchUp';
import type { Tx } from './repairPlan';

/** An asset with the answers that name the journal. */
export interface TakenOff { asset: OldDisposal; answers: AssetAnswers }

const sumOf = (amounts: readonly { toString(): string }[]): Decimal => amounts.reduce((s: Decimal, a) => s.plus(a.toString()), new Decimal(0));

/** Accumulated depreciation the journal had to take off: before the opening day, and what the asset posted since. */
const accumulatedOf = ({ asset, answers }: TakenOff): Decimal => sumOf([
  asset.acquisitionSource === 'LEGACY' ? answers.opening_accumulated || '0' : asset.openingAccumulated,
  ...asset.depreciationEntries.filter((e) => e.isPosted && e.journalEntry?.status === 'Submitted').map((e) => e.amount),
]);

/** Cost that earlier decisions put down to this journal on the asset account. */
async function settledBy(tx: Tx, entryNumber: string, assets: readonly OldDisposal[]): Promise<Decimal> {
  const others = await tx.fixedAsset.findMany({
    where: { status: 'Disposed', assetAccountId: assets[0].assetAccountId, id: { notIn: assets.map((a) => a.id) } }, select: { id: true, acquisitionCost: true },
  });
  const settled = await settledDisposals(tx, others.map((a) => a.id));
  return sumOf(others.filter((a) => {
    const by = settled.get(a.id);
    return by?.cause === JOURNALLED_BY_HAND && by.entryNumber === entryNumber;
  }).map((a) => a.acquisitionCost));
}

/** Refuses a journal that is not in force, or that took less off the accounts than `named` had there; they share an asset account. */
export async function assertTakenOffBy(tx: Tx, named: readonly TakenOff[]): Promise<void> {
  const assets = named.map((n) => n.asset);
  const [{ answers: { journal: entryNumber } }] = named;
  const invalid = (reason: string): NotReady => new NotReady('answers-invalid', `${assets.map((a) => a.assetNumber).join(', ')}, journal ${entryNumber}: ${reason}`);
  const journal = await tx.journalEntry.findUnique({
    where: { entryNumber },
    select: {
      status: true, reversedById: true, reverses: { select: { id: true } }, fixedAssetDisposed: { select: { id: true } },
      items: { select: { accountId: true, debit: true, credit: true } },
    },
  });
  if (!journal) throw invalid('there is no such journal; name the manual journal that took the asset off the ledger');
  if (journal.status !== 'Submitted' || journal.reversedById || journal.reverses) throw invalid('the journal is cancelled or reversed');
  if (journal.fixedAssetDisposed) throw invalid('it is the disposal journal of another asset');
  const onAccount = (accountId: string) => journal.items.filter((i) => i.accountId === accountId);
  const left = sumOf(onAccount(assets[0].assetAccountId).map((i) => i.credit)).minus(await settledBy(tx, entryNumber, assets));
  const cost = sumOf(assets.map((a) => a.acquisitionCost));
  if (left.lessThan(cost)) throw invalid(`it has ${left.toFixed(2)} of credit on the asset account for a cost of ${cost.toFixed(2)}`);
  for (const contraId of new Set(assets.flatMap((a) => a.accumulatedDepAccountId ?? []))) {
    const debited = sumOf(onAccount(contraId).map((i) => i.debit));
    const accumulated = sumOf(named.filter((n) => n.asset.accumulatedDepAccountId === contraId).map(accumulatedOf));
    if (debited.lessThan(accumulated)) throw invalid(`it debits ${debited.toFixed(2)} of accumulated depreciation, and they had ${accumulated.toFixed(2)}`);
  }
}

/** Assets of one plan that name one journal, together over what it took off: asset id -> why. */
export async function takenOffTogether(tx: Tx, named: readonly TakenOff[]): Promise<ReadonlyMap<string, NotReady>> {
  const keyOf = ({ asset, answers }: TakenOff): string => `${answers.journal}|${asset.assetAccountId}`;
  const refused = new Map<string, NotReady>();
  for (const key of new Set(named.map(keyOf))) {
    const group = named.filter((n) => keyOf(n) === key);
    if (group.length < 2) continue;
    const refusal = await assertTakenOffBy(tx, group).then(() => null, (e: unknown) => { if (e instanceof NotReady) return e; throw e; });
    if (refusal) for (const { asset } of group) refused.set(asset.id, refusal);
  }
  return refused;
}
