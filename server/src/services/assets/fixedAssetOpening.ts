// Depreciation from before an asset is registered (E8-R4, plan step 10 §2.4, PR-10.A4b), in two shapes:
//   OPENING       the asset was owned before the cut-over date. Its accumulated depreciation up to the day
//                 before opening_as_of is posted with the cost against the opening equity, or, with
//                 alreadyInGl, is in the ledger already and nothing is posted;
//   closed months the asset is linked to an older purchase journal, and its first months can no longer be
//                 posted the ordinary way. The registration decides them at once: IN_OPENING (charged
//                 already, they become opening accumulated depreciation) or ARREARS (never charged, caught
//                 up in the same transaction, against the expense while the month's year is open and
//                 against retained earnings otherwise). No row is left behind in a closed year.
// registerFixedAssetInTx (fixedAssetAcquisition.ts) calls these; claims on the ledger are checked only
// after it locked the accounts, so two registrations never take the same balance.

import Decimal from 'decimal.js';
import type { FiscalYear, Prisma } from '@prisma/client';
import { addDays, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { assertPeriodOpen, assertPeriodsOpen, businessDay, fiscalYearOn, fiscalYearRange } from '../../utils/periodGuard';
import { OPENING_DATE_MISMATCH, peekCutoverDate, storedCutoverDay } from '../ledger/openingBalance';
import { postingDayFor } from '../ledger/postingDay';
import { ASSET_CANCELLED } from './assetJournalLink';
import { assetOpeningDay, openingDayAfter, unclaimedBalance } from './assetRegisterAsOf';
import type { OpeningPosition } from './fixedAssetCreate';
import { lockedToYearEndRefusal, type DepreciationArrearsInput } from './fixedAssetPosting';
import type { MonthlyScheduleRow } from './monthlySchedule';

type Tx = Prisma.TransactionClient;

/** Error code: an OPENING asset was acquired on or after the cut-over date. */
export const OPENING_AFTER_CUTOVER = 'OPENING_AFTER_CUTOVER';
/** Error code: the cut-over year is closed, so only an opening already in the ledger can be registered. */
export const OPENING_YEAR_CLOSED = 'OPENING_YEAR_CLOSED';
/** Error code: the ledger does not hold what the registration says it holds, next to the assets registered already. */
export const OPENING_EXCEEDS_LEDGER = 'OPENING_EXCEEDS_LEDGER';
/** Error code (409): the ledger already holds an unregistered balance as large as the cost. */
export const OPENING_MAY_DUPLICATE = 'OPENING_MAY_DUPLICATE';
/** Error code (409): months of the schedule cannot be posted any more and `closedMonths` does not decide them. */
export const CLOSED_MONTHS_UNDECIDED = 'CLOSED_MONTHS_UNDECIDED';
/** Error code: a new acquisition journal for an asset whose first depreciation months lie before the stored cut-over date. */
export const ACQUISITION_BEFORE_CUTOVER = 'ACQUISITION_BEFORE_CUTOVER';
/** Error code: closedMonths, openingAccumulated or remainingMonths was given where nothing uses it. */
export const CLOSED_MONTHS_NOT_APPLICABLE = 'CLOSED_MONTHS_NOT_APPLICABLE';

export const CLOSED_MONTHS_DECISIONS = ['IN_OPENING', 'ARREARS'] as const;
export type ClosedMonthsDecision = (typeof CLOSED_MONTHS_DECISIONS)[number];

export const rupiah = (amount: Decimal): string => amount.toNumber().toLocaleString('id-ID', { maximumFractionDigits: 2 });

const dateOf = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

// ---- assets owned before the cut-over ----

export interface OpeningDay {
  day: string;
  fiscalYear: FiscalYear;
}

/**
 * opening_as_of of an asset acquired on `acquisitionDay` and its open fiscal year, share-locked. With a
 * journal the cut-over day must also be after the monthly lock. Refuses an asset acquired on or after the
 * cut-over date, and a journal in a closed cut-over year. Stores nothing: settleOpeningDay does.
 */
export async function resolveOpeningDay(tx: Tx, acquisitionDay: string, alreadyInGl: boolean): Promise<OpeningDay> {
  const { day: cutover } = await peekCutoverDate(tx);
  if (acquisitionDay >= cutover) {
    throw new BusinessError(
      `Tanggal perolehan ${acquisitionDay} tidak sebelum tanggal saldo awal ${cutover}, jadi aset ini bukan saldo awal. Buat jurnal perolehannya atau tautkan jurnal pembeliannya.`,
      OPENING_AFTER_CUTOVER,
    );
  }
  const { day, cutoverYearClosed } = await openingDayAfter(tx, cutover);
  if (cutoverYearClosed && !alreadyInGl) {
    throw new BusinessError(
      `Tahun buku tanggal saldo awal ${cutover} sudah ditutup, jadi jurnal saldo awal aset tidak bisa dibuat. Daftarkan aset ini sebagai saldo awal yang sudah ada di buku besar.`,
      OPENING_YEAR_CLOSED,
    );
  }
  return { day, fiscalYear: await assertPeriodOpen(tx, { date: dateOf(day) }, 'jurnal', { ignoreLock: alreadyInGl }) };
}

/** Stores the cut-over date when none was, and refuses when the opening day is no longer `day`. After lockAccounts. */
export async function settleOpeningDay(tx: Tx, day: string, actorId: string): Promise<void> {
  const settled = await assetOpeningDay(tx, actorId);
  if (settled.day === day) return;
  throw new BusinessError(
    `Tanggal saldo awal berubah menjadi ${settled.day} saat saldo awal diproses. Ulangi penyimpanan.`,
    OPENING_DATE_MISMATCH,
  );
}

/**
 * The ledger holds at least `amount` on the account that no registered asset accounts for, now and, with
 * `asOf`, on the day the register starts to count it: a balance that arose later belongs to another asset.
 * Accounts locked by the caller. `balances` keeps what was read, less the claims that passed, so a list of
 * assets that name one `asOf` reads each account once. A claim on another day drops the days it did not
 * check, so the caller stores each asset before it checks the next.
 */
export async function assertInLedger(
  tx: Tx,
  accountId: string,
  kind: 'COST' | 'ACCUM',
  amount: Decimal,
  opts: { asOf?: string; ignoreUnconfirmedLegacy?: boolean; balances?: Map<string, Decimal> } = {},
): Promise<void> {
  if (amount.isZero()) return;
  const { ignoreUnconfirmedLegacy, balances } = opts;
  const account = `${kind}:${accountId}:`;
  for (const key of balances?.keys() ?? []) {
    if (key.startsWith(account) && key !== account && key !== `${account}${opts.asOf}`) balances?.delete(key);
  }
  for (const asOf of opts.asOf === undefined ? [undefined] : [undefined, opts.asOf]) {
    const key = `${account}${asOf ?? ''}`;
    const unclaimed = balances?.get(key)
      ?? new Decimal((await unclaimedBalance(tx, accountId, { kind, ignoreUnconfirmedLegacy, asOf })).toString());
    if (amount.greaterThan(unclaimed)) throw exceedsLedgerError(kind, amount, Decimal.max(unclaimed, 0), asOf);
    balances?.set(key, unclaimed.minus(amount));
  }
}

function exceedsLedgerError(kind: 'COST' | 'ACCUM', amount: Decimal, unclaimed: Decimal, asOf?: string): BusinessError {
  const [left, wanted] = [rupiah(unclaimed), rupiah(amount)];
  const now = kind === 'COST'
    ? `Saldo akun aset di buku besar yang belum terdaftar tinggal Rp ${left}, kurang dari harga perolehan Rp ${wanted}.`
    : `Saldo akumulasi penyusutan di buku besar yang belum terdaftar tinggal Rp ${left}, kurang dari akumulasi awal Rp ${wanted}.`;
  const onDay = kind === 'COST'
    ? `Pada ${asOf}, saldo akun aset di buku besar yang belum terdaftar hanya Rp ${left}, kurang dari harga perolehan Rp ${wanted}. Saldo yang timbul sesudahnya milik aset lain.`
    : `Pada ${asOf}, saldo akumulasi penyusutan di buku besar yang belum terdaftar hanya Rp ${left}, kurang dari akumulasi awal Rp ${wanted}. Saldo yang timbul sesudahnya bukan akumulasi awal aset ini.`;
  return new BusinessError(asOf === undefined ? now : onDay, OPENING_EXCEEDS_LEDGER);
}

/** What one asset (`row`) says the ledger holds for it already, from the opening day `asOf` on. */
export interface LedgerClaim {
  accountId: string;
  kind: 'COST' | 'ACCUM';
  amount: Decimal;
  asOf: string;
}

/** Runs what concerns one of several inputs; a file wraps it to name the row in a refusal. */
export type RowScope = <T>(row: number, run: () => Promise<T>) => Promise<T>;

/** Runs a check on what `rows` need on one account together: a refusal names the only row, or the account and their number. */
export async function checkTogether(tx: Tx, accountId: string, rows: readonly number[], inRow: RowScope, check: () => Promise<void>): Promise<void> {
  if (rows.length === 1) return inRow(rows[0], check);
  try {
    await check();
  } catch (error) {
    if (!(error instanceof BusinessError)) throw error;
    throw new BusinessError(`Jumlah ${rows.length} aset di akun ${await accountTitle(tx, accountId)}: ${error.message}`, error.code, error.status);
  }
}

async function accountTitle(tx: Tx, accountId: string): Promise<string> {
  const { accountNumber, name } = await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { accountNumber: true, name: true } });
  return `${accountNumber} ${name}`;
}

