// The one reader of the fixed asset register as of a date (plan step 10 §2.4, PR-10.A0; E8-R3, E8-R4).
// The health check, the year-end check, the disposal preview and step 11 compare this with the ledger,
// so every figure follows JOURNAL dates, the dates the ledger rows carry, never acquisition_date or
// period_date: December's depreciation posted on 2 January belongs to 2 January.
//
// Per asset, as of the end of business day D:
//   - recognised from: the acquisition journal's day; OPENING: opening_as_of; LEGACY: the later of
//     acquisition_date and the cut-over date (its cost can only be in the opening balance), see
//     legacyStartDay for a database without a stored cut-over date;
//   - gone from: the disposal journal's day. An asset disposed of without a journal (before disposals
//     were posted) leaves the register on its disposal_date and is listed in legacyDisposed, because
//     its cost and accumulated depreciation are still in the ledger;
//   - accumulated: opening_accumulated plus the posted entries whose journal is active and dated <= D;
//   - Cancelled assets (registration taken back) count nowhere.
// The stored accumulated_depreciation is never used as a figure, only compared (accumDrift).
// unclaimedBalance and assetOpeningDay serve the registration of an asset already in the ledger.
import { Prisma, type PrismaClient } from '@prisma/client';
import { computeImpactDecimal } from '../../utils/accountBalance';
import { addDays, businessDayOf, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { FISCAL_YEAR_MISSING, businessDay, fiscalYearOn, fiscalYearRange } from '../../utils/periodGuard';
import { accountMovements, rangeBounds, type Day } from '../ledger/ledgerQueries';
import { earliestOpenYearStart, resolveCutoverDate, storedCutoverDay } from '../ledger/openingBalance';
import { JOURNALLED_BY_HAND, NOT_IN_LEDGER, settledDisposals } from './settledDisposals';

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaClient;
type Decimal = Prisma.Decimal;

/** fixed_assets.acquisition_source (CHECK in migration fixed_asset_register_columns). */
export const ACQUISITION_SOURCES = ['NEW_JOURNAL', 'LINK_JOURNAL', 'LINK_PI', 'OPENING', 'LEGACY'] as const;
export type AcquisitionSource = (typeof ACQUISITION_SOURCES)[number];

const LEGACY: AcquisitionSource = 'LEGACY';
const OPENING: AcquisitionSource = 'OPENING';
const STATUS_CANCELLED = 'Cancelled';
const STATUS_DISPOSED = 'Disposed';
const ZERO = new Prisma.Decimal(0);

/** One account the register uses, also when nothing is left on it at D. */
export interface RegisterRow {
  accountId: string;
  accountNumber: string;
  name: string;
  /** Cost of the assets on this asset account. */
  cost: Decimal;
  /** Accumulated depreciation of the assets on this contra account, positive. */
  accumulated: Decimal;
  /** Cost less accumulated, signed like the account's ledger balance: compare with accountBalancesAsOf. */
  register: Decimal;
}

interface AssetRef {
  assetId: string;
  assetNumber: string;
  name: string;
}

/** An asset disposed of without a journal: its figures are not in `accounts` but still in the ledger. */
export interface LegacyDisposedRow extends AssetRef {
  /** disposal_date; null when the old row has none. */
  disposedOn: Day | null;
  assetAccountId: string;
  /** null for an asset without depreciation. */
  accumulatedDepAccountId: string | null;
  cost: Decimal;
  accumulated: Decimal;
}

/** Stored accumulated_depreciation that differs from the opening figure plus the posted entries. */
export interface AccumDriftRow extends AssetRef {
  stored: Decimal;
  expected: Decimal;
  /** stored - expected. */
  difference: Decimal;
}

export interface AssetRegister {
  accounts: RegisterRow[];
  legacyDisposed: LegacyDisposedRow[];
  /** Today's stored column against every posted entry, whatever D is: the column has no date. */
  accumDrift: AccumDriftRow[];
}

const accountSelect = { select: { id: true, accountNumber: true, name: true, rootType: true } } as const;
const journalSelect = { select: { date: true, status: true } } as const;
/** What recognisedOn reads of an asset. */
export const RECOGNITION_SELECT = {
  acquisitionSource: true, acquisitionDate: true, openingAsOf: true, acquisitionJournalEntry: journalSelect,
} as const satisfies Prisma.FixedAssetSelect;
const assetSelect = {
  ...RECOGNITION_SELECT,
  id: true, assetNumber: true, name: true, status: true, acquisitionCost: true, accumulatedDepreciation: true,
  openingAccumulated: true, disposalDate: true,
  assetAccount: accountSelect, accumulatedDepAccount: accountSelect, disposalJournalEntry: journalSelect,
} satisfies Prisma.FixedAssetSelect;
type AssetFacts = Prisma.FixedAssetGetPayload<{ select: typeof assetSelect }>;

function loadAssets(db: Db, where: Prisma.FixedAssetWhereInput = {}): Promise<AssetFacts[]> {
  return db.fixedAsset.findMany({
    where: { ...where, status: { not: STATUS_CANCELLED } },
    select: assetSelect,
    orderBy: { assetNumber: 'asc' },
  });
}

interface PostedDepreciation {
  /** Journals dated before `lt`. */
  asOf: Decimal;
  /** Every active journal. */
  total: Decimal;
}

/** Posted entries with an active journal, summed per asset (one pass, no take); of one contra account or one asset when given. */
async function loadPostedDepreciation(
  db: Db, lt: Date | null, only: { accumAccountId?: string; assetId?: string } = {},
): Promise<Map<string, PostedDepreciation>> {
  const inRange = lt ? Prisma.sql`je.date < ${lt}` : Prisma.sql`true`;
  const onAccount = only.accumAccountId ? Prisma.sql`AND fa.accumulated_dep_account_id = ${only.accumAccountId}` : Prisma.empty;
  const ofAsset = only.assetId ? Prisma.sql`AND fa.id = ${only.assetId}` : Prisma.empty;
  const rows = await db.$queryRaw<Array<{ assetId: string; asOf: Decimal; total: Decimal }>>(Prisma.sql`
    SELECT de.fixed_asset_id AS "assetId",
      COALESCE(SUM(de.amount) FILTER (WHERE ${inRange}), 0) AS "asOf",
      COALESCE(SUM(de.amount), 0) AS total
    FROM depreciation_entries de
    JOIN fixed_assets fa ON fa.id = de.fixed_asset_id
    JOIN journal_entries je ON je.id = de.journal_entry_id
    WHERE de.is_posted AND je.status <> 'Cancelled' AND fa.status <> ${STATUS_CANCELLED} ${onAccount} ${ofAsset}
    GROUP BY de.fixed_asset_id`);
  return new Map(rows.map((r) => [r.assetId, { asOf: new Prisma.Decimal(r.asOf), total: new Prisma.Decimal(r.total) }]));
}

/**
 * First day a LEGACY asset can be in the register: the stored cut-over date, else the start of the first
 * fiscal year, open or closed (null without any). Not peekCutoverDate's derived day, the start of the
 * earliest OPEN year: that moves when a year is closed, and the figures of past days would move with it.
 */
async function legacyStartDay(db: Db): Promise<Day | null> {
  const stored = await storedCutoverDay(db);
  if (stored !== null) return stored;
  const first = await db.fiscalYear.findFirst({ orderBy: { startDate: 'asc' } });
  return first ? fiscalYearRange(first).startDay : null;
}

/**
 * First day the asset is in the register. An asset with a journal source whose journal is missing falls
 * back to its acquisition date, so it shows up as a difference instead of vanishing.
 */
export function recognisedOn(a: Prisma.FixedAssetGetPayload<{ select: typeof RECOGNITION_SELECT }>, legacyStart: Day | null): Day {
  const acquired = businessDay(a.acquisitionDate);
  if (a.acquisitionSource === LEGACY) return legacyStart !== null && legacyStart > acquired ? legacyStart : acquired;
  if (a.acquisitionSource === OPENING) return a.openingAsOf ? businessDay(a.openingAsOf) : acquired;
  return a.acquisitionJournalEntry ? businessDayOf(a.acquisitionJournalEntry.date) : acquired;
}

/** The disposal was posted and its journal is active: cost and accumulated have left the ledger. */
function disposalJournalOf(a: AssetFacts): { date: Date } | null {
  const journal = a.status === STATUS_DISPOSED ? a.disposalJournalEntry : null;
  return journal && journal.status !== STATUS_CANCELLED ? journal : null;
}

/** Opening accumulated depreciation counts from opening_as_of (a row without that date has none). */
function openingAccumulatedOn(a: AssetFacts, day: Day): Decimal {
  return a.openingAsOf && businessDay(a.openingAsOf) <= day ? a.openingAccumulated : ZERO;
}

const refOf = (a: AssetFacts): AssetRef => ({ assetId: a.id, assetNumber: a.assetNumber, name: a.name });

function driftRow(a: AssetFacts, posted: Decimal): AccumDriftRow | null {
  const expected = a.openingAccumulated.add(posted);
  const difference = a.accumulatedDepreciation.sub(expected);
  return difference.isZero() ? null : { ...refOf(a), stored: a.accumulatedDepreciation, expected, difference };
}

type Totals = Map<string, Pick<RegisterRow, 'cost' | 'accumulated'>>;

/** Totals per account of the assets in the register at `day`; every account in use has a row. */
function registerRows(assets: readonly AssetFacts[], totals: Totals): RegisterRow[] {
  const accounts = new Map(assets.flatMap((a) => (a.accumulatedDepAccount ? [a.assetAccount, a.accumulatedDepAccount] : [a.assetAccount])).map((acc) => [acc.id, acc]));
  return [...accounts.values()]
    .map((acc) => {
      const { cost, accumulated } = totals.get(acc.id) ?? { cost: ZERO, accumulated: ZERO };
      return {
        accountId: acc.id, accountNumber: acc.accountNumber, name: acc.name,
        cost, accumulated, register: computeImpactDecimal(acc.rootType, cost, accumulated),
      };
    })
    .sort((x, y) => x.accountNumber.localeCompare(y.accountNumber, 'en', { numeric: true }));
}

/**
 * The register at the end of business day `day` (see the header), per account, with the assets disposed
 * of without a journal and the drifted stored figures as separate rows: neither is mixed into the
 * difference between an account's register and its ledger balance.
 */
export async function assetRegisterAsOf(db: Db, day: Day): Promise<AssetRegister> {
  const { lt } = rangeBounds({ end: day });
  const assets = await loadAssets(db);
  const posted = await loadPostedDepreciation(db, lt ?? null);
  const legacyStart = assets.some((a) => a.acquisitionSource === LEGACY) ? await legacyStartDay(db) : null;

  const totals: Totals = new Map();
  const add = (accountId: string, cost: Decimal, accumulated: Decimal): void => {
    const t = totals.get(accountId) ?? { cost: ZERO, accumulated: ZERO };
    totals.set(accountId, { cost: t.cost.add(cost), accumulated: t.accumulated.add(accumulated) });
  };
  const legacyDisposed: LegacyDisposedRow[] = [];
  for (const a of assets) {
    if (recognisedOn(a, legacyStart) > day) continue;
    const disposal = disposalJournalOf(a);
    if (disposal && businessDayOf(disposal.date) <= day) continue;
    const accumulated = openingAccumulatedOn(a, day).add(posted.get(a.id)?.asOf ?? ZERO);
    const disposedOn = a.disposalDate ? businessDay(a.disposalDate) : null;
    if (a.status === STATUS_DISPOSED && !disposal && (disposedOn === null || disposedOn <= day)) {
      legacyDisposed.push({
        ...refOf(a), disposedOn, assetAccountId: a.assetAccount.id, accumulatedDepAccountId: a.accumulatedDepAccount?.id ?? null,
        cost: a.acquisitionCost, accumulated,
      });
      continue;
    }
    add(a.assetAccount.id, a.acquisitionCost, ZERO);
    if (a.accumulatedDepAccount) add(a.accumulatedDepAccount.id, ZERO, accumulated);
  }
  const accumDrift = assets.flatMap((a) => driftRow(a, posted.get(a.id)?.total ?? ZERO) ?? []);
  return { accounts: registerRows(assets, totals), legacyDisposed, accumDrift };
}

export interface AssetPosition {
  /** First day the register counts the asset. */
  recognisedOn: Day;
  cost: Decimal;
  accumulated: Decimal;
}

/**
 * One asset's own figures as the register counts them at the end of `day`, whether or not it is
 * recognised or disposed of by then; null for a missing or Cancelled asset. The disposal journal takes
 * its amounts from here, so it empties exactly what the register holds.
 */
export async function assetPosition(db: Db, assetId: string, day: Day): Promise<AssetPosition | null> {
  const [asset] = await loadAssets(db, { id: assetId });
  if (!asset) return null;
  const posted = await loadPostedDepreciation(db, rangeBounds({ end: day }).lt ?? null, { assetId });
  return {
    recognisedOn: recognisedOn(asset, asset.acquisitionSource === LEGACY ? await legacyStartDay(db) : null),
    cost: asset.acquisitionCost,
    accumulated: openingAccumulatedOn(asset, day).add(posted.get(assetId)?.asOf ?? ZERO),
  };
}

/**
 * What the ledger holds on an asset account (COST) or a contra account (ACCUM, positive) that no
 * registered asset accounts for: the account's whole active ledger, future-dated rows included, less the
 * assets on it. Assets disposed of without a journal still count (their value is still there), unless the
 * accountant decided otherwise (settledDisposals.ts); assets whose disposal was posted do not. Negative when the register claims more than the ledger holds.
 *
 * Two modes, because a LEGACY asset has not proved that its cost is in the ledger:
 *   - registering a new asset (default): LEGACY assets claim their value, which may well be there;
 *   - confirming a LEGACY asset (ignoreUnconfirmedLegacy): only confirmed assets claim, otherwise two
 *     100 jt machines over a 100 jt balance would block each other, the rightful one too. Posted
 *     depreciation of any asset always claims: its journal is on the account.
 * With `asOf` both sides are read at the end of that business day, by the dates of assetRegisterAsOf.
 *
 * The caller MUST hold the account row (lockAccounts, services/coa/accountStructure.ts) before calling:
 * a registration without a journal locks no account by itself, so two of them would both take the same
 * remainder.
 */
export async function unclaimedBalance(
  tx: Tx,
  accountId: string,
  opts: { kind: 'COST' | 'ACCUM'; ignoreUnconfirmedLegacy?: boolean; asOf?: Day },
): Promise<Decimal> {
  const { asOf } = opts;
  const range = asOf === undefined ? {} : { end: asOf };
  const movement = (await accountMovements(tx, range, { accountIds: [accountId] })).get(accountId);
  const debitNet = (movement?.debit ?? ZERO).sub(movement?.credit ?? ZERO);
  const isCost = opts.kind === 'COST';
  const loaded = await loadAssets(tx, isCost ? { assetAccountId: accountId } : { accumulatedDepAccountId: accountId });
  const legacyStart = asOf !== undefined && loaded.some((a) => a.acquisitionSource === LEGACY) ? await legacyStartDay(tx) : null;
  const settled = await settledDisposals(tx, loaded.filter((a) => a.status === STATUS_DISPOSED && !disposalJournalOf(a)).map((a) => a.id));
  const assets = loaded.filter((a) => {
    const disposal = disposalJournalOf(a);
    const byHand = settled.get(a.id);
    const goneOn = disposal ? businessDayOf(disposal.date) : byHand?.cause === JOURNALLED_BY_HAND ? byHand.day : null;
    if (asOf === undefined) return goneOn === null;
    return recognisedOn(a, legacyStart) <= asOf && (goneOn === null || goneOn > asOf);
  });
  const proven = assets.filter((a) => settled.get(a.id)?.cause !== NOT_IN_LEDGER && !(opts.ignoreUnconfirmedLegacy && a.acquisitionSource === LEGACY));
  if (isCost) return proven.reduce((left, a) => left.sub(a.acquisitionCost), debitNet);

  const posted = await loadPostedDepreciation(tx, rangeBounds(range).lt ?? null, { accumAccountId: accountId });
  const openingOf = (a: AssetFacts): Decimal => {
    const byHand = settled.get(a.id);
    if (a.acquisitionSource === LEGACY && byHand?.cause === JOURNALLED_BY_HAND) return new Prisma.Decimal(byHand.openingAccumulated);
    return asOf === undefined ? a.openingAccumulated : openingAccumulatedOn(a, asOf);
  };
  const afterOpening = proven.reduce((left, a) => left.sub(openingOf(a)), debitNet.neg());
  return assets.reduce((left, a) => left.sub(posted.get(a.id)?.asOf ?? ZERO), afterOpening);
}

/**
 * opening_as_of of an asset owned before the cut-over date `day`: that date while its fiscal year is
 * open. When that year is closed (cutoverYearClosed), the start of the earliest open year after it; the
 * caller then accepts only an opening already in the ledger, because no journal can be posted at the
 * cut-over. FISCAL_YEAR_MISSING when no year covers the cut-over date, or no year after it is open. The
 * fiscal year row is not locked: a posting still goes through assertPeriodOpen.
 */
export async function openingDayAfter(tx: Tx, day: Day): Promise<{ day: Day; cutoverYearClosed: boolean }> {
  const fy = await fiscalYearOn(tx, startOfBusinessDay(day));
  if (!fy) {
    throw new BusinessError(
      `Tahun buku untuk tanggal saldo awal ${day} tidak ditemukan. Buat tahun buku untuk tanggal ini terlebih dahulu.`,
      FISCAL_YEAR_MISSING,
    );
  }
  if (!fy.isClosed) return { day, cutoverYearClosed: false };
  return { day: await earliestOpenYearStart(tx, addDays(fiscalYearRange(fy).endDay, 1)), cutoverYearClosed: true };
}

/**
 * openingDayAfter the company's cut-over date, which is stored on first use. That locks company_settings,
 * a row the opening balance service takes after its account rows (openingBalance.ts), so call this after
 * lockAccounts and read the day beforehand from peekCutoverDate.
 */
export async function assetOpeningDay(tx: Tx, userId: string): Promise<{ day: Day; cutoverYearClosed: boolean }> {
  return openingDayAfter(tx, await resolveCutoverDate(tx, userId));
}
