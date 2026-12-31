// Disposing of a fixed asset with its journal, and taking the disposal back (E8-R3, plan step 10 §2.4).
//
// A disposal posts the depreciation up to the disposal date first (the month of the disposal included,
// owner decision #1), then one journal: DR accumulated depreciation, DR the proceeds account, CR the
// asset at cost, the difference to ASSET_DISPOSAL_GAIN_LOSS (one account, loss on the debit side, #2).
// The amounts come from the asset register (assetPosition), so the register and the ledger drop the
// asset by the same figures. Proceeds exclude VAT: output VAT under Article 16D and the final income tax on
// land and buildings are not part of the journal, the caller is only warned (disposalWarnings.ts).
//
// Months up to the disposal date that cannot be posted (closed or missing fiscal year, before the
// cut-over date) were never charged, so their amount ends up in the gain or loss: 409
// DISPOSAL_HAS_ARREARS until the caller catches them up or acknowledges it.
//
// catchUp journals an asset that was disposed of before disposals were posted (step 11, with the
// accountant's approval; no API route sets it): the journal may be dated later than the disposal, and the
// gain or loss may go to retained earnings. Its journal has its own sourceKey, and only cancelDisposalInTx
// with restoreTo undoes it: the ordinary cancel would make an asset sold long ago Active again.
//
// Lock order (§2.4): the asset row, fiscal years, all numbers, all accounts (postPlannedWith).

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayOf, businessToday } from '../../utils/businessDate';
import { STALE_STATUS, type CancelTrail } from '../../utils/cancelClaim';
import { BusinessError } from '../../utils/errors';
import { voidJournalInTx } from '../../utils/journalCancel';
import type { JournalLineInput } from '../../utils/journalLineRules';
import { assertPeriodOpen, businessDay } from '../../utils/periodGuard';
import { FIXED_ASSET_NOT_ACTIVE } from '../fixedAssetDepreciationCancel';
import {
  assertPostableAccount, assertPostableAccounts, CATCH_UP_GAIN_LOSS_RULE, DISPOSAL_PROCEEDS_RULE, DOCUMENT_RULE, type PostableRule,
} from '../ledger/accountGuard';
import { sourceKeys } from '../ledger/journalSource';
import { postJournal } from '../ledger/postJournal';
import { assetDisposalGainLossAccount } from '../ledger/systemRoleAccounts';
import { assetPosition, type AcquisitionSource } from './assetRegisterAsOf';
import {
  DEPRECIATION_AMOUNT_INVALID, DEPRECIATION_MAY_BE_IN_OPENING, DEPRECIATION_PERIOD_CLOSED,
  planDepreciation, postPlannedWith, type PlannedDepreciation, type PostedDepreciation, type SkippedDepreciation,
} from './fixedAssetPosting';

type Tx = Prisma.TransactionClient;

/** fixed_assets.disposal_kind (CHECK in the migration). */
export const DISPOSAL_KINDS = ['SALE', 'SCRAP', 'LOST'] as const;
export type DisposalKind = (typeof DISPOSAL_KINDS)[number];

/** Error code: a LEGACY asset, whose cost and accumulated depreciation are not confirmed against the ledger yet. */
export const ASSET_LEGACY_UNCONFIRMED = 'ASSET_LEGACY_UNCONFIRMED';
/** Error code: the disposal date is after today or before the asset is in the books. */
export const DISPOSAL_DATE_INVALID = 'DISPOSAL_DATE_INVALID';
/** Error code: depreciation after the disposal is posted already: a later month, or a journal dated after the disposal journal. */
export const DISPOSAL_BEFORE_POSTED_DEPRECIATION = 'DISPOSAL_BEFORE_POSTED_DEPRECIATION';
/** Error code (409): months up to the disposal date were never charged and cannot be posted now. */
export const DISPOSAL_HAS_ARREARS = 'DISPOSAL_HAS_ARREARS';
/** Error code: the proceeds, their account or the notes do not fit the kind of disposal. */
export const DISPOSAL_INPUT_INVALID = 'DISPOSAL_INPUT_INVALID';
/** Error code: the asset was disposed of without a journal, before disposals were posted. */
export const DISPOSAL_JOURNAL_MISSING = 'DISPOSAL_JOURNAL_MISSING';
/** Error code: a catch-up of an asset that is not disposed of, or whose disposal has its journal. */
export const DISPOSAL_NOT_CATCH_UP = 'DISPOSAL_NOT_CATCH_UP';
/** Error code: the disposal was caught up, so only an undo that restores the old disposal may take it back. */
export const DISPOSAL_IS_CATCH_UP = 'DISPOSAL_IS_CATCH_UP';

