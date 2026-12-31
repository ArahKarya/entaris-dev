// Plan of scripts/repair/e11-cogs-queue-legacy.ts (E3-R17, plan step 11 PR-11.I1): what to do with each
// leftover of the old deferred-COGS queue. Reads only; cogsQueueLegacyApply.ts writes.
//
//   Q-<queue row>     a row of a cancelled invoice is cancelled; a row of a valid invoice sold before the
//                     item's ValuationBaseline is closed without a journal, because the baseline took the
//                     stock at its average and the difference is part of ledger versus value book (11.I2)
//   ITEM-<item>       the open rows of valid invoices sold since: settled at today's average in the year the goods
//                     were sold in (cogsQueueLegacySettle.ts), or closed. One row per item, because its rows share
//                     one average; the item's rows from before the baseline are closed along with it. It waits while the average
//                     still holds an error: a settlement journal corrected here, a price revision of 11.S4 or a
//                     value 11.I3 corrects. Settled at that average, the part taken along would come off twice.
//                     A `skip` on such an error lets it settle (one of a party-worse revision, which comes back once
//                     the opposite error is repaired, only by decision) and is not final: 11.S4, 11.I3 and the JV- rows
//                     below ask to undo the settlement first (settledErrors.ts) before they correct it, and
//                     rows that open again meanwhile wait like the first ones
//   JV-<journal>      an active settlement journal of a cancelled invoice: voided with its value row in an
//                     open year, corrected today against Retained Earnings in a closed one. With a value row
//                     only while no goods went out since: what was sold took its part of the amount along
//
// A journal of a closed year without a value row is the trap: the old settlement also lowered the average
// of the item, so the baseline usually holds its amount and a ledger-only journal would open a gap. It is
// corrected only while that takes its whole amount off the account's difference with the value book,
// oldest first, each journal using up its part (question #7); the others stay as they are.
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { businessDay } from '../../utils/periodGuard';
import { loadItemValueRows } from '../../utils/weightedAverageReplay';
import { NEAR_ZERO_QTY, settleDifferential } from '../cogsBackfillService';
import { INVENTORY_GL_TOLERANCE, findInventoryGlDiffs, inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { NEGATIVE_STOCK_SETTLE_REFERENCE } from '../inventory/inventoryValueMath';
import {
  COGS_QUEUE_SCRIPT, findCancelledSettleJournals, findLegacyCogsQueues, isInvoiceCancelled, settlingRuns, type LegacyCogsScope, type LegacyQueueRow, type LegacySettleJournal, type RepairSettlement,
} from '../inventory/legacyCogsQueue';
import { valuationBaselineDays } from '../inventory/stockAsOf';
import { postableMappedAccount } from '../ledger/systemRoleAccounts';
import { partText, saleDaysOf, settlePartsOf, type SaleDays } from './cogsQueueLegacySettle';
import { CANCELLED_PI_REVISIONS_SCRIPT, loadRevisionFacts, revisionJournalKey } from './cancelledPiRevisionFacts';
import { VALUE_CORRECTION_SCRIPT } from './inventoryValueCorrection';
import { suggestValueCorrections } from './inventoryValueFindings';
import { correctionInStock, withSettlements } from './inventoryValuePortion';
import type { CorrectionLine } from './repairCorrections';
import { loadRepairDecisions } from './repairDecisions';
import { checkRepairJournal, type RepairJournalLine } from './repairJournal';
import { periodStatusNoLock, rowFingerprint, type PeriodStatus, type RepairPlanRow, type Tx } from './repairPlan';
import { planRepairRevaluation } from './repairRevaluation';
import { loadSettledErrors } from './settledErrors';

const ZERO = new Decimal(0);
/** First choice of a row without a default. */
const UNDECIDED = '';
const dec = (v: { toString(): string }) => new Decimal(v.toString());

type Year = Pick<PeriodStatus, 'fiscalYear' | 'yearClosed'>;
/** `origin`: the year whose result the error is in, where it is not that of `period`. */
type RowInput = Pick<RepairPlanRow, 'key' | 'cls' | 'action' | 'cause' | 'choices' | 'detail' | 'correction'>
  & { amount: Decimal | null; facts: unknown; period: Year; origin?: Year };

function planRow({ facts, period, origin = period, amount, ...row }: RowInput): RepairPlanRow {
  return {
    ...row, amount: amount && new Prisma.Decimal(amount.toFixed(2)), fingerprint: rowFingerprint(row.cls, row.action, facts),
    fiscalYear: period.fiscalYear, yearClosed: period.yearClosed, originFiscalYear: origin.fiscalYear, originClosed: origin.yearClosed,
  };
}

// ---- queue rows ----

/** The facts of a queue row that a repair changes and its undo compares. */
export const queueFacts = (r: Pick<LegacyQueueRow, 'id' | 'status' | 'qtyPending' | 'settledAt'>) =>
  ({ id: r.id, status: r.status, qtyPending: dec(r.qtyPending).toFixed(3), settledAt: r.settledAt });

const soldFacts = (r: LegacyQueueRow) => ({ ...queueFacts(r), costAtSale: dec(r.costAtSale).toFixed(6), invoice: r.salesInvoice.status });
const itemName = ({ inventoryItem: i }: LegacyQueueRow) => `${i.code} ${i.name}`;

function queueRow(r: LegacyQueueRow, baseline: string | undefined): RepairPlanRow {
  const cancelled = isInvoiceCancelled(r);
  return planRow({
    key: `Q-${r.id}`, cls: 'repair', action: cancelled ? 'cancel-queue' : 'close-queue',
    cause: !cancelled ? 'open-pre-baseline' : r.status === 'Settled' ? 'cancelled-settled' : 'cancelled-open',
    facts: soldFacts(r), amount: null, period: { fiscalYear: r.fiscalYear.name, yearClosed: r.fiscalYear.isClosed },
    detail: {
      document: r.salesInvoice.invoiceNumber, date: businessDay(r.salesInvoice.date), invoice_status: r.salesInvoice.status, queue_status: r.status,
      item: itemName(r), qty_pending: r.qtyPending.toString(), cost_at_sale: r.costAtSale.toString(), value_baseline: baseline ?? null,
      average_cost: r.inventoryItem.averageCost.toString(), stock_value: r.inventoryItem.stockValue.toString(),
    },
  });
}

/** The open rows of one item's valid invoices, by whether the goods left before its value baseline (saleDaysOf). */
export function splitAtBaseline(rows: readonly LegacyQueueRow[], baseline: string | undefined, days: SaleDays): { before: LegacyQueueRow[]; since: LegacyQueueRow[] } {
  const isBefore = (r: LegacyQueueRow) => baseline !== undefined && days.get(r.id)! < baseline;
  return { before: rows.filter(isBefore), since: rows.filter((r) => !isBefore(r)) };
}

/** What settling the rows at the item's average of now does. */
export function settlementOf(rows: readonly LegacyQueueRow[]) {
  const item = rows[0].inventoryItem;
  const unitCost = Number(item.averageCost);
  const qty = rows.reduce((sum, r) => sum.plus(r.qtyPending.toString()), ZERO);
  const differential = rows.reduce((sum, r) => sum.plus(settleDifferential(dec(r.qtyPending), unitCost, r.costAtSale.toString())), ZERO);
  return { item, unitCost, qty, differential, valueAfter: dec(item.stockValue).minus(differential) };
}

/** Why the rows cannot be settled; a day no year takes comes from settlePartsOf. */
function settleRefusal(rows: readonly LegacyQueueRow[]): string | null {
  const { item, qty, valueAfter } = settlementOf(rows);
  if (qty.lte(NEAR_ZERO_QTY)) return 'nothing pending';
  if (dec(item.currentStock).lt(qty)) return 'stock below the quantity to settle';
  return valueAfter.lt(0) ? 'stock value would go below zero' : null;
}

/** Why the average of an item is not final yet. The accountant may settle against `open` once 11.I3 is not to correct it. */
type AverageHold = { reason: string; open?: boolean };
type AverageHolds = ReadonlyMap<string, AverageHold>;

/**
 * Items whose average a later script of this stage still corrects: a price revision of a cancelled invoice
 * without a decision (11.S4), one skipped only because an opposite error hides it (party-worse), or output
 * valued above its cost (11.I3). The other findings of 11.I3 come from
 * the audit file the accountant gives that script, so they do not show here.
 */
async function openValueErrors(tx: Tx, itemIds: readonly string[]): Promise<AverageHolds> {
  if (itemIds.length === 0) return new Map();
  const decided = await loadRepairDecisions(tx, CANCELLED_PI_REVISIONS_SCRIPT, { unfinished: 'ignore' });
  const waits = (key: string): boolean => decided.get(key)?.decision === 'skip' && decided.get(key)?.detail.cause === 'party-worse';
  const revisions = (await loadRevisionFacts(tx)).filter((f) => !decided.has(revisionJournalKey(f.journal.id)) || waits(revisionJournalKey(f.journal.id)))
    // Known to have left the stock whole: no void changes the average.
    .filter((f) => f.doubt !== null || f.unknown !== null || f.shares.some((s) => !s.inStock.isZero()));
  const outputs = (await suggestValueCorrections(tx, VALUE_CORRECTION_SCRIPT, null, { itemIds }))
    // Without an amount where an earlier settlement took a part of it along.
    .filter((r) => (r.amount && !r.amount.isZero()) || Number(r.detail.left_in_stock ?? 0) !== 0);
  const output: AverageHold = { reason: `production output of the item is valued above its cost: ${VALUE_CORRECTION_SCRIPT} first, or settle when that is not to be corrected`, open: true };
  const holdOf = ({ journal }: (typeof revisions)[number]): AverageHold => (waits(revisionJournalKey(journal.id))
    ? { reason: `price revision ${journal.entryNumber} of a cancelled invoice was skipped while an opposite error hides it: repair that one and run ${CANCELLED_PI_REVISIONS_SCRIPT} again first, or settle when the revision is to stay`, open: true }
    : { reason: `price revision ${journal.entryNumber} of a cancelled invoice has no decision: ${CANCELLED_PI_REVISIONS_SCRIPT} first` });
  // One without a decision comes last and wins over one that may be settled against.
  const ordered = [...revisions].sort((a, b) => Number(waits(revisionJournalKey(b.journal.id))) - Number(waits(revisionJournalKey(a.journal.id))));
  return new Map([
    ...itemIds.filter((id) => outputs.some((r) => r.key.startsWith(`OUT-${id}-`))).map((id): [string, AverageHold] => [id, output]),
    ...ordered.flatMap((f) => (f.journal.purchaseInvoiceRevision?.purchaseInvoice.items ?? []).flatMap(({ inventoryItem }): [string, AverageHold][] => (inventoryItem
      ? [[inventoryItem.id, holdOf(f)]] : []))),
  ]);
}

/** Rows of one item's valid invoices. When it cannot be settled, its rows from before the baseline are closed on their own. */
async function itemRows(
  tx: Tx, rows: readonly LegacyQueueRow[], { baseline, days, hold, now }: { baseline: string | undefined; days: SaleDays; hold: AverageHold | undefined; now: Date },
): Promise<RepairPlanRow[]> {
  const { before, since } = splitAtBaseline(rows, baseline, days);
  if (since.length === 0) return before.map((r) => queueRow(r, baseline));
  const { item, qty, differential, valueAfter } = settlementOf(since);
  const parts = await settlePartsOf(tx, since, days, now);
  const unsettled = settleRefusal(since) ?? (typeof parts === 'string' ? parts : null);
  const refusal = hold?.open ? unsettled ?? hold.reason : hold?.reason ?? unsettled;
  const taken = refusal ? since : [...before, ...since];
  const { fiscalYear } = since[0];
  const postings = typeof parts === 'string' ? [] : parts.map(partText);
  const row = planRow({
    key: `ITEM-${item.id}`, cls: refusal ? 'review' : 'repair', action: 'settle-item', cause: 'open-post-baseline',
    choices: !refusal ? ['settle', 'close'] : hold?.open && !unsettled ? ['skip', 'settle', 'close'] : ['skip', 'close'], amount: differential,
    facts: [taken.map(soldFacts), since.length, [item.currentStock, item.averageCost, item.stockValue].map(String), postings],
    period: { fiscalYear: fiscalYear.name, yearClosed: fiscalYear.isClosed },
    detail: {
      document: since.map((r) => r.salesInvoice.invoiceNumber).join(' '), date: businessDay(since[0].salesInvoice.date), item: itemName(since[0]),
      sold_on: since.map((r) => days.get(r.id)).join(' '), posted_on: postings.join('; ') || null, settle_refused: refusal, qty_pending: qty.toString(), cost_at_sale: since.map((r) => r.costAtSale.toString()).join(' '),
      closed_before_baseline: taken.length > since.length ? before.map((r) => r.salesInvoice.invoiceNumber).join(' ') : null, value_baseline: baseline ?? null,
      stock: item.currentStock.toString(), average_cost: item.averageCost.toString(), stock_value: item.stockValue.toString(), stock_value_after: valueAfter.toFixed(2),
    },
  });
  return refusal ? [row, ...before.map((r) => queueRow(r, baseline))] : [row];
}

// ---- settlement journals ----

const refOf = ({ date, fiscalYearId }: { date: Date; fiscalYearId: string }) => ({ date, fiscalYearId });

/**
 * The journal and its ledger rows for the period rules, and the dates of its income or expense rows:
 * reports read the result by date, so a stored year alone does not move it to a closed year.
 */
export async function periodRefsOf(tx: Tx, { journal }: LegacySettleJournal) {
  const ledger = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: journal.id, isCancelled: false },
    select: { date: true, fiscalYearId: true, account: { select: { rootType: true } } }, orderBy: { id: 'asc' },
  });
  const result = ledger.filter((l) => ['REVENUE', 'EXPENSE'].includes(l.account.rootType)).map(({ date }) => ({ date }));
  return { all: [journal, ...ledger].map(refOf), result: result.length > 0 ? result : [{ date: journal.date }] };
}

