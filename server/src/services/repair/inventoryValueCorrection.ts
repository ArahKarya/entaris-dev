// Corrections of the stock value of single items, from a plan file the accountant decided line by line
// (plan step 11 PR-11.I3; scripts/repair/e11-inventory-value-correction.ts). For goods still in stock whose
// average itself is wrong: value book and ledger move by the same amount, so ledger minus value book stays
// as it is. A difference between the two is not corrected here but by 11.I2.
//
// The plan file has the columns of the CSV every dry run writes, so the file of --suggest, filled in, is the
// file of --plan. Read are: key, document (item code), amount (+ raises the stock value), accounts (counter
// account), origin_fy, and decision:
//   apply              post the line
//   counter:<account>  post it with this counter, an income or expense account for an error of a closed year
//                      included (question #17)
//   skip               leave it, on record: the plan then has a row to decide and needs a second dry run
//                      with --decisions (the CSV of --plan as it is), like every script with choices
//   blank              not decided, nothing is kept of it
//
// Goods move while the accountant decides, so the amount of a finding is worked out again on the stock of
// --plan. A line that asks for another one is `review` and shows the present amount. To post another amount
// on purpose, name the present one after the decision: `apply instead-of:-1000000.00` (`instead-of:none`
// where the finding has no amount). Where a settlement of the old COGS queue took a part of the error to COGS,
// the present amount is what is left in stock (`left_in_stock` of --suggest). A key of the accountant's own has
// no finding to be held against.
//
// Several lines may correct one item, in the order of their keys: each one starts from what the lines before
// it leave. Leave a line out of the file rather than skip it in --decisions, or the lines after it no longer
// match their plan and are not written.
import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { cancelTrail } from '../../utils/cancelClaim';
import { BusinessError } from '../../utils/errors';
import { fiscalYearOn } from '../../utils/periodGuard';
import { averageAfter, revaluationSplit } from '../inventory/inventoryValueMath';
import { reverseMovement } from '../inventory/inventoryLedger';
import { lockInventoryRows } from '../inventory/stockLocks';
import { sourceKeys } from '../ledger/journalSource';
import { findingsNamed, namesFinding, type StandingFindings, type ValueFindingScope } from './inventoryValueFindings';
import { ROUNDING } from './inventoryValueGap';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import { decisionOf, recordRepairDecision } from './repairDecisions';
import { checkRepairJournal, repairDate, voidRepairJournal, type RepairOrigin } from './repairJournal';
import { csvColumns, readCsv, type EffectiveLine } from './repairManifest';
import { periodStatusNoLock, rowFingerprint, type PeriodStatus, type RepairPlanRow, type Tx } from './repairPlan';
import { planRepairRevaluation, repairRevaluation } from './repairRevaluation';
import type { UndoHandlers } from './repairUndo';

export const VALUE_CORRECTION_SCRIPT = 'e11-inventory-value-correction';
const KIND = 'value';

/** One line of the plan file the accountant wants posted. */
export interface ValueCorrection {
  key: string;
  itemCode: string;
  amount: Decimal;
  accountNumber: string;
  /** The accountant named the counter account (`counter:<account>`). */
  counterChosen: boolean;
  originFiscalYear: string;
  /** The present amount of the finding the accountant posts `amount` instead of (`none` without one); '' when not named. */
  insteadOf: string;
}

/** A line the accountant leaves on purpose. */
export type SkippedCorrection = Record<'key' | 'document' | 'amount' | 'accounts' | 'origin_fy', string>;

const COLUMNS = ['key', 'document', 'amount', 'accounts', 'origin_fy', 'decision'] as const;
// A spreadsheet with an Indonesian locale writes ',' for '.'; thousand separators are refused.
const AMOUNT = /^-?\d+([.,]\d{1,2})?$/;
const KEY = /^[A-Za-z0-9_-]+$/;
const DECISION = /^(?:apply|counter\s*:\s*(\S+))(?:\s+instead-of\s*:\s*(none|-?\d+(?:[.,]\d{1,2})?))?$/i;
const NO_AMOUNT = 'none';
const amountOf = (text: string) => new Decimal(text.replace(',', '.'));

