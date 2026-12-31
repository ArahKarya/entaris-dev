// What e12-delivery-cost-transition reads: the old notes whose cost is not in the ledger, the Invoices that
// posted the cost of an earlier year's note, and the day each cost belongs to. Reads only, without locks.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessToday } from '../../utils/businessDate';
import { journalFamilyWhere } from '../../utils/journalFamily';
import { businessDay, fiscalYearRange } from '../../utils/periodGuard';
import type { CorrectionTarget } from '../correctionTarget';
import { deliveryDays } from '../deliveryDays';
import { correctionTargetNoLock } from './correctionDay';
import { itemAccounts, loadNotes, ownMovement, unbilledLines, unpostedCost, type BilledNote, type NoteLine } from './deliveryOrderFacts';
import { DELIVERY_COST_TRANSITION_SCRIPT } from './registry';
import { loadRepairDecisions } from './repairDecisions';
import type { Tx } from './repairPlan';

const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());

// ---- the year the transition closes ----

export interface TransitionYear {
  name: string;
  startDay: string;
  /** The cost of every note delivered in the year goes to this day. */
  endDay: string;
}

/** First accrued month (company_settings.delivery_accrual_from) as YYYY-MM-DD; undefined without a settings row. */
export async function accrualStart(tx: Tx): Promise<{ id: string; from: string | null } | null> {
  const row = await tx.companySettings.findFirst({ where: { slug: 'default' }, select: { id: true, deliveryAccrualFrom: true } });
  return row && { id: row.id, from: row.deliveryAccrualFrom?.toISOString().slice(0, 10) ?? null };
}

/** Key of the decision each applied row records: the transition year the run worked with (`transition_year`). */
export const TRANSITION_YEAR_KEY = 'TRANSITION-YEAR';

/**
 * The transition year of the first run still in force: every decision of the script holds it, a skip as well as
 * the one an applied row records. Undefined before such a run; null when that run had no transition year.
 */
async function storedYear(tx: Tx): Promise<string | null | undefined> {
  const decisions = [...(await loadRepairDecisions(tx, DELIVERY_COST_TRANSITION_SCRIPT, { unfinished: 'ignore' })).values()]
    .filter((d) => 'transition_year' in d.detail)
    .sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime());
  return decisions.length === 0 ? undefined : (decisions[0].detail.transition_year as string | null);
}

/**
 * The last fiscal year that is over, or in its last month, on the day of the first run; a later run keeps that
 * year, whenever it runs and whatever delivery_accrual_from says. Null for a first year.
 */
export async function transitionYear(tx: Tx, now: Date): Promise<TransitionYear | null> {
  const years = (await tx.fiscalYear.findMany({ orderBy: { startDate: 'desc' } })).map((fy) => ({ name: fy.name, ...fiscalYearRange(fy) }));
  const stored = await storedYear(tx);
  if (stored === null) return null;
  if (stored !== undefined) {
    const year = years.find((y) => y.name === stored);
    if (!year) throw new Error(`Fiscal year ${stored}, the transition year of an earlier run of ${DELIVERY_COST_TRANSITION_SCRIPT}, no longer exists`);
    return year;
  }
  const today = businessToday(now);
  return years.find((y) => y.startDay <= today && y.endDay.slice(0, 7) <= today.slice(0, 7)) ?? null;
}

/**
 * Where the cost of a note goes, by its delivery day: a note of the transition year to its last day, any other
 * to the day itself, or where the correction of that day belongs (services/correctionTarget.ts).
 */
export function costTargets(tx: Tx, year: TransitionYear | null, now: Date): (deliveryDay: string) => Promise<CorrectionTarget> {
  const asked = new Map<string, Promise<CorrectionTarget>>();
  return (deliveryDay) => {
    const day = year && year.startDay <= deliveryDay && deliveryDay <= year.endDay ? year.endDay : deliveryDay;
    if (!asked.has(day)) asked.set(day, correctionTargetNoLock(tx, day, now));
    return asked.get(day)!;
  };
}