/**
 * assertInLedger for claims made together: on each opening day the claims from that day or before are one
 * sum per account, so two assets never pass on the same balance.
 */
export async function assertClaimsInLedger(tx: Tx, claims: ReadonlyArray<LedgerClaim & { row: number }>, inRow: RowScope): Promise<void> {
  const held = claims.filter((c) => !c.amount.isZero());
  for (const key of new Set(held.map((c) => `${c.kind}:${c.accountId}`))) {
    const group = held.filter((c) => `${c.kind}:${c.accountId}` === key);
    const [{ accountId, kind }] = group;
    for (const asOf of [...new Set(group.map((c) => c.asOf))].sort()) {
      const due = group.filter((c) => c.asOf <= asOf);
      const total = due.reduce((sum, c) => sum.plus(c.amount), new Decimal(0));
      await checkTogether(tx, accountId, due.map((c) => c.row), inRow, () => assertInLedger(tx, accountId, kind, total, { asOf }));
    }
  }
}

/**
 * No asset registered as already in the ledger has taken the debit of the linked journal of `journalDay`:
 * the account holds `cost` unregistered now and on the last opening day from that journal on. LEGACY
 * assets do not count, or an unconfirmed one would hold back the rightful link. Accounts locked by the caller;
 * `balances` as in assertInLedger.
 */