const LEGACY: AcquisitionSource = 'LEGACY';
/** Skipped rows whose amount goes into the gain or loss, once acknowledged. */
const NEVER_CHARGED: ReadonlySet<string> = new Set([DEPRECIATION_PERIOD_CLOSED, DEPRECIATION_MAY_BE_IN_OPENING]);
/** Months named in a message; more are counted. */
const MAX_NAMED = 12;
const KIND_LABELS: Record<DisposalKind, string> = { SALE: 'dijual', SCRAP: 'dibuang', LOST: 'hilang' };

/** Journals an asset that was disposed of without a journal (plan step 10 §2.4, for step 11). */
export interface DisposalCatchUp {
  /** Business day of the journal, from the disposal date up to today; its period must be open. */
  journalDate: string;
  /** Takes the gain or loss instead of ASSET_DISPOSAL_GAIN_LOSS: retained earnings when the year of the disposal is closed. */
  gainLossAccountId?: string;
  /**
   * The proceeds were booked when the asset was sold, e.g. as other income: they are stored on the asset, but
   * the journal has no line for them, so the money is not counted twice. The book value then goes to
   * gainLossAccountId, normally the account the proceeds were credited to, which is left with the gain or loss.
   */
  proceedsAlreadyBooked?: boolean;
  /**
   * The same, but the account the proceeds were credited to gives them back in full, so that the whole gain or
   * loss lands on the gain/loss account like that of any other disposal.
   */
  proceedsBookedTo?: string;
}

export interface DisposalQuestion {
  assetId: string;
  /** Business day, `YYYY-MM-DD`. */
  disposalDate: string;
  /** Without VAT. */
  proceeds: Decimal.Value;
  proceedsAccountId?: string | null;
  catchUp?: DisposalCatchUp;
  now: Date;
}

export interface DisposeFixedAssetInput extends DisposalQuestion {
  kind: DisposalKind;
  buyerPartyId?: string | null;
  /** Required for SCRAP and LOST. */
  notes?: string | null;
  /** Where the proof of the disposal is: a sales Invoice number, a report of destruction, a link. */
  disposalProof?: string | null;
  /** The user accepts that months never charged end up in the gain or loss. */
  acknowledgeUnposted?: boolean;
  actorId: string;
}

/** One line of the disposal journal; accountId is null while a preview has no proceeds account yet. */
interface DisposalLine {
  accountId: string | null;
  debit: Decimal;
  credit: Decimal;
}

export interface DisposalPlan {
  asset: { id: string; assetNumber: string; name: string };
  /** Depreciation posted together with the disposal. */
  planned: PlannedDepreciation[];
  /** Months up to the disposal date that were never charged and cannot be posted now. */
  neverCharged: SkippedDepreciation[];
  cost: Decimal;
  /** Including `planned`. */
  accumulated: Decimal;
  bookValue: Decimal;
  proceeds: Decimal;
  /** Proceeds less book value: positive is a gain, negative a loss. */
  gainLoss: Decimal;
  lines: DisposalLine[];
}

export interface DisposalResult extends Omit<DisposalPlan, 'planned'> {
  journalEntryId: string;
  entryNumber: string;
  posted: PostedDepreciation[];
}