// ---- the notes ----

export interface AccountCost {
  accountId: string;
  accountNumber: string;
  cost: Decimal;
}

export interface TransitionNote {
  note: BilledNote;
  day: string;
  /** What the note took out of the value book and has no journal of its own, per inventory account. */
  costs: AccountCost[];
  /** The part of `costs` on lines no Invoice bills. */
  rest: AccountCost[];
}

export const totalCost = (costs: readonly AccountCost[]): Decimal => costs.reduce((sum, c) => sum.plus(c.cost), new Decimal(0));

export async function loadTransitionNotes(tx: Tx, ids: readonly string[]): Promise<TransitionNote[]> {
  if (ids.length === 0) return [];
  const notes = await loadNotes(tx, ids);
  const accountOf = await itemAccounts(tx, notes);
  const days = await deliveryDays(tx, ids);
  const perAccount = (note: BilledNote, lines: readonly NoteLine[]): AccountCost[] => {
    const costs = new Map<string, AccountCost>();
    for (const line of lines) {
      const account = accountOf(line);
      const cost = dec(unpostedCost(note, line));
      if (!account || cost.isZero()) continue;
      costs.set(account.id, { accountId: account.id, accountNumber: account.accountNumber, cost: cost.plus(costs.get(account.id)?.cost ?? 0) });
    }
    return [...costs.values()].sort((a, b) => a.accountNumber.localeCompare(b.accountNumber));
  };
  return notes.map((note) => ({ note, day: days.get(note.id)!, costs: perAccount(note, note.items), rest: perAccount(note, unbilledLines(note)) }));
}

/** Ids of the submitted notes in this state, in id order. */
export async function submittedNotes(tx: Tx, ids: readonly string[] | undefined, where: Prisma.DeliveryOrderWhereInput): Promise<string[]> {
  const rows = await tx.deliveryOrder.findMany({
    where: { status: 'Submitted', ...where, ...(ids ? { id: { in: [...ids] } } : {}) }, select: { id: true }, orderBy: { id: 'asc' },
  });
  return rows.map((r) => r.id);
}

// ---- Invoices that posted the cost after the transition year ----

const journalSelect = {
  id: true, entryNumber: true, date: true, fiscalYearId: true, narration: true, sourceType: true, sourceKey: true, status: true, fiscalYear: { select: { name: true } },
  items: { select: { accountId: true, partyId: true, debit: true, credit: true, description: true }, orderBy: { id: 'asc' } },
} satisfies Prisma.JournalEntrySelect;
export type CostJournal = Prisma.JournalEntryGetPayload<{ select: typeof journalSelect }>;

export const loadJournals = (tx: Tx, where: Prisma.JournalEntryWhereInput): Promise<CostJournal[]> =>
  tx.journalEntry.findMany({ where, select: journalSelect, orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }] });

export interface LateInvoice {
  id: string;
  invoiceNumber: string;
  day: string;
  customer: string;
  /** The active journals releaseInvoiceCostInTx voids: JV-COGS-<invoice> and its satellites. */
  journals: CostJournal[];
  notes: TransitionNote[];
  /** Goods the Invoice took out of stock itself: voiding its cost journal would lose their cost. */
  ownGoods: boolean;
}

/** The notes whose cost the Invoice posted; the same as releaseInvoiceCostInTx releases, apart from notes without goods. */
export async function notesOfInvoices(tx: Tx, invoiceIds: readonly string[]): Promise<Map<string, string[]>> {
  const rows = await tx.deliveryOrder.findMany({
    where: {
      status: 'Submitted', costPostedBy: 'INVOICE',
      OR: [{ invoiceId: { in: [...invoiceIds] } }, { items: { some: { invoiceItems: { some: { salesInvoiceId: { in: [...invoiceIds] } } } } } }],
    },
    select: {
      id: true, invoiceId: true,
      items: { select: { invoiceItems: { select: { salesInvoiceId: true } }, stockMovement: { select: { isCancelled: true, referenceType: true, referenceId: true } } } },
    },
    orderBy: { id: 'asc' },
  });
  const moved = rows.filter((n) => n.items.some(({ stockMovement: m }) => m && !m.isCancelled && m.referenceType === 'DeliveryOrder' && m.referenceId === n.id));
  return new Map(invoiceIds.map((id) => [
    id, moved.filter((n) => n.invoiceId === id || n.items.some((l) => l.invoiceItems.some((i) => i.salesInvoiceId === id))).map((n) => n.id),
  ]));
}