function readLine(r: Record<string, string>): ValueCorrection | string {
  const [key, itemCode, amount, account, originFiscalYear, decision] = COLUMNS.map((c) => r[c].trim());
  const decided = DECISION.exec(decision);
  if (!decided) return `decision "${decision}" is not apply, counter:<account> or skip (instead-of:<present amount> may follow the first two)`;
  const [, chosen = '', present = ''] = decided;
  if (!KEY.test(key)) return `key "${key}" may hold only letters, digits, - and _`;
  if (!AMOUNT.test(amount) || amountOf(amount).isZero()) return `amount "${amount}" is not an amount such as -5000000.00`;
  const accountNumber = chosen || account;
  if (!itemCode || !accountNumber || !originFiscalYear) return 'document (item code), accounts (counter) and origin_fy are needed';
  const insteadOf = present === '' || present.toLowerCase() === NO_AMOUNT ? present.toLowerCase() : amountOf(present).toFixed(2);
  return { key, itemCode, amount: amountOf(amount), accountNumber, counterChosen: chosen !== '', originFiscalYear, insteadOf };
}

function readSkipped(r: Record<string, string>): SkippedCorrection | string {
  const [key, document, amount, accounts, origin_fy] = COLUMNS.map((c) => r[c].trim());
  return KEY.test(key) ? { key, document, amount, accounts, origin_fy } : `key "${key}" may hold only letters, digits, - and _`;
}

/** The decided lines of the plan file; refuses the whole file with every line it cannot read. */
export function parseValueCorrections(text: string): { corrections: ValueCorrection[]; skipped: SkippedCorrection[] } {
  const missing = COLUMNS.filter((c) => !csvColumns(text).includes(c));
  if (missing.length > 0) throw new Error(`The plan file lacks the columns: ${missing.join(', ')}`);
  const read = readCsv(text).map((r, i) => ({ no: i + 2, r, decision: r.decision.trim().toLowerCase() })).filter(({ decision }) => decision !== '');
  const lines = read.filter(({ decision }) => decision !== 'skip').map(({ no, r }) => ({ no, line: readLine(r) }));
  const skips = read.filter(({ decision }) => decision === 'skip').map(({ no, r }) => ({ no, line: readSkipped(r) }));
  const corrections = lines.flatMap(({ line }) => (typeof line === 'string' ? [] : [line]));
  const skipped = skips.flatMap(({ line }) => (typeof line === 'string' ? [] : [line]));
  const repeated = [...corrections, ...skipped].map((l) => l.key).filter((k, i, all) => all.indexOf(k) !== i);
  const problems = [
    ...[...lines, ...skips].sort((a, b) => a.no - b.no).flatMap(({ no, line }) => (typeof line === 'string' ? [`line ${no}: ${line}`] : [])),
    ...[...new Set(repeated)].map((k) => `key ${k} is given twice`),
  ];
  if (problems.length > 0) throw new Error(`The plan file cannot be used: ${problems.join('; ')}`);
  return { corrections, skipped };
}

const itemSelect = { id: true, code: true, name: true, currentStock: true, averageCost: true, stockValue: true } as const;
type Item = Prisma.InventoryItemGetPayload<{ select: typeof itemSelect }>;

interface Book {
  value: Decimal;
  average: Decimal;
  /** Findings the lines so far correct. */
  corrected: readonly string[];
}

interface Resolved {
  item: Item;
  account: { id: string; accountNumber: string; name: string };
  origin: RepairOrigin;
}

/** The records a line names, or the first one that does not exist. */
async function resolve(tx: Tx, c: ValueCorrection): Promise<Resolved | string> {
  const item = await tx.inventoryItem.findUnique({ where: { code: c.itemCode }, select: itemSelect });
  if (!item) return 'item-not-found';
  const account = await tx.account.findUnique({ where: { accountNumber: c.accountNumber }, select: { id: true, accountNumber: true, name: true } });
  if (!account) return 'counter-not-found';
  const year = await tx.fiscalYear.findUnique({ where: { name: c.originFiscalYear }, select: { id: true, isClosed: true } });
  return year ? { item, account, origin: { fiscalYearId: year.id, closed: year.isClosed } } : 'origin-year-not-found';
}