type Side = { accountId: string; credit: Decimal };

/** The one inventory account of the journal and what it credited there; null when its lines are not stock against income or expense. */
export function inventorySideOf({ journal }: LegacySettleJournal, inventoryIds: ReadonlySet<string>): Side | null {
  const stock = journal.items.filter((i) => inventoryIds.has(i.accountId));
  const rest = journal.items.filter((i) => !inventoryIds.has(i.accountId));
  if (new Set(stock.map((i) => i.accountId)).size !== 1 || !rest.every((i) => ['REVENUE', 'EXPENSE'].includes(i.account.rootType))) return null;
  return { accountId: stock[0].accountId, credit: stock.reduce((sum, i) => sum.plus(i.credit.toString()).minus(i.debit.toString()), ZERO) };
}

/** The value row taken back against Retained Earnings. */
export const revaluationOf = (je: LegacySettleJournal, retainedId: string) => ({
  itemId: je.itemId, delta: je.value!.valueDelta.neg(), counter: { accountId: retainedId }, origin: { fiscalYearId: je.journal.fiscalYearId, closed: true },
});

/**
 * The journal of today that corrects one of a closed year: stock gets the amount back, the year's result
 * goes to Retained Earnings. Without a value row it needs `side`; closedUnbacked leaves a journal without one.
 */