const ZERO = new Decimal(0);
const dateOf = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const rupiah = (amount: Decimal): string => amount.toNumber().toLocaleString('id-ID', { maximumFractionDigits: 2 });
const sumOf = (rows: ReadonlyArray<{ amount: Prisma.Decimal }>): Decimal => rows.reduce((sum, r) => sum.plus(r.amount.toString()), ZERO);

function monthList(dates: readonly Date[]): string {
  const months = [...new Set(dates.map((d) => businessDay(d).slice(0, 7)))].sort();
  const named = months.slice(0, MAX_NAMED).join(', ');
  return months.length > MAX_NAMED ? `${named} (+${months.length - MAX_NAMED})` : named;
}

/** The question about months never charged: the 409 of a disposal and a warning of its preview; null without any. */
export function neverChargedMessage(plan: Pick<DisposalPlan, 'neverCharged'>): string | null {
  if (plan.neverCharged.length === 0) return null;
  const months = monthList(plan.neverCharged.map((s) => s.periodDate));
  const total = rupiah(sumOf(plan.neverCharged));
  const text = `${plan.neverCharged.length} bulan penyusutan (${months}) tidak pernah dibebankan, jadi Rp ${total} masuk ke laba/rugi pelepasan. Susulkan dulu, atau konfirmasi untuk tetap melepas aset.`;
  return plan.neverCharged.some((s) => s.code === DEPRECIATION_MAY_BE_IN_OPENING)
    ? `${text} Sebagian bulan itu sebelum tanggal saldo awal dan mungkin sudah ada di saldo awal akumulasi penyusutan; periksa dulu.`
    : text;
}

/**
 * The disposal journal: zero lines left out (an asset without depreciation has no contra account), a loss on
 * the debit side of the gain/loss account. Proceeds booked before leave the book value as the difference.
 */
export function disposalLines(
  amounts: Pick<DisposalPlan, 'cost' | 'accumulated' | 'proceeds' | 'gainLoss'>,
  accounts: { asset: string; accumulated: string | null; proceeds: string | null; gainLoss: string },
  { proceedsAlreadyBooked = false }: Pick<DisposalCatchUp, 'proceedsAlreadyBooked'> = {},
): DisposalLine[] {
  const { cost, accumulated } = amounts;
  const proceeds = proceedsAlreadyBooked ? ZERO : amounts.proceeds;
  const gainLoss = proceedsAlreadyBooked ? amounts.gainLoss.minus(amounts.proceeds) : amounts.gainLoss;
  return [
    { accountId: accounts.proceeds, debit: proceeds, credit: ZERO },
    { accountId: accounts.accumulated, debit: accumulated, credit: ZERO },
    { accountId: accounts.asset, debit: ZERO, credit: cost },
    { accountId: accounts.gainLoss, debit: Decimal.max(gainLoss.negated(), ZERO), credit: Decimal.max(gainLoss, ZERO) },
  ].filter((l) => !l.debit.isZero() || !l.credit.isZero());
}

/** The money is in the books already: the asset stores the price, but no account that received it now. */
const isBookedBefore = (catchUp: DisposalCatchUp | undefined): boolean => !!catchUp && (catchUp.proceedsAlreadyBooked === true || catchUp.proceedsBookedTo !== undefined);

type JournalFacts = { date: Date; status: string } | null;
const isLive = (journal: JournalFacts): boolean => journal !== null && journal.status !== 'Cancelled';

