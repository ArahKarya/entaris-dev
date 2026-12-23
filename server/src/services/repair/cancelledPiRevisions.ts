// A price revision journal still active on a cancelled purchase invoice (E5-R13; plan step 11, PR-11.S4).
// Core of scripts/repair/e11-cancelled-pi-revisions.ts. The Supplier's payable and the ledger still carry
// the price change of an invoice that is gone. The accountant decides per journal (question #11):
//
//   void-split     the journal is voided. The part still in stock leaves the value book too, without a journal
//                  of its own because the void credits inventory; for the part that went out the void credits
//                  inventory too much, so a journal of today puts it back against COGS
//   void-only      the journal is voided and nothing else: the amount never was in the item's average
//   correct-today  closed year: the journal stays, today's journals take the amount off the payable against
//                  stock (with the value book) and Retained Earnings
//
// A void is final (question #14), so the open-year rows are irreversible and wait for their own decision.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { cancelTrail } from '../../utils/cancelClaim';
import { BusinessError } from '../../utils/errors';
import { assertPeriodOpen, businessDay, fiscalYearOn } from '../../utils/periodGuard';
import { findInventoryGlDiffs } from '../inventory/inventoryGlCheck';
import { postRevaluation, reverseMovement } from '../inventory/inventoryLedger';
import { lockInventoryRows } from '../inventory/stockLocks';
import { cancelJournalsInTx } from '../ledger/cancelJournals';
import { cogsAccountFor, postableMappedAccount } from '../ledger/systemRoleAccounts';
import {
  CANCELLED_PI_REVISIONS_SCRIPT, loadRevisionFacts, revisionJournalId, revisionJournalKey,
  type ItemShare, type RevisionDoubt, type RevisionFacts, type RevisionScope, type UnknownShare,
} from './cancelledPiRevisionFacts';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import type { CorrectionLine } from './repairCorrections';
import { loadPartyBaseline, partyImpactOf, worsens } from './repairImpact';
import { checkRepairJournal, postRepairJournal, repairDate, voidRepairJournal, type RepairJournalLine, type RepairJournalShape } from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import { assertRepairPeriodsOpen, periodStatusNoLock, rowFingerprint, type ImpactRow, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx } from './repairPlan';
import { REPAIR_REVALUATION_REFERENCE, planRepairRevaluation, repairRevaluation } from './repairRevaluation';
import type { UndoContext, UndoHandlers } from './repairUndo';

const VOID_SPLIT = 'void-split';
const VOID_ONLY = 'void-only';
const CORRECT_TODAY = 'correct-today';
const SKIP = 'skip';

type Blocked = 'today-closed' | 'journal-refused';
export type RevisionCause = 'active-revision' | 'stored-year-closed' | 'party-worse' | RevisionDoubt | UnknownShare | Blocked;

export interface RevisionVerdict {
  cls: Exclude<RepairClass, 'repair' | 'handled-elsewhere'>;
  cause: RevisionCause;
  choices: readonly string[];
}

/** Class and decisions of one journal, the default first; an irreversible row has no default. The first rule that holds wins. */
export function classifyRevision(f: {
  doubt: RevisionDoubt | null; period: PeriodStatus['cls'];
  /** The year holding the journal's date is closed, not only a stored one. */
  dateYearClosed: boolean;
  /** The Supplier's payable would end further from its subledger. */
  worse: boolean; unknown: UnknownShare | null; blocked: Blocked | null;
}): RevisionVerdict {
  const left = (cause: RevisionCause): RevisionVerdict => ({ cls: f.period ?? 'review', cause, choices: [SKIP] });
  if (f.doubt) return left(f.doubt);
  if (f.period === 'period-locked' || f.period === 'no-fiscal-year') return left('active-revision');
  if (f.worse) return left('party-worse');
  const limit = f.unknown ?? f.blocked;
  if (f.period === null) return { cls: 'irreversible', cause: limit ?? 'active-revision', choices: limit ? [VOID_ONLY] : [VOID_SPLIT, VOID_ONLY] };
  if (!f.dateYearClosed) return left('stored-year-closed');
  return limit ? left(limit) : { cls: f.period, cause: 'active-revision', choices: [CORRECT_TODAY] };
}