export async function correctionLines(tx: Tx, je: LegacySettleJournal, side: Side | null): Promise<readonly RepairJournalLine[]> {
  const retained = await postableMappedAccount(tx, 'RETAINED_EARNINGS');
  if (je.value) return (await planRepairRevaluation(tx, revaluationOf(je, retained.id))).lines;
  const { accountId, credit } = side!;
  const amount = credit.abs();
  const [toStock, toRetained] = credit.gt(0) ? (['debit', 'credit'] as const) : (['credit', 'debit'] as const);
  return [{ accountId, [toStock]: amount }, { accountId: retained.id, [toRetained]: amount }];
}

/** Goods of the item went out since the value row, or a negative-stock window was settled: reverseMovement refuses then (REVERSAL_NEEDS_TRUE_UP). */
async function valueUsedSince(tx: Tx, itemId: string, value: { id: string; createdAt: Date }): Promise<boolean> {
  const later = await tx.stockMovement.findFirst({
    where: {
      itemId, isCancelled: false, id: { not: value.id }, createdAt: { gte: value.createdAt },
      OR: [{ movementType: { in: ['Out', 'AdjustmentOut'] } }, { movementType: 'Revaluation', referenceType: NEGATIVE_STOCK_SETTLE_REFERENCE }],
    },
    select: { id: true },
  });
  return later !== null;
}

