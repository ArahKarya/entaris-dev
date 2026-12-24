// The journal an old disposal never got (plan step 11 PR-11.A1; E8-R3), worked out without posting, so the dry
// run can show it in a READ ONLY transaction. The step-10 services that post it check periods and lock rows,
// and planDisposal refuses an asset nobody confirmed; the apply calls them, and stops when they arrive at
// other figures than the plan (fixedAssetRegister.ts).
//
// The order inside one asset is binding: confirm the old asset first. Its accumulated depreciation from before
// the cut-over date is not in the register until then, so a machine of 100 with 60 accumulated, sold for 50,
// would show a loss of 50 instead of a gain of 10.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { addDays, businessDayOf, businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { businessDay, fiscalYearOn, fiscalYearRange, nextOpenYearDay } from '../../utils/periodGuard';
import { openingDayAfter, unclaimedBalance } from '../assets/assetRegisterAsOf';
import { assertAssetAccounts, assertLinkableJournal } from '../assets/fixedAssetAcquisition';
import { disposalLines, type DisposalKind } from '../assets/fixedAssetDisposal';
import { closedMonthsCharge, lastLinkDay, respreadSchedule, type ConfirmLegacyInput, type ScheduleEntry } from '../assets/fixedAssetLegacy';
import { OPENING_EXCEEDS_LEDGER, assertInLedger, assertLinkedCostUnclaimed, openingOfClosedMonths, type LedgerClaim } from '../assets/fixedAssetOpening';
import type { DepreciationArrearsInput } from '../assets/fixedAssetPosting';
import { CATCH_UP_GAIN_LOSS_RULE, DISPOSAL_PROCEEDS_RULE, DOCUMENT_RULE, assertPostableAccount, assertPostableAccounts } from '../ledger/accountGuard';
import { peekCutoverDate, storedCutoverDay } from '../ledger/openingBalance';
import { assetDisposalGainLossAccount } from '../ledger/systemRoleAccounts';
import { mappedAccount, systemAccounts } from '../systemAccounts';
import { JOURNALLED, type AssetAnswers } from './fixedAssetAnswers';
import type { Tx } from './repairPlan';

const JOURNAL = { select: { entryNumber: true, date: true, status: true, fiscalYear: { select: { name: true, isClosed: true } } } } as const;
const ACCOUNT = { select: { accountNumber: true } } as const;
export const OLD_DISPOSAL_INCLUDE = {
  assetAccount: ACCOUNT, accumulatedDepAccount: ACCOUNT, depreciationAccount: ACCOUNT, acquisitionJournalEntry: JOURNAL,
  depreciationEntries: { orderBy: { seq: 'asc' }, include: { journalEntry: JOURNAL } },
} as const satisfies Prisma.FixedAssetInclude;
export type OldDisposal = Prisma.FixedAssetGetPayload<{ include: typeof OLD_DISPOSAL_INCLUDE }>;

/** Why an asset cannot be caught up as it is answered; `why` is the cause of its plan row. */
export class NotReady extends Error {
  readonly why: string;
  constructor(why: string, reason: string) {
    super(reason);
    this.why = why;
  }
}

interface Month { id: string | null; day: string; amount: Decimal }

export interface CatchUpLine { accountId: string; debit: Decimal; credit: Decimal; fiscalYear: string }

