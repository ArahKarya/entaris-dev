// Fixed assets against the ledger (plan step 11 PR-11.A1; scripts/repair/e11-fixed-asset-register.ts): the plan
// rows; fixedAssetRegisterApply.ts writes the approved ones. Three kinds, by key:
//   ASSET-<asset id>    an asset disposed of without a journal gets it now (fixedAssetCatchUp.ts), from the
//                       figures the accountant answered (fixedAssetAnswers.ts)
//   DEP-<journal id>    a depreciation journal no schedule row points at is voided; of a closed year it is only
//                       proposed as a correction, until its journal or a decision is on record
//   GL-<account id>     what is left of the difference of an account once every row above is written; posted
//                       only when the accountant says so
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { computeImpactDecimal } from '../../utils/accountBalance';
import { addDays, businessDayOf, businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { businessDay, fiscalYearOn, fiscalYearRange, type PeriodRef } from '../../utils/periodGuard';
import { findFixedAssetRegisterDiffs, findOrphanDepreciationJournals } from '../assets/fixedAssetRegisterCheck';
import { FIXED_ASSET_SCRIPT, JOURNALLED_BY_HAND, NOT_IN_LEDGER, settledDisposals } from '../assets/settledDisposals';
import { sourceKeys } from '../ledger/journalSource';
import { peekCutoverDate } from '../ledger/openingBalance';
import { assetDisposalGainLossAccount } from '../ledger/systemRoleAccounts';
import { mappedAccount } from '../systemAccounts';
import { ANSWER_COLUMNS, ASSET_KEY, NotReady, type AssetAnswers } from './fixedAssetAnswers';
import { OLD_DISPOSAL_INCLUDE, planCatchUp, type CatchUp, type OldDisposal } from './fixedAssetCatchUp';
import { claimedTogether } from './fixedAssetClaims';
import { takenOffTogether } from './fixedAssetTakenOff';
import type { CorrectionLine } from './repairCorrections';
import { loadRepairDecisions } from './repairDecisions';
import { loadRegisterBaseline, registerImpactOf, worsens, type ImpactLine, type RegisterBaseline } from './repairImpact';
import { repairDate, type RepairJournalLine } from './repairJournal';
import { periodStatusNoLock, rowFingerprint, type ImpactRow, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx } from './repairPlan';

export { FIXED_ASSET_SCRIPT };
export const DEP_KEY = 'DEP-';
export const GL_KEY = 'GL-';
const NO_ANSWERS = Object.fromEntries(ANSWER_COLUMNS.map((c) => [c, ''])) as AssetAnswers;

/** The accounts of a test; the command line covers the whole register. */
export interface AssetRegisterScope { accountIds?: readonly string[] }

export const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
export const money = (v: { toString(): string }): Prisma.Decimal => new Prisma.Decimal(v.toString());
const inScope = ({ accountIds }: AssetRegisterScope, ...ids: (string | null)[]): boolean => !accountIds || ids.some((id) => id !== null && accountIds.includes(id));
/** The impact finders and the plan each declare the row with their own Decimal. */
export const impactOf = (at: RegisterBaseline, lines: readonly ImpactLine[]): ImpactRow[] =>
  registerImpactOf(at, { lines }).map((i) => ({ ...i, before: money(i.before), after: money(i.after) }));
export const worse = (rows: readonly ImpactRow[]): boolean => worsens(rows.map((r) => ({ ...r, before: dec(r.before), after: dec(r.after) })));

/** What a row does to the difference (ledger less register) of each account. */
type Effects = ReadonlyMap<string, Decimal>;
const effectsOf = (impact: readonly ImpactRow[]): Effects => new Map(impact.map((i) => [i.key, dec(i.after.minus(i.before))]));

interface Planned {
  row: RepairPlanRow;
  effects?: Effects;
  /** From this day on the finding is part of the difference with all of `effects`; before it with `early`. */
  since?: string;
  early?: Effects;
  /** Waits for a decision, and so does what is left of the accounts of its impact. */
  isStuck?: boolean;
}

const isWritable = ({ row }: Planned): boolean => row.cls === 'repair' || row.cls === 'irreversible';

export interface PlanWorld { now: Date; today: PeriodStatus }

// ---- old disposals ----

const accountsOf = (asset: OldDisposal): string => [asset.assetAccount.accountNumber, asset.accumulatedDepAccount?.accountNumber].filter(Boolean).join(' ');

/** The facts of an asset a repair relies on; the answers and today's fiscal year decide the rest. */
function assetFacts(asset: OldDisposal): unknown {
  const { id, status, acquisitionSource, acquisitionDate, acquisitionCost, salvageValue, openingAccumulated, disposalDate, disposalAmount, disposalJournalEntryId } = asset;
  return [
    id, status, acquisitionSource, acquisitionDate, acquisitionCost, salvageValue, openingAccumulated, disposalDate, disposalAmount, disposalJournalEntryId,
    asset.assetAccountId, asset.accumulatedDepAccountId, asset.depreciationAccountId,
    asset.depreciationEntries.map((e) => [e.id, e.periodDate, e.amount, e.isPosted, e.journalEntry?.status ?? null]),
  ];
}

/** Causes that leave nothing to journal, so the asset is no part of the difference either: gone before the cut-over date, or journalled by hand. */
const OFF_LEDGER: ReadonlySet<string> = new Set([NOT_IN_LEDGER, JOURNALLED_BY_HAND]);

const reclassNote = (asset: OldDisposal, { amount, years }: NonNullable<CatchUp['misstated']>): string =>
  `${amount.toFixed(2)} of depreciation after the disposal stays in the expense of ${years.join(' ')} while its reversal goes to retained earnings;`
  + ` reclass it with a correction journal (11.G1): DR retained earnings / CR ${asset.depreciationAccount?.accountNumber ?? 'depreciation expense'}`;

/** The account that carries the result of the disposal. */
const resultAccount = ({ posting }: CatchUp): string => (posting.contra === 'RETAINED_EARNINGS' ? 'retained earnings' : 'disposal gain/loss');

/** The year and the account of the result; an approval holds for these only. */
const placeOf = (plan: CatchUp): string => `${plan.posting.fiscalYear}, ${resultAccount(plan)}`;

/** Why a row approved before a deadline passed cannot be written after it; null when it still goes to the same place. */
export function movedSince({ detail }: Pick<RepairPlanRow, 'detail'>, plan: CatchUp): string | null {
  return placeOf(plan) === detail.place ? null : `approved for ${String(detail.place)}, now it would go to ${placeOf(plan)}; make a new dry run`;
}

function assetRow(asset: OldDisposal, answers: AssetAnswers, plan: CatchUp | NotReady, { now, today }: PlanWorld, at: RegisterBaseline): Planned {
  const base = {
    key: `${ASSET_KEY}${asset.id}`, action: 'catch-up', fiscalYear: today.fiscalYear, yearClosed: today.yearClosed, amount: money(asset.acquisitionCost),
  };
  const disposedOn = asset.disposalDate ? businessDay(asset.disposalDate) : null;
  const detail = {
    document: asset.assetNumber, date: disposedOn, accounts: accountsOf(asset), asset: asset.name, source: asset.acquisitionSource,
    disposal_amount: asset.disposalAmount?.toFixed(2) ?? null, stored_accumulated: asset.accumulatedDepreciation.toFixed(2),
    ...Object.fromEntries(Object.entries(answers).map(([c, v]) => [c, v || null])),
  };
  if (plan instanceof NotReady) {
    const cls = plan.why === JOURNALLED_BY_HAND || plan.settle === 'taken' ? 'handled-elsewhere' as const : 'review' as const;
    const isOffered = plan.settle === 'offered';
    return { row: {
      ...base, cls, cause: plan.why, originFiscalYear: null, originClosed: false, ...(isOffered ? { choices: ['skip', 'accept'] } : {}),
      fingerprint: rowFingerprint(cls, plan.why, isOffered ? [assetFacts(asset), answers] : asset.id), detail: { ...detail, reason: plan.message },
    } };
  }
  const impact = impactOf(at, plan.lines);
  // catchUpDay found a day that takes a posting; an account that would end further from the register stops the row.
  const cls = worse(impact) ? 'review' : plan.posted.length > 0 ? 'irreversible' : 'repair';
  const writable = cls === 'repair' || cls === 'irreversible';
  const { misstated } = plan;
  return {
    effects: cls === 'review' ? undefined : effectsOf(impact), since: plan.disposedOn,
    // Until the disposal the register counted the asset, without what it opened with.
    early: new Map(asset.accumulatedDepAccountId ? [[asset.accumulatedDepAccountId, plan.confirmedOpening]] : []),
    row: {
      ...base, fiscalYear: plan.posting.fiscalYear, yearClosed: false, cls, cause: cls === 'review' ? 'register-worsens' : 'disposed-without-journal', originFiscalYear: plan.originFiscalYear, originClosed: plan.originClosed, impact,
      ...(writable ? { choices: ['skip', 'catch-up'] } : {}),
      fingerprint: rowFingerprint(cls, base.action, [
        assetFacts(asset), answers, plan.lines.map((l) => [l.accountId, l.debit.toFixed(2), l.credit.toFixed(2), l.fiscalYear]), plan.originClosed,
        // Retained earnings take the day of the run while their year is running.
        plan.posting.contra === 'ORIGIN' ? plan.posting.day : plan.posting.fiscalYear, misstated,
      ]),
      detail: {
        ...detail, posting_day: businessToday(now), journal_day: plan.posting.day, accumulated: plan.accumulated.toFixed(2),
        gain_loss: plan.gainLoss.toFixed(2), proceeds_given_back_by: plan.booked && plan.proceedsBookedTo === plan.booked.accountId ? plan.booked.accountNumber : plan.booked ? 'retained earnings' : null,
        gain_loss_goes_to: resultAccount(plan), place: placeOf(plan),
        months_posted_after_disposal: plan.postedAfter.join(' ') || null, months_posted_along: plan.posted.join(' ') || null,
        expense_left_in_open_year: misstated?.amount.toFixed(2) ?? null,
        ...(misstated && writable ? { reason: reclassNote(asset, misstated) } : {}),
        ...(cls === 'review' ? { reason: 'the ledger does not hold this asset next to the assets of the register' } : {}),
      },
    },
  };
}

/**
 * Two answered assets may each fit a balance that covers one of them. The script cannot tell which is the
 * right one, so all of them on that account wait until the accountant takes the answers of the others out.
 */
function holdBackOverlaps(planned: readonly Planned[], at: RegisterBaseline): Planned[] {
  const writable = planned.filter(isWritable);
  const total = new Map<string, Decimal>();
  const differenceOf = (accountId: string): Decimal => [...at.differences].filter(([key]) => key.endsWith(`|${accountId}`)).reduce((s, [, d]) => s.plus(d), new Decimal(0));
  const overdrawn = new Set<string>();
  for (const [accountId, effect] of writable.flatMap((p) => [...(p.effects ?? [])])) {
    const [difference, taken] = [differenceOf(accountId), total.get(accountId)];
    const before = taken ?? difference;
    const after = before.plus(effect);
    // Past zero counts too, however little: the ledger does not hold the last of them. One asset alone may pass
    // it, when an unconfirmed asset in use lowers the difference.
    const isPastZero = taken !== undefined && after.abs().greaterThan('0.01') && after.isNegative() !== difference.isNegative();
    if (isPastZero || after.abs().greaterThan(before.abs().plus('0.01'))) overdrawn.add(accountId);
    total.set(accountId, after);
  }
  return planned.map((p) => {
    if (!writable.includes(p) || ![...(p.effects?.keys() ?? [])].some((id) => overdrawn.has(id))) return p;
    const { choices: _choices, ...row } = p.row;
    return { ...p, effects: undefined, row: {
      ...row, cls: 'review', cause: 'register-worsens', fingerprint: rowFingerprint('review', 'overlap', row.fingerprint),
      detail: { ...row.detail, reason: 'the answered assets of this account take more off than its difference; clear the answers of those the ledger does not hold, or write them one run at a time once the assets in use are confirmed' },
    } };
  });
}

export function loadOldDisposals(tx: Tx, where: Prisma.FixedAssetWhereInput): Promise<OldDisposal[]> {
  return tx.fixedAsset.findMany({
    where: { ...where, status: 'Disposed', OR: [{ disposalJournalEntryId: null }, { disposalJournalEntry: { status: 'Cancelled' } }] },
    include: OLD_DISPOSAL_INCLUDE, orderBy: { id: 'asc' },
  });
}

export async function assetRows(tx: Tx, assets: readonly OldDisposal[], answers: (asset: OldDisposal) => AssetAnswers, world: PlanWorld): Promise<Planned[]> {
  const settled = await settledDisposals(tx, assets.map((a) => a.id));
  const single: { asset: OldDisposal; plan: CatchUp | NotReady }[] = [];
  for (const asset of assets) {
    const decided = settled.get(asset.id);
    const plan = decided
      ? new NotReady(decided.cause, 'settled by the decision accept of an earlier run; undo that run to catch the asset up after all', 'taken')
      : await planCatchUp(tx, asset, answers(asset), world.now);
    single.push({ asset, plan });
  }
  const refused = await takenOffTogether(tx, single.flatMap(({ asset, plan }) => {
    const isNamed = plan instanceof NotReady && plan.why === JOURNALLED_BY_HAND && plan.settle === 'offered';
    return isNamed ? [{ asset, answers: answers(asset) }] : [];
  }));
  const plans = single.map(({ asset, plan }) => ({ asset, plan: refused.get(asset.id) ?? plan }));
  const at = await loadRegisterBaseline(tx, plans.flatMap(({ plan }) => (plan instanceof NotReady ? [] : [{ lines: plan.lines }])), { now: world.now });
  const planned = holdBackOverlaps(plans.map(({ asset, plan }) => assetRow(asset, answers(asset), plan, world, at)), at);
  const contested = await claimedTogether(tx, plans.flatMap(({ asset, plan }, i) => (plan instanceof NotReady || !isWritable(planned[i]) ? [] : [{ asset, plan }])));
  return planned.map((p, i) => {
    const refusal = contested.get(plans[i].asset.id);
    return refusal ? assetRow(plans[i].asset, answers(plans[i].asset), refusal, world, at) : p;
  });
}

// ---- depreciation journals without a schedule row ----

const ORPHAN_SELECT = {
  id: true, entryNumber: true, date: true, status: true, narration: true, fiscalYearId: true, reversedById: true,
  items: { select: { accountId: true, debit: true, credit: true, account: { select: { accountNumber: true } } } },
} as const satisfies Prisma.JournalEntrySelect;
type Orphan = Prisma.JournalEntryGetPayload<{ select: typeof ORPHAN_SELECT }>;

/** The journal and its active ledger rows: every period a void touches. */
export async function periodsOf(tx: Tx, journal: Pick<Orphan, 'id' | 'date' | 'fiscalYearId'>): Promise<PeriodRef[]> {
  const rows = await tx.accountingLedgerEntry.findMany({
    where: { referenceId: journal.id, isCancelled: false }, select: { date: true, fiscalYearId: true }, orderBy: { id: 'asc' },
  });
  return [{ date: journal.date, fiscalYearId: journal.fiscalYearId }, ...rows];
}

/** The narration without the note of a moved posting day: it names the asset and the month. */
const titleOf = (narration: string | null): string => (narration ?? '').replace(/ \(periode asal .*$/, '');

/** Whether `month` ('YYYY-MM') lies in the useful life of the asset. */
const mayCharge = (asset: { acquisitionDate: Date; usefulLifeMonths: number }, month: string): boolean => {
  const count = (m: string): number => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7));
  const age = count(month) - count(businessDay(asset.acquisitionDate));
  return age >= 0 && age <= asset.usefulLifeMonths;
};