/** Why a journal is not taken back: `settlements` were made at the average it left, and what to do when they cannot be undone. */
async function settledSince(tx: Tx, { item, je }: Case, settlements: readonly RepairSettlement[]): Promise<Verdict> {
  const without = withSettlements((rows) => rows.filter((r) => r.id !== je.value!.id), settlements);
  const left = correctionInStock(await loadItemValueRows(tx, item.id), [], without, item.currentStock.toString());
  const inStock = left ? `the ${left.amount.toFixed(2)} still in its stock value` : 'the part still in its stock value';
  return leave('item-settled-since', {
    choices: [UNDECIDED, 'skip'],
    reason: `the open rows of the item were settled at the average this journal left; undo run ${settlingRuns(settlements)}, correct the journal, then settle them again. `
      + `When that undo is refused, correct no more than ${inStock} with ${VALUE_CORRECTION_SCRIPT}, because the rest went out of it with the settlement or with goods, and skip this row`,
  });
}

/** What the rows planned so far leave: the lowest value an item can pass through, whatever is skipped, and the difference left per account. */
interface Left {
  value: ReadonlyMap<string, Decimal>;
  gap: ReadonlyMap<string, Decimal>;
}

interface Verdict extends Pick<RepairPlanRow, 'cls' | 'action' | 'cause' | 'choices' | 'correction'> {
  reason?: string;
  left?: Partial<Left>;
  /** Lines the row would post; part of its fingerprint, so what is posted is what was approved. */
  lines?: readonly RepairJournalLine[];
}