export async function assertLinkedCostUnclaimed(
  tx: Tx, accountId: string, cost: Decimal, journalDay: string, balances?: Map<string, Decimal>,
): Promise<void> {
  const { _max: last } = await tx.fixedAsset.aggregate({
    where: { assetAccountId: accountId, acquisitionSource: 'OPENING', status: { not: ASSET_CANCELLED }, openingAsOf: { gte: dateOf(journalDay) } },
    _max: { openingAsOf: true },
  });
  const asOf = last.openingAsOf ? businessDay(last.openingAsOf) : undefined;
  await assertInLedger(tx, accountId, 'COST', cost, { asOf, ignoreUnconfirmedLegacy: true, balances });
}

/** One asset (`row`) whose opening journal is about to be posted. */
export interface NewOpening {
  row: number;
  name: string;
  accountId: string;
  cost: Decimal;
}

/** Assets named per account in a refusal; the others are counted. */
const MAX_NAMED_ASSETS = 20;

/**
 * 409 when an account already holds an unregistered balance of at least the cost of an opening: it was
 * probably imported. One confirmation waives this for all `openings`, so the refusal covers every one it
 * concerns, on every account, the most expensive first. Checked before any of them is posted, which holds
 * for all: an opening journal and its asset leave the unregistered balance as it was.
 */