/** An ordinary disposal takes an Active asset, a catch-up one disposed of without an active journal; both a confirmed one. */
function assertDisposable(asset: { status: string; acquisitionSource: string; disposalJournalEntry: JournalFacts }, isCatchUp: boolean): void {
  if (!isCatchUp && asset.status !== 'Active') throw new BusinessError('Aset sudah tidak aktif.', FIXED_ASSET_NOT_ACTIVE);
  if (isCatchUp && (asset.status !== 'Disposed' || isLive(asset.disposalJournalEntry))) {
    throw new BusinessError('Pelepasan susulan hanya untuk aset yang sudah dilepas tanpa jurnal pelepasan.', DISPOSAL_NOT_CATCH_UP);
  }
  if (asset.acquisitionSource === LEGACY) {
    throw new BusinessError(
      'Aset lama ini belum dipastikan: harga dan akumulasi penyusutannya belum dicocokkan dengan buku besar, jadi laba/rugi pelepasannya bisa salah. Pastikan aset ini dulu, baru lepas.',
      ASSET_LEGACY_UNCONFIRMED,
    );
  }
}

/**
 * Refuses a date the asset cannot leave the books on, given the depreciation already posted. `journalDay`
 * differs from `day` in a catch-up only: an asset confirmed after its disposal is in the register from
 * opening_as_of, which may be later than the disposal, so it is the journal that must not come before it.
 *
 * A catch-up also accepts months after the disposal: the old code posted them on disposed assets, and they
 * cannot be un-posted. The disposal journal clears whatever is journalled up to its own day.
 */
function assertDisposalDay(
  { day, journalDay, today, isCatchUp }: { day: string; journalDay: string; today: string; isCatchUp: boolean },
  { acquired, recognisedOn }: { acquired: string; recognisedOn: string },
  entries: ReadonlyArray<{ periodDate: Date; isPosted: boolean; journalEntry: JournalFacts }>,
): void {
  if (day > today) throw new BusinessError(`Tanggal pelepasan ${day} belum tiba (hari ini ${today}).`, DISPOSAL_DATE_INVALID);
  if (journalDay < day || journalDay > today) {
    throw new BusinessError(`Tanggal jurnal pelepasan susulan ${journalDay} harus sejak tanggal pelepasan (${day}) sampai hari ini (${today}).`, DISPOSAL_DATE_INVALID);
  }
  if (day < acquired || journalDay < recognisedOn) {
    const firstDay = recognisedOn > acquired ? recognisedOn : acquired;
    throw new BusinessError(`Tanggal pelepasan tidak boleh sebelum aset ini tercatat di pembukuan (${firstDay}).`, DISPOSAL_DATE_INVALID);
  }
  const later = entries.filter(({ periodDate, isPosted, journalEntry }) => isPosted && journalEntry && isLive(journalEntry)
    && ((!isCatchUp && businessDay(periodDate) > day) || businessDayOf(journalEntry.date) > journalDay));
  if (later.length > 0) {
    const months = monthList(later.map((e) => e.periodDate));
    throw new BusinessError(
      isCatchUp
        ? `Penyusutan ${months} dijurnal sesudah tanggal jurnal pelepasan susulan (${journalDay}). Pilih tanggal jurnal yang lebih akhir.`
        : `Penyusutan sesudah tanggal pelepasan sudah diposting: ${months}. Batalkan posting itu dulu, atau pilih tanggal pelepasan yang lebih akhir.`,
      DISPOSAL_BEFORE_POSTED_DEPRECIATION,
    );
  }
}

/**
 * Everything a disposal would post, without writing: the checks of the asset, the date, the depreciation
 * and the accounts, and the journal. `lock` (the disposal itself) takes the asset row first. A preview
 * may come without the proceeds account; its line then has no account.
 */