type StockItem = Prisma.InventoryItemGetPayload<{ select: typeof ITEM_SELECT }>;
const ITEM_SELECT = { id: true, code: true, name: true, currentStock: true, averageCost: true, stockValue: true } as const;

/** A journal with what decides about it. `closed`: the year its income or expense is reported in. */
interface Case {
  je: LegacySettleJournal;
  period: PeriodStatus;
  origin: PeriodStatus;
  item: StockItem;
  side: Side | null;
  /** Document-typed ledger rows on its inventory account that no journal repeats (InventoryGlDiff.nonJournalOther). */
  otherLedger: Decimal;
}

const leave = (cause: string, more: Partial<Verdict> = {}): Verdict => ({ cls: 'review', action: 'leave', cause, ...more });
const ITEM_VALUE = 'an item value is corrected by e11-inventory-value-correction';

/** The journal of today, unless its accounts are not mapped or postRepairJournal would refuse it. */
async function correct(tx: Tx, { je, side }: Case, left: Partial<Left>): Promise<Verdict> {
  const lines = await correctionLines(tx, je, side).catch((e: unknown) => {
    if (e instanceof BusinessError) return e;
    throw e;
  });
  const refusal = lines instanceof BusinessError ? lines : await checkRepairJournal(tx, { lines, allowInventory: je.value ? 'value-book' : 'align' });
  if (refusal || lines instanceof BusinessError) return leave('closed-jv-refused', { reason: refusal?.code });
  return { cls: 'repair', action: 'correct-journal', cause: 'closed-year-correct', choices: ['apply', 'skip'], lines, left };
}

