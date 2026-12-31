// Posting depreciation of fixed assets (E8-R1, plan step 10 §2.4): the only place that decides whether
// a schedule row may be posted and on which day, and that writes its journal. The single post, the bulk
// run and its dry run, the arrears of closed months and the disposal (fixedAssetDisposal.ts) all come
// through here.
//
// Month rule, by the fiscal year and lock date of the row's own month:
//   open year, after the lock  dated the 1st of the month, in schedule order (DEPRECIATION_NOT_NEXT); the
//                              purchase month of a PURCHASE_MONTH asset the day the register counts the
//                              asset from (depreciationOriginDay), which is also its day in the rules below
//   open year, locked          first open day of the same year, still counted in the order
//   open year, locked up to    not posted (PERIOD_LOCKED): moving the lock back books the right year. The
//     the year end             year cannot be closed before the month is posted
//   closed or missing year     not posted (DEPRECIATION_PERIOD_CLOSED); postDepreciationArrearsInTx can
//                              catch it up
//   open year, before the      not posted (DEPRECIATION_MAY_BE_IN_OPENING): the opening balance normally
//     stored cut-over date     holds it already. The arrears can book it after a confirmation
// A month that cannot be posted never holds a later one back.
//
// Lock order (§2.2, shared with fixedAssetDepreciationCancel.ts): fixed_assets rows by id, fiscal
// years, all DEP numbers, all accounts, then the journals.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessMonthRange, startOfBusinessDay } from '../../utils/businessDate';
import { STALE_STATUS } from '../../utils/cancelClaim';
import { reserveDocumentNumbers } from '../../utils/documentNumber';
import { BusinessError } from '../../utils/errors';
import { FISCAL_YEAR_MISSING, PERIOD_LOCKED, assertPeriodsOpen, businessDay, fiscalYearOn } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import { DEPRECIATION_ENTRY_NOT_FOUND, FIXED_ASSET_NOT_ACTIVE } from '../fixedAssetDepreciationCancel';
import { DOCUMENT_RULE, findAccountProblems } from '../ledger/accountGuard';
import { sourceKeys } from '../ledger/journalSource';
import { storedCutoverDay } from '../ledger/openingBalance';
import { movedNarration, postingDayFor, type PostingDay } from '../ledger/postingDay';
import { postJournal } from '../ledger/postJournal';
import { mappedAccount } from '../systemAccounts';
import { RECOGNITION_SELECT, recognisedOn } from './assetRegisterAsOf';
import { depreciationOriginDay } from './monthlySchedule';

type Tx = Prisma.TransactionClient;

/** Error code: an earlier month of the asset that can still be posted is not posted yet. */
export const DEPRECIATION_NOT_NEXT = 'DEPRECIATION_NOT_NEXT';
/** Error code: the month lies in a closed fiscal year or in none, so it is not posted the ordinary way. */
export const DEPRECIATION_PERIOD_CLOSED = 'DEPRECIATION_PERIOD_CLOSED';
/** Error code: the row is 0 or negative (an old schedule), so there is nothing to journal. */
export const DEPRECIATION_AMOUNT_INVALID = 'DEPRECIATION_AMOUNT_INVALID';
/** Error code: arrears asked for a month that can be posted the ordinary way: open year, not before the cut-over. */
export const DEPRECIATION_NOT_ARREARS = 'DEPRECIATION_NOT_ARREARS';
/**
 * Error code: the month lies before the stored cut-over date, where its depreciation is normally part of
 * the opening balance. It is not posted the ordinary way, and arrears (409) need the caller to confirm it
 * is not in there. Arrears ask the same for a month without a fiscal year, whatever the cut-over date.
 */
export const DEPRECIATION_MAY_BE_IN_OPENING = 'DEPRECIATION_MAY_BE_IN_OPENING';

const ALREADY_POSTED_MESSAGE = 'Depresiasi sudah diposting.';