/**
 * Whether the month is posted elsewhere (`double`), belongs to a row that lost its journal, or neither can be
 * shown. The narration names the asset, not its number, so a journal with the same title may be the charge of
 * another asset of that name: a lost row comes first, and a namesake without a charge for the month leaves it open.
 */
async function orphanCause(tx: Tx, journal: Orphan): Promise<{ cause: string; twin: string | null }> {
  if ((await tx.journalEntry.count({ where: { reversedById: journal.id } })) > 0) return { cause: 'reversal', twin: null };
  const debit = journal.items.find((i) => i.debit.greaterThan(0));
  const credit = journal.items.find((i) => i.credit.greaterThan(0));
  if (journal.items.length !== 2 || !debit || !credit) return { cause: 'not-a-depreciation', twin: null };
  const rows = await tx.depreciationEntry.findMany({
    where: { isPosted: true, amount: debit.debit, fixedAsset: { depreciationAccountId: debit.accountId, accumulatedDepAccountId: credit.accountId } },
    select: { periodDate: true, fixedAsset: { select: { name: true } }, journalEntry: { select: { entryNumber: true, status: true, narration: true, reversedById: true } } },
    orderBy: { id: 'asc' },
  });
  const title = titleOf(journal.narration);
  const month = /\d{4}-\d{2}$/.exec(title)?.[0] ?? businessDayOf(journal.date).slice(0, 7);
  const isCharged = (e: { journalEntry: { status: string; reversedById: string | null } | null }): boolean => e.journalEntry?.status === 'Submitted' && !e.journalEntry.reversedById;
  if (rows.some((r) => businessDay(r.periodDate).startsWith(month) && !isCharged(r))) return { cause: 'link-lost', twin: null };
  const twin = rows.find((r) => isCharged(r) && titleOf(r.journalEntry!.narration) === title);
  if (!twin) return { cause: 'no-twin', twin: null };
  const namesakes = await tx.fixedAsset.findMany({
    where: { name: twin.fixedAsset.name, depreciationAccountId: debit.accountId, accumulatedDepAccountId: credit.accountId, status: { not: 'Cancelled' } },
    select: {
      acquisitionDate: true, usefulLifeMonths: true,
      depreciationEntries: { where: { isPosted: true }, select: { periodDate: true, journalEntry: { select: { status: true, reversedById: true } } } },
    },
  });
  const uncharged = namesakes.some((a) => mayCharge(a, month) && !a.depreciationEntries.some((e) => isCharged(e) && businessDay(e.periodDate).startsWith(month)));
  return { cause: uncharged ? 'ambiguous-twin' : 'double', twin: twin.journalEntry!.entryNumber };
}