export interface CatchUp {
  /** How a LEGACY asset is confirmed first; null for one with a source. */
  confirm: ConfirmLegacyInput | null;
  /** What that confirmation takes of the balance of each account; the assets of one run take it one after the other (fixedAssetClaims.ts). */
  claims: LedgerClaim[];
  /** Schedule rows of a confirmed asset that postDepreciationArrearsInTx posts before the disposal. */
  arrears: { counter: DepreciationArrearsInput['counter']; entryIds: string[] }[];
  kind: DisposalKind;
  disposedOn: string;
  proceeds: Decimal;
  proceedsAccountId: string | null;
  proceedsAlreadyBooked: boolean;
  /** Undefined: ASSET_DISPOSAL_GAIN_LOSS. */
  gainLossAccountId: string | undefined;
  cost: Decimal;
  accumulated: Decimal;
  gainLoss: Decimal;
  /** What the confirmation adds to the register's accumulated depreciation; the ledger held it before the disposal already. */
  confirmedOpening: Decimal;
  /** Months whose depreciation is posted along; such a catch-up cannot be undone (the un-post refuses a Disposed asset). */
  posted: string[];
  /** Months the old code posted after the disposal; they leave the ledger with the asset. */
  postedAfter: string[];
  /**
   * The part of them an open year still carries as expense although the result of the disposal goes to retained
   * earnings; null without any. The catch-up does not move it: the accountant decides on that reclass.
   */
  misstated: { amount: Decimal; years: string[] } | null;
  /**
   * Proceeds booked to an income or expense account while the book value goes to retained earnings: the credits
   * that lie in years still open, or none found at all (`journals` empty). Null when they are of closed years.
   */
  proceedsLeft: { accountNumber: string; years: string[]; journals: string[] } | null;
  /** Year of the disposal; null when none covers it. */
  originFiscalYear: string | null;
  originClosed: boolean;
  /** Every ledger line of the row, the depreciation included. */
  lines: CatchUpLine[];
}

const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
const sum = (rows: readonly { amount: Decimal }[]): Decimal => rows.reduce((s, r) => s.plus(r.amount), new Decimal(0));
const months = (rows: readonly { day: string }[]): string[] => rows.map((r) => r.day.slice(0, 7));
const isLive = (e: OldDisposal['depreciationEntries'][number]): boolean => e.isPosted && !!e.journalEntry && e.journalEntry.status !== 'Cancelled';

type Counter = DepreciationArrearsInput['counter'];
type Ruling = { kind: 'post' } | { kind: 'never'; counter: Counter } | { kind: 'locked' };

/** postingDayFor (services/ledger/postingDay.ts) without its lock on the lock date; null when no such day has come yet. */
async function postingDayNoLock(tx: Tx, day: string, now: Date): Promise<string | null> {
  const [lock] = await tx.$queryRaw<{ day: string | null }[]>`SELECT lock_date::text AS day FROM period_lock WHERE id = 1`;
  const from = lock?.day && lock.day >= day ? addDays(lock.day, 1) : day;
  const posting = await nextOpenYearDay(tx, from).catch((e: unknown) => { if (e instanceof BusinessError) return null; throw e; });
  return posting !== null && posting <= businessToday(now) ? posting : null;
}

/** What the month rule of fixedAssetPosting.ts makes of a schedule month: posted, never chargeable, or behind the lock of its open year. */
async function rulingOf(tx: Tx, day: string, cutover: string | null, now: Date): Promise<Ruling> {
  const year = await fiscalYearOn(tx, startOfBusinessDay(day));
  if (!year || year.isClosed) return { kind: 'never', counter: 'RETAINED_EARNINGS' };
  if (cutover !== null && day < cutover) return { kind: 'never', counter: 'EXPENSE' };
  const posting = await postingDayNoLock(tx, day, now);
  return { kind: posting === null || posting > fiscalYearRange(year).endDay ? 'locked' : 'post' };
}

/** The asset after its confirmation: what it opens with, and the months left to post. */
interface Position {
  confirm: ConfirmLegacyInput | null;
  claims: LedgerClaim[];
  opening: Decimal;
  unposted: Month[];
  /** Closed months the confirmation itself catches up. */
  caughtUp: Month[];
  cutover: string | null;
}

const entriesOf = (asset: OldDisposal): ScheduleEntry[] => asset.depreciationEntries
  .map(({ id, seq, periodDate, amount, isPosted }) => ({ id, seq, periodDate, amount: dec(amount), isPosted }));
const postedOf = (asset: OldDisposal): Decimal => sum(asset.depreciationEntries.filter(isLive).map((e) => ({ amount: dec(e.amount) })));

type Opening = Parameters<typeof respreadSchedule>[0]['opening'];