/**
 * Invoices with a cost journal dated after the transition year for a note delivered up to its end: that cost
 * belongs to the year of the note. `noteIds` narrows them to those of these notes.
 */
export async function findLateInvoices(tx: Tx, year: TransitionYear | null, noteIds: readonly string[] | undefined): Promise<LateInvoice[]> {
  if (!year) return [];
  const billed = await tx.deliveryOrder.findMany({
    where: { id: noteIds ? { in: [...noteIds] } : undefined, status: 'Submitted', costPostedBy: 'INVOICE' },
    select: { invoiceId: true, items: { select: { invoiceItems: { select: { salesInvoiceId: true } } } } },
  });
  const invoices = await tx.salesInvoice.findMany({
    where: { id: { in: [...new Set(billed.flatMap((n) => [n.invoiceId ?? [], ...n.items.flatMap((l) => l.invoiceItems.map((i) => i.salesInvoiceId))].flat()))] }, status: { notIn: ['Draft', 'Cancelled'] } },
    select: { id: true, invoiceNumber: true, date: true, customer: { select: { name: true } } }, orderBy: { id: 'asc' },
  });
  const candidates: (Omit<LateInvoice, 'notes' | 'ownGoods'>)[] = [];
  for (const { id, invoiceNumber, date, customer } of invoices) {
    const journals = await loadJournals(tx, { status: { not: 'Cancelled' }, ...journalFamilyWhere(`JV-COGS-${invoiceNumber}`) });
    if (journals.some((j) => businessDay(j.date) > year.endDay)) candidates.push({ id, invoiceNumber, day: businessDay(date), customer: customer.name, journals });
  }
  const notesOf = await notesOfInvoices(tx, candidates.map((c) => c.id));
  const ownGoods = new Set((await tx.stockMovement.findMany({
    where: { referenceType: 'SalesInvoice', referenceId: { in: candidates.map((c) => c.id) }, isCancelled: false, journalEntryId: null, valueDelta: { not: 0 } }, select: { referenceId: true },
  })).map((m) => m.referenceId));
  const late: LateInvoice[] = [];
  for (const candidate of candidates) {
    const notes = await loadTransitionNotes(tx, notesOf.get(candidate.id)!);
    if (notes.some((n) => n.day <= year.endDay)) late.push({ ...candidate, notes, ownGoods: ownGoods.has(candidate.id) });
  }
  return late;
}

/** A line billed for more than was delivered (an old -CORR-QTY Invoice): only the stamp INVOICE allows that. */
export async function overBilledNotes(tx: Tx, noteIds: readonly string[]): Promise<Set<string>> {
  const lines = await tx.deliveryOrderItem.findMany({
    where: { deliveryOrderId: { in: [...noteIds] } },
    select: { deliveryOrderId: true, quantity: true, invoiceItems: { where: { salesInvoice: { status: { not: 'Cancelled' } } }, select: { quantity: true } } },
  });
  return new Set(lines.filter((l) => l.invoiceItems.reduce((sum, i) => sum.plus(dec(i.quantity)), new Decimal(0)).gt(dec(l.quantity))).map((l) => l.deliveryOrderId));
}

/** Movements of the lines, for the fingerprint. */
export const movementFacts = ({ note }: TransitionNote): unknown[] => note.items.map((l) => {
  const out = ownMovement(note, l);
  return [l.id, l.invoiceItems.length > 0, l.inventoryItem?.accountId ?? null, out && [out.id, out.valueDelta.toFixed(2), out.journalEntryId]];
});