export async function assertNotInLedger(tx: Tx, openings: readonly NewOpening[], inRow: RowScope): Promise<void> {
  const held: Array<{ accountId: string; unclaimed: Decimal; assets: NewOpening[] }> = [];
  for (const accountId of new Set(openings.map((o) => o.accountId))) {
    const unclaimed = new Decimal((await unclaimedBalance(tx, accountId, { kind: 'COST' })).toString());
    const assets = openings
      .filter((o) => o.accountId === accountId && o.cost.lessThanOrEqualTo(unclaimed))
      .sort((a, b) => b.cost.comparedTo(a.cost));
    if (assets.length > 0) held.push({ accountId, unclaimed, assets });
  }
  const suspects = held.flatMap(({ assets }) => assets);
  if (suspects.length === 0) return;
  if (suspects.length === 1) return inRow(suspects[0].row, async () => { throw mayDuplicateError(held[0].unclaimed); });

  const perAccount: string[] = [];
  for (const { accountId, unclaimed, assets } of held) {
    const names = assets.slice(0, MAX_NAMED_ASSETS).map(({ row, name }) => `#${row + 1} ${name}`);
    const others = assets.length - names.length;
    perAccount.push(`${await accountTitle(tx, accountId)} (Rp ${rupiah(unclaimed)}): ${[...names, ...(others > 0 ? [`+${others}`] : [])].join(', ')}`);
  }
  throw new BusinessError(
    `${suspects.length} aset mungkin sudah ada di buku besar, karena harga perolehannya tidak melebihi saldo akun aset yang belum terdaftar: ${perAccount.join('; ')}. Aset yang termasuk di saldo itu harus diimpor terpisah sebagai saldo awal yang sudah ada di buku besar; jurnal baru akan mencatatnya dua kali. Konfirmasi berlaku untuk semua aset di berkas ini, jadi konfirmasi hanya bila tidak satu pun sudah ada di buku besar.`,
    OPENING_MAY_DUPLICATE,
    409,
  );
}

function mayDuplicateError(unclaimed: Decimal): BusinessError {
  return new BusinessError(
    `Akun aset ini sudah memuat Rp ${rupiah(unclaimed)} di buku besar yang belum terdaftar. Bila aset ini termasuk di sana, daftarkan sebagai saldo awal yang sudah ada di buku besar; jurnal baru akan mencatatnya dua kali. Konfirmasi bila aset ini memang belum ada di buku besar.`,
    OPENING_MAY_DUPLICATE,
    409,
  );
}

// ---- months that can no longer be posted ----

/**
 * The leading rows of a schedule up to the last one in a closed fiscal year or before the stored cut-over
 * date: fixedAssetPosting.ts refuses those months. The year of the first row after them is share-locked,
 * so it cannot be closed, with that row unseen, before this registration commits.
 */
export async function closedMonthsOf(tx: Tx, schedule: readonly MonthlyScheduleRow[]): Promise<MonthlyScheduleRow[]> {
  const cutoverDay = await storedCutoverDay(tx);
  const closedYears = (await tx.fiscalYear.findMany({ where: { isClosed: true } })).map(fiscalYearRange);
  const isClosed = ({ periodDate }: MonthlyScheduleRow): boolean => {
    const day = businessDay(periodDate);
    return (cutoverDay !== null && day < cutoverDay) || closedYears.some((y) => y.startDay <= day && day <= y.endDay);
  };
  const count = schedule.findLastIndex(isClosed) + 1;
  const next = schedule[count];
  if (next && (await fiscalYearOn(tx, startOfBusinessDay(businessDay(next.periodDate))))) {
    await assertPeriodOpen(tx, { date: next.periodDate }, 'penyusutan', { ignoreLock: true });
  }
  return schedule.slice(0, count);
}