const ASSET_SELECT = {
  id: true, assetNumber: true, name: true, category: true, status: true, depreciationStart: true,
  depreciationAccountId: true, accumulatedDepAccountId: true, ...RECOGNITION_SELECT,
} as const satisfies Prisma.FixedAssetSelect;
type AssetRow = Prisma.FixedAssetGetPayload<{ select: typeof ASSET_SELECT }>;

const ENTRY_SELECT = { id: true, fixedAssetId: true, seq: true, periodDate: true, amount: true, isPosted: true } as const satisfies Prisma.DepreciationEntrySelect;
type EntryRow = Prisma.DepreciationEntryGetPayload<{ select: typeof ENTRY_SELECT }>;

/** Both accounts of an asset with a schedule; only method none has neither, and it has no rows (CHECK in the migration). */
function accountsOf(asset: AssetRow): { expenseId: string; accumulatedId: string } {
  if (!asset.depreciationAccountId || !asset.accumulatedDepAccountId) {
    throw new BusinessError('Akun beban dan akun akumulasi penyusutan wajib dipilih, kecuali untuk aset tanpa penyusutan.');
  }
  return { expenseId: asset.depreciationAccountId, accumulatedId: asset.accumulatedDepAccountId };
}

/** One schedule row with its asset, as every result below names it. */
export interface DepreciationRow {
  entryId: string;
  assetId: string;
  assetNumber: string;
  assetName: string;
  category: string;
  periodDate: Date;
  amount: Prisma.Decimal;
}

export interface PlannedDepreciation extends DepreciationRow {
  posting: PostingDay;
  debitAccountId: string;
  creditAccountId: string;
  narration: string;
}

export interface SkippedDepreciation extends DepreciationRow {
  code: string;
  message: string;
}

export interface PostedDepreciation extends DepreciationRow {
  journalEntryId: string;
  entryNumber: string;
  posting: PostingDay;
}

export interface DepreciationPlan {
  planned: PlannedDepreciation[];
  skipped: SkippedDepreciation[];
}

interface Refusal {
  code: string;
  message: string;
}

/** What the calendar says about a month, whatever asset it belongs to. */
type MonthRuling =
  | { kind: 'post'; posting: PostingDay }
  | { kind: 'refused'; refusal: Refusal };

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row]);
  return groups;
}

const periodOf = (entry: Pick<EntryRow, 'periodDate'>): string => businessDay(entry.periodDate).slice(0, 7);

/** The day the ledger should carry a month of this asset. The later start of a LEGACY asset never matters: it is NEXT_MONTH. */
const originDayOf = (entry: EntryRow, asset: AssetRow): string => {
  const periodDay = businessDay(entry.periodDate);
  return asset.depreciationStart === 'PURCHASE_MONTH' ? depreciationOriginDay(periodDay, recognisedOn(asset, null), 'PURCHASE_MONTH') : periodDay;
};

const rowOf = (entry: EntryRow, asset: AssetRow): DepreciationRow => ({
  entryId: entry.id,
  assetId: asset.id,
  assetNumber: asset.assetNumber,
  assetName: asset.name,
  category: asset.category,
  periodDate: entry.periodDate,
  amount: entry.amount,
});

const amountRefusal = (entry: EntryRow): Refusal => ({
  code: DEPRECIATION_AMOUNT_INVALID,
  message: `Nilai penyusutan ${periodOf(entry)} nol atau negatif, jadi tidak ada yang bisa dijurnal. Jadwal aset ini perlu diperbaiki.`,
});

const notActiveRefusal = (): Refusal => ({
  code: FIXED_ASSET_NOT_ACTIVE,
  message: 'Aset ini tidak aktif lagi, jadi penyusutannya tidak bisa diposting.',
});