/** The unposted months once the confirmation has spread the rest of the cost over them. */
function respread(asset: OldDisposal, opening: Opening, remainingMonths: number | undefined): Month[] {
  const entries = entriesOf(asset);
  const total = asset.depreciationMethod === 'none' ? new Decimal(0) : dec(asset.acquisitionCost).minus(dec(asset.salvageValue));
  const { kept, added } = respreadSchedule({ total, opening, entries, posted: postedOf(asset), remainingMonths });
  const dayOf = new Map(entries.map((e) => [e.id, businessDay(e.periodDate)]));
  return [
    ...kept.map(({ id, amount }) => ({ id, day: dayOf.get(id)!, amount })),
    ...added.map(({ periodDate, amount }) => ({ id: null, day: businessDay(periodDate), amount })),
  ];
}

/** What the asset account lacks of the cost next to the confirmed assets, today or at the end of `asOf`. */
async function missingCost(tx: Tx, asset: OldDisposal, asOf?: string): Promise<Decimal> {
  const held = dec(await unclaimedBalance(tx, asset.assetAccountId, { kind: 'COST', ignoreUnconfirmedLegacy: true, asOf }));
  return Decimal.max(dec(asset.acquisitionCost).minus(Decimal.max(held, 0)), 0);
}

/**
 * The ledger holds the cost today. Only an asset disposed of before the cut-over date may be missing for good
 * (`not-in-ledger`, nothing to journal); any other one stays open, or its shortfall would pass for the rest of
 * the account and its proceeds would never be asked about.
 */
async function assertCostHeld(tx: Tx, asset: OldDisposal, disposedOn: string, cutover: string): Promise<void> {
  const missing = await missingCost(tx, asset);
  if (missing.isZero()) return;
  const lacks = `${asset.assetNumber}: the asset account lacks ${missing.toFixed(2)} of its cost ${dec(asset.acquisitionCost).toFixed(2)}`;
  if (disposedOn < cutover) throw new NotReady('not-in-ledger', `${lacks}; disposed of before the cut-over date ${cutover}, so there is nothing to journal`);
  throw new NotReady('cost-not-in-ledger', `${lacks}; correct what took it off, or answer kind JOURNALLED when a manual journal did`);
}

/** The cost was there on the opening day `asOf` already; booked later, it is not part of the opening balance. */
async function assertCostInOpening(tx: Tx, asset: OldDisposal, asOf: string): Promise<void> {
  const missing = await missingCost(tx, asset, asOf);
  if (missing.isZero()) return;
  const later = await tx.journalEntry.findMany({
    where: {
      status: 'Submitted', reversedById: null, date: { gte: startOfBusinessDay(addDays(asOf, 1)) },
      items: { some: { accountId: asset.assetAccountId, debit: { gte: asset.acquisitionCost } } },
    },
    select: { entryNumber: true }, orderBy: { entryNumber: 'asc' },
  });
  throw new NotReady('not-in-opening', `${asset.assetNumber}: on ${asOf} the asset account lacked ${missing.toFixed(2)} of its cost, booked later`
    + `${later.length > 0 ? ` (${later.map((j) => j.entryNumber).join(', ')})` : ''}: name its journal in the column journal, or answer kind JOURNALLED when that balance is not of this asset`);
}

/**
 * The contra account holds the accumulated depreciation the accountant answered. Another cause than a missing
 * cost: the asset is in the ledger, so its row stays open.
 */
async function assertAccumulatedHeld(tx: Tx, asset: OldDisposal, { accumulated, asOf }: NonNullable<Opening>): Promise<void> {
  if (!asset.accumulatedDepAccountId) return;
  await assertInLedger(tx, asset.accumulatedDepAccountId, 'ACCUM', accumulated, { asOf, ignoreUnconfirmedLegacy: true }).catch((e: unknown) => {
    throw e instanceof BusinessError ? new NotReady('accumulated-not-in-ledger', e.message) : e;
  });
}