export async function planDisposal(tx: Tx, input: DisposalQuestion, { lock }: { lock: boolean }): Promise<DisposalPlan> {
  const { assetId, disposalDate: day, catchUp, now } = input;
  const journalDay = catchUp?.journalDate ?? day;
  if (lock) await tx.$queryRaw`SELECT id FROM fixed_assets WHERE id = ${assetId} FOR UPDATE`;
  const asset = await tx.fixedAsset.findUnique({
    where: { id: assetId },
    include: {
      disposalJournalEntry: { select: { date: true, status: true } },
      depreciationEntries: { include: { journalEntry: { select: { date: true, status: true } } }, orderBy: { seq: 'asc' } },
    },
  });
  // As of the journal: arrears of a catch-up are journalled after the disposal date.
  const position = await assetPosition(tx, assetId, journalDay);
  if (!asset || !position) throw new BusinessError('Aset tidak ditemukan.');
  assertDisposable(asset, catchUp !== undefined);
  assertDisposalDay(
    { day, journalDay, today: businessToday(now), isCatchUp: catchUp !== undefined },
    { acquired: businessDay(asset.acquisitionDate), recognisedOn: position.recognisedOn },
    asset.depreciationEntries,
  );
  await assertPeriodOpen(tx, { date: dateOf(journalDay) }, 'dokumen');

  const due = asset.depreciationEntries.filter((e) => !e.isPosted && businessDay(e.periodDate) <= day);
  const { planned, skipped } = await planDepreciation(tx, {
    entryIds: due.map((e) => e.id), assetId, now, lock, allowDisposed: catchUp !== undefined,
  });
  const neverCharged = skipped.filter((s) => NEVER_CHARGED.has(s.code));
  // An old zero row has nothing to post. Any other refusal can be solved first: a year locked up to its
  // end, an inactive account.
  const blocked = skipped.find((s) => !NEVER_CHARGED.has(s.code) && s.code !== DEPRECIATION_AMOUNT_INVALID);
  if (blocked) throw new BusinessError(blocked.message, blocked.code);

  const cost = new Decimal(position.cost.toString());
  const accumulated = sumOf(planned).plus(position.accumulated.toString());
  const bookValue = cost.minus(accumulated);
  const proceeds = new Decimal(input.proceeds).toDecimalPlaces(2);
  const bookedTo = proceeds.isZero() ? undefined : catchUp?.proceedsBookedTo;
  const proceedsAccountId = proceeds.isZero() || isBookedBefore(catchUp) ? null : input.proceedsAccountId ?? null;
  if (proceedsAccountId) await assertPostableAccount(tx, proceedsAccountId, DISPOSAL_PROCEEDS_RULE);
  if (bookedTo) await assertPostableAccount(tx, bookedTo, CATCH_UP_GAIN_LOSS_RULE);
  if (catchUp?.gainLossAccountId) await assertPostableAccount(tx, catchUp.gainLossAccountId, CATCH_UP_GAIN_LOSS_RULE);
  const amounts = { cost, accumulated, proceeds, gainLoss: proceeds.minus(bookValue) };
  const lines = disposalLines(amounts, {
    asset: asset.assetAccountId,
    accumulated: asset.accumulatedDepAccountId,
    proceeds: bookedTo ?? proceedsAccountId,
    gainLoss: catchUp?.gainLossAccountId ?? (await assetDisposalGainLossAccount(tx)).id,
  }, catchUp);
  // postJournal checks every line again under its lock; here so that a preview refuses the same accounts.
  const own = lines.flatMap((l) => (l.accountId && l.accountId !== proceedsAccountId ? [l.accountId] : []));
  await assertPostableAccounts(tx, own, DOCUMENT_RULE);
  return { asset: { id: asset.id, assetNumber: asset.assetNumber, name: asset.name }, planned, neverCharged, bookValue, lines, ...amounts };
}

/** What only the disposal itself requires; a preview is asked while the form is still being filled in. */
function assertDisposalInput(input: DisposeFixedAssetInput): void {
  const proceeds = new Decimal(input.proceeds).toDecimalPlaces(2);
  if (input.kind === 'SALE' && !proceeds.greaterThan(0)) {
    throw new BusinessError('Nilai jual wajib diisi untuk aset yang dijual. Pilih jenis Dibuang bila aset dilepas tanpa hasil.', DISPOSAL_INPUT_INVALID);
  }
  if (proceeds.greaterThan(0) && !input.proceedsAccountId && !isBookedBefore(input.catchUp)) {
    throw new BusinessError('Akun hasil pelepasan (kas, bank, atau piutang lain-lain) wajib dipilih bila nilai jual lebih dari 0.', DISPOSAL_INPUT_INVALID);
  }
  if (input.kind !== 'SALE' && !input.notes?.trim()) {
    throw new BusinessError('Keterangan wajib diisi untuk aset yang dibuang atau hilang.', DISPOSAL_INPUT_INVALID);
  }
}