/** The journal in force under the key of the line, and whether it posted what the line asks for. */
async function postedBefore(tx: Tx, c: ValueCorrection, { item, account }: Resolved): Promise<{ entryNumber: string; same: boolean } | null> {
  const journal = await tx.journalEntry.findFirst({
    where: { sourceKey: sourceKeys.repair(VALUE_CORRECTION_SCRIPT, KIND, c.key), status: 'Submitted' },
    select: { entryNumber: true, stockMovement: { select: { itemId: true } }, items: { select: { accountId: true, debit: true, credit: true } } },
  });
  if (!journal) return null;
  const counter = journal.items.some((i) => i.accountId === account.id && c.amount.neg().eq(i.debit.minus(i.credit).toString()));
  return { entryNumber: journal.entryNumber, same: counter && journal.stockMovement?.itemId === item.id };
}

/** Why the line cannot be posted as the item stands, or the split of its amount. */
async function verdict(tx: Tx, c: ValueCorrection, r: Resolved, book: Book, now: Date): Promise<{ cause: string; reason?: string } | { toInventory: Decimal; toCogs: Decimal }> {
  const stock = r.item.currentStock.toString();
  if (r.item.currentStock.lte(0)) return { cause: 'no-stock', reason: 'the goods are gone: there is no stock value to correct' };
  try {
    const { lines, toInventory, toCogs } = await planRepairRevaluation(tx, { itemId: r.item.id, delta: c.amount, counter: { accountId: r.account.id }, origin: r.origin });
    // The lines before this one may have left less value than the item holds now.
    if (!revaluationSplit(stock, book.value, c.amount).toInventory.eq(toInventory)) return { cause: 'value-taken-by-earlier-line' };
    const refusal = await checkRepairJournal(tx, { lines, now, origin: r.origin, plCounterApproved: c.counterChosen, allowInventory: 'value-book' });
    return refusal ? { cause: 'refused', reason: refusal.message } : { toInventory, toCogs };
  } catch (e) {
    if (e instanceof BusinessError) return { cause: 'refused', reason: e.message };
    throw e;
  }
}

/** What a line is planned with besides itself. */
interface PlanContext {
  now: Date;
  /** Fiscal year the run posts in: a run in another one is not what was approved. */
  postingYear: string | null;
  /** The findings the lines name; null where the plan has compared them already. */
  standing: StandingFindings | null;
}

/** Why a line that names a finding cannot be posted as it is, or null. */
async function findingProblem(c: ValueCorrection, itemId: string, standing: StandingFindings, corrected: readonly string[]): Promise<{ cause: string; detail: RepairPlanRow['detail'] } | null> {
  const finding = standing.findings.get(c.key);
  if (finding?.itemId !== itemId) return { cause: 'finding-gone', detail: { reason: 'no finding with this key stands for this item any more' } };
  const { amount: proposed, note, settled } = await standing.propose(c.key, corrected);
  if (finding.elsewhere) return { cause: 'handled-elsewhere', detail: { reason: note } };
  const amount = proposed ?? settled?.left ?? null;
  const present = amount?.toFixed(2) ?? NO_AMOUNT;
  const agrees = c.insteadOf !== '' ? c.insteadOf === present : amount !== null && amount.minus(c.amount).abs().lte(ROUNDING);
  return agrees ? null : { cause: 'amount-changed', detail: { present_amount: present, reason: note } };
}