/** The cost from the day the register counts it, and the accumulated depreciation the asset opens with. */
function claimsOf(asset: OldDisposal, costFrom: string, opening: Opening): LedgerClaim[] {
  return [
    { accountId: asset.assetAccountId, kind: 'COST', amount: dec(asset.acquisitionCost), asOf: costFrom },
    ...(opening && asset.accumulatedDepAccountId ? [{ accountId: asset.accumulatedDepAccountId, kind: 'ACCUM' as const, amount: opening.accumulated, asOf: opening.asOf }] : []),
  ];
}

/** Owned before the cut-over date: cost and accumulated depreciation are in the opening balance. */
async function confirmedAsOpening(tx: Tx, asset: OldDisposal, a: AssetAnswers, disposedOn: string): Promise<Position> {
  const { day: cutover } = await peekCutoverDate(tx);
  if (businessDay(asset.acquisitionDate) >= cutover) {
    throw new NotReady('answers-needed', `acquired on or after the cut-over date ${cutover}: name its purchase journal in the column journal`);
  }
  if (a.closed_months) throw new NotReady('answers-invalid', 'closed_months only goes with journal; opening_accumulated holds the months before the cut-over date');
  const opening = { accumulated: new Decimal(a.opening_accumulated), asOf: (await openingDayAfter(tx, cutover)).day };
  await assertCostHeld(tx, asset, disposedOn, cutover);
  await assertCostInOpening(tx, asset, opening.asOf);
  await assertAccumulatedHeld(tx, asset, opening);
  const remainingMonths = a.remaining_months ? Number(a.remaining_months) : undefined;
  return {
    confirm: { source: 'OPENING', openingAccumulated: opening.accumulated.toNumber(), remainingMonths }, claims: claimsOf(asset, opening.asOf, opening),
    opening: opening.accumulated, unposted: respread(asset, opening, remainingMonths), caughtUp: [], cutover,
  };
}

/** The purchase journal the accountant named, refused for every reason claimLinkedJournal has at the apply. */
async function purchaseJournal(tx: Tx, asset: OldDisposal, entryNumber: string): Promise<{ id: string; day: string }> {
  const journal = await tx.journalEntry.findUnique({ where: { entryNumber }, select: { id: true } });
  if (!journal) throw new NotReady('answers-invalid', `there is no journal ${entryNumber}`);
  const { journalDay: day } = await assertLinkableJournal(tx, {
    journalEntryId: journal.id, assetAccountId: asset.assetAccountId, cost: dec(asset.acquisitionCost), firstEntryDay: null,
  }).catch((e: unknown) => { throw e instanceof BusinessError ? new NotReady('answers-invalid', e.message) : e; });
  if (!(await fiscalYearOn(tx, asset.acquisitionDate))) throw new NotReady('refused', `no fiscal year covers the acquisition date ${businessDay(asset.acquisitionDate)}`);
  const [firstCharge] = asset.depreciationEntries.map((e) => (e.isPosted && e.journalEntry ? businessDayOf(e.journalEntry.date) : businessDay(e.periodDate))).sort();
  if (firstCharge !== undefined && day > firstCharge) {
    const isPostedInClosedYear = asset.depreciationEntries.some((e) => e.isPosted && e.journalEntry?.fiscalYear.isClosed);
    const openYearEnds = (await tx.fiscalYear.findMany({ where: { isClosed: false } })).map((y) => fiscalYearRange(y).endDay);
    const last = lastLinkDay(firstCharge, isPostedInClosedYear, openYearEnds);
    if (last !== null && day > last) throw new NotReady('answers-invalid', `journal ${entryNumber} of ${day} is later than the first depreciation (${last})`);
  }
  return { id: journal.id, day };
}