/** A journal of a closed year that has a value row: stock and ledger move back together today, by the whole amount or not at all. */
async function closedBacked(tx: Tx, c: Case, left: Left): Promise<Verdict> {
  const move = c.je.value!.valueDelta.neg();
  const next = (left.value.get(c.item.id) ?? ZERO).plus(Decimal.min(move, 0));
  if (c.item.currentStock.lte(0) || next.lt(0) || (move.lt(0) && next.isZero())) {
    return leave('closed-jv-no-stock', { reason: `not enough stock value left to correct; ${ITEM_VALUE}` });
  }
  if (await valueUsedSince(tx, c.item.id, c.je.value!)) return leave('closed-jv-used', { reason: `goods went out since; ${ITEM_VALUE}` });
  return correct(tx, c, { value: new Map(left.value).set(c.item.id, next) });
}

/** A journal of a closed year without a value row: only the ledger moves, and only while that closes the account's gap by the whole amount. */
async function closedUnbacked(tx: Tx, c: Case, left: Left): Promise<Verdict> {
  const { side, otherLedger } = c;
  if (!side || side.credit.isZero()) return leave('closed-jv-refused', { reason: 'not one inventory account against income or expense' });
  if (!otherLedger.isZero()) {
    return leave('closed-jv-other-ledger', { reason: 'ledger rows outside a journal may already fill the gap; decided in e11-inventory-gl-align' });
  }
  const gap = left.gap.get(side.accountId) ?? ZERO;
  const after = gap.plus(side.credit);
  if (after.abs().gt(gap.abs().minus(side.credit.abs()).plus(INVENTORY_GL_TOLERANCE))) {
    return leave('closed-jv-in-book', { reason: `the value book and the ledger both hold it; ${ITEM_VALUE}` });
  }
  return correct(tx, c, { gap: new Map(left.gap).set(side.accountId, after) });
}

/** A journal of an open year with a value row: voided with it, unless reverseMovement would refuse. */
async function openBacked(tx: Tx, { je, item }: Case, left: Left): Promise<Verdict> {
  const value = left.value.get(item.id) ?? ZERO;
  const next = value.plus(Decimal.min(je.value!.valueDelta.neg(), 0));
  const unsound = next.lt(0) || (item.currentStock.gt(0) && next.isZero()) || (item.currentStock.isZero() && !value.minus(je.value!.valueDelta).isZero());
  if (unsound || await valueUsedSince(tx, item.id, je.value!)) {
    return leave('cancelled-jv-used', { reason: `goods went out since, or no value is left; ${ITEM_VALUE}` });
  }
  return { cls: 'irreversible', action: 'void-journal', cause: 'cancelled-jv-backed', left: { value: new Map(left.value).set(item.id, next) } };
}

/** The journal turned around, for corrections.csv: its result is of an open year, only a stored year is closed. */
const reversedLines = ({ journal }: LegacySettleJournal): CorrectionLine[] => journal.items.map((i) => ({
  kind: 'doc', accountNumber: i.account.accountNumber, debit: i.credit, credit: i.debit, memo: `${journal.entryNumber}: move the stock value by the same amount`,
}));