/** The rules of the accounts a person chose; the other lines follow DOCUMENT_RULE. */
function chosenAccountRules(proceedsAccountId: string | null, catchUp: DisposalCatchUp | undefined): Map<string, PostableRule> {
  return new Map([
    ...(proceedsAccountId ? [[proceedsAccountId, DISPOSAL_PROCEEDS_RULE] as const] : []),
    ...(catchUp?.proceedsBookedTo ? [[catchUp.proceedsBookedTo, CATCH_UP_GAIN_LOSS_RULE] as const] : []),
    ...(catchUp?.gainLossAccountId ? [[catchUp.gainLossAccountId, CATCH_UP_GAIN_LOSS_RULE] as const] : []),
  ]);
}

/**
 * Disposes of an Active, confirmed asset in the caller's transaction (see the header). All or nothing:
 * a refusal leaves no depreciation posted. Rejects with the codes above, FIXED_ASSET_NOT_ACTIVE,
 * PERIOD_CLOSED, PERIOD_LOCKED, FISCAL_YEAR_MISSING, ACCOUNT_* and ACCOUNT_MAPPING_MISSING.
 *
 * With `catchUp` the asset is one disposed of without a journal (else DISPOSAL_NOT_CATCH_UP) and stays
 * Disposed; its disposal columns take the values given here. The caller keeps the old ones for restoreTo.
 */
export async function disposeFixedAssetInTx(tx: Tx, input: DisposeFixedAssetInput): Promise<DisposalResult> {
  assertDisposalInput(input);
  const { planned, ...plan } = await planDisposal(tx, input, { lock: true });
  const arrears = neverChargedMessage(plan);
  if (arrears && !input.acknowledgeUnposted) throw new BusinessError(arrears, DISPOSAL_HAS_ARREARS, 409);
  if (input.buyerPartyId && !(await tx.party.findUnique({ where: { id: input.buyerPartyId }, select: { id: true } }))) {
    throw new BusinessError('Pembeli tidak ditemukan.', DISPOSAL_INPUT_INVALID);
  }

  const { asset, proceeds } = plan;
  const { catchUp } = input;
  const journalDay = catchUp?.journalDate ?? input.disposalDate;
  const narration = catchUp
    ? `Pelepasan susulan aset ${asset.assetNumber} (${KIND_LABELS[input.kind]} ${input.disposalDate}): ${asset.name}`
    : `Pelepasan aset ${asset.assetNumber} (${KIND_LABELS[input.kind]}): ${asset.name}`;
  // Every line has an account here: assertDisposalInput required the proceeds account.
  const lines = plan.lines.map((l): JournalLineInput => ({
    accountId: l.accountId!, debit: l.debit.toFixed(2), credit: l.credit.toFixed(2), description: narration,
  }));
  const { posted, followingNumber } = await postPlannedWith(tx, planned, input, {
    day: journalDay, accountIds: lines.map((l) => l.accountId),
  });
  const proceedsAccountId = proceeds.isZero() || isBookedBefore(catchUp) ? null : input.proceedsAccountId!;
  const { journal } = await postJournal(tx, {
    date: dateOf(journalDay),
    narration,
    lines,
    sourceType: 'SYSTEM_DOC',
    sourceKey: catchUp ? sourceKeys.assetDisposalCatchUp(asset.id) : sourceKeys.assetDisposal(asset.id),
    createdBy: input.actorId,
    entryNumber: followingNumber,
    accountRule: DOCUMENT_RULE,
    lineRules: chosenAccountRules(proceedsAccountId, catchUp),
    partyRule: 'off',
    now: input.now,
  });
  await tx.fixedAsset.update({
    where: { id: asset.id },
    data: {
      status: 'Disposed',
      disposalDate: dateOf(input.disposalDate),
      disposalAmount: proceeds.toFixed(2),
      disposalJournalEntryId: journal.id,
      disposalKind: input.kind,
      proceedsAccountId,
      buyerPartyId: input.buyerPartyId || null,
      disposalNotes: input.notes?.trim() || null,
      disposalProof: input.disposalProof?.trim() || null,
    },
  });
  return { ...plan, posted, journalEntryId: journal.id, entryNumber: journal.entryNumber };
}