/** Bought after the cut-over date: its purchase journal is linked, and the closed months up to the disposal are decided. */
async function confirmedByJournal(tx: Tx, asset: OldDisposal, a: AssetAnswers, disposedOn: string): Promise<Position> {
  const { id: journalEntryId, day: journalDay } = await purchaseJournal(tx, asset, a.journal);
  const cutover = await storedCutoverDay(tx);
  const entries = entriesOf(asset);
  const due = entries.filter((e) => !e.isPosted && businessDay(e.periodDate) <= disposedOn);
  const years = (await tx.fiscalYear.findMany({ where: { isClosed: true } })).map(fiscalYearRange);
  const isClosed = (day: string): boolean => (cutover !== null && day < cutover) || years.some((y) => y.startDay <= day && day <= y.endDay);
  // As closedMonthsOf: all months up to the last closed one.
  const closed = due.slice(0, due.findLastIndex((e) => isClosed(businessDay(e.periodDate))) + 1);
  if (closed.length > 0 && !a.closed_months) {
    throw new NotReady('arrears-undecided', `${closed.length} month(s) of closed years were never posted, ${sum(closed).toFixed(2)}: answer closed_months`);
  }
  const givesPosition = a.opening_accumulated !== '' || a.remaining_months !== '';
  if ((closed.length === 0 && a.closed_months !== '') || (givesPosition && a.closed_months !== 'IN_OPENING')) {
    throw new NotReady('answers-invalid', 'with a journal, opening_accumulated and remaining_months only go with closed_months IN_OPENING, and that with months of closed years');
  }
  const total = dec(asset.acquisitionCost).minus(dec(asset.salvageValue));
  const opening = a.closed_months === 'IN_OPENING' ? openingOfClosedMonths(closed, asset.usefulLifeMonths, {
    accumulated: a.opening_accumulated !== ''
      ? new Decimal(a.opening_accumulated)
      : closedMonthsCharge(closed, total.minus(postedOf(asset)), closed.length + entries.filter((e) => e.isPosted).length),
  }) : null;
  await assertLinkedCostUnclaimed(tx, asset.assetAccountId, dec(asset.acquisitionCost), journalDay);
  if (opening) await assertAccumulatedHeld(tx, asset, opening);
  const remainingMonths = a.remaining_months ? Number(a.remaining_months) : undefined;
  const all = respread(asset, opening, remainingMonths);
  const late = new Set(a.closed_months === 'ARREARS' ? closed.map((e) => e.id) : []);
  return {
    confirm: {
      source: 'LINK_JOURNAL', journalEntryId, closedMonths: a.closed_months || undefined, remainingMonths,
      openingAccumulated: a.opening_accumulated !== '' ? Number(a.opening_accumulated) : undefined,
    },
    claims: claimsOf(asset, journalDay, opening),
    opening: opening?.accumulated ?? new Decimal(0),
    unposted: all.filter((m) => m.id === null || !late.has(m.id)), caughtUp: all.filter((m) => m.id !== null && late.has(m.id)), cutover,
  };
}

/** An asset with a source, after an undo for example: its figures stand, and an answer that contradicts them is refused. */
async function confirmedBefore(tx: Tx, asset: OldDisposal, a: AssetAnswers): Promise<Position> {
  const opening = dec(asset.openingAccumulated);
  if ((a.opening_accumulated !== '' && !opening.equals(a.opening_accumulated)) || (a.journal !== '' && a.journal !== asset.acquisitionJournalEntry?.entryNumber)) {
    throw new NotReady('answers-invalid', `the asset is confirmed as ${asset.acquisitionSource} with ${opening.toFixed(2)} accumulated; opening_accumulated or journal says otherwise`);
  }
  const unposted = entriesOf(asset).filter((e) => !e.isPosted && e.amount.greaterThan(0)).map((e) => ({ id: e.id, day: businessDay(e.periodDate), amount: e.amount }));
  return { confirm: null, claims: [], opening, unposted, caughtUp: [], cutover: await storedCutoverDay(tx) };
}

async function positionOf(tx: Tx, asset: OldDisposal, a: AssetAnswers, disposedOn: string): Promise<Position> {
  if (asset.acquisitionSource !== 'LEGACY') return confirmedBefore(tx, asset, a);
  const accounts = asset.depreciationAccountId && asset.accumulatedDepAccountId
    ? { expenseId: asset.depreciationAccountId, accumulatedId: asset.accumulatedDepAccountId } : null;
  await assertAssetAccounts(tx, asset.assetAccountId, accounts);
  return a.journal ? confirmedByJournal(tx, asset, a, disposedOn) : confirmedAsOpening(tx, asset, a, disposedOn);
}