const ORPHAN_REVIEW: Readonly<Record<string, string>> = {
  reversal: 'the journal reverses another one', 'not-a-depreciation': 'the journal does not have one expense and one accumulated line',
  'link-lost': 'a posted schedule row of this month lost its journal; voiding this one would take the only charge away',
  'ambiguous-twin': 'another asset of this name has no charge for the month, and this journal may be it',
  'no-twin': 'no other journal of this month was found: void it only if the month was charged twice or never belonged to an asset',
};
const IN_REST = 'of a closed year, so it cannot be voided, and no journal shows it was posted twice: its amount is in the GL- row of the account, decide it there';
const NOTHING_LEFT = 'of a closed year, and the account agrees with the register: nothing is left of it';
const STUCK = 'voiding it would move the account away from the register: another journal corrected it already, or something else is on the account as well;'
  + ' accept leaves the journal as it is and what is left of the account to its GL- row';

/** The script that posts corrections.csv and its kind segment (11.G1, services/repair/correctionJournals.ts). */
const CORRECTIONS_SCRIPT = 'e11-correction-journals';
const correctionKey = (journalId: string): string => sourceKeys.repair(CORRECTIONS_SCRIPT, 'correction', `${DEP_KEY}${journalId}`);

interface Settled { cause: 'already-corrected' | 'accepted' | 'correction-skipped'; reason: string }