const beforeCutoverRefusal = (originDay: string, cutoverDay: string): Refusal => ({
  code: DEPRECIATION_MAY_BE_IN_OPENING,
  message: `Bulan ${originDay.slice(0, 7)} sebelum tanggal saldo awal (${cutoverDay}), jadi penyusutannya biasanya sudah termasuk akumulasi di saldo awal dan tidak diposting seperti biasa. Bulan sejak tanggal saldo awal tetap bisa diposting. Periksa saldo awal akun akumulasi; bila bulan itu memang belum pernah dibebankan, pemegang hak journal.control bisa menyusulkannya dengan konfirmasi.`,
});

/** The month's year is open but locked to its end: posting later would put the expense in another year. */
export const lockedToYearEndRefusal = (yearName: string, period: string): Refusal => ({
  code: PERIOD_LOCKED,
  message: `Tahun buku ${yearName} masih terbuka tetapi sudah dikunci sampai akhir tahun, jadi penyusutan ${period} tidak bisa masuk tahun yang benar. Minta pemegang hak Kunci Periode memundurkan kunci.`,
});

async function rulingFor(tx: Tx, originDay: string, cutoverDay: string | null, now: Date): Promise<MonthRuling> {
  const period = originDay.slice(0, 7);
  const year = await fiscalYearOn(tx, startOfBusinessDay(originDay));
  if (!year) {
    return { kind: 'refused', refusal: {
      code: DEPRECIATION_PERIOD_CLOSED,
      message: `Belum ada tahun buku untuk penyusutan ${period}. Buat tahun bukunya bila memang belum dibuat. Bulan sebelum tahun buku pertama termasuk akumulasi penyusutan di saldo awal aset; susulkan hanya bila belum pernah dibebankan di sana.`,
    } };
  }
  if (year.isClosed) {
    return { kind: 'refused', refusal: {
      code: DEPRECIATION_PERIOD_CLOSED,
      message: `Tahun buku ${year.name} sudah ditutup, jadi penyusutan ${period} dilewati. Bulan berikutnya tetap bisa diposting; pemegang hak journal.control bisa menyusulkannya ke Laba Ditahan.`,
    } };
  }
  if (cutoverDay !== null && originDay < cutoverDay) return { kind: 'refused', refusal: beforeCutoverRefusal(originDay, cutoverDay) };
  const lockedToYearEnd = lockedToYearEndRefusal(year.name, period);
  try {
    const posting = await postingDayFor(tx, originDay, { now, byPerson: true });
    return posting.crossesOpenYear ? { kind: 'refused', refusal: lockedToYearEnd } : { kind: 'post', posting };
  } catch (error) {
    if (!(error instanceof BusinessError)) throw error;
    // The year itself exists, so a missing year here is the one after a lock up to the year end.
    if (error.code === FISCAL_YEAR_MISSING) return { kind: 'refused', refusal: lockedToYearEnd };
    return { kind: 'refused', refusal: { code: error.code ?? PERIOD_LOCKED, message: error.message } };
  }
}

/** rulingFor once per day: a bulk run asks for the same few months hundreds of times. */
function rulings(tx: Tx, cutoverDay: string | null, now: Date): (originDay: string) => Promise<MonthRuling> {
  const known = new Map<string, MonthRuling>();
  return async (originDay) => {
    const ruling = known.get(originDay) ?? (await rulingFor(tx, originDay, cutoverDay, now));
    known.set(originDay, ruling);
    return ruling;
  };
}