/** Refuses what has to be known before any figure can be worked out. */
async function assertAnswered(tx: Tx, asset: OldDisposal, a: AssetAnswers, disposedOn: string): Promise<void> {
  const legacy = asset.acquisitionSource === 'LEGACY';
  if (legacy && a.opening_accumulated === '' && a.journal === '') {
    // Gone before the cut-over date and off the ledger: there is nothing to journal, so nothing is asked either.
    const cutover = (await peekCutoverDate(tx)).day;
    if (disposedOn < cutover) await assertCostHeld(tx, asset, disposedOn, cutover);
  }
  if (dec(asset.disposalAmount ?? 0).greaterThan(0) && a.proceeds === '') {
    throw new NotReady('proceeds-unknown', `sold for ${dec(asset.disposalAmount ?? 0).toFixed(2)} on ${disposedOn}: was the money booked then? Answer proceeds`);
  }
  const missing = [...(a.kind ? [] : ['kind']), ...(legacy && a.opening_accumulated === '' && a.journal === '' ? ['opening_accumulated or journal'] : [])];
  if (missing.length > 0) throw new NotReady('answers-needed', `answer ${missing.join(', ')} in the answers file`);
}

interface BookedAccount { id: string; accountNumber: string; rootType: string }
type Proceeds = Pick<CatchUp, 'proceeds' | 'proceedsAccountId' | 'proceedsAlreadyBooked'> & { booked?: BookedAccount };

async function proceedsOf(tx: Tx, asset: OldDisposal, a: AssetAnswers): Promise<Proceeds> {
  const amount = dec(asset.disposalAmount ?? 0);
  const [how, number] = a.proceeds.split(/:(.*)/);
  if (how === '' || how === 'none') {
    if (a.kind === 'SALE') throw new NotReady('answers-invalid', 'an asset sold without proceeds is SCRAP or LOST');
    return { proceeds: new Decimal(0), proceedsAccountId: null, proceedsAlreadyBooked: false };
  }
  if (amount.isZero()) throw new NotReady('answers-invalid', 'the asset has no disposal amount, so proceeds is none');
  const account = await tx.account.findUnique({ where: { accountNumber: number }, select: { id: true, accountNumber: true, rootType: true } });
  if (!account) throw new NotReady('answers-invalid', `there is no account ${number}`);
  if (how === 'booked') {
    await assertPostableAccount(tx, account.id, CATCH_UP_GAIN_LOSS_RULE);
    return { proceeds: amount, proceedsAccountId: null, proceedsAlreadyBooked: true, booked: account };
  }
  await assertPostableAccount(tx, account.id, DISPOSAL_PROCEEDS_RULE);
  if (!a.bank_proof && (await systemAccounts.isCashAccountId(account.id, tx))) {
    throw new NotReady('answers-needed', `account ${number} is a cash or bank account: name the bank statement in bank_proof`);
  }
  return { proceeds: amount, proceedsAccountId: account.id, proceedsAlreadyBooked: false };
}

/** The year of the credit decides whether proceeds booked then still have to follow the book value to retained earnings. */
async function proceedsLeftBehind(tx: Tx, booked: BookedAccount, amount: Decimal, disposedOn: string): Promise<CatchUp['proceedsLeft']> {
  if (booked.rootType === 'EQUITY') return null;
  const credits = await tx.journalEntry.findMany({
    where: { status: 'Submitted', reversedById: null, date: { gte: startOfBusinessDay(disposedOn) }, items: { some: { accountId: booked.id, credit: amount.toFixed(2) } } },
    select: { entryNumber: true, fiscalYear: { select: { name: true, isClosed: true } } }, orderBy: { entryNumber: 'asc' },
  });
  const open = credits.filter((j) => !j.fiscalYear.isClosed);
  if (credits.length > 0 && open.length === 0) return null;
  return { accountNumber: booked.accountNumber, years: [...new Set(open.map((j) => j.fiscalYear.name))].sort(), journals: open.map((j) => j.entryNumber) };
}

