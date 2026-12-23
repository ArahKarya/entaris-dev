// Plan of scripts/repair/e11-cogs-queue-legacy.ts (E3-R17, plan step 11 PR-11.I1): what to do with each
// leftover of the old deferred-COGS queue. Reads only; cogsQueueLegacyApply.ts writes.
//
//   Q-<queue row>     a row of a cancelled invoice is cancelled; a row of a valid invoice sold before the
//                     item's ValuationBaseline is closed without a journal, because the baseline took the
//                     stock at its average and the difference is part of ledger versus value book (11.I2)
//   ITEM-<item>       the open rows of valid invoices sold since: settled at today's average, or closed.
//                     One row per item, because settleCogsBackfillForItem takes every open row of it; the
//                     item's rows from before the baseline are closed along with it
//   JV-<journal>      an active settlement journal of a cancelled invoice: voided with its value row in an
//                     open year, corrected today against Retained Earnings in a closed one
//
// A journal of a closed year without a value row is the trap: the old settlement also lowered the average
// of the item, so the baseline usually holds its amount and a ledger-only journal would open a gap. It is
// corrected only while that takes its whole amount off the account's difference with the value book,
// oldest first, each journal using up its part (question #7); the others stay as they are.
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDay } from '../../utils/periodGuard';
import { NEAR_ZERO_QTY, settleDifferential } from '../cogsBackfillService';
import { INVENTORY_GL_TOLERANCE, findInventoryGlDiffs, inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { NEGATIVE_STOCK_SETTLE_REFERENCE } from '../inventory/inventoryValueMath';
import {
  findCancelledSettleJournals, findLegacyCogsQueues, isInvoiceCancelled, type LegacyCogsScope, type LegacyQueueRow, type LegacySettleJournal,
} from '../inventory/legacyCogsQueue';
import { valuationBaselineDays } from '../inventory/stockAsOf';
import { postableMappedAccount } from '../ledger/systemRoleAccounts';
import { checkRepairJournal, type RepairJournalLine } from './repairJournal';
import { periodStatusNoLock, rowFingerprint, type PeriodStatus, type RepairPlanRow, type Tx } from './repairPlan';

const ZERO = new Decimal(0);
const dec = (v: { toString(): string }) => new Decimal(v.toString());

type RowInput = Pick<RepairPlanRow, 'key' | 'cls' | 'action' | 'cause' | 'choices' | 'detail'>
  & { amount: Decimal | null; facts: unknown; period: Pick<PeriodStatus, 'fiscalYear' | 'yearClosed'> };

function planRow({ facts, period, amount, ...row }: RowInput): RepairPlanRow {
  return {
    ...row, amount: amount && new Prisma.Decimal(amount.toFixed(2)), fingerprint: rowFingerprint(row.cls, row.action, facts),
    fiscalYear: period.fiscalYear, yearClosed: period.yearClosed, originFiscalYear: period.fiscalYear, originClosed: period.yearClosed,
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

/** The open rows of one item's valid invoices, by whether the goods were sold before its value baseline. */
export function splitAtBaseline(rows: readonly LegacyQueueRow[], baseline: string | undefined): { before: LegacyQueueRow[]; since: LegacyQueueRow[] } {
  const isBefore = (r: LegacyQueueRow) => baseline !== undefined && businessDay(r.salesInvoice.date) < baseline;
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

/** The settlement posts to COGS of the current year, so a sale of a closed year is not settled (question #17). */
async function settleRefusal(tx: Tx, rows: readonly LegacyQueueRow[]): Promise<string | null> {
  const { item, qty, valueAfter } = settlementOf(rows);
  if (qty.lte(NEAR_ZERO_QTY)) return 'nothing pending';
  if (dec(item.currentStock).lt(qty)) return 'stock below the quantity to settle';
  if (valueAfter.lt(0)) return 'stock value would go below zero';
  const sales = await periodStatusNoLock(tx, rows.map((r) => ({ date: r.salesInvoice.date, fiscalYearId: r.salesInvoice.fiscalYearId })));
  return sales.yearClosed ? 'sold in a closed year' : null;
}

/** Rows of one item's valid invoices. When it cannot be settled, its rows from before the baseline are closed on their own. */
async function itemRows(tx: Tx, rows: readonly LegacyQueueRow[], baseline: string | undefined): Promise<RepairPlanRow[]> {
  const { before, since } = splitAtBaseline(rows, baseline);
  if (since.length === 0) return before.map((r) => queueRow(r, baseline));
  const { item, qty, differential, valueAfter } = settlementOf(since);
  const refusal = await settleRefusal(tx, since);
  const taken = refusal ? since : [...before, ...since];
  const { fiscalYear } = since[0];
  const row = planRow({
    key: `ITEM-${item.id}`, cls: refusal ? 'review' : 'repair', action: 'settle-item', cause: 'open-post-baseline',
    choices: refusal ? ['skip', 'close'] : ['settle', 'close'], amount: differential,
    facts: [taken.map(soldFacts), since.length, [item.currentStock, item.averageCost, item.stockValue].map(String)],
    period: { fiscalYear: fiscalYear.name, yearClosed: fiscalYear.isClosed },
    detail: {
      document: since.map((r) => r.salesInvoice.invoiceNumber).join(' '), date: businessDay(since[0].salesInvoice.date), item: itemName(since[0]),
      settle_refused: refusal, qty_pending: qty.toString(), cost_at_sale: since.map((r) => r.costAtSale.toString()).join(' '),
      closed_before_baseline: taken.length > since.length ? before.map((r) => r.salesInvoice.invoiceNumber).join(' ') : null, value_baseline: baseline ?? null,
      stock: item.currentStock.toString(), average_cost: item.averageCost.toString(), stock_value: item.stockValue.toString(), stock_value_after: valueAfter.toFixed(2),
    },
  });
  return refusal ? [row, ...before.map((r) => queueRow(r, baseline))] : [row];
}

// ---- settlement journals ----

/** The journal and its ledger rows, for the period rules. */
export async function periodRefsOf(tx: Tx, { journal }: LegacySettleJournal) {
  const ledger = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: journal.id, isCancelled: false }, select: { date: true, fiscalYearId: true },
  });
  return [journal, ...ledger].map(({ date, fiscalYearId }) => ({ date, fiscalYearId }));
}

/** The one inventory account of the journal and what it credited there; null when its lines are not stock against income or expense. */
export function inventorySideOf({ journal }: LegacySettleJournal, inventoryIds: ReadonlySet<string>): { accountId: string; credit: Decimal } | null {
  const stock = journal.items.filter((i) => inventoryIds.has(i.accountId));
  const rest = journal.items.filter((i) => !inventoryIds.has(i.accountId));
  if (new Set(stock.map((i) => i.accountId)).size !== 1 || !rest.every((i) => ['REVENUE', 'EXPENSE'].includes(i.account.rootType))) return null;
  return { accountId: stock[0].accountId, credit: stock.reduce((sum, i) => sum.plus(i.credit.toString()).minus(i.debit.toString()), ZERO) };
}

/** The ledger-only correction: the inventory side comes back, the closed year's result goes to Retained Earnings. */
export async function closedYearLines(tx: Tx, side: { accountId: string; credit: Decimal }): Promise<RepairJournalLine[]> {
  const retained = await postableMappedAccount(tx, 'RETAINED_EARNINGS');
  const amount = side.credit.abs();
  const [toStock, toRetained] = side.credit.gt(0) ? (['debit', 'credit'] as const) : (['credit', 'debit'] as const);
  return [{ accountId: side.accountId, [toStock]: amount }, { accountId: retained.id, [toRetained]: amount }];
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

/** What the rows planned so far leave: the lowest value an item can pass through, whatever is skipped, and the difference left per account. */
interface Left {
  value: ReadonlyMap<string, Decimal>;
  gap: ReadonlyMap<string, Decimal>;
}

interface Verdict extends Pick<RepairPlanRow, 'cls' | 'action' | 'cause' | 'choices'> {
  reason?: string;
  left?: Partial<Left>;
}

const leave = (cause: string, more: Partial<Verdict> = {}): Verdict => ({ cls: 'review', action: 'leave', cause, ...more });
const CORRECT = { cls: 'repair', action: 'correct-journal', cause: 'closed-year-correct', choices: ['apply', 'skip'] } as const satisfies Verdict;

/** A journal of a closed year that has a value row: stock and ledger move back together today. */
function closedBacked(je: LegacySettleJournal, stock: Decimal, left: Left): Verdict {
  const value = left.value.get(je.itemId) ?? ZERO;
  const move = je.value!.valueDelta.neg();
  if (stock.lte(0) || value.lt(0) || (move.lt(0) && value.isZero())) return leave('closed-jv-no-stock', { reason: 'no stock value left to correct' });
  return { ...CORRECT, left: { value: new Map(left.value).set(je.itemId, Decimal.max(value.plus(Decimal.min(move, 0)), 0)) } };
}

/** A journal of a closed year without a value row: only the ledger moves, and only while that closes the account's gap by the whole amount. */
async function closedUnbacked(tx: Tx, side: { accountId: string; credit: Decimal } | null, left: Left): Promise<Verdict> {
  if (!side || side.credit.isZero()) return leave('closed-jv-refused', { reason: 'not one inventory account against income or expense' });
  const gap = left.gap.get(side.accountId) ?? ZERO;
  const after = gap.plus(side.credit);
  if (after.abs().gt(gap.abs().minus(side.credit.abs()).plus(INVENTORY_GL_TOLERANCE))) {
    return leave('closed-jv-in-book', { reason: 'the value book and the ledger both hold it; an item value is corrected by e11-inventory-value-correction' });
  }
  const refusal = await checkRepairJournal(tx, { lines: await closedYearLines(tx, side), allowInventory: 'align' });
  if (refusal) return leave('closed-jv-refused', { reason: refusal.code });
  return { ...CORRECT, left: { gap: new Map(left.gap).set(side.accountId, after) } };
}

/** A journal of an open year with a value row: voided with it, unless reverseMovement would refuse. */
async function openBacked(tx: Tx, je: LegacySettleJournal, stock: Decimal, left: Left): Promise<Verdict> {
  const value = left.value.get(je.itemId) ?? ZERO;
  const next = value.plus(Decimal.min(je.value!.valueDelta.neg(), 0));
  const unsound = next.lt(0) || (stock.gt(0) && next.isZero()) || (stock.isZero() && !value.minus(je.value!.valueDelta).isZero());
  if (unsound || await valueUsedSince(tx, je.itemId, je.value!)) {
    return leave('cancelled-jv-used', { reason: 'goods went out since, or no value is left; an item value is corrected by e11-inventory-value-correction' });
  }
  return { cls: 'irreversible', action: 'void-journal', cause: 'cancelled-jv-backed', left: { value: new Map(left.value).set(je.itemId, next) } };
}

async function judge(
  tx: Tx, je: LegacySettleJournal, period: PeriodStatus, stock: Decimal, side: ReturnType<typeof inventorySideOf>, left: Left,
): Promise<Verdict> {
  if (je.shared) return leave('cancelled-jv-shared', { choices: ['accept'], reason: 'it settled a valid invoice as well' });
  if (period.cls === 'closed-year') return je.value ? closedBacked(je, stock, left) : closedUnbacked(tx, side, left);
  if (!je.value) return leave('cancelled-jv-unbacked', { choices: ['accept'], reason: 'aligned by e11-inventory-gl-align' });
  if (period.cls) return { cls: period.cls, action: 'leave', cause: 'cancelled-jv-backed' };
  return openBacked(tx, je, stock, left);
}

const journalFacts = ({ journal, value }: LegacySettleJournal) => [
  journal.status, journal.items.map((i) => [i.accountId, i.debit, i.credit].map(String)),
  journal.cogsBackfillSettlements.map((s) => [s.id, s.queue.salesInvoice.status, s.differential].map(String)), value && [value.id, value.valueDelta.toFixed(2)],
];

function journalRow(je: LegacySettleJournal, period: PeriodStatus, side: ReturnType<typeof inventorySideOf>, gap: Decimal | undefined, verdict: Verdict): RepairPlanRow {
  const { journal } = je;
  const { reason = null, left: _left, ...row } = verdict;
  const invoices = [...new Map(journal.cogsBackfillSettlements.map(({ queue: { salesInvoice: si } }) => [si.id, `${si.invoiceNumber} (${si.status})`])).values()];
  const inventoryLine = journal.items.find((i) => i.accountId === side?.accountId);
  return planRow({
    ...row, key: `JV-${journal.id}`, facts: journalFacts(je), period,
    amount: je.shared ? je.cancelledAmount : je.value?.valueDelta.neg() ?? side?.credit ?? je.cancelledAmount,
    detail: {
      document: journal.entryNumber, date: businessDay(journal.date), accounts: [...new Set(journal.items.map((i) => i.account.accountNumber))].join(' '),
      invoices: invoices.join(' '), inventory_account: inventoryLine?.account.accountNumber ?? null, item_id: je.itemId, value_row: je.value ? 'yes' : 'no',
      gl_minus_book: gap?.toFixed(2) ?? null, reason,
    },
  });
}

/** Rows of the settlement journals, oldest first; `value` is the lowest value per item after the settlements planned above. */
async function journalRows(tx: Tx, journals: readonly LegacySettleJournal[], settled: ReadonlyMap<string, Decimal>): Promise<RepairPlanRow[]> {
  if (journals.length === 0) return [];
  const items = await tx.inventoryItem.findMany({ where: { id: { in: journals.map((j) => j.itemId) } }, select: { id: true, currentStock: true, stockValue: true } });
  const stock = new Map(items.map((i) => [i.id, dec(i.currentStock)]));
  const inventoryIds = new Set((await inventoryAccountSet(tx)).map((a) => a.id));
  const sides = new Map(journals.map((j) => [j.journal.id, inventorySideOf(j, inventoryIds)]));
  const accountIds = [...sides.values()].flatMap((s) => (s ? [s.accountId] : []));
  const { accounts } = await findInventoryGlDiffs(tx, { accountIds });
  let left: Left = {
    value: new Map(items.map((i) => [i.id, Decimal.min(dec(i.stockValue), settled.get(i.id) ?? dec(i.stockValue))])),
    gap: new Map(accounts.map((a) => [a.accountId!, a.difference])),
  };
  const rows: RepairPlanRow[] = [];
  for (const je of journals) {
    const period = await periodStatusNoLock(tx, await periodRefsOf(tx, je));
    const side = sides.get(je.journal.id) ?? null;
    const verdict = await judge(tx, je, period, stock.get(je.itemId) ?? ZERO, side, left);
    rows.push(journalRow(je, period, side, side ? left.gap.get(side.accountId) : undefined, verdict));
    left = { ...left, ...verdict.left };
  }
  return rows;
}

/** The open rows of valid invoices per item. */
export function byItem(queues: readonly LegacyQueueRow[]): Map<string, LegacyQueueRow[]> {
  const items = new Map<string, LegacyQueueRow[]>();
  for (const r of queues.filter((q) => !isInvoiceCancelled(q))) items.set(r.inventoryItemId, [...(items.get(r.inventoryItemId) ?? []), r]);
  return items;
}

export async function planCogsQueueLegacy(tx: Tx, scope: LegacyCogsScope = {}): Promise<RepairPlanRow[]> {
  const queues = await findLegacyCogsQueues(tx, scope);
  const baselines = await valuationBaselineDays(tx, [...new Set(queues.map((q) => q.inventoryItemId))]);
  const cancelled = queues.filter(isInvoiceCancelled).map((q) => queueRow(q, baselines.get(q.inventoryItemId)));
  const open: RepairPlanRow[] = [];
  const settled = new Map<string, Decimal>();
  for (const [itemId, rows] of byItem(queues)) {
    const planned = await itemRows(tx, rows, baselines.get(itemId));
    if (planned.some((r) => r.action === 'settle-item' && r.cls === 'repair')) {
      settled.set(itemId, settlementOf(splitAtBaseline(rows, baselines.get(itemId)).since).valueAfter);
    }
    open.push(...planned);
  }
  return [...cancelled, ...open, ...await journalRows(tx, await findCancelledSettleJournals(tx, scope), settled)];
}