async function judge(tx: Tx, c: Case, left: Left): Promise<Verdict> {
  const { je, period, origin } = c;
  if (je.shared) return leave('cancelled-jv-shared', { choices: ['accept'], reason: 'it settled a valid invoice as well' });
  if (origin.yearClosed) return je.value ? closedBacked(tx, c, left) : closedUnbacked(tx, c, left);
  if (!je.value) return leave('cancelled-jv-unbacked', { choices: ['accept'], reason: 'aligned by e11-inventory-gl-align' });
  if (period.cls === 'closed-year') {
    return { cls: period.cls, action: 'leave', cause: 'cancelled-jv-backed', reason: 'a stored fiscal year is closed, its result is of an open one', correction: reversedLines(je) };
  }
  if (period.cls) return { cls: period.cls, action: 'leave', cause: 'cancelled-jv-backed' };
  return openBacked(tx, c, left);
}

const isWritten = (row: Pick<RepairPlanRow, 'cls'>): boolean => row.cls === 'repair' || row.cls === 'irreversible';

const journalFacts = ({ journal, value }: LegacySettleJournal, lines: Verdict['lines']) => [
  journal.status, journal.items.map((i) => [i.accountId, i.debit, i.credit].map(String)),
  journal.cogsBackfillSettlements.map((s) => [s.id, s.queue.salesInvoice.status, s.differential].map(String)), value && [value.id, value.valueDelta.toFixed(2)],
  lines?.map((l) => [l.accountId, l.debit ?? 0, l.credit ?? 0].map(String)) ?? null,
];

function journalRow({ je, period, origin, item, side, otherLedger }: Case, gap: Decimal | undefined, verdict: Verdict): RepairPlanRow {
  const { journal } = je;
  const { reason = null, left: _left, lines, ...row } = verdict;
  const invoices = [...new Map(journal.cogsBackfillSettlements.map(({ queue: { salesInvoice: si } }) => [si.id, `${si.invoiceNumber} (${si.status})`])).values()];
  const inventoryLine = journal.items.find((i) => i.accountId === side?.accountId);
  return planRow({
    ...row, key: `JV-${journal.id}`, facts: journalFacts(je, lines), period, origin,
    amount: je.shared ? je.cancelledAmount : je.value?.valueDelta.neg() ?? side?.credit ?? je.cancelledAmount,
    detail: {
      document: journal.entryNumber, date: businessDay(journal.date), accounts: [...new Set(journal.items.map((i) => i.account.accountNumber))].join(' '),
      invoices: invoices.join(' '), inventory_account: inventoryLine?.account.accountNumber ?? null, item_id: je.itemId, item: `${item.code} ${item.name}`,
      value_row: je.value ? 'yes' : 'no', stock: item.currentStock.toString(), average_cost: item.averageCost.toString(), stock_value: item.stockValue.toString(),
      stock_value_after: je.value && isWritten(row) ? dec(item.stockValue).minus(je.value.valueDelta).toFixed(2) : null,
      gl_minus_book: gap?.toFixed(2) ?? null, ledger_outside_journals: otherLedger.isZero() ? null : otherLedger.toFixed(2), reason,
    },
  });
}

/** Keys the accountant skipped in a run that ended and was not undone, with that run. */
export async function skippedBefore(tx: Tx): Promise<ReadonlyMap<string, string>> {
  const decisions = await loadRepairDecisions(tx, COGS_QUEUE_SCRIPT, { unfinished: 'ignore' });
  return new Map([...decisions.values()].filter((x) => x.decision === 'skip').map((x) => [x.key, x.runId]));
}

/**
 * Rows of the settlement journals, oldest first. One with a value row that was skipped before is not
 * offered again: until that run is undone the average of its item counts as accepted.
 */