interface Depreciation { due: Month[]; late: { month: Month; counter: Counter }[] }

/** The unposted months up to the disposal: what the disposal posts, and what is caught up before it. */
async function depreciationOf(tx: Tx, at: Position, a: AssetAnswers, disposedOn: string, now: Date): Promise<Depreciation> {
  const ruled: { month: Month; ruling: Ruling }[] = [];
  for (const month of at.unposted.filter((m) => m.day <= disposedOn)) ruled.push({ month, ruling: await rulingOf(tx, month.day, at.cutover, now) });
  const locked = ruled.filter((r) => r.ruling.kind === 'locked').map((r) => r.month);
  if (locked.length > 0) throw new NotReady('months-locked', `${months(locked).join(', ')} cannot be posted before the lock date is moved back`);
  const never = ruled.flatMap(({ month, ruling }) => (ruling.kind === 'never' ? [{ month, counter: ruling.counter }] : []));
  const catchesUp = at.confirm === null && a.closed_months === 'ARREARS';
  if (never.length > 0 && !catchesUp && a.acknowledge_unposted !== 'yes') {
    const rows = never.map((n) => n.month);
    throw new NotReady('arrears-undecided', `${months(rows).join(', ')} never charged, ${sum(rows).toFixed(2)}: answer closed_months ARREARS or acknowledge_unposted`);
  }
  const linked: Depreciation['late'] = [];
  for (const month of at.caughtUp) {
    const ruling = await rulingOf(tx, month.day, at.cutover, now);
    linked.push({ month, counter: ruling.kind === 'never' ? ruling.counter : 'EXPENSE' });
  }
  return { due: ruled.filter((r) => r.ruling.kind === 'post').map((r) => r.month), late: [...linked, ...(catchesUp ? never : [])] };
}

const yearName = async (tx: Tx, day: string): Promise<string> => (await fiscalYearOn(tx, startOfBusinessDay(day)))?.name ?? '';

/** The ledger lines of the depreciation posted along, one pair per month. */
async function depreciationLines(tx: Tx, asset: OldDisposal, { due, late }: Depreciation, retainedId: string, now: Date): Promise<CatchUpLine[]> {
  const lines: CatchUpLine[] = [];
  const rows = [...due.map((month) => ({ month, counter: 'EXPENSE' as Counter })), ...late];
  for (const { month: { day, amount }, counter } of rows) {
    const posting = await postingDayNoLock(tx, day, now);
    if (posting === null) throw new NotReady('months-locked', `${day.slice(0, 7)} has no open day to be posted on yet`);
    const base = { debit: new Decimal(0), credit: new Decimal(0), fiscalYear: await yearName(tx, posting) };
    lines.push(
      { ...base, accountId: counter === 'EXPENSE' ? asset.depreciationAccountId! : retainedId, debit: amount },
      { ...base, accountId: asset.accumulatedDepAccountId!, credit: amount },
    );
  }
  return lines;
}

/** Refuses dates the disposal service would refuse; an asset without a date cannot be placed in a year. */
function disposalDay(asset: OldDisposal, today: string): string {
  if (!asset.disposalDate) throw new NotReady('no-disposal-date', 'the asset has no disposal date');
  const day = businessDay(asset.disposalDate);
  if (day > today || day < businessDay(asset.acquisitionDate)) throw new NotReady('disposal-date-invalid', `disposed of on ${day}, before its acquisition or after today`);
  if (asset.acquisitionSource === 'LEGACY' && asset.disposalJournalEntryId) throw new NotReady('refused', 'the asset still points at a cancelled disposal journal');
  const later = asset.depreciationEntries.filter((e) => isLive(e) && businessDayOf(e.journalEntry!.date) > today);
  if (later.length > 0) throw new NotReady('refused', 'the asset has depreciation journals dated after today');
  return day;
}