/** The plan row of a line; null when it was posted before. `books` holds the values of the items as the lines before it leave them. */
async function planRow(tx: Tx, c: ValueCorrection, { now, postingYear, standing }: PlanContext, books: ReadonlyMap<string, Book>): Promise<{ row: RepairPlanRow; itemId?: string; after?: Book } | null> {
  const base = { key: c.key, action: 'correct-value', originFiscalYear: c.originFiscalYear, amount: new Prisma.Decimal(c.amount.toFixed(2)), fiscalYear: null, yearClosed: false };
  const named = { document: c.itemCode, accounts: c.accountNumber, counter_chosen: c.counterChosen ? 'yes' : 'no', ...(c.insteadOf ? { instead_of: c.insteadOf } : {}) };
  const review = (cause: string, detail: RepairPlanRow['detail'] = {}, originClosed = false): { row: RepairPlanRow } => ({
    row: { ...base, cls: 'review', cause, originClosed, fingerprint: rowFingerprint('review', cause, [named, c.amount.toFixed(2)]), detail: { ...named, ...detail } },
  });
  const found = await resolve(tx, c);
  if (typeof found === 'string') return review(found);
  const { item, account, origin } = found;
  const posted = await postedBefore(tx, c, found);
  if (posted?.same) return null;
  if (posted) return review('corrected-otherwise', { reason: `${posted.entryNumber} corrected this key with another item, amount or counter; undo that run first` }, origin.closed);

  const before = books.get(item.id) ?? { value: new Decimal(item.stockValue.toString()), average: new Decimal(item.averageCost.toString()), corrected: [] };
  const facts = { item: item.name, stock: item.currentStock.toString(), stock_value: before.value.toFixed(2), average_cost: before.average.toString() };
  const result = await verdict(tx, c, found, before, now);
  if ('cause' in result) return review(result.cause, { ...facts, reason: result.reason ?? null }, origin.closed);
  const problem = standing && namesFinding(c.key) ? await findingProblem(c, item.id, standing, before.corrected) : null;
  if (problem) return review(problem.cause, { ...facts, ...problem.detail }, origin.closed);
  const value = before.value.plus(result.toInventory);
  const after: Book = { value, average: averageAfter(item.currentStock.toString(), value, before.average), corrected: namesFinding(c.key) ? [...before.corrected, c.key] : before.corrected };
  return {
    itemId: item.id, after,
    row: {
      ...base, cls: 'repair', originClosed: origin.closed,
      fingerprint: rowFingerprint('repair', base.action, [item.id, facts.stock, facts.stock_value, c.amount.toFixed(2), account.id, c.counterChosen, origin, postingYear]),
      detail: {
        ...named, ...facts, stock_value_after: value.toFixed(2), average_cost_after: after.average.toString(),
        to_inventory: result.toInventory.toFixed(2), to_cogs: result.toCogs.toFixed(2),
      },
    },
  };
}

/** The rows of the lines in key order, which is the order the batches write them in. */
async function planRows(tx: Tx, corrections: readonly ValueCorrection[], context: PlanContext): Promise<RepairPlanRow[]> {
  const rows: RepairPlanRow[] = [];
  let books: ReadonlyMap<string, Book> = new Map();
  for (const c of [...corrections].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    const planned = await planRow(tx, c, context, books);
    if (!planned) continue;
    rows.push(planned.row);
    if (planned.itemId && planned.after) books = new Map([...books, [planned.itemId, planned.after]]);
  }
  return rows;
}

const reclass = (row: RepairPlanRow, cls: RepairPlanRow['cls']): RepairPlanRow =>
  ({ ...row, cls, fingerprint: rowFingerprint(cls, row.action, row.fingerprint) });

/** A skipped line has one choice, so the run records it and writes nothing for it. */
const skippedRow = ({ key, origin_fy, amount, ...rest }: SkippedCorrection): RepairPlanRow => ({
  key, cls: 'review', action: 'skip', cause: 'skipped', choices: ['skip'], fingerprint: rowFingerprint('review', 'skip', [key, origin_fy, amount, rest]),
  fiscalYear: null, yearClosed: false, originFiscalYear: origin_fy || null, originClosed: false,
  amount: AMOUNT.test(amount) ? new Prisma.Decimal(amountOf(amount).toFixed(2)) : null, detail: rest,
});

/** Rows of the plan file: the corrections post today, so a day that takes no posting stops them all. */
export async function planValueCorrections(tx: Tx, file: string, now: Date, scope: ValueFindingScope): Promise<RepairPlanRow[]> {
  const { corrections, skipped } = parseValueCorrections(readFileSync(file, 'utf8'));
  const today: PeriodStatus = await periodStatusNoLock(tx, [{ date: repairDate({ now }) }]);
  const standing = await findingsNamed(tx, VALUE_CORRECTION_SCRIPT, corrections, scope);
  const rows = await planRows(tx, corrections, { now, postingYear: today.fiscalYear, standing });
  return [...rows.map((r) => (today.cls && r.cls === 'repair' ? reclass(r, today.cls) : r)), ...skipped.map(skippedRow)]
    .map((r) => ({ ...r, fiscalYear: today.fiscalYear, yearClosed: today.yearClosed }));
}

/** The line a plan row was made from. */
const correctionOf = ({ key, amount, detail, originFiscalYear }: RepairPlanRow): ValueCorrection => ({
  key, amount: new Decimal(String(amount)), itemCode: String(detail.document), accountNumber: String(detail.accounts),
  counterChosen: detail.counter_chosen === 'yes', originFiscalYear: originFiscalYear ?? '', insteadOf: String(detail.instead_of ?? ''),
});