const ONLY_WHOLE = 'only the whole journal can go: void-only leaves the item values to e11-inventory-value-correction and the rest to e11-inventory-gl-align';

/** What the reader of the CSV can do about the row. */
const WAY_OUT: Record<RevisionCause, string> = {
  'active-revision': 'void-split: the journal is voided, the part in stock leaves the item value and the part sold goes back to COGS; void-only: choose it when the item average never held the amount',
  'stored-year-closed': 'the journal is of an open year, but a ledger row of it is stored in a closed one: retag it with e11-fiscal-year-retag or correct it with the journal in corrections.csv',
  'party-worse': 'the payable of the Supplier would end further from its subledger: a manual journal may already have corrected it',
  'draft-journal': 'the journal is a draft: delete it or submit it from the menu',
  'already-reversed': 'another journal reverses it already',
  'no-revision-record': 'the revision is not in purchase_invoice_revisions, so its invoice is not certain',
  'value-ledger-revision': 'a revision of the value ledger, whose value rows go with the invoice cancel: find out why that left it',
  'supplier-credit': 'the revision gave a Supplier credit: release it from the Uang Muka module first',
  'manual-journal': 'a manual journal, which the subledger follows: cancel it from the Journal menu',
  'ledger-differs': 'the ledger rows differ from the journal: run e11-ale-stale-void and e11-ale-resync first',
  'unexpected-line': 'the journal has a line besides the Supplier payable, inventory and income or expense',
  'items-unclear': `several items share the inventory account and the receipts do not tell their amounts apart; ${ONLY_WHOLE}`,
  'not-in-average': `the item value cannot hold the amount, or there was no stock at the revision; ${ONLY_WHOLE}`,
  'goods-cancelled': `goods in stock at the revision were cancelled later and took a part along; ${ONLY_WHOLE}`,
  'today-closed': 'today is in no open period, so nothing can be posted next to the void',
  'journal-refused': 'the journal of today would be refused, see refused_by',
};
const CLOSED_NOTE = 'correct-today: the journal stays, journals of today take the amount off the payable against stock and Retained Earnings';
const PERIOD_NOTES: Partial<Record<RevisionVerdict['cls'], string>> = {
  'period-locked': 'move the lock date back first, then run again',
  'no-fiscal-year': 'no fiscal year holds the date of the journal: create it first',
};

const zero = new Decimal(0);
const sum = (values: readonly Decimal[]): Decimal => values.reduce((s, v) => s.plus(v), zero);
const money = (v: { toFixed(digits: number): string }): Prisma.Decimal => new Prisma.Decimal(v.toFixed(2));

/** A positive amount debits the account, a negative one credits it. */
const lineOf = (accountId: string, amount: Decimal, partyId?: string): RepairJournalLine =>
  ({ accountId, partyId, ...(amount.isNegative() ? { credit: amount.negated() } : { debit: amount }) });
const nonZero = (lines: readonly RepairJournalLine[]): RepairJournalLine[] => lines.filter((l) => !new Decimal(l.debit ?? l.credit ?? 0).isZero());

type Origin = NonNullable<RepairJournalShape['origin']>;

/** Open year: what was sold goes back to inventory against COGS, for the void takes it off as well. */
async function soldLines(tx: Tx, { shares }: RevisionFacts): Promise<RepairJournalLine[]> {
  const accounts = [...new Set(shares.map((s) => s.accountId))];
  const lines = accounts.map((id) => lineOf(id, sum(shares.filter((s) => s.accountId === id).map((s) => s.sold))));
  return nonZero([...lines, lineOf((await cogsAccountFor(tx)).id, sum(shares.map((s) => s.sold)).negated())]);
}

/** Closed year: all of the payable that stock does not take, what the journal sent to 5.11 included. */
async function retainedLines(tx: Tx, { shares, payable }: RevisionFacts): Promise<RepairJournalLine[]> {
  const rest = payable!.delta.minus(sum(shares.map((s) => s.inStock)));
  return nonZero([lineOf(payable!.accountId, rest, payable!.partyId), lineOf((await postableMappedAccount(tx, 'RETAINED_EARNINGS')).id, rest.negated())]);
}

const inStockOf = ({ shares }: RevisionFacts): ItemShare[] => shares.filter((s) => !s.inStock.isZero());