/**
 * What is on record for depreciation journals: the correction 11.G1 posted, or a decision to leave one alone.
 * A closed year keeps its journal for good, and the balance cannot tell whether it was corrected while anything
 * else is open on the account. A settled one is no part of the difference; what is left of it, if anything, is.
 */
async function settledOrphans(tx: Tx, journalIds: readonly string[]): Promise<ReadonlyMap<string, Settled>> {
  if (journalIds.length === 0) return new Map();
  const posted = new Map((await tx.journalEntry.findMany({
    where: { sourceKey: { in: journalIds.map(correctionKey) }, status: 'Submitted', reversedById: null }, select: { sourceKey: true, entryNumber: true },
  })).map((j) => [j.sourceKey, j.entryNumber]));
  const own = await loadRepairDecisions(tx, FIXED_ASSET_SCRIPT, { unfinished: 'ignore' });
  const corrections = await loadRepairDecisions(tx, CORRECTIONS_SCRIPT);
  return new Map(journalIds.flatMap((id): [string, Settled][] => {
    const [correction, key] = [posted.get(correctionKey(id)), `${DEP_KEY}${id}`];
    if (correction) return [[id, { cause: 'already-corrected', reason: `corrected by ${correction}` }]];
    if (own.get(key)?.decision === 'accept') return [[id, { cause: 'accepted', reason: 'left as it is by decision; what is left of the account is in its GL- row' }]];
    if (corrections.get(key)?.decision === 'skip') return [[id, { cause: 'correction-skipped', reason: `decision skip in ${CORRECTIONS_SCRIPT}; what is left of the account is in its GL- row` }]];
    return [];
  }));
}