export async function journalRows(tx: Tx, journals: readonly LegacySettleJournal[]): Promise<RepairPlanRow[]> {
  if (journals.length === 0) return [];
  const items = new Map((await tx.inventoryItem.findMany({ where: { id: { in: journals.map((j) => j.itemId) } }, select: ITEM_SELECT })).map((i) => [i.id, i]));
  const inventoryIds = new Set((await inventoryAccountSet(tx)).map((a) => a.id));
  const sides = new Map(journals.map((j) => [j.journal.id, inventorySideOf(j, inventoryIds)]));
  const { accounts } = await findInventoryGlDiffs(tx, { accountIds: [...sides.values()].flatMap((s) => (s ? [s.accountId] : [])) });
  const otherLedger = new Map(accounts.map((a) => [a.accountId, a.nonJournalOther]));
  const skipped = await skippedBefore(tx);
  const settlementsOf = await loadSettledErrors(tx, COGS_QUEUE_SCRIPT, [...new Set(journals.map((j) => j.itemId))]);
  let left: Left = {
    value: new Map([...items.values()].map((i) => [i.id, dec(i.stockValue)])), gap: new Map(accounts.map((a) => [a.accountId!, a.difference])),
  };
  const rows: RepairPlanRow[] = [];
  for (const je of journals) {
    const refs = await periodRefsOf(tx, je);
    const side = sides.get(je.journal.id) ?? null;
    const c: Case = {
      je, side, item: items.get(je.itemId)!, period: await periodStatusNoLock(tx, refs.all), origin: await periodStatusNoLock(tx, refs.result),
      otherLedger: otherLedger.get(side?.accountId ?? null) ?? ZERO,
    };
    const run = je.value && skipped.get(`JV-${je.journal.id}`);
    const judged = await judge(tx, c, left);
    const { value } = je;
    const since = value ? settlementsOf(je.itemId, je.journal.id).filter((s) => s.at > value.createdAt && s.journalEntryId !== je.journal.id) : [];
    const verdict = !isWritten(judged) ? judged
      : run ? leave('cancelled-jv-skipped', { reason: `skipped in run ${run}; undo that run to decide it again` })
        : since.length > 0 ? await settledSince(tx, c, since)
          : judged;
    rows.push(journalRow(c, side ? left.gap.get(side.accountId) : undefined, verdict));
    left = { ...left, ...verdict.left };
  }
  return rows;
}

/** Items whose average changes when a settlement journal is corrected: now, once its period is unlocked, or once a later settlement is undone. */
function itemsToRevalue(rows: readonly RepairPlanRow[]): AverageHolds {
  return new Map(rows.filter((r) => r.detail.value_row === 'yes' && (isWritten(r) || r.cls === 'period-locked' || r.cause === 'item-settled-since'))
    .map((r) => [String(r.detail.item_id), { reason: 'a settlement journal of the item is corrected first' }]));
}

/** The open rows of valid invoices per item. */
export function byItem(queues: readonly LegacyQueueRow[]): Map<string, LegacyQueueRow[]> {
  const items = new Map<string, LegacyQueueRow[]>();
  for (const r of queues.filter((q) => !isInvoiceCancelled(q))) items.set(r.inventoryItemId, [...(items.get(r.inventoryItemId) ?? []), r]);
  return items;
}

export async function planCogsQueueLegacy(tx: Tx, now: Date, scope: LegacyCogsScope = {}): Promise<RepairPlanRow[]> {
  const queues = await findLegacyCogsQueues(tx, scope);
  const baselines = await valuationBaselineDays(tx, [...new Set(queues.map((q) => q.inventoryItemId))]);
  const cancelled = queues.filter(isInvoiceCancelled).map((q) => queueRow(q, baselines.get(q.inventoryItemId)));
  const journals = await journalRows(tx, await findCancelledSettleJournals(tx, scope));
  const items = byItem(queues);
  const days = await saleDaysOf(tx, queues);
  const settling = [...items].filter(([itemId, rows]) => splitAtBaseline(rows, baselines.get(itemId), days).since.length > 0).map(([itemId]) => itemId);
  const holds = new Map([...await openValueErrors(tx, settling), ...itemsToRevalue(journals)]);
  const open: RepairPlanRow[] = [];
  for (const [itemId, rows] of items) open.push(...await itemRows(tx, rows, { baseline: baselines.get(itemId), days, hold: holds.get(itemId), now }));
  return [...cancelled, ...open, ...journals];
}