/** The value of one item taken back against the payable. */
const revaluationOf = ({ payable }: RevisionFacts, share: ItemShare, origin: Origin) =>
  ({ itemId: share.item.id, delta: share.inStock.negated(), counter: { accountId: payable!.accountId, partyId: payable!.partyId }, origin });

/** The journals of today next to a void-split or for a correct-today, as they would be posted. */
async function todaysJournals(tx: Tx, facts: RevisionFacts, origin: Origin | null): Promise<RepairJournalShape[]> {
  if (!origin) return [{ lines: await soldLines(tx, facts), allowInventory: 'align' as const }].filter((j) => j.lines.length > 0);
  const journals: RepairJournalShape[] = [];
  for (const share of inStockOf(facts)) {
    journals.push({ lines: (await planRepairRevaluation(tx, revaluationOf(facts, share, origin))).lines, origin, allowInventory: 'value-book' });
  }
  return [...journals, { lines: await retainedLines(tx, facts), origin }].filter((j) => j.lines.length > 0);
}

/** Code of the refusal the journals of today would meet, or null. */
async function refusalOf(tx: Tx, facts: RevisionFacts, origin: Origin | null, now: Date): Promise<string | null> {
  try {
    for (const journal of await todaysJournals(tx, facts, origin)) {
      const refusal = await checkRepairJournal(tx, { ...journal, now });
      if (refusal) return refusal.code ?? refusal.message;
    }
    return null;
  } catch (e) {
    if (e instanceof BusinessError) return e.code ?? e.message;
    throw e;
  }
}

/** The closed year the correction of today belongs to; null for a journal dated in an open one. */
async function closedOrigin(tx: Tx, { journal }: RevisionFacts): Promise<Origin | null> {
  const year = await fiscalYearOn(tx, journal.date);
  return year?.isClosed ? { fiscalYearId: year.id, closed: true } : null;
}

/** What the rows planned so far leave: the payable difference per Supplier, and the lowest value an item can pass through. */
interface Left {
  difference: ReadonlyMap<string, Decimal>;
  value: ReadonlyMap<string, Decimal>;
}

/** Item values after the row; null when an item cannot give up its part and keep a value. */
function valuesAfter({ shares }: RevisionFacts, { value }: Left): ReadonlyMap<string, Decimal> | null {
  const after = shares.map(({ item, inStock }) => {
    const before = value.get(item.id) ?? new Decimal(item.stockValue.toString());
    return { id: item.id, taken: inStock.gt(0), left: before.minus(Decimal.max(inStock, 0)) };
  });
  return after.some((a) => a.taken && a.left.lte(0)) ? null : new Map([...value, ...after.map((a) => [a.id, a.left] as const)]);
}

const byAccount = (values: readonly { accountNumber: string; amount: { toFixed(digits: number): string } }[]): string | null =>
  values.map((v) => `${v.accountNumber} ${v.amount.toFixed(2)}`).join(', ') || null;

const shareText = ({ item, delta, qtyAtRevision, qtyLeft, inStock, sold }: ItemShare): string =>
  `${item.code} ${item.name} ${delta.toFixed(2)}: stock at revision ${qtyAtRevision.toFixed(3)}, left ${qtyLeft.toFixed(3)}, stock now ${item.currentStock.toFixed(3)}, in stock ${inStock.toFixed(2)}, sold ${sold.toFixed(2)}`;

function detailOf(facts: RevisionFacts, verdict: RevisionVerdict, refusedBy: string | null): RepairPlanRow['detail'] {
  const { journal, stock, shares } = facts;
  const invoice = journal.purchaseInvoiceRevision?.purchaseInvoice;
  return {
    document: journal.entryNumber, date: businessDay(journal.date), party: invoice?.supplier.name ?? null,
    accounts: [...new Set(journal.items.map((l) => l.account.accountNumber))].join(' '),
    invoice: invoice ? `${invoice.invoiceNumber} ${invoice.status}` : null,
    // What a later alignment (11.I2) still finds on each inventory account when the row is skipped.
    inventory_delta: byAccount(stock), items: shares.map(shareText).join(' | ') || null,
    in_stock: shares.length > 0 ? sum(shares.map((s) => s.inStock)).toFixed(2) : null, sold: shares.length > 0 ? sum(shares.map((s) => s.sold)).toFixed(2) : null,
    refused_by: refusedBy, note: PERIOD_NOTES[verdict.cls] ?? (verdict.choices[0] === CORRECT_TODAY ? CLOSED_NOTE : WAY_OUT[verdict.cause]),
  };
}