/** The disposal columns an asset had before its catch-up; null where the old row had none. */
export interface DisposalRestore {
  /** Business day, `YYYY-MM-DD`. */
  disposalDate: string | null;
  disposalAmount: Decimal.Value | null;
}

/**
 * Takes a disposal back in the caller's transaction: its journal is voided in place, the asset is Active
 * again and its disposal columns are empty, so it can be depreciated and disposed of again. The
 * depreciation posted with the disposal stays; it was due anyway. Rejects an asset that is not disposed
 * of, the loser of a double click included (STALE_STATUS), one disposed of without a journal
 * (DISPOSAL_JOURNAL_MISSING), one caught up afterwards (DISPOSAL_IS_CATCH_UP) and a closed or locked period
 * of the journal (PERIOD_CLOSED, PERIOD_LOCKED).
 *
 * `restoreTo` undoes a catch-up: the asset stays Disposed, without a journal, with its old date and
 * amount, so it is not depreciated again and can be caught up once more. No API route sets it.
 */
export async function cancelDisposalInTx(
  tx: Tx,
  assetId: string,
  trail: CancelTrail,
  { restoreTo }: { restoreTo?: DisposalRestore } = {},
): Promise<{ id: string; journalEntryId: string; entryNumber: string }> {
  await tx.$queryRaw`SELECT id FROM fixed_assets WHERE id = ${assetId} FOR UPDATE`;
  const asset = await tx.fixedAsset.findUnique({
    where: { id: assetId },
    select: { id: true, status: true, disposalJournalEntry: { include: { items: true } } },
  });
  if (!asset) throw new BusinessError('Aset tidak ditemukan.');
  if (asset.status !== 'Disposed') {
    throw new BusinessError('Aset ini tidak sedang dilepas, atau pelepasannya sudah dibatalkan. Muat ulang halaman lalu coba lagi.', STALE_STATUS);
  }
  const journal = asset.disposalJournalEntry;
  if (!journal || journal.status === 'Cancelled') {
    throw new BusinessError('Aset ini dilepas tanpa jurnal pelepasan, jadi pelepasannya tidak bisa dibatalkan di sini.', DISPOSAL_JOURNAL_MISSING);
  }
  if (!restoreTo && journal.sourceKey === sourceKeys.assetDisposalCatchUp(asset.id)) {
    throw new BusinessError(
      'Pelepasan aset ini dicatat lewat jurnal susulan, jadi tidak bisa dibatalkan di sini: aset yang sudah lama dilepas akan aktif dan disusutkan lagi. Koreksi nilainya dengan jurnal manual.',
      DISPOSAL_IS_CATCH_UP,
    );
  }
  await tx.fixedAsset.update({
    where: { id: asset.id },
    data: {
      status: restoreTo ? 'Disposed' : 'Active',
      disposalDate: restoreTo?.disposalDate ? dateOf(restoreTo.disposalDate) : null,
      disposalAmount: restoreTo?.disposalAmount != null ? new Decimal(restoreTo.disposalAmount).toFixed(2) : null,
      disposalJournalEntryId: null,
      disposalKind: null, proceedsAccountId: null, buyerPartyId: null, disposalNotes: null, disposalProof: null,
    },
  });
  await voidJournalInTx(tx, journal, 'jurnal', trail);
  return { id: asset.id, journalEntryId: journal.id, entryNumber: journal.entryNumber };
}