const totalOf = (rows: readonly MonthlyScheduleRow[]): Decimal => rows.reduce((sum, r) => sum.plus(r.amount), new Decimal(0));
const monthOf = (row: MonthlyScheduleRow): string => businessDay(row.periodDate).slice(0, 7);

const spanOf = (rows: readonly MonthlyScheduleRow[]) =>
  ({ count: rows.length, from: monthOf(rows[0]), to: monthOf(rows[rows.length - 1]), total: rupiah(totalOf(rows)) });

/** NEW_JOURNAL: these months would stay unposted for good, and the close check does not look at them. */
export function newJournalTooEarlyError(closed: readonly MonthlyScheduleRow[]): BusinessError {
  const { count, from, to, total } = spanOf(closed);
  return new BusinessError(
    `${count} bulan penyusutan aset ini (${from} s.d. ${to}, Rp ${total}) ada sebelum tanggal saldo awal, jadi aset ini tidak bisa didaftarkan dengan jurnal perolehan baru. Daftarkan sebagai saldo awal, atau tautkan jurnal pembeliannya bila sudah ada di buku besar.`,
    ACQUISITION_BEFORE_CUTOVER,
  );
}

export function undecidedMonthsError(closed: readonly MonthlyScheduleRow[]): BusinessError {
  const { count, from, to, total } = spanOf(closed);
  return new BusinessError(
    `${count} bulan penyusutan aset ini (${from} s.d. ${to}, Rp ${total}) ada di tahun buku tertutup atau sebelum tanggal saldo awal. Tentukan apakah bulan itu sudah dibebankan di buku besar, atau belum dan perlu disusulkan.`,
    CLOSED_MONTHS_UNDECIDED,
    409,
  );
}

/**
 * The opening position of closed months already charged in the ledger: from the 1st of the month after
 * them. `accumulated` replaces the schedule's own total when the ledger was charged another amount.
 */
export function openingOfClosedMonths(
  closed: readonly MonthlyScheduleRow[],
  usefulLifeMonths: number,
  given: { accumulated?: Decimal; months?: number },
): OpeningPosition {
  const last = closed[closed.length - 1];
  const lastDay = businessDay(last.periodDate);
  return {
    accumulated: given.accumulated ?? totalOf(closed),
    // 31 days after the 1st is always in the next month.
    asOf: `${addDays(lastDay, 31).slice(0, 7)}-01`,
    months: given.months ?? usefulLifeMonths - last.seq,
  };
}

/** A month to catch up: its schedule row, the day it is journalled on, and what is debited. */
export interface ArrearsMonth {
  seq: number;
  day: Date;
  counter: DepreciationArrearsInput['counter'];
}

/**
 * How `closed` is caught up, the posting periods checked and share-locked. A month before the cut-over date
 * whose own year is still open is charged to that year's expense; the others can only reach retained
 * earnings (owner decision #18).
 */
export async function planArrears(tx: Tx, closed: readonly MonthlyScheduleRow[], now: Date): Promise<ArrearsMonth[]> {
  const months: ArrearsMonth[] = [];
  for (const row of closed) {
    const originDay = businessDay(row.periodDate);
    const year = await fiscalYearOn(tx, startOfBusinessDay(originDay));
    const posting = await postingDayFor(tx, originDay, { now, moveFromMissingYear: true, byPerson: true });
    if (year && posting.crossesOpenYear) {
      const refusal = lockedToYearEndRefusal(year.name, monthOf(row));
      throw new BusinessError(refusal.message, refusal.code);
    }
    months.push({ seq: row.seq, day: dateOf(posting.day), counter: year && !year.isClosed ? 'EXPENSE' : 'RETAINED_EARNINGS' });
  }
  await assertPeriodsOpen(tx, months.map(({ day }) => ({ date: day })), 'penyusutan');
  return months;
}
