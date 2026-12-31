// Month-end accrual of deliveries without an Invoice (rule 13; plan section 1.4): one pair per sales note with an
// open rest and month. Off while company_settings.delivery_accrual_from is empty. Lock order: the notes in id
// order, the period and year rows (share), then every account once. Whoever locks the month or closes the year
// holds those rows for update and only reads here (checkMonthAccrual), so it never waits for a note.
import type { Prisma, PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { moneyDiffers, pairLines } from './accrual/accrualAmounts';
import { accrualScope, dayIsOpen, endedMonths, monthEnd, reversalDayOf, type AccrualScope } from './accrual/accrualMonths';
import { notesWithoutCost, planNotes, type NoteAccrual, type NoteRef } from './accrual/accrualPlan';
import { applyAccruals, needsPosting } from './accrual/accrualPost';

type Tx = Prisma.TransactionClient;

export { ACCRUAL_ROLE, accrualJournalNumbers } from './accrual/accrualIdentity';

/** The only reasons a month cannot be accrued, and so cannot be locked. */
export const ACCRUAL_REFUSAL_CODES = ['DO_PRICE_MISSING', 'DO_VAT_MISSING', 'DO_COST_PENDING', 'ACCRUAL_STALE', 'FISCAL_YEAR_MISSING'] as const;
export type AccrualRefusalCode = (typeof ACCRUAL_REFUSAL_CODES)[number];

export interface AccrualRefusal {
  code: AccrualRefusalCode;
  /** null for FISCAL_YEAR_MISSING, which is about the month. */
  deliveryOrderId: string | null;
  doNumber: string | null;
  message: string;
}

/** Notes accrued per transaction of a run. */
export const ACCRUAL_BATCH = 25;
/** A batch posts two journals per note, so it needs more than Prisma's default 5 seconds. */
const BATCH_TX = { timeout: 60_000, maxWait: 15_000 };

const noteRefusal = (code: AccrualRefusalCode, note: NoteRef, message: string): AccrualRefusal => ({ code, deliveryOrderId: note.id, doNumber: note.doNumber, message });

const NOTE_MESSAGES = {
  DO_PRICE_MISSING: (n: string) => `Harga Surat Jalan ${n} belum diisi.`,
  DO_VAT_MISSING: (n: string) => `Tarif PPN Surat Jalan ${n} belum jelas. Isi status PPN barangnya atau tarif di Surat Jalan itu.`,
  DO_COST_PENDING: (n: string) => `HPP Surat Jalan ${n} belum diposting.`,
  ACCRUAL_STALE: (n: string) => `Akrual Surat Jalan ${n} belum ada atau berubah.`,
} as const;

const refOf = (n: NoteAccrual): NoteRef => ({ id: n.deliveryOrderId, doNumber: n.doNumber });
const refuse = (code: keyof typeof NOTE_MESSAGES, note: NoteRef): AccrualRefusal => noteRefusal(code, note, NOTE_MESSAGES[code](note.doNumber));

const yearMissing = (month: string): AccrualRefusal => ({
  code: 'FISCAL_YEAR_MISSING', deliveryOrderId: null, doNumber: null,
  message: `Tahun buku setelah ${monthEnd(month)} belum ada. Buat dulu, karena jurnal pembalik akrual masuk ke tahun itu.`,
});

const problemsOf = (notes: readonly NoteAccrual[]): AccrualRefusal[] => notes.flatMap((n) => (n.problem ? [refuse(n.problem, refOf(n))] : []));

/** What keeps the whole month from being accrued. A missing next year only matters when there is something to reverse in it. */
async function monthRefusals(tx: Tx, scope: AccrualScope, month: string, byPerson: boolean, notes: readonly NoteAccrual[]): Promise<AccrualRefusal[]> {
  if (notes.some(needsPosting) && (await reversalDayOf(tx, month, byPerson)) === null) return [yearMissing(month)];
  return (await notesWithoutCost(tx, scope, month)).map((note) => refuse('DO_COST_PENDING', note));
}

/**
 * Brings the accrual pairs of the notes in line after a change dated `fromDay`, in months that are over and can
 * still be posted; a locked month stays as it is. `byPerson`: a person's document, which may use the correction
 * window of a reopened year. The caller holds the note rows. A month that waits for the cost of a note gets no
 * new pair here; pairs it already has are still corrected.
 */
export async function refreshDeliveryAccrualInTx(
  tx: Tx, noteIds: readonly string[], { fromDay, byPerson, actorId }: { fromDay: string; byPerson: boolean; actorId: string },
): Promise<void> {
  if (noteIds.length === 0) return;
  const scope = await accrualScope(tx);
  if (!scope) return;
  for (const month of endedMonths(scope, fromDay)) {
    if (!(await dayIsOpen(tx, monthEnd(month), byPerson))) continue;
    const changed = (await planNotes(tx, scope, month, noteIds)).filter(needsPosting);
    if (changed.length === 0) continue;
    const waits = changed.some((n) => n.active.length === 0) && (await notesWithoutCost(tx, scope, month)).length > 0;
    await applyAccruals(tx, waits ? changed.filter((n) => n.active.length > 0) : changed, { month, actorId, byPerson });
  }
}

const chunks = <T>(rows: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));