/** What repairRevaluation posts for an approved row. */
async function postingOf(tx: Tx, row: RepairPlanRow) {
  const c = correctionOf(row);
  const found = await resolve(tx, c);
  if (typeof found === 'string') throw new Error(`${row.key}: ${found}`);
  const { item, account, origin } = found;
  return { item, itemId: item.id, delta: c.amount, counter: { accountId: account.id }, origin: { ...origin, closed: row.originClosed }, plCounterApproved: c.counterChosen };
}

export async function previewValueCorrection(tx: Tx, { row }: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  const { lines } = await planRepairRevaluation(tx, await postingOf(tx, row));
  const fiscalYear = (await fiscalYearOn(tx, repairDate({ now })))?.name ?? '';
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: lines.map((l) => l.accountId) } } })).map((a) => [a.id, a]));
  return lines.flatMap(({ accountId, debit, credit }) => {
    const a = accounts.get(accountId);
    return a ? [{
      accountNumber: a.accountNumber, accountName: a.name, rootType: a.rootType, fiscalYear,
      debit: new Prisma.Decimal(String(debit ?? 0)), credit: new Prisma.Decimal(String(credit ?? 0)),
    }] : [];
  });
}

async function apply(tx: Tx, { row }: ApprovedRow, ctx: RepairRunContext): Promise<StepResult> {
  const { item, ...posting } = await postingOf(tx, row);
  const { journalId, movementId } = await repairRevaluation(tx, ctx, {
    ...posting, kind: KIND, id: row.key, createdBy: ctx.operatorId, now: ctx.now,
    narration: `koreksi nilai persediaan ${item.code} ${item.name}, asal ${row.originFiscalYear} (${ctx.approvalRef})`,
  });
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: 'JournalEntry', entityId: journalId, before: null, after: { status: 'Submitted' },
    undo: { kind: 'reverse-movement', movementId, itemId: item.id },
  });
  // The row holds stock, value and average before and after, which its fingerprint matched under the locks.
  const { counterChosen, accountNumber } = correctionOf(row);
  await recordRepairDecision(tx, ctx, decisionOf({ row, decision: counterChosen ? `counter:${accountNumber}` : 'apply', counter: '' }));
  return { journalIds: [journalId] };
}

export const valueCorrectionStep: RepairStep = {
  ledger: true,
  lock: async (tx, items) => {
    const rows = await tx.inventoryItem.findMany({ where: { code: { in: items.map(({ row }) => String(row.detail.document)) } }, select: { id: true } });
    await lockInventoryRows(tx, { itemIds: rows.map((r) => r.id) });
  },
  // The rows are of the plan this run made at its start: its posting year holds for the whole run, and the
  // findings were compared on the stock and value the fingerprint holds.
  current: async (tx, items) => {
    const context = { now: new Date(), postingYear: items[0]?.row.fiscalYear ?? null, standing: null };
    return new Map((await planRows(tx, items.map(({ row }) => correctionOf(row)), context)).map((r) => [r.key, r.fingerprint]));
  },
  apply,
};

interface RevaluationUndo { movementId: string; itemId: string }

/** Refused with REVERSAL_NEEDS_TRUE_UP when goods of the item went out since: they took part of the correction along. */
export const valueCorrectionUndo: UndoHandlers = {
  'reverse-movement': {
    periods: async (tx, { entityId }) => tx.journalEntry.findMany({ where: { id: entityId }, select: { date: true, fiscalYearId: true } }),
    lock: (tx, items) => lockInventoryRows(tx, { itemIds: items.map((i) => (i.undo as unknown as RevaluationUndo).itemId) }).then(() => undefined),
    current: (tx, { entityId }) => tx.journalEntry.findUnique({ where: { id: entityId }, select: { status: true } }),
    undo: async (tx, item, ctx) => {
      await reverseMovement(tx, (item.undo as unknown as RevaluationUndo).movementId, { userId: ctx.operatorId });
      await voidRepairJournal(tx, item.entityId, cancelTrail(ctx.operatorId, `Undo perbaikan data lama (${VALUE_CORRECTION_SCRIPT}, ${ctx.approvalRef})`));
    },
  },
};
