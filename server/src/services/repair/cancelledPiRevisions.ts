// A price revision journal still active on a cancelled purchase invoice (E5-R13; plan step 11, PR-11.S4).
// Core of scripts/repair/e11-cancelled-pi-revisions.ts. The Supplier's payable and the ledger still carry
// the price change of an invoice that is gone. The accountant decides per journal (question #11):
//
//   void-split     the journal is voided. The part still in stock leaves the value book too, without a journal
//                  of its own because the void credits inventory; for the part that went out the void credits
//                  inventory too much, so a journal of today puts it back against COGS
//   void-split:<account>  the same where goods went out without a sale (production, a count): that part goes
//                  to the account the accountant names, for COGS never held it
//   void-only      the journal is voided and nothing else: the amount never was in the item's average
//   correct-today  closed year: the journal stays, today's journals take the amount off the payable against
//                  stock (with the value book) and Retained Earnings
//
// A void is final (question #14), so the open-year rows are irreversible and wait for their own decision.
// A row that would take the payable further from its subledger (party-worse) offers the same decisions after
// `skip`: an opposite error of the Supplier may hide it (oppositeErrors.ts).

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { cancelTrail } from '../../utils/cancelClaim';
import { BusinessError } from '../../utils/errors';
import { assertPeriodOpen, businessDay, fiscalYearOn } from '../../utils/periodGuard';
import { postRevaluation, reverseMovement } from '../inventory/inventoryLedger';
import { lockInventoryRows } from '../inventory/stockLocks';
import { cancelJournalsInTx } from '../ledger/cancelJournals';
import { cogsAccountFor, postableMappedAccount } from '../ledger/systemRoleAccounts';
import { mappedAccount } from '../systemAccounts';
import {
  CANCELLED_PI_REVISIONS_SCRIPT, loadRevisionFacts, revisionJournalId, revisionJournalKey,
  type ItemShare, type RevisionDoubt, type RevisionFacts, type RevisionScope, type UnknownShare,
} from './cancelledPiRevisionFacts';
import { VOID_ONLY, impactTogether, keepsValue, misfits, misfitsOf, payableChange, planImpact } from './cancelledPiRevisionFit';
import { isWriteDecision, type ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import type { CorrectionLine } from './repairCorrections';
import { impactFacts, loadPartyBaseline, partyImpactOf, worsens, type ImpactRow, type PartyBaseline } from './repairImpact';
import {
  checkRepairJournal, inventoryAccountsAmong, inventoryRefusal, postRepairJournal, repairDate, voidRepairJournal, type RepairJournalLine, type RepairJournalShape,
} from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import {
  PERIOD_STEPS, approvedImpactsOf, approvedStateOf, assertRepairPeriodsOpen, periodStatusNoLock, rowFingerprint,
  type ApprovedImpact, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx,
} from './repairPlan';
import { REPAIR_REVALUATION_REFERENCE, planRepairRevaluation, repairRevaluation } from './repairRevaluation';
import type { UndoContext, UndoHandlers } from './repairUndo';

const VOID_SPLIT = 'void-split';
/** With an account number after it. */
const VOID_SPLIT_TO = 'void-split:';
const CORRECT_TODAY = 'correct-today';
const SKIP = 'skip';
/** First choice of a row without a default: left blank it stays undecided, and 11.I2 waits for it. */
const UNDECIDED = '';

type Blocked = 'today-closed' | 'journal-refused';
export type RevisionCause = 'active-revision' | 'used-elsewhere' | 'stored-year-closed' | 'manually-corrected' | 'party-worse' | RevisionDoubt | UnknownShare | Blocked;

export interface RevisionVerdict {
  cls: Exclude<RepairClass, 'repair' | 'handled-elsewhere'>;
  cause: RevisionCause;
  choices: readonly string[];
  /** What the row would be without party-worse; its way out still holds. */
  under?: RevisionCause;
}

/** Class and decisions of one journal, the default first; only a clear closed-year row has one. The first rule that holds wins. */
export function classifyRevision(f: {
  doubt: RevisionDoubt | null; period: PeriodStatus['cls'];
  /** The year holding the journal's date is closed, not only a stored one. */
  dateYearClosed: boolean;
  /** A manual journal moved the payable back. The subledger follows those, so the difference does not show it. */
  corrected: boolean;
  /** The Supplier's payable would end further from its subledger. */
  worse: boolean; unknown: UnknownShare | null; blocked: Blocked | null;
  /** A part went out without a sale. */
  used: boolean;
}): RevisionVerdict {
  const left = (cause: RevisionCause): RevisionVerdict => ({ cls: f.period ?? 'review', cause, choices: [UNDECIDED, SKIP] });
  if (f.doubt) return left(f.doubt);
  if (f.period === 'period-locked' || f.period === 'no-fiscal-year') return left('active-revision');
  if (f.corrected) return left('manually-corrected');
  if (f.worse) {
    const own = classifyRevision({ ...f, worse: false });
    const writes = own.choices.filter(isWriteDecision);
    return writes.length > 0 ? { cls: own.cls, cause: 'party-worse', choices: [SKIP, ...writes], under: own.cause } : left('party-worse');
  }
  const limit = f.unknown ?? f.blocked;
  const cause = limit ?? (f.used ? 'used-elsewhere' : 'active-revision');
  if (f.period === null) return { cls: 'irreversible', cause, choices: limit ? [VOID_ONLY] : [f.used ? VOID_SPLIT_TO : VOID_SPLIT, VOID_ONLY] };
  if (!f.dateYearClosed) return left('stored-year-closed');
  return limit ? left(limit) : { cls: f.period, cause, choices: f.used ? [UNDECIDED, CORRECT_TODAY] : [CORRECT_TODAY] };
}

const mayBeWritten = ({ choices }: RevisionVerdict): boolean => choices.some(isWriteDecision);

const ONLY_WHOLE = 'only the whole journal can go: void-only leaves the item values to e11-inventory-value-correction and the rest to e11-inventory-gl-align';

const SETTLED = 'e11-cogs-queue-legacy settled the old COGS queue of an item at an average that held a part of the amount, which went to COGS then and would leave the stock twice now: undo that run (see settled_by), decide here, then run it again. When the undo of that run is refused';
const SETTLED_VALUES = 'correct each item value with e11-inventory-value-correction by no more than its part in stock (see items), because the part settled is in COGS already';

const PROPOSED = 'post the journal in corrections.csv with e11-correction-journals (payable of the Supplier against Retained Earnings); the item values are left to e11-inventory-value-correction and the rest to e11-inventory-gl-align';

/** What the reader of the CSV can do about the row. */
const WAY_OUT: Record<RevisionCause, string> = {
  'active-revision': 'void-split: the journal is voided, the part in stock leaves the item value and the part sold goes back to COGS; void-only: choose it when the item average never held the amount',
  'used-elsewhere': 'goods went out without a sale (see used_by), so COGS never held their part and it may sit in finished goods: void-split:<account number> names the account that takes it; void-only leaves it to e11-inventory-gl-align',
  'stored-year-closed': `the journal is of an open year, but a ledger row of it is stored in a closed one: ${PROPOSED}`,
  'manually-corrected': 'a manual journal moved the payable of the Supplier back since (see manual_journals) and the subledger follows it: if it corrected this revision, cancel it from the Journal menu while its year is open and run again; if it was for something else, correct the payable with e11-correction-journals',
  'party-worse': 'the payable of the Supplier would end further from its subledger: a payment or another journal may already have settled it, or an opposite error of the Supplier hides it (opposite_rows). Take it off (if_apply) only when that error is repaired as well, before or after',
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
  'goods-returned': `goods that went out after the revision came back, and it is not certain what they brought along; ${ONLY_WHOLE}`,
  'queue-settled': `${SETTLED}: void-only, then ${SETTLED_VALUES}, and leave the rest to e11-inventory-gl-align`,
  'today-closed': 'today is in no open period, so nothing can be posted next to the void',
  'journal-refused': 'the journal of today would be refused, see refused_by',
};
/** A journal that touches a closed year is never voided, so these replace WAY_OUT there. */
const CLOSED_WAY_OUT: Partial<Record<RevisionCause, string>> = {
  'active-revision': 'correct-today: the journal stays, journals of today take the amount off the payable against stock and Retained Earnings',
  'used-elsewhere': 'goods went out without a sale (see used_by): correct-today takes their part to Retained Earnings like the part sold, also where it still sits in finished goods',
  'items-unclear': `several items share the inventory account and the receipts do not tell their amounts apart: ${PROPOSED}`,
  'not-in-average': `the item value cannot hold the amount, or there was no stock at the revision: ${PROPOSED}`,
  'goods-cancelled': `goods in stock at the revision were cancelled later and took a part along: ${PROPOSED}`,
  'goods-returned': `goods that went out after the revision came back, and it is not certain what they brought along: ${PROPOSED}`,
  'queue-settled': `${SETTLED}: ${SETTLED_VALUES}, and post the payable of the Supplier against Retained Earnings with e11-correction-journals`,
  'party-worse': `the payable of the Supplier would end further from its subledger, because a payment or another journal settled it or an opposite error hides it, and this script cannot take the journal off: ${PERIOD_STEPS['closed-year']}`,
  'manual-journal': 'a manual journal, which the subledger follows, of a closed year: correct the payable with e11-correction-journals (kind party-adjust)',
  'ledger-differs': 'the ledger rows differ from the journal: see the corrections.csv of e11-ale-stale-void and e11-ale-resync first',
  'today-closed': 'today is in no open period: open one and run again',
};
/** Closed-year causes whose payable e11-correction-journals can take off, because this script cannot. */
const PROPOSES: readonly RevisionCause[] = ['stored-year-closed', 'items-unclear', 'not-in-average', 'goods-cancelled', 'goods-returned'];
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

/** Open year: what went out goes back to inventory, for the void takes it off as well; the part sold against COGS, the rest against `usedAccountId`. */
async function outLines(tx: Tx, { shares }: RevisionFacts, usedAccountId: string | null): Promise<RepairJournalLine[]> {
  const cogs = (await cogsAccountFor(tx)).id;
  const accounts = [...new Set(shares.map((s) => s.accountId))];
  const lines = accounts.map((id) => lineOf(id, sum(shares.filter((s) => s.accountId === id).map((s) => s.sold.plus(s.used)))));
  return nonZero([...lines, lineOf(cogs, sum(shares.map((s) => s.sold)).negated()), lineOf(usedAccountId ?? cogs, sum(shares.map((s) => s.used)).negated())]);
}

/** The account a void-split:<account number> names; null for the other decisions. */
async function usedAccountOf(tx: Tx, decision: string): Promise<string | null> {
  if (!decision.startsWith(VOID_SPLIT_TO)) return null;
  const accountNumber = decision.slice(VOID_SPLIT_TO.length);
  const account = await tx.account.findUnique({ where: { accountNumber }, select: { id: true, name: true } });
  if (!account) throw new Error(`"${decision}" names no account of the chart`);
  // The journal is allowed on inventory for the item's own account; on another one no value row would stand behind it.
  if ((await inventoryAccountsAmong(tx, [account.id])).size > 0) throw inventoryRefusal(`${accountNumber} ${account.name}`);
  return account.id;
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

/** The journals of today next to a void-split or for a correct-today, as they would be posted; without `usedAccountId` COGS stands in for it. */
async function todaysJournals(tx: Tx, facts: RevisionFacts, origin: Origin | null, usedAccountId: string | null = null): Promise<RepairJournalShape[]> {
  if (!origin) return [{ lines: await outLines(tx, facts, usedAccountId), allowInventory: 'align' as const }].filter((j) => j.lines.length > 0);
  const journals: RepairJournalShape[] = [];
  for (const share of inStockOf(facts)) {
    journals.push({ lines: (await planRepairRevaluation(tx, revaluationOf(facts, share, origin))).lines, origin, allowInventory: 'value-book' });
  }
  return [...journals, { lines: await retainedLines(tx, facts), origin }].filter((j) => j.lines.length > 0);
}

/** Code of the refusal the journals of today would meet, or null. */
async function refusalOf(tx: Tx, journals: () => Promise<RepairJournalShape[]>, now: Date): Promise<string | null> {
  try {
    for (const journal of await journals()) {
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

const byAccount = (values: readonly { accountNumber: string; amount: { toFixed(digits: number): string } }[]): string | null =>
  values.map((v) => `${v.accountNumber} ${v.amount.toFixed(2)}`).join(', ') || null;

/** A settlement takes value without goods, so `left` says nothing about the stock then. */
const shareText = ({ item, delta, qtyAtRevision, qtyLeft, inStock, settled, sold, used }: ItemShare): string => [
  `${item.code} ${item.name} ${delta.toFixed(2)}: stock at revision ${qtyAtRevision.toFixed(3)}`, ...(settled.isZero() ? [`left ${qtyLeft.toFixed(3)}`] : []),
  `stock now ${item.currentStock.toFixed(3)}`, `in stock ${inStock.toFixed(2)}`, ...(settled.isZero() ? [] : [`settled to COGS ${settled.toFixed(2)}`]), `sold ${sold.toFixed(2)}`,
  ...(used.isZero() ? [] : [`used without a sale ${used.toFixed(2)}`]),
].join(', ');

const usedByText = (shares: readonly ItemShare[]): string | null =>
  shares.flatMap(({ item, usedBy }) => [...usedBy].map(([use, qty]) => `${item.code} ${use} ${qty.toFixed(3)}`)).join(', ') || null;

function noteOf({ cls, cause, under }: RevisionVerdict): string {
  const offered = cause === 'party-worse' && under !== undefined;
  const own = PERIOD_NOTES[cls] ?? (cls === 'closed-year' && !offered ? CLOSED_WAY_OUT[cause] : undefined) ?? WAY_OUT[cause];
  return under ? `${own}; ${noteOf({ cls, cause: under, choices: [] })}` : own;
}

/** Whether what the row offers can be taken back; null when it offers nothing. */
const undoText = (verdict: RevisionVerdict): string | null => (!mayBeWritten(verdict) ? null : verdict.cls === 'irreversible'
  ? 'none: a void cannot be undone, only a restore of the backup takes it back' : 'correct-today can be undone with --undo <runId>');

function detailOf(facts: RevisionFacts, verdict: RevisionVerdict, refusedBy: string | null): RepairPlanRow['detail'] {
  const { journal, stock, shares, manual } = facts;
  const total = (part: (s: ItemShare) => Decimal): string | null => (shares.length > 0 ? sum(shares.map(part)).toFixed(2) : null);
  const invoice = journal.purchaseInvoiceRevision?.purchaseInvoice;
  return {
    document: journal.entryNumber, date: businessDay(journal.date), party: invoice?.supplier.name ?? null,
    accounts: [...new Set(journal.items.map((l) => l.account.accountNumber))].join(' '),
    invoice: invoice ? `${invoice.invoiceNumber} ${invoice.status}` : null,
    // What the journal holds on each inventory account; e11-inventory-gl-align leaves it alone while the row is skipped.
    inventory_delta: byAccount(stock), items: (facts.settled?.shares ?? shares).map(shareText).join(' | ') || null,
    in_stock: total((s) => s.inStock), sold: total((s) => s.sold), used: usedByText(shares) && total((s) => s.used), used_by: usedByText(shares),
    manual_journals: manual.map((m) => `${m.entryNumber} ${businessDay(m.date)} ${m.amount.toFixed(2)}`).join(', ') || null,
    settled_by: facts.settled?.by ?? null, refused_by: refusedBy, undo: undoText(verdict), note: noteOf(verdict),
  };
}

/**
 * The whole payable against Retained Earnings, for corrections.csv: rows of a closed year this script cannot
 * correct. Without an inventory line, so 11.G1 may post it; the stock part is a matter of the item values.
 */
async function proposalOf(tx: Tx, { journal, payable }: RevisionFacts): Promise<CorrectionLine[]> {
  const { accountId, partyId, delta } = payable!;
  const [amount, none] = [money(delta.abs()), new Prisma.Decimal(0)];
  const line = (accountNumber: string, debited: boolean, partyCode: string | null): CorrectionLine =>
    ({ kind: 'doc', accountNumber, debit: debited ? amount : none, credit: debited ? none : amount, partyCode, memo: `Koreksi ${journal.entryNumber}` });
  const payableNumber = journal.items.find((l) => l.accountId === accountId)!.account.accountNumber;
  return [line(payableNumber, delta.isPositive(), partyId), line((await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber, delta.isNegative(), null)];
}

/** Everything a decision rests on, the amounts that would be posted included, and for party-worse the difference the approval showed. */
function fingerprintOf({ journal, periods, shares }: RevisionFacts, { cls, cause, under }: RevisionVerdict, impact: readonly ImpactRow[]): string {
  const revision = journal.purchaseInvoiceRevision;
  return rowFingerprint(cls, 'cancel-revision', {
    cause, periods, journal: [journal.status, journal.date, journal.sourceType, journal.sourceKey, journal.reversedById],
    lines: journal.items.map((l) => [l.accountId, l.partyId, l.debit.toFixed(2), l.credit.toFixed(2)]),
    revision: revision && [revision.id, revision.status, revision.creditPaymentId, revision.purchaseInvoice.status],
    shares: shares.map((s) => [s.item.id, s.accountId, s.delta.toFixed(2), s.qtyAtRevision.toFixed(3), s.inStock.toFixed(2), s.used.toFixed(2)]),
    ...(under ? { under, widens: impactFacts(impact) } : {}),
  });
}

const swapped = ({ journal }: RevisionFacts): { accountId: string; partyId: string | null; debit: string; credit: string }[] =>
  journal.items.map((l) => ({ accountId: l.accountId, partyId: l.partyId, debit: l.credit.toFixed(2), credit: l.debit.toFixed(2) }));

/** One journal on its own, against today's difference and item value (cancelledPiRevisionFit.ts says which rows fit together). */
async function rowOf(
  tx: Tx, facts: RevisionFacts, baseline: PartyBaseline, { now, todayClosed, hidden }: { now: Date | null; todayClosed: boolean; hidden?: readonly ImpactRow[] },
): Promise<RepairPlanRow> {
  const period = await periodStatusNoLock(tx, facts.periods);
  const dated = await periodStatusNoLock(tx, [{ date: facts.journal.date }]);
  const origin = await closedOrigin(tx, facts);
  const impact = planImpact(partyImpactOf(baseline, payableChange(facts)));
  const judge = (blocked: Blocked | null): RevisionVerdict => classifyRevision({
    doubt: facts.doubt, period: period.cls, dateYearClosed: origin !== null, corrected: facts.manual.length > 0, worse: worsens(impact) || hidden !== undefined,
    unknown: facts.unknown ?? (keepsValue(facts.shares) ? null : 'not-in-average'), blocked, used: facts.shares.some((s) => !s.used.isZero()),
  });
  const free = judge(null);
  const postsToday = free.choices.some((c) => isWriteDecision(c) && c !== VOID_ONLY);
  const refusedBy = now && postsToday && !todayClosed ? await refusalOf(tx, () => todaysJournals(tx, facts, origin), now) : null;
  const verdict = postsToday && todayClosed ? judge('today-closed') : refusedBy ? judge('journal-refused') : free;
  return {
    key: revisionJournalKey(facts.journal.id), cls: verdict.cls, action: 'cancel-revision', cause: verdict.cause, choices: verdict.choices,
    fingerprint: fingerprintOf(facts, free, hidden ?? impact), fiscalYear: period.fiscalYear, yearClosed: period.yearClosed,
    originFiscalYear: dated.fiscalYear, originClosed: dated.yearClosed, amount: facts.payable && money(facts.payable.delta),
    ...(mayBeWritten(verdict) ? { impact, approvedImpact: hidden } : {}),
    detail: detailOf(facts, verdict, refusedBy),
    ...(verdict.cls === 'closed-year' && PROPOSES.includes(verdict.cause) ? { correction: await proposalOf(tx, facts) } : {}),
  };
}

/** Takes the default off the closed-year rows that do not fit together: a blank line must not choose between them. */
function withoutClashingDefaults(rows: readonly RepairPlanRow[], all: readonly RevisionFacts[], baseline: PartyBaseline): RepairPlanRow[] {
  const byDefault = new Set(rows.filter((r) => r.choices?.[0] === CORRECT_TODAY).map((r) => r.key));
  const clashing = misfits(baseline, all.filter((f) => byDefault.has(revisionJournalKey(f.journal.id))).map((facts) => ({ facts, decision: CORRECT_TODAY })));
  return rows.map((r) => (clashing.has(r.key)
    ? { ...r, choices: [UNDECIDED, ...(r.choices ?? [])], detail: { ...r.detail, note: `${r.detail.note}; no default, because it does not fit together with ${[...clashing].filter((k) => k !== r.key).join(', ') || 'the others'}` } }
    : r));
}

/**
 * One row per journal. Without `now` the journals of today are not checked, which leaves the fingerprints as
 * they are. `approved`: the rows approved as party-worse, whose difference the rows written before them may have changed.
 */
export async function planCancelledPiRevisions(
  tx: Tx, now: Date | null, scope: RevisionScope = {}, approved: ReadonlyMap<string, ApprovedImpact> = new Map(),
): Promise<RepairPlanRow[]> {
  const hidden = approvedImpactsOf(approved, 'party-worse');
  const all = await loadRevisionFacts(tx, scope);
  const baseline = await loadPartyBaseline(tx, all.map(payableChange));
  const todayClosed = now !== null && (await periodStatusNoLock(tx, [{ date: repairDate({ now }) }])).cls !== null;
  const rows: RepairPlanRow[] = [];
  for (const facts of all) rows.push(await rowOf(tx, facts, baseline, { now, todayClosed, hidden: hidden.get(revisionJournalKey(facts.journal.id)) }));
  return withoutClashingDefaults(rows, all, baseline);
}

// ---- preview ----

async function factsOf(tx: Tx, key: string): Promise<RevisionFacts> {
  const [facts] = await loadRevisionFacts(tx, { journalIds: [revisionJournalId(key)] });
  return facts;
}

async function preview(tx: Tx, { row, decision }: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  const facts = await factsOf(tx, row.key);
  const today = (await fiscalYearOn(tx, repairDate({ now })))?.name ?? '';
  const [origin, usedAccountId] = [decision === CORRECT_TODAY ? await closedOrigin(tx, facts) : null, await usedAccountOf(tx, decision)];
  const journals = decision === VOID_ONLY ? [] : await todaysJournals(tx, facts, origin, usedAccountId);
  // The plan checked the journals with COGS in place of the account the decision names.
  const refusedBy = usedAccountId ? await refusalOf(tx, async () => journals, now) : null;
  if (refusedBy) throw new Error(`"${decision}" of ${row.key} would be refused: ${refusedBy}`);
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
  if (decision !== VOID_ONLY) {
    await lowerStockValue(tx, facts, ctx);
    for (const { lines, allowInventory } of await todaysJournals(tx, facts, null, await usedAccountOf(tx, decision))) {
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
    // Judged again on today's difference, which the batches before this one moved. Rows that no longer fit together count as changed.
    current: async (tx, items) => {
      const clashing = await misfitsOf(tx, items);
      const approved = new Map(items.map(({ row }) => [row.key, approvedStateOf(row)]));
      return new Map((await planCancelledPiRevisions(tx, null, scope, approved)).filter((r) => !clashing.has(r.key)).map((r) => [r.key, r.fingerprint]));
    },
    journalIds: ({ row }) => (row.cls === 'irreversible' ? [revisionJournalId(row.key)] : []),
    apply: async (tx, item, ctx) => {
      const facts = await factsOf(tx, item.row.key);
      return item.decision === CORRECT_TODAY ? correctToday(tx, facts, ctx) : voidRevision(tx, facts, item.decision, ctx);
    },
  };
  return { plan: (tx: Tx, { now, approved }: { now: Date; approved?: ReadonlyMap<string, ApprovedImpact> }) => planCancelledPiRevisions(tx, now, scope, approved), preview, impactTogether, step, undo };
}