async function orphanRow(tx: Tx, journal: Orphan, at: RegisterBaseline, now: Date, settled: Settled | undefined): Promise<Planned> {
  const refs = await periodsOf(tx, journal);
  const period = await periodStatusNoLock(tx, refs);
  const { cause, twin } = await orphanCause(tx, journal);
  const reversed = journal.items.map(({ accountId, debit, credit }) => ({ accountId, debit: dec(credit), credit: dec(debit) }));
  const impact = impactOf(at, reversed);
  const known = cause === 'double' || cause === 'no-twin';
  // One of a closed year that gets no proposal stays in the rest of the account, or nothing would offer its
  // amount. A reversal and the journal it reverses take each other out.
  const inRest = cause === 'reversal' || (period.cls === 'closed-year' && (cause === 'no-twin' || cause === 'ambiguous-twin'));
  const isStuck = !settled && !inRest && worse(impact);
  const isGone = !settled && inRest && cause !== 'reversal' && impact.length > 0 && impact.every((i) => i.before.isZero());
  const isDone = settled !== undefined || isGone;
  const cls: RepairClass = isDone ? 'handled-elsewhere'
    : isStuck || !(known || cause === 'ambiguous-twin') ? 'review'
      : period.cls ?? (known ? 'irreversible' : 'review');
  const correction = cls !== 'closed-year' || cause !== 'double' ? undefined : journal.items.map(({ account, debit, credit }): CorrectionLine => ({
    kind: 'doc', accountNumber: account.accountNumber, debit: credit, credit: debit, memo: `Koreksi penyusutan dobel ${journal.entryNumber}`,
  }));
  const why = isGone ? NOTHING_LEFT : cls === 'closed-year' && inRest ? IN_REST : ORPHAN_REVIEW[cause];
  return {
    effects: isDone || isStuck || inRest ? undefined : effectsOf(impact), since: businessDayOf(journal.date), isStuck,
    row: {
      key: `${DEP_KEY}${journal.id}`, cls, action: 'void-depreciation', impact, correction, ...(isStuck ? { choices: ['skip', 'accept'] } : {}),
      cause: settled?.cause ?? (isGone ? 'already-corrected' : isStuck && known ? 'register-worsens' : cause),
      fiscalYear: period.fiscalYear, yearClosed: period.yearClosed, originFiscalYear: period.fiscalYear, originClosed: period.yearClosed,
      amount: money(journal.items.reduce((s, i) => s.plus(dec(i.debit)), new Decimal(0))),
      fingerprint: rowFingerprint(cls, 'void-depreciation', [journal, refs, cause]),
      detail: {
        document: journal.entryNumber, date: businessDayOf(journal.date), accounts: journal.items.map((i) => i.account.accountNumber).join(' '),
        narration: journal.narration, twin, posting_day: businessToday(now),
        reason: settled?.reason ?? ([why, isStuck ? STUCK : null].filter(Boolean).join('; ') || null),
      },
    },
  };
}