interface MonthRun {
  actorId: string;
  /** A person's action: it may post into the correction window of a reopened year. */
  byPerson?: boolean;
  /** Only notes without a pair in the month; a pair that no longer fits stays. */
  missingOnly?: boolean;
}

const toPost = (notes: readonly NoteAccrual[], missingOnly: boolean): NoteAccrual[] => notes.filter((n) => needsPosting(n) && !(missingOnly && n.active.length > 0));

/** One batch: the notes are taken in id order and planned again, so an Invoice or an edit in between counts. */
async function accrueBatch(tx: Tx, noteIds: readonly string[], month: string, { actorId, byPerson = false, missingOnly = false }: MonthRun): Promise<number> {
  await tx.$queryRaw`SELECT id FROM delivery_orders WHERE id = ANY(${[...noteIds]}::text[]) ORDER BY id FOR UPDATE`;
  const scope = await accrualScope(tx);
  if (!scope) return 0;
  return applyAccruals(tx, toPost(await planNotes(tx, scope, month, noteIds), missingOnly), { month, actorId, byPerson });
}

/**
 * Accrues `month` (YYYY-MM) in batches, each its own transaction; never call it inside one. `posted` counts the
 * notes whose pair was posted, replaced or taken back. A month whose cost is not complete is not accrued at all;
 * a note without a price or VAT answer is left out and listed, and the others are accrued.
 */
export async function runMonthAccrual(prisma: PrismaClient, month: string, run: MonthRun): Promise<{ posted: number; refused: AccrualRefusal[] }> {
  const { byPerson = false, missingOnly = false } = run;
  const plan = await prisma.$transaction(async (tx) => {
    const scope = await accrualScope(tx);
    if (!scope || !endedMonths(scope, `${month}-01`).includes(month) || !(await dayIsOpen(tx, monthEnd(month), byPerson))) return null;
    const notes = await planNotes(tx, scope, month);
    const refused = await monthRefusals(tx, scope, month, byPerson, notes);
    return refused.length > 0 ? { refused, noteIds: [] } : { refused: problemsOf(notes), noteIds: toPost(notes, missingOnly).map((n) => n.deliveryOrderId) };
  }, BATCH_TX);
  if (!plan) return { posted: 0, refused: [] };
  let posted = 0;
  for (const ids of chunks(plan.noteIds, ACCRUAL_BATCH)) {
    posted += await prisma.$transaction((tx) => accrueBatch(tx, ids, month, run), BATCH_TX);
  }
  return { posted, refused: plan.refused };
}

export interface MonthAccrualState {
  month: string;
  /** Notes with a rest at the month end that have a price, and what they add up to. */
  notes: number;
  net: string;
  vat: string;
  refusals: AccrualRefusal[];
}

const sumOf = (notes: readonly NoteAccrual[], field: 'net' | 'vat'): string =>
  notes.flatMap((n) => n.expected).reduce((sum, l) => sum.plus(l[field]), new Decimal(0)).toFixed(2);

/** Reads what `month` accrues and what stands in the way; null for a month that is not accrued. */
async function readMonth(tx: Tx, month: string): Promise<{ notes: NoteAccrual[]; whole: AccrualRefusal[] } | null> {
  const scope = await accrualScope(tx);
  if (!scope || !endedMonths(scope, `${month}-01`).includes(month)) return null;
  const notes = await planNotes(tx, scope, month);
  return { notes, whole: await monthRefusals(tx, scope, month, true, notes) };
}

/** Notes of a month that is not over yet whose price or VAT answer is still missing: a warning ahead of its end. */
export async function runningMonthProblems(tx: Tx, month: string): Promise<AccrualRefusal[]> {
  const scope = await accrualScope(tx);
  return !scope || month < scope.firstMonth ? [] : problemsOf(await planNotes(tx, scope, month));
}

/** What locking `month` would accrue and what it would be refused for; pairs still to post are no refusal. */
export async function previewMonthAccrual(tx: Tx, month: string): Promise<MonthAccrualState | null> {
  const state = await readMonth(tx, month);
  if (!state) return null;
  const { notes, whole } = state;
  return {
    month, notes: notes.filter((n) => n.expected.length > 0).length, net: sumOf(notes, 'net'), vat: sumOf(notes, 'vat'), refusals: [...whole, ...problemsOf(notes)],
  };
}

/**
 * What still keeps `month` from being locked; reads only, for the lock and the year close, which hold the period
 * or year row. Only amounts count: a pair whose goods were moved between lines of the same value is not stale.
 */
export async function checkMonthAccrual(tx: Tx, month: string): Promise<AccrualRefusal[]> {
  const state = await readMonth(tx, month);
  if (!state) return [];
  const stale = state.notes.filter((n) => !n.problem && moneyDiffers(n.expected, n.active.flatMap(pairLines)));
  return [...state.whole, ...problemsOf(state.notes), ...stale.map((n) => refuse('ACCRUAL_STALE', refOf(n)))];
}