async function workOut(tx: Tx, asset: OldDisposal, a: AssetAnswers, now: Date): Promise<CatchUp> {
  if (a.kind === JOURNALLED) throw new NotReady('journalled-by-hand', 'the accountant says a manual journal took this asset off the ledger');
  const today = businessToday(now);
  const disposedOn = disposalDay(asset, today);
  await assertAnswered(tx, asset, a, disposedOn);
  const at = await positionOf(tx, asset, a, disposedOn);
  const depreciation = await depreciationOf(tx, at, a, disposedOn, now);
  const { booked, ...sold } = await proceedsOf(tx, asset, a);

  const origin = await fiscalYearOn(tx, startOfBusinessDay(disposedOn));
  // Without a year the disposal lies before the books: its result belongs to no year still open either.
  const originClosed = origin === null || origin.isClosed;
  const retainedId = (await mappedAccount(tx, 'RETAINED_EARNINGS')).id;
  const gainLossAccountId = originClosed ? retainedId : booked?.id;
  const posted = [...depreciation.due, ...depreciation.late.map((l) => l.month)];
  const cost = dec(asset.acquisitionCost);
  const accumulated = at.opening.plus(postedOf(asset)).plus(sum(posted));
  const gainLoss = sold.proceeds.minus(cost.minus(accumulated));
  const disposal = disposalLines({ cost, accumulated, proceeds: sold.proceeds, gainLoss }, {
    asset: asset.assetAccountId, accumulated: asset.accumulatedDepAccountId, proceeds: sold.proceedsAccountId,
    gainLoss: gainLossAccountId ?? (await assetDisposalGainLossAccount(tx)).id,
  }, sold);
  const fiscalYear = await yearName(tx, today);
  const after = asset.depreciationEntries.filter((e) => isLive(e) && businessDay(e.periodDate) > disposedOn);
  const inOpenYear = originClosed ? after.filter((e) => !e.journalEntry!.fiscalYear.isClosed) : [];
  const lines = [
    ...(posted.length > 0 ? await depreciationLines(tx, asset, depreciation, retainedId, now) : []),
    ...disposal.map((l) => ({ ...l, accountId: l.accountId!, fiscalYear })),
  ];
  await assertPostableAccounts(tx, lines.map((l) => l.accountId), DOCUMENT_RULE);
  const arrears = at.confirm ? [] : (['EXPENSE', 'RETAINED_EARNINGS'] as const)
    .map((counter) => ({ counter, entryIds: depreciation.late.filter((l) => l.counter === counter).map((l) => l.month.id!) }))
    .filter((g) => g.entryIds.length > 0);
  return {
    ...sold, confirm: at.confirm, claims: at.claims, arrears, kind: a.kind as DisposalKind, disposedOn, gainLossAccountId, cost, accumulated, gainLoss,
    confirmedOpening: at.confirm ? at.opening : new Decimal(0), posted: months(posted).sort(), originFiscalYear: origin?.name ?? null, originClosed, lines,
    proceedsLeft: originClosed && booked ? await proceedsLeftBehind(tx, booked, sold.proceeds, disposedOn) : null,
    postedAfter: months(after.map((e) => ({ day: businessDay(e.periodDate) }))),
    misstated: inOpenYear.length === 0 ? null : {
      amount: sum(inOpenYear.map((e) => ({ amount: dec(e.amount) }))), years: [...new Set(inOpenYear.map((e) => e.journalEntry!.fiscalYear.name))].sort(),
    },
  };
}

/** What the services would post for the asset as answered, or why they would not. Takes no lock and writes nothing. */
export async function planCatchUp(tx: Tx, asset: OldDisposal, answers: AssetAnswers, now: Date): Promise<CatchUp | NotReady> {
  try {
    return await workOut(tx, asset, answers, now);
  } catch (e) {
    if (e instanceof NotReady) return e;
    if (e instanceof BusinessError) return new NotReady(e.code === OPENING_EXCEEDS_LEDGER ? 'cost-not-in-ledger' : 'refused', `${asset.assetNumber}: ${e.message}`);
    throw e;
  }
}