export async function orphanRows(tx: Tx, scope: AssetRegisterScope, now: Date, only?: readonly string[]): Promise<Planned[]> {
  const ids = (await findOrphanDepreciationJournals(tx)).map((o) => o.journalId).filter((id) => !only || only.includes(id));
  const journals = (await tx.journalEntry.findMany({ where: { id: { in: ids } }, select: ORPHAN_SELECT, orderBy: { id: 'asc' } }))
    .map((j) => ({ ...j, items: [...j.items].sort((a, b) => (a.accountId < b.accountId ? -1 : 1)) }))
    .filter((j) => inScope(scope, ...j.items.map((i) => i.accountId)));
  const at = await loadRegisterBaseline(tx, journals.map((j) => ({ lines: j.items.map(({ accountId }) => ({ accountId })) })), { now });
  const settled = await settledOrphans(tx, journals.map((j) => j.id));
  const rows: Planned[] = [];
  for (const journal of journals) rows.push(await orphanRow(tx, journal, at, now, settled.get(journal.id)));
  return rows;
}

// ---- what is left per account ----

interface AccountDiff { accountId: string; accountNumber: string; name: string; difference: Decimal }

/** Ledger less register per account at the end of a day, the old disposals included. */
export async function accountDiffs(tx: Tx, asOf: string): Promise<Map<string, AccountDiff>> {
  const diffs = new Map<string, AccountDiff>();
  for (const { accountId, accountNumber, name, difference } of await findFixedAssetRegisterDiffs(tx, { asOf })) {
    diffs.set(accountId, { accountId, accountNumber, name, difference: (diffs.get(accountId)?.difference ?? new Decimal(0)).plus(dec(difference)) });
  }
  return diffs;
}

/** One finding inside the difference of an account: its row, the amount, and the amount before the day it began. */
interface Part { key: string; amount: Decimal; since: string; early: Decimal }

const partsOn = (planned: readonly Planned[], accountId: string): Part[] => planned.flatMap(({ row, effects, since, early }) => {
  const effect = effects?.get(accountId);
  if (!effect || effect.isZero()) return [];
  return [{ key: row.key, amount: effect.negated(), since: since ?? '', early: (early?.get(accountId) ?? new Decimal(0)).negated() }];
});
const totalOf = (parts: readonly Part[], day?: string): Decimal =>
  parts.reduce((s, p) => s.plus(day === undefined || p.since <= day ? p.amount : p.early), new Decimal(0));
const partsText = (parts: readonly Part[]): string => parts.map((p) => `${p.key}=${p.amount.toFixed(2)}`).join(' ');

interface Counter { accountNumber: string; year: string | null; closed: boolean; from: string }

/**
 * What the ledger held at the end of `day` and the register counts only from opening_as_of on, signed like the
 * account: a position confirmed after its year was closed opens on the first day of the open year. An old
 * disposal still without a journal is left to its own row from the disposal on.
 */