/** The journal turned around, for corrections.csv: rows of a closed year that this script leaves alone. */
const reversedLines = ({ journal }: RevisionFacts): CorrectionLine[] => journal.items.map((l) => ({
  kind: 'doc', accountNumber: l.account.accountNumber, debit: l.credit, credit: l.debit, partyCode: l.partyId, memo: `Pembalik ${journal.entryNumber}`,
}));

/** Everything a decision rests on, the amounts that would be posted included. */
function fingerprintOf({ journal, periods, shares }: RevisionFacts, { cls, cause }: RevisionVerdict): string {
  const revision = journal.purchaseInvoiceRevision;
  return rowFingerprint(cls, 'cancel-revision', {
    cause, periods, journal: [journal.status, journal.date, journal.sourceType, journal.sourceKey, journal.reversedById],
    lines: journal.items.map((l) => [l.accountId, l.partyId, l.debit.toFixed(2), l.credit.toFixed(2)]),
    revision: revision && [revision.id, revision.status, revision.creditPaymentId, revision.purchaseInvoice.status],
    shares: shares.map((s) => [s.item.id, s.accountId, s.delta.toFixed(2), s.qtyAtRevision.toFixed(3), s.inStock.toFixed(2)]),
  });
}

const swapped = ({ journal }: RevisionFacts): { accountId: string; partyId: string | null; debit: string; credit: string }[] =>
  journal.items.map((l) => ({ accountId: l.accountId, partyId: l.partyId, debit: l.credit.toFixed(2), credit: l.debit.toFixed(2) }));

/** The payable leaves by the same amount whether the journal is voided or corrected today. */
const payableChange = (facts: RevisionFacts) => ({ lines: facts.payable ? [lineOf(facts.payable.accountId, facts.payable.delta, facts.payable.partyId)] : [] });

/**
 * One row per journal, oldest first: of two that would each settle the same difference, the older one does.
 * Without `now` the journals of today are not checked, which leaves the fingerprints as they are.
 */
export async function planCancelledPiRevisions(tx: Tx, now: Date | null, scope: RevisionScope = {}): Promise<RepairPlanRow[]> {
  const all = await loadRevisionFacts(tx, scope);
  const baseline = await loadPartyBaseline(tx, all.map(payableChange));
  const todayClosed = now !== null && (await periodStatusNoLock(tx, [{ date: repairDate({ now }) }])).cls !== null;
  let left: Left = { difference: new Map(), value: new Map() };
  const rows: RepairPlanRow[] = [];
  for (const facts of all) {
    const period = await periodStatusNoLock(tx, facts.periods);
    const dated = await periodStatusNoLock(tx, [{ date: facts.journal.date }]);
    const origin = await closedOrigin(tx, facts);
    const impact = partyImpactOf(baseline, payableChange(facts));
    const running = impact.map((i) => {
      const before = left.difference.get(i.key) ?? new Decimal(i.before.toString());
      return { ...i, before, after: before.plus(i.after.toString()).minus(i.before.toString()) };
    });
    const values = valuesAfter(facts, left);
    const judge = (blocked: Blocked | null): RevisionVerdict => classifyRevision({
      doubt: facts.doubt, period: period.cls, dateYearClosed: origin !== null, worse: worsens(running),
      unknown: facts.unknown ?? (values ? null : 'not-in-average'), blocked,
    });
    const free = judge(null);
    if (free.choices[0] !== SKIP) left = { difference: new Map([...left.difference, ...running.map((i) => [i.key, i.after] as const)]), value: values ?? left.value };
    const postsToday = [VOID_SPLIT, CORRECT_TODAY].includes(free.choices[0]);
    const refusedBy = now && postsToday && !todayClosed ? await refusalOf(tx, facts, origin, now) : null;
    const verdict = postsToday && todayClosed ? judge('today-closed') : refusedBy ? judge('journal-refused') : free;
    const writes = verdict.choices[0] !== SKIP;
    rows.push({
      key: revisionJournalKey(facts.journal.id), cls: verdict.cls, action: 'cancel-revision', cause: verdict.cause, choices: verdict.choices,
      fingerprint: fingerprintOf(facts, free), fiscalYear: period.fiscalYear, yearClosed: period.yearClosed,
      originFiscalYear: dated.fiscalYear, originClosed: dated.yearClosed, amount: facts.payable && money(facts.payable.delta),
      ...(writes ? { impact: impact.map((i): ImpactRow => ({ ...i, before: money(i.before), after: money(i.after) })) } : {}),
      detail: detailOf(facts, verdict, refusedBy),
      ...(verdict.cls === 'closed-year' && !writes && !facts.doubt && verdict.cause !== 'party-worse' ? { correction: reversedLines(facts) } : {}),
    });
  }
  return rows;
}

