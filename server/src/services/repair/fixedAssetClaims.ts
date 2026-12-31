// Answers that hold for each asset alone but not together (plan step 11 PR-11.A1): the apply confirms the assets
// one after the other, and each takes its part of a purchase journal, of an opening balance or of the money one journal received. The
// one that finds nothing left would stop the run and use up the approval, so the dry run adds them up first.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { businessDay } from '../../utils/periodGuard';
import { unclaimedBalance } from '../assets/assetRegisterAsOf';
import { assertLinkableJournal } from '../assets/fixedAssetAcquisition';
import { NotReady } from './fixedAssetAnswers';
import type { CatchUp, OldDisposal } from './fixedAssetCatchUp';
import type { Tx } from './repairPlan';

interface Ready { asset: OldDisposal; plan: CatchUp }

const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
const sumOf = (amounts: readonly Decimal[]): Decimal => amounts.reduce((s, a) => s.plus(a), new Decimal(0));
const names = (rows: readonly { asset: OldDisposal }[]): string => rows.map((r) => r.asset.assetNumber).join(', ');

/** Groups of at least two: an asset alone was checked by its own plan. */
function sharing<T>(rows: readonly T[], keyOf: (row: T) => string): T[][] {
  return [...new Set(rows.map(keyOf))].map((key) => rows.filter((r) => keyOf(r) === key)).filter((group) => group.length > 1);
}

/** Assets that name one purchase journal cost no more than what it has left on their account. */
async function overdrawnJournals(tx: Tx, ready: readonly Ready[]): Promise<[string, NotReady][]> {
  const linked = ready.flatMap(({ asset, plan }) => (plan.confirm?.source === 'LINK_JOURNAL' ? [{ asset, journalEntryId: plan.confirm.journalEntryId }] : []));
  const found: [string, NotReady][] = [];
  for (const group of sharing(linked, (l) => `${l.journalEntryId}|${l.asset.assetAccountId}`)) {
    const [{ journalEntryId, asset: { assetAccountId } }] = group;
    const cost = sumOf(group.map((l) => dec(l.asset.acquisitionCost)));
    const refusal = await assertLinkableJournal(tx, { journalEntryId, assetAccountId, cost, firstEntryDay: null })
      .then(() => null, (e: unknown) => { if (e instanceof BusinessError) return e; throw e; });
    if (refusal) found.push(...group.map((l): [string, NotReady] => [l.asset.id, new NotReady('answers-invalid', `${names(group)} name one journal together: ${refusal.message}`)]));
  }
  return found;
}

/** The last day an asset opens on this account; a linked journal is checked on it (assertLinkedCostUnclaimed). */
async function lastOpeningDay(tx: Tx, assetAccountId: string): Promise<string[]> {
  const where: Prisma.FixedAssetWhereInput = { assetAccountId, acquisitionSource: 'OPENING', status: { not: 'Cancelled' } };
  const { _max: { openingAsOf } } = await tx.fixedAsset.aggregate({ where, _max: { openingAsOf: true } });
  return openingAsOf ? [businessDay(openingAsOf)] : [];
}

/**
 * On each opening day an account holds what all the assets counted by then claim of it. Today's difference
 * (holdBackOverlaps) does not show this: what was booked after that day belongs to other assets.
 */
async function overdrawnOpenings(tx: Tx, ready: readonly Ready[]): Promise<[string, NotReady][]> {
  const claims = ready.flatMap(({ asset, plan }) => plan.claims.map((c) => ({ ...c, asset, isOpening: c.kind === 'ACCUM' || plan.confirm?.source === 'OPENING' })));
  const found: [string, NotReady][] = [];
  for (const group of sharing(claims, (c) => `${c.kind}|${c.accountId}`)) {
    const [{ kind, accountId }] = group;
    const days = [...group.filter((c) => c.isOpening).map((c) => c.asOf), ...(kind === 'COST' ? await lastOpeningDay(tx, accountId) : [])];
    for (const asOf of [...new Set(days)].sort()) {
      const due = group.filter((c) => c.asOf <= asOf);
      const claimed = sumOf(due.map((c) => c.amount));
      const held = Decimal.max(dec(await unclaimedBalance(tx, accountId, { kind, ignoreUnconfirmedLegacy: true, asOf })), 0);
      if (due.length < 2 || claimed.lessThanOrEqualTo(held)) continue;
      const [cause, what] = kind === 'COST' ? ['not-in-opening', 'cost'] : ['accumulated-not-in-ledger', 'accumulated depreciation'];
      const reason = `${names(due)} claim ${claimed.toFixed(2)} of ${what} together, and on ${asOf} the account held only ${held.toFixed(2)} for them;`
        + ' correct the answers, or clear those of the assets it did not hold then';
      found.push(...due.map((c): [string, NotReady] => [c.asset.id, new NotReady(cause, reason)]));
    }
  }
  return found;
}

/** Assets paid by one journal were sold for no more than it credited; what earlier runs took is in the plan of each (takenOf). */
function overdrawnProceeds(ready: readonly Ready[]): [string, NotReady][] {
  const paid = ready.flatMap(({ asset, plan }) => (plan.booked ? [{ asset, amount: plan.proceeds, booked: plan.booked }] : []));
  return sharing(paid, ({ booked }) => `${booked.entryNumber}|${booked.accountId}`).flatMap((group) => {
    const [{ booked }] = group;
    const total = sumOf(group.map((p) => p.amount));
    if (total.lessThanOrEqualTo(booked.left)) return [];
    const reason = `${names(group)} were sold for ${total.toFixed(2)} together, and ${booked.entryNumber} has only ${booked.left.toFixed(2)} on ${booked.accountNumber} for them; correct the answers`;
    return group.map((p): [string, NotReady] => [p.asset.id, new NotReady('answers-invalid', reason)]);
  });
}

/** Asset id -> why its confirmation cannot be written next to the others. Which of them is right is the accountant's to say, so all wait. */
export async function claimedTogether(tx: Tx, ready: readonly Ready[]): Promise<ReadonlyMap<string, NotReady>> {
  return new Map([...(await overdrawnOpenings(tx, ready)), ...(await overdrawnJournals(tx, ready)), ...overdrawnProceeds(ready)]);
}