async function openedLater(tx: Tx, accountId: string, rootType: string, day: string): Promise<Decimal> {
  const dayStart = new Date(`${day}T00:00:00.000Z`);
  const assets = await tx.fixedAsset.findMany({
    where: { status: { not: 'Cancelled' }, acquisitionDate: { lte: dayStart }, openingAsOf: { gt: dayStart }, OR: [{ assetAccountId: accountId }, { accumulatedDepAccountId: accountId }] },
    select: {
      status: true, acquisitionSource: true, assetAccountId: true, accumulatedDepAccountId: true, acquisitionCost: true, openingAccumulated: true, disposalDate: true,
      disposalJournalEntry: { select: { status: true } },
      depreciationEntries: { where: { isPosted: true, journalEntry: { status: { not: 'Cancelled' }, date: { lt: startOfBusinessDay(addDays(day, 1)) } } }, select: { amount: true } },
    },
  });
  return assets
    .filter((a) => a.status !== 'Disposed' || a.disposalJournalEntry?.status === 'Submitted' || (a.disposalDate !== null && businessDay(a.disposalDate) > day))
    .reduce((total, a) => {
      // An asset with another source is counted from its journal on, only its opening accumulated depreciation is not.
      const isOpening = a.acquisitionSource === 'OPENING';
      const posted = isOpening ? a.depreciationEntries.reduce((s, e) => s.plus(dec(e.amount)), new Decimal(0)) : new Decimal(0);
      const cost = isOpening && a.assetAccountId === accountId ? dec(a.acquisitionCost) : new Decimal(0);
      const accumulated = a.accumulatedDepAccountId === accountId ? dec(a.openingAccumulated).plus(posted) : new Decimal(0);
      return total.plus(dec(computeImpactDecimal(rootType, cost.toFixed(2), accumulated.toFixed(2))));
    }, new Decimal(0));
}

/**
 * Proposed counter by when the difference arose: on the cut-over date already (opening equity), by the last
 * closed year end (retained earnings, question #17), or in the open years (disposal gain/loss). Null when it
 * arose in parts: the accountant names an account then.
 */