// ---- preview ----

async function factsOf(tx: Tx, key: string): Promise<RevisionFacts> {
  const [facts] = await loadRevisionFacts(tx, { journalIds: [revisionJournalId(key)] });
  return facts;
}

async function preview(tx: Tx, { row, decision }: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  const facts = await factsOf(tx, row.key);
  const today = (await fiscalYearOn(tx, repairDate({ now })))?.name ?? '';
  const journals = decision === VOID_ONLY ? [] : await todaysJournals(tx, facts, decision === CORRECT_TODAY ? await closedOrigin(tx, facts) : null);
  const lines = [
    ...(decision === CORRECT_TODAY ? [] : swapped(facts).map((l) => ({ ...l, fiscalYear: row.fiscalYear ?? '' }))),
    ...journals.flatMap((j) => j.lines.map((l) => ({ ...l, fiscalYear: today }))),
  ];
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: lines.map((l) => l.accountId) } } })).map((a) => [a.id, a]));
  return lines.map(({ accountId, partyId, debit, credit, fiscalYear }) => {
    const { accountNumber, name: accountName, rootType } = accounts.get(accountId)!;
    return {
      accountNumber, accountName, rootType, fiscalYear, party: partyId ? String(row.detail.party) : null,
      debit: new Prisma.Decimal(String(debit ?? 0)), credit: new Prisma.Decimal(String(credit ?? 0)),
    };
  });
}

/** The payable, and the difference Inventory vs GL: only void-only moves the ledger without the value book. */
async function impact(tx: Tx, { row, decision }: ApprovedRow): Promise<ImpactRow[]> {
  const { stock } = await factsOf(tx, row.key);
  const { accounts } = stock.length > 0 ? await findInventoryGlDiffs(tx, { accountIds: stock.map((s) => s.accountId) }) : { accounts: [] };
  const gaps = new Map(accounts.map((a) => [a.accountId, a.difference]));
  return [...(row.impact ?? []), ...stock.map(({ accountId, accountNumber, amount }): ImpactRow => {
    const before = gaps.get(accountId) ?? zero;
    return {
      scope: 'register', role: 'Inventory vs GL', key: accountId, label: accountNumber, before: money(before),
      after: money(decision === VOID_ONLY ? before.minus(amount) : before),
    };
  })];
}

// ---- apply ----