/** Locks the assets in id order, before anything about them is read. */
async function lockAssets(tx: Tx, assetIds: readonly string[]): Promise<void> {
  const ids = [...new Set(assetIds)].sort();
  await tx.$queryRaw`SELECT id FROM fixed_assets WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
}

/**
 * The requested rows. With `assetId`, DEPRECIATION_ENTRY_NOT_FOUND when one is unknown or not that asset's.
 * Without it (the bulk run, which collects the ids before it locks), a row that is gone is left out: confirming
 * an old asset or cancelling a registration deletes rows, and that must not stop the other assets.
 */
async function requestedEntries(tx: Tx, entryIds: readonly string[], assetId?: string): Promise<EntryRow[]> {
  const ids = [...new Set(entryIds)];
  const entries = await tx.depreciationEntry.findMany({
    where: { id: { in: ids }, ...(assetId === undefined ? {} : { fixedAssetId: assetId }) },
    select: ENTRY_SELECT,
    orderBy: { seq: 'asc' },
  });
  if (assetId !== undefined && entries.length !== ids.length) {
    throw new BusinessError('Jadwal penyusutan ini bukan milik aset tersebut.', DEPRECIATION_ENTRY_NOT_FOUND);
  }
  return entries;
}

/** The unposted schedule rows of Active assets in a WIB business month (`YYYY-MM`): what the bulk run is asked for. */
export async function dueDepreciationIds(db: Pick<Tx, 'depreciationEntry'>, month: string): Promise<string[]> {
  const [year, m] = month.split('-').map(Number);
  if (m < 1 || m > 12) throw new BusinessError("Format month harus 'YYYY-MM'.");
  const { gte, lt } = businessMonthRange(year, m);
  const due = await db.depreciationEntry.findMany({ where: { periodDate: { gte, lt }, isPosted: false, fixedAsset: { status: 'Active' } }, select: { id: true } });
  return due.map((e) => e.id);
}

/**
 * Sorts the requested rows into those that post now and those that do not, with the reason. `lock`
 * (every caller that posts) takes the asset rows first; the dry run leaves it out and writes nothing.
 * Rows come back by asset number, then schedule order.
 */
export async function planDepreciation(
  tx: Tx,
  input: {
    entryIds: readonly string[]; assetId?: string; now: Date; lock: boolean;
    /** Accept a disposed asset: the catch-up of a disposal without a journal, which posts the months it still owes. */
    allowDisposed?: boolean;
  },
): Promise<DepreciationPlan> {
  if (input.entryIds.length === 0) return { planned: [], skipped: [] };
  if (input.lock) {
    await lockAssets(tx, (await requestedEntries(tx, input.entryIds, input.assetId)).map((e) => e.fixedAssetId));
  }
  // Read again under the lock: a post or un-post that held it has moved the rows.
  const requested = await requestedEntries(tx, input.entryIds, input.assetId);
  if (requested.length === 0) return { planned: [], skipped: [] };
  const assetIds = [...new Set(requested.map((e) => e.fixedAssetId))];
  const lastPeriod = new Date(Math.max(...requested.map((e) => e.periodDate.getTime())));
  const assets = await tx.fixedAsset.findMany({ where: { id: { in: assetIds } }, select: ASSET_SELECT, orderBy: { assetNumber: 'asc' } });
  // seq follows period_date, so an earlier row is never outside this bound.
  const unposted = await tx.depreciationEntry.findMany({
    where: { fixedAssetId: { in: assetIds }, isPosted: false, periodDate: { lte: lastPeriod } },
    select: ENTRY_SELECT,
    orderBy: { seq: 'asc' },
  });
  const unpostedOf = groupBy(unposted, (e) => e.fixedAssetId);
  const requestedOf = groupBy(requested, (e) => e.fixedAssetId);
  const accountProblems = await findAccountProblems(tx, assets.flatMap((a) => Object.values(accountsOf(a))), DOCUMENT_RULE);
  const rule = rulings(tx, await storedCutoverDay(tx), input.now);

  const plan: DepreciationPlan = { planned: [], skipped: [] };
  for (const asset of assets) {
    const isPostable = asset.status === 'Active' || (input.allowDisposed === true && asset.status === 'Disposed');
    const { expenseId, accumulatedId } = accountsOf(asset);
    const own = await planAsset({ ...asset, isPostable }, requestedOf.get(asset.id) ?? [], unpostedOf.get(asset.id) ?? [], rule,
      accountProblems.get(expenseId) ?? accountProblems.get(accumulatedId));
    plan.planned.push(...own.planned);
    plan.skipped.push(...own.skipped);
  }
  return plan;
}

async function planAsset(
  asset: AssetRow & { isPostable: boolean },
  requested: readonly EntryRow[],
  unposted: readonly EntryRow[],
  rule: (originDay: string) => Promise<MonthRuling>,
  accountProblem: Refusal | undefined,
): Promise<DepreciationPlan> {
  const skip = (entry: EntryRow, r: Refusal): SkippedDepreciation => ({ ...rowOf(entry, asset), code: r.code, message: r.message });
  if (!asset.isPostable) return { planned: [], skipped: requested.map((e) => skip(e, notActiveRefusal())) };

  const { expenseId, accumulatedId } = accountsOf(asset);
  const wanted = new Set(requested.map((e) => e.id));
  const planned: PlannedDepreciation[] = [];
  const skipped = requested.filter((e) => e.isPosted).map((e) => skip(e, { code: STALE_STATUS, message: ALREADY_POSTED_MESSAGE }));
  /** Earliest month that the calendar lets through and that is not posted: it goes before the later ones. */
  let heldBy: string | null = null;
  for (const entry of unposted) {
    const isWanted = wanted.has(entry.id);
    if (!entry.amount.greaterThan(0)) {
      if (isWanted) skipped.push(skip(entry, amountRefusal(entry)));
      continue;
    }
    const ruling = await rule(originDayOf(entry, asset));
    if (ruling.kind === 'refused') {
      if (isWanted) skipped.push(skip(entry, ruling.refusal));
      continue;
    }
    if (isWanted && heldBy === null && !accountProblem) {
      planned.push({
        ...rowOf(entry, asset),
        posting: ruling.posting,
        debitAccountId: expenseId,
        creditAccountId: accumulatedId,
        narration: movedNarration(`Depresiasi ${asset.name} - ${periodOf(entry)}`, ruling.posting),
      });
      continue;
    }
    if (isWanted) {
      const notNext: Refusal | null = heldBy === null ? null : {
        code: DEPRECIATION_NOT_NEXT,
        message: `Penyusutan ${heldBy} belum diposting. Posting bulan itu dulu, baru ${periodOf(entry)}.`,
      };
      const refusal = notNext ?? accountProblem;
      if (refusal) skipped.push(skip(entry, refusal));
    }
    heldBy ??= periodOf(entry);
  }
  return { planned, skipped };
}

/** A JV journal the caller posts right after the depreciation, in the same transaction (the disposal). */
export interface FollowingJournal {
  /** Business day, `YYYY-MM-DD`. */
  day: string;
  accountIds: readonly string[];
}

const dateOf = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/**
 * Posts planned rows, one DEP journal each, in the caller's transaction that locked the assets. The
 * number and the accounts of the journal in `following` are taken together with these (§2.2), not after
 * them; the caller posts it with the returned number, also when there is no row to post.
 */
export async function postPlannedWith(
  tx: Tx,
  rows: readonly PlannedDepreciation[],
  ctx: { actorId: string; now: Date },
  following: FollowingJournal,
): Promise<{ posted: PostedDepreciation[]; followingNumber: string }> {
  const { posted, followingNumber } = await postRows(tx, rows, ctx, following);
  return { posted, followingNumber: followingNumber! };
}

async function postPlanned(
  tx: Tx, rows: readonly PlannedDepreciation[], ctx: { actorId: string; now: Date },
): Promise<PostedDepreciation[]> {
  return rows.length === 0 ? [] : (await postRows(tx, rows, ctx)).posted;
}

async function postRows(
  tx: Tx,
  rows: readonly PlannedDepreciation[],
  ctx: { actorId: string; now: Date },
  following?: FollowingJournal,
): Promise<{ posted: PostedDepreciation[]; followingNumber: string | undefined }> {
  const claimed = await tx.depreciationEntry.updateMany({
    where: { id: { in: rows.map((r) => r.entryId) }, isPosted: false },
    data: { isPosted: true },
  });
  if (claimed.count !== rows.length) throw new BusinessError(ALREADY_POSTED_MESSAGE, STALE_STATUS);

  const byDay = groupBy(rows, (r) => r.posting.day);
  const days = [...byDay.keys()].sort();
  await assertPeriodsOpen(tx, days.map((day) => ({ date: dateOf(day) })), 'penyusutan');
  const reserved = await reserveDocumentNumbers(tx, [
    ...days.map((day) => ({ prefix: 'DEP' as const, date: dateOf(day), count: byDay.get(day)!.length })),
    ...(following ? [{ prefix: 'JV' as const, date: dateOf(following.day), count: 1 }] : []),
  ]);
  const numberOf = new Map(days.flatMap((day, d) => byDay.get(day)!.map((r, i) => [r.entryId, reserved[d][i]] as const)));
  await lockAccounts(tx, [...rows.flatMap((r) => [r.debitAccountId, r.creditAccountId]), ...(following?.accountIds ?? [])]);

  const posted: PostedDepreciation[] = [];
  for (const row of rows) {
    const { journal } = await postJournal(tx, {
      date: dateOf(row.posting.day),
      narration: row.narration,
      lines: [
        { accountId: row.debitAccountId, debit: row.amount, description: `Beban depresiasi ${row.assetName}` },
        { accountId: row.creditAccountId, credit: row.amount, description: `Akm. depresiasi ${row.assetName}` },
      ],
      sourceType: 'DEPRECIATION',
      sourceKey: sourceKeys.depreciation(row.entryId),
      createdBy: ctx.actorId,
      entryNumber: numberOf.get(row.entryId),
      accountRule: DOCUMENT_RULE,
      partyRule: 'off',
      now: ctx.now,
    });
    await tx.depreciationEntry.update({ where: { id: row.entryId }, data: { journalEntryId: journal.id } });
    posted.push({
      entryId: row.entryId, assetId: row.assetId, assetNumber: row.assetNumber, assetName: row.assetName, category: row.category,
      periodDate: row.periodDate, amount: row.amount, journalEntryId: journal.id, entryNumber: journal.entryNumber, posting: row.posting,
    });
  }

  for (const [assetId, own] of groupBy(rows, (r) => r.assetId)) {
    const total = own.reduce((sum, r) => sum.plus(r.amount.toString()), new Decimal(0)).toFixed(2);
    await tx.fixedAsset.update({
      where: { id: assetId },
      data: { accumulatedDepreciation: { increment: total }, bookValue: { decrement: total } },
    });
  }
  return { posted, followingNumber: following && reserved[days.length][0] };
}

/**
 * Posts schedule rows by the month rule above. Rows it refuses come back in `skipped` with a code and
 * a message, and nothing is written for them; a caller that posts one row turns that into an error.
 * `assetId` additionally requires every row to exist and be that asset's (DEPRECIATION_ENTRY_NOT_FOUND).
 */
export async function postDepreciationEntriesInTx(
  tx: Tx,
  input: { entryIds: readonly string[]; actorId: string; assetId?: string; now: Date },
): Promise<{ posted: PostedDepreciation[]; skipped: SkippedDepreciation[] }> {
  const plan = await planDepreciation(tx, { entryIds: input.entryIds, assetId: input.assetId, now: input.now, lock: true });
  return { posted: await postPlanned(tx, plan.planned, input), skipped: plan.skipped };
}

export interface DepreciationArrearsInput {
  assetId: string;
  entryIds: readonly string[];
  /** Debit side: retained earnings (the year it belongs to is closed) or the asset's expense account. */
  counter: 'RETAINED_EARNINGS' | 'EXPENSE';
  actorId: string;
  now: Date;
  /** Accept an asset disposed without a journal (the catch-up of old disposals). No API route sets it. */
  allowDisposed?: boolean;
  /**
   * Months without a fiscal year or before the stored cut-over date were never charged in the opening
   * balance. Without it they are refused (DEPRECIATION_MAY_BE_IN_OPENING): booking them again would
   * double the accumulated depreciation.
   */
  confirmNotInOpening?: boolean;
  /** Appended to the narration. */
  reason?: string;
}

/**
 * Catches up months of a closed or missing fiscal year, or from before the stored cut-over date: one
 * journal per row, dated the first day of the open period (the month's own day when its year is open).
 * The rows become posted like any other, so the register needs no special case; the un-post accepts
 * them in any order. All or nothing: a row that is posted, that can be posted the ordinary way
 * (DEPRECIATION_NOT_ARREARS), or that may be in the opening balance and is unconfirmed
 * (DEPRECIATION_MAY_BE_IN_OPENING) refuses the call. The route behind it requires journal.control.
 */
export async function postDepreciationArrearsInTx(tx: Tx, input: DepreciationArrearsInput): Promise<PostedDepreciation[]> {
  await lockAssets(tx, [input.assetId]);
  const asset = await tx.fixedAsset.findUnique({ where: { id: input.assetId }, select: ASSET_SELECT });
  if (!asset) throw new BusinessError('Aset tidak ditemukan.');
  if (asset.status !== 'Active' && !(input.allowDisposed && asset.status === 'Disposed')) {
    const refusal = notActiveRefusal();
    throw new BusinessError(refusal.message, refusal.code);
  }
  const entries = await requestedEntries(tx, input.entryIds, asset.id);
  const { expenseId, accumulatedId } = accountsOf(asset);
  const debitAccountId = input.counter === 'EXPENSE' ? expenseId : (await mappedAccount(tx, 'RETAINED_EARNINGS')).id;
  const cutoverDay = await storedCutoverDay(tx);

  const rows: PlannedDepreciation[] = [];
  for (const entry of entries) {
    if (entry.isPosted) throw new BusinessError(ALREADY_POSTED_MESSAGE, STALE_STATUS);
    if (!entry.amount.greaterThan(0)) {
      const refusal = amountRefusal(entry);
      throw new BusinessError(refusal.message, refusal.code);
    }
    const originDay = originDayOf(entry, asset);
    const year = await fiscalYearOn(tx, startOfBusinessDay(originDay));
    const beforeCutover = cutoverDay !== null && originDay < cutoverDay;
    if (year && !year.isClosed && !beforeCutover) {
      throw new BusinessError(
        `Tahun buku ${year.name} masih terbuka, jadi penyusutan ${periodOf(entry)} diposting seperti biasa, bukan sebagai susulan.`,
        DEPRECIATION_NOT_ARREARS,
      );
    }
    if (beforeCutover && !input.confirmNotInOpening) {
      const refusal = beforeCutoverRefusal(originDay, cutoverDay);
      throw new BusinessError(refusal.message, refusal.code, 409);
    }
    if (!year && !input.confirmNotInOpening) {
      throw new BusinessError(
        `Belum ada tahun buku untuk penyusutan ${periodOf(entry)}. Bila bulan itu sebelum tahun buku pertama, penyusutannya biasanya sudah termasuk akumulasi di saldo awal, dan menyusulkannya membuat akumulasi tercatat dua kali. Periksa saldo awal akun akumulasi, lalu konfirmasi bila bulan itu memang belum pernah dibebankan.`,
        DEPRECIATION_MAY_BE_IN_OPENING,
        409,
      );
    }
    const posting = await postingDayFor(tx, originDay, { now: input.now, moveFromMissingYear: true, byPerson: true });
    const narration = movedNarration(`Penyusutan susulan ${asset.name} - ${periodOf(entry)}`, posting);
    rows.push({
      ...rowOf(entry, asset),
      posting,
      debitAccountId,
      creditAccountId: accumulatedId,
      narration: input.reason ? `${narration}: ${input.reason}` : narration,
    });
  }
  return postPlanned(tx, rows, input);
}