async function counterOf(tx: Tx, { accountId, rootType }: { accountId: string; rootType: string }, rest: Decimal, parts: readonly Part[], today: string): Promise<Counter | null> {
  const restOn = async (day: string): Promise<Decimal> =>
    ((await accountDiffs(tx, day)).get(accountId)?.difference ?? new Decimal(0)).minus(totalOf(parts, day)).minus(await openedLater(tx, accountId, rootType, day));
  const yearOf = async (day: string) => fiscalYearOn(tx, startOfBusinessDay(day));
  const cutover = (await peekCutoverDate(tx)).day;
  const [opened, openingYear] = [await restOn(cutover), await yearOf(cutover)];
  if (opened.equals(rest)) {
    return { accountNumber: (await mappedAccount(tx, 'OPENING_EQUITY')).accountNumber, year: openingYear?.name ?? null, closed: openingYear?.isClosed ?? false, from: 'opening' };
  }
  const lastClosed = (await tx.fiscalYear.findMany({ where: { isClosed: true } })).map((y) => fiscalYearRange(y).endDay).filter((d) => d >= cutover && d < today).sort().at(-1);
  const latest = lastClosed ? await restOn(lastClosed) : opened;
  if (lastClosed && latest.equals(rest)) {
    // With the cut-over year closed, accumulated depreciation is confirmed as of the year after it, months of the
    // closed year included: how much of it was there on the cut-over date is not known.
    const isUnknown = openingYear?.isClosed && (await tx.fixedAsset.count({ where: { accumulatedDepAccountId: accountId } })) > 0;
    if (!opened.isZero() && !isUnknown) return null;
    return { accountNumber: (await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber, year: (await yearOf(lastClosed))?.name ?? null, closed: true, from: 'closed-year' };
  }
  if (!latest.isZero()) return null;
  return { accountNumber: (await assetDisposalGainLossAccount(tx)).accountNumber, year: (await yearOf(today))?.name ?? null, closed: false, from: 'open-year' };
}

/** The first few of a list, the others counted. */
const named = (list: readonly string[], most = 10): string => `${list.slice(0, most).join(' ')}${list.length > most ? ` (+${list.length - most})` : ''}`;

export const restFingerprint = (accountId: string, rest: Decimal, counter: string | null, origin: string | null, fiscalYear: string | null): string =>
  rowFingerprint('review', 'adjust-register', [accountId, rest.toFixed(2), counter, origin, fiscalYear]);

async function restRow(tx: Tx, diff: AccountDiff, planned: readonly Planned[], open: readonly string[], { now, today }: PlanWorld): Promise<RepairPlanRow | null> {
  const parts = partsOn(planned, diff.accountId);
  const rest = diff.difference.minus(totalOf(parts));
  if (rest.isZero()) return null;
  const { accountId } = diff;
  const day = businessToday(now);
  const at = await loadRegisterBaseline(tx, [{ lines: [{ accountId }] }], { now });
  const rootType = at.accounts.get(accountId)?.rootType ?? 'ASSET';
  const counter = await counterOf(tx, { accountId, rootType }, rest, parts, day);
  const own = restLine(accountId, rootType, rest);
  const impact = impactOf(at, [own]);
  // An answer or a confirmation still to come changes what is left, so nothing is offered before it.
  const [cause, reason] = today.cls ? [today.cls, null]
    : open.length > 0 ? ['assets-open', `answer (disposed), confirm (in use) or decide (depreciation) first: ${named(open)}`]
      : worse(impact) ? ['register-worsens', 'write the other rows of this account first, then plan again']
        : [counter ? `from-${counter.from}` : 'from-several-periods', counter ? null : 'the difference arose in several periods: name a counter account'];
  const offered = cause.startsWith('from-');
  return {
    key: `${GL_KEY}${accountId}`, cls: 'review', action: 'adjust-register', cause, impact, amount: money(rest),
    fiscalYear: today.fiscalYear, yearClosed: today.yearClosed, originFiscalYear: counter?.year ?? null, originClosed: counter?.closed ?? false,
    ...(offered ? { choices: counter ? ['skip', 'apply', 'counter:'] : ['skip', 'counter:'] } : {}),
    fingerprint: restFingerprint(accountId, rest, counter?.accountNumber ?? null, counter?.year ?? null, today.fiscalYear),
    detail: {
      document: diff.accountNumber, date: day, accounts: `${diff.accountNumber} ${diff.name}`, posting_day: day, account_difference: diff.difference.toFixed(2),
      in_other_rows: partsText(parts) || null, counter: counter?.accountNumber ?? null, reason,
    },
  };
}

/** The line that takes `rest` off the account. */
export function restLine(accountId: string, rootType: string, rest: Decimal): RepairJournalLine & { accountId: string } {
  const onDebit = (rootType === 'ASSET' || rootType === 'EXPENSE') !== rest.isPositive();
  return { accountId, [onDebit ? 'debit' : 'credit']: rest.abs().toFixed(2) };
}

// ---- the plan ----

/** The rows of the script; `answers` by row key (parseAssetAnswers). Reads only. */
export async function planFixedAssetRegister(tx: Tx, answers: ReadonlyMap<string, AssetAnswers>, now: Date, scope: AssetRegisterScope = {}): Promise<RepairPlanRow[]> {
  const known = await tx.fixedAsset.findMany({ where: { id: { in: [...answers.keys()].map((k) => k.slice(ASSET_KEY.length)) } }, select: { id: true } });
  const unknown = [...answers.keys()].filter((k) => !known.some(({ id }) => k === `${ASSET_KEY}${id}`));
  if (unknown.length > 0) throw new Error(`The answers file names assets that do not exist: ${unknown.join(', ')}`);

  const world: PlanWorld = { now, today: await periodStatusNoLock(tx, [{ date: repairDate({ now }) }]) };
  const disposed = (await loadOldDisposals(tx, {})).filter((a) => inScope(scope, a.assetAccountId, a.accumulatedDepAccountId));
  const assets = await assetRows(tx, disposed, (a) => answers.get(`${ASSET_KEY}${a.id}`) ?? NO_ANSWERS, world);
  const orphans = await orphanRows(tx, scope, now);
  const planned = [...assets, ...orphans];
  // Assets in use that nobody confirmed are the other known part: the register lacks their opening depreciation.
  const unconfirmed = await tx.fixedAsset.findMany({
    where: { status: 'Active', acquisitionSource: 'LEGACY' }, select: { id: true, assetNumber: true, assetAccountId: true, accumulatedDepAccountId: true }, orderBy: { assetNumber: 'asc' },
  });
  const waiting = new Set(assets.filter(({ row, effects }) => !effects && !OFF_LEDGER.has(row.cause ?? '')).map(({ row }) => row.key));
  const openOn = (accountId: string): string[] => [
    ...[...disposed.filter((a) => waiting.has(`${ASSET_KEY}${a.id}`)), ...unconfirmed]
      .filter((a) => a.assetAccountId === accountId || a.accumulatedDepAccountId === accountId).map((a) => a.assetNumber),
    ...orphans.filter(({ row, isStuck }) => isStuck && row.impact?.some((i) => i.key === accountId)).map(({ row }) => String(row.detail.document)),
  ];
  const rests: RepairPlanRow[] = [];
  for (const diff of (await accountDiffs(tx, businessToday(now))).values()) {
    if (!inScope(scope, diff.accountId)) continue;
    const row = await restRow(tx, diff, planned, openOn(diff.accountId), world);
    if (row) rests.push(row);
  }
  return [...planned.map((p) => p.row), ...rests];
}