/** The invoices, then the items (stockLocks.ts 1a and 2). */
async function lockInvoicesAndItems(tx: Tx, revisionIds: readonly string[]): Promise<void> {
  const revisions = await tx.purchaseInvoiceRevision.findMany({
    where: { id: { in: [...revisionIds] } }, select: { purchaseInvoiceId: true, purchaseInvoice: { select: { items: { select: { inventoryItemId: true } } } } },
  });
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ANY(${revisions.map((r) => r.purchaseInvoiceId)}::text[]) ORDER BY id FOR UPDATE`;
  await lockInventoryRows(tx, { itemIds: revisions.flatMap((r) => r.purchaseInvoice.items.flatMap((i) => i.inventoryItemId ?? [])) });
}

async function lock(tx: Tx, items: readonly ApprovedRow[]): Promise<void> {
  const revisions = await tx.purchaseInvoiceRevision.findMany({
    where: { journalEntryId: { in: items.map((i) => revisionJournalId(i.row.key)) } }, select: { id: true },
  });
  await lockInvoicesAndItems(tx, revisions.map((r) => r.id));
}

const revisionState = (r: { status: string; cancelledAt: Date | null }) => ({ status: r.status, cancelledAt: r.cancelledAt });
const POSTED = { before: null, after: { status: 'Submitted' } };

/** Marks the revision record as its invoice's cancel does. `undo` only where the journals can be taken back too. */
async function markRevision(tx: Tx, { journal }: RevisionFacts, ctx: RepairRunContext, undoable: boolean): Promise<void> {
  const revision = journal.purchaseInvoiceRevision!;
  if (revision.status === 'Cancelled') return;
  const after = await tx.purchaseInvoiceRevision.update({ where: { id: revision.id }, data: { status: 'Cancelled', cancelledAt: ctx.now } });
  await recordRepairItem(tx, ctx, {
    action: 'mark-revision', entityType: 'PurchaseInvoiceRevision', entityId: revision.id, before: revisionState(revision), after: revisionState(after),
    undo: undoable ? { kind: 'restore-columns' } : null,
  });
}

const narrationOf = ({ journal }: RevisionFacts): string =>
  `revisi harga ${journal.entryNumber} milik Invoice batal ${journal.purchaseInvoiceRevision!.purchaseInvoice.invoiceNumber}`;

/** Takes the part in stock off the value book without a journal: the void credits inventory for it. */
async function lowerStockValue(tx: Tx, facts: RevisionFacts, ctx: RepairRunContext): Promise<void> {
  const date = repairDate({ now: ctx.now });
  const year = await assertPeriodOpen(tx, { date }, 'jurnal');
  for (const { item, inStock } of inStockOf(facts)) {
    const { movement, toCogs } = await postRevaluation(tx, {
      itemId: item.id, date, fiscalYearId: year.id, createdById: ctx.operatorId, delta: inStock.negated().toString(), notes: `Perbaikan data lama (${ctx.script}): ${narrationOf(facts)}`,
      referenceType: REPAIR_REVALUATION_REFERENCE, referenceId: ctx.runId, referenceNumber: ctx.script,
    });
    // The plan checked the value of the stock, which the fingerprint does not hold.
    if (!toCogs.isZero()) throw new Error(`The stock value of ${item.code} no longer holds its part of ${facts.journal.entryNumber}`);
    await recordRepairItem(tx, ctx, {
      action: 'lower-stock-value', entityType: 'StockMovement', entityId: movement.id, before: null,
      after: { itemId: item.id, valueDelta: movement.valueDelta.toFixed(2) }, undo: null,
    });
  }
}

/** Voids the journal; the numbers are taken before it locks the accounts (stockLocks.ts 3 and 4). */
async function voidRevision(tx: Tx, facts: RevisionFacts, decision: string, ctx: RepairRunContext): Promise<StepResult> {
  const { journal } = facts;
  await assertRepairPeriodsOpen(tx, facts.periods);
  const posted: string[] = [];
  if (decision === VOID_SPLIT) {
    await lowerStockValue(tx, facts, ctx);
    for (const { lines, allowInventory } of await todaysJournals(tx, facts, null)) {
      const { journalId } = await postRepairJournal(tx, ctx, {
        kind: 'sold', id: journal.id, narration: `porsi keluar ${narrationOf(facts)}`, lines, allowInventory, createdBy: ctx.operatorId, now: ctx.now,
      });
      await recordRepairItem(tx, ctx, { action: 'return-sold-part', entityType: 'JournalEntry', entityId: journalId, ...POSTED, undo: null });
      posted.push(journalId);
    }
  }
  const voided = await tx.journalEntry.findUniqueOrThrow({ where: { id: journal.id }, include: { items: true } });
  await cancelJournalsInTx(tx, [voided], { label: 'jurnal', trail: cancelTrail(ctx.operatorId, `Revisi harga milik Invoice batal (${ctx.script}, ${ctx.approvalRef})`) });
  await recordRepairItem(tx, ctx, {
    action: 'void-journal', entityType: 'JournalEntry', entityId: journal.id, before: { status: journal.status, entryNumber: journal.entryNumber }, after: { status: 'Cancelled' }, undo: null,
  });
  await markRevision(tx, facts, ctx, false);
  return { journalIds: [journal.id, ...posted] };
}

/** Corrects a journal of a closed year with journals of today, one per item with its value row; the old one stays as it is. */
async function correctToday(tx: Tx, facts: RevisionFacts, ctx: RepairRunContext): Promise<StepResult> {
  const origin = await closedOrigin(tx, facts);
  if (!origin) throw new Error(`${facts.journal.entryNumber} is not of a closed year`);
  const common = { origin, createdBy: ctx.operatorId, now: ctx.now };
  const posted: string[] = [];
  for (const share of inStockOf(facts)) {
    const { journalId, movementId } = await repairRevaluation(tx, ctx, {
      ...common, ...revaluationOf(facts, share, origin), kind: 'stock', id: `${facts.journal.id}-${share.item.id}`, narration: `porsi di stok ${narrationOf(facts)}`,
    });
    await recordRepairItem(tx, ctx, { action: CORRECT_TODAY, entityType: 'JournalEntry', entityId: journalId, ...POSTED, undo: { kind: 'reverse-movement', movementId, itemId: share.item.id } });
    posted.push(journalId);
  }
  const lines = await retainedLines(tx, facts);
  if (lines.length > 0) {
    const { journalId } = await postRepairJournal(tx, ctx, { ...common, kind: 'sold', id: facts.journal.id, narration: `porsi keluar ${narrationOf(facts)}`, lines });
    await recordRepairItem(tx, ctx, { action: CORRECT_TODAY, entityType: 'JournalEntry', entityId: journalId, ...POSTED, undo: { kind: 'void-journal' } });
    posted.push(journalId);
  }
  await markRevision(tx, facts, ctx, true);
  return { journalIds: posted };
}

// ---- undo ----

const undoTrail = (ctx: UndoContext) => cancelTrail(ctx.operatorId, `Undo perbaikan data lama (${CANCELLED_PI_REVISIONS_SCRIPT}, ${ctx.approvalRef})`);
const journalPeriods = async (tx: Tx, { entityId }: RepairItemRecord) =>
  tx.journalEntry.findMany({ where: { id: entityId }, select: { date: true, fiscalYearId: true } });
const journalStatus = (tx: Tx, { entityId }: RepairItemRecord) => tx.journalEntry.findUnique({ where: { id: entityId }, select: { status: true } });

/** Only a correct-today has an undo. Listed in lock order: the invoices with all their items first. */
const undo: UndoHandlers = {
  'restore-columns': {
    periods: async () => [],
    lock: (tx, items) => lockInvoicesAndItems(tx, items.map((i) => i.entityId)),
    current: async (tx, { entityId }) => {
      const row = await tx.purchaseInvoiceRevision.findUnique({ where: { id: entityId } });
      return row && revisionState(row);
    },
    undo: async (tx, { entityId }) => { await tx.purchaseInvoiceRevision.update({ where: { id: entityId }, data: { status: 'Active', cancelledAt: null } }); },
  },
  // Refused with REVERSAL_NEEDS_TRUE_UP once goods of the item went out.
  'reverse-movement': {
    periods: journalPeriods,
    current: journalStatus,
    undo: async (tx, item, ctx) => {
      await reverseMovement(tx, String(item.undo?.movementId), { userId: ctx.operatorId });
      await voidRepairJournal(tx, item.entityId, undoTrail(ctx));
    },
  },
  'void-journal': {
    periods: journalPeriods,
    current: journalStatus,
    undo: async (tx, { entityId }, ctx) => { await voidRepairJournal(tx, entityId, undoTrail(ctx)); },
  },
};

/** Everything of the script but its name and version; `scope` limits the plan to a test's journals. */
export function cancelledPiRevisionRepair(scope: RevisionScope = {}) {
  const step: RepairStep = {
    ledger: true,
    lock,
    // The whole plan again: whether a row still fits depends on the rows before it.
    current: async (tx) => new Map((await planCancelledPiRevisions(tx, null, scope)).map((r) => [r.key, r.fingerprint])),
    journalIds: ({ row }) => (row.cls === 'irreversible' ? [revisionJournalId(row.key)] : []),
    apply: async (tx, item, ctx) => {
      const facts = await factsOf(tx, item.row.key);
      return item.decision === CORRECT_TODAY ? correctToday(tx, facts, ctx) : voidRevision(tx, facts, item.decision, ctx);
    },
  };
  return { plan: (tx: Tx, { now }: { now: Date }) => planCancelledPiRevisions(tx, now, scope), preview, impact, step, undo };
}
