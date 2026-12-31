// The inventory ledger follows the value book, per account and component (E3-R15; plan step 11, PR-11.I2).
// Core of scripts/repair/e11-inventory-gl-align.ts, the last script of the inventory stage.
//
// Target: what the balance sheet shows on an inventory account = value of its items + goods delivered whose
// cost is not posted yet (that cost belongs to scripts/repair/e12-delivery-cost-transition.ts). The gap splits at the account's valuation baseline. On each side the documents that
// explain it come off with their full amount, old settlement journals and skipped price revisions only as far as what is left goes their
// way: beyond that the value book holds them as well. What remains before the baseline goes to Retained
// Earnings; what remains after it has a cause that may still be at work, so it is written only against an
// account the accountant names (open question #6). The stock is never touched.
//
// Components that go opposite ways are written only on a decision of their own, and a set of decisions that
// takes the account further from its value book is refused (impactTogether). One batch writes an account.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessToday } from '../../utils/businessDate';
import { cancelTrail } from '../../utils/cancelClaim';
import { BusinessError } from '../../utils/errors';
import { FISCAL_YEAR_MISSING, fiscalYearRange } from '../../utils/periodGuard';
import { CORRECTION_LOCKED, type CorrectionTarget } from '../correctionTarget';
import type { SystemAccountRole } from '../../types/systemAccounts';
import type { InventoryAccountGap } from '../audit/legacyInventoryComponents';
import { INVENTORY_GL_TOLERANCE, type OutsideRows } from '../inventory/inventoryGlCheck';
import { lockInventoryRows } from '../inventory/stockLocks';
import { postableMappedAccount } from '../ledger/systemRoleAccounts';
import {
  ALIGN_KIND, EXPLAINED, MAY_BE_IN_BOOK, componentRef, loadAlignFacts, sideOf, type AlignFacts, type AlignPart, type AlignScope, type ComponentRef, type ExplainedCause, type Side,
} from './inventoryGlAlignFacts';
import { correctionTargetNoLock, retainedEarningsCorrectionNoLock } from './correctionDay';
import { itemsOn } from './earlierRepairs';
import { INVENTORY_ALIGN_SCRIPT } from './registry';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import { worsens } from './repairImpact';
import { checkRepairJournal, inventoryAccountsAmong, inventoryRefusal, postRepairJournal, repairDate, voidRepairJournal, type RepairJournalShape } from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import { periodStatusNoLock, rowFingerprint, type ImpactRow, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx } from './repairPlan';
import type { UndoHandlers } from './repairUndo';

type AlignCause = ExplainedCause | 'unexplained' | OutsideRows;

const COUNTER = 'counter:';
const ZERO = new Decimal(0);
const sum = (values: readonly Decimal[]): Decimal => values.reduce((s, v) => s.plus(v), ZERO);
const isNone = (v: Decimal): boolean => v.abs().lte(INVENTORY_GL_TOLERANCE);
const money = (v: Decimal): Prisma.Decimal => new Prisma.Decimal(v.toFixed(2));

/** Whose repair a component is; this script never posts it. */
const OWNER: Partial<Record<AlignCause, string>> = {
  'partly-billed-note': 'skipped or undecided in e11-delivery-order-split, so its cost stays where it is',
  'skipped-cogs-journal': 'skipped in e11-cogs-queue-legacy, undo that run to decide it again; an unknown difference of the same direction may be in the amount',
  'skipped-revision': 'a price revision of a cancelled invoice, skipped in e11-cancelled-pi-revisions: decide it there (void-only when the item average never held the amount); an unknown difference of the same direction may be in the amount',
  'legacy-stt-cancel': 'an old STT cancel with its -CXL journal: e1-stt-cancel-model',
};
/** Account a component of an open year goes to; one of a closed year or of no known year takes Retained Earnings (#17). */
const OPEN_YEAR_ROLE: Partial<Record<AlignCause, SystemAccountRole>> = {
  'accepted-note': 'COGS', 'cogs-journal': 'COGS', 'batch-cost-run': 'PRODUCTION_CONVERSION', 'run-cancelled': 'PRODUCTION_CONVERSION',
};

interface Component {
  /** RepairPlanRow.key, and the id of its journals: '<accountId>-<cause>-<side>[-<fiscalYearId>]'. */
  key: string;
  cause: AlignCause;
  side: Side | null;
  origin: { fiscalYearId: string; name: string; closed: boolean } | null;
  /** What the documents amount to and no alignment has posted yet. */
  found: Decimal;
  /** The part of it that is in the gap. */
  amount: Decimal;
  documents: string;
  /** Earlier alignments posted more than the documents still explain: an invoice was cancelled since, say. */
  overAligned?: boolean;
}

// ---- splitting the gap ----

const names = (references: readonly string[]): string => {
  const all = [...new Set(references)];
  return all.slice(0, 5).join(', ') + (all.length > 5 ? `, ... (${all.length})` : '');
};

/** Lets each found amount draw on the gap in turn, as far as the gap goes in its direction. */
export function drawOn(gap: Decimal, found: readonly Decimal[]): { taken: Decimal[]; left: Decimal } {
  return found.reduce<{ taken: Decimal[]; left: Decimal }>(({ taken, left }, amount) => {
    const take = amount.times(left).lte(0) ? ZERO : amount.abs().lt(left.abs()) ? amount : left;
    return { taken: [...taken, take], left: left.minus(take) };
  }, { taken: [], left: gap });
}

/** Documents of one cause and origin year on one side of the baseline, less what alignments posted for them; also of an alignment without documents. */
function explainedOn({ accountId, baselineDay }: InventoryAccountGap, side: Side, { parts, effects, yearOf }: AlignFacts): Omit<Component, 'amount'>[] {
  const own = parts.filter((p) => p.accountId === accountId && sideOf(p.date, baselineDay) === side);
  const posted = effects.posted.filter((p) => p.accountId === accountId && p.component?.side === side);
  const groups = new Map<string, { ref: ComponentRef; parts: AlignPart[] }>();
  for (const cause of EXPLAINED) {
    for (const part of own.filter((p) => p.cause === cause)) {
      const ref = componentRef(accountId, cause, side, yearOf(part.originDate));
      groups.set(ref.key, { ref, parts: [...(groups.get(ref.key)?.parts ?? []), part] });
    }
  }
  for (const { component } of posted) if (component && !groups.has(component.key)) groups.set(component.key, { ref: component, parts: [] });
  return [...groups.values()].map(({ ref: { key, cause, year }, parts: members }) => {
    const aligned = posted.filter((p) => p.component?.key === key);
    const moved = sum(aligned.map((p) => p.amount));
    const found = sum([...members.map((m) => m.amount), moved]);
    const overAligned = found.times(moved).gt(0);
    return {
      key, cause, side, found, overAligned, origin: year && { fiscalYearId: year.id, name: year.name, closed: year.isClosed },
      documents: names([...(overAligned ? aligned.map((p) => p.label) : []), ...members.map((m) => m.reference)]),
    };
  });
}

/** The largest findings of the audit on that side, where the reader starts looking for what is left. */
function findingsOn({ accountId, baselineDay }: InventoryAccountGap, side: Side, { findings }: AlignFacts): string {
  const own = findings.filter((f) => f.accountId === accountId && /^class-[bc]-/.test(f.cause) && f.date && f.amount && !f.amount.isZero() && sideOf(f.date, baselineDay) === side);
  return names([...own].sort((a, b) => b.amount!.abs().comparedTo(a.amount!.abs())).map((f) => `${f.cause.slice('class-b-'.length)} ${f.reference} ${f.amount!.toFixed(2)}`));
}

export interface AccountSplit {
  gap: InventoryAccountGap;
  /** Balance sheet - value book - delivered and not invoiced, all ledger rows counted. */
  total: Decimal;
  /** Difference of the journals before the baseline, with the repairs of it and the revisions it took in, and after it. */
  sides: Record<Side, Decimal>;
  repaired: Decimal;
  revised: Decimal;
  components: Component[];
}

/** The gap of one account in components that add up to it, in the order they are written. */
export function splitAccount(gap: InventoryAccountGap, facts: AlignFacts): AccountSplit {
  const { accountId, today, atBaseline } = gap;
  const documentRows = (cause: OutsideRows, amount: Decimal): Component => ({ key: `${accountId}-${cause}`, cause, side: null, origin: null, found: amount, amount, documents: '' });
  const outside = [documentRows('document-rows', today.nonJournalOther), documentRows('document-duplicates', today.docTypedDuplicate)].filter((c) => !isNone(c.amount));
  const repaired = facts.effects.before.get(accountId) ?? ZERO;
  const revised = facts.revised.get(accountId) ?? ZERO;
  const before = atBaseline ? atBaseline.difference.plus(repaired).plus(revised) : ZERO;
  const sides = { before, after: today.difference.minus(before) };

  const ofSide = (side: Side): Component[] => {
    const explained = explainedOn(gap, side, facts).filter((c) => !isNone(c.found));
    const capped = explained.map((c) => MAY_BE_IN_BOOK.some((cause) => cause === c.cause));
    const { taken, left } = drawOn(sides[side].minus(sum(explained.filter((_, i) => !capped[i]).map((c) => c.found))), explained.map((c, i) => (capped[i] ? c.found : ZERO)));
    const rest: Component = { key: `${accountId}-unexplained-${side}`, cause: 'unexplained', side, origin: null, found: left, amount: left, documents: findingsOn(gap, side, facts) };
    return [...explained.map((c, i) => ({ ...c, amount: capped[i] ? taken[i] : c.found })), ...(isNone(left) ? [] : [rest])];
  };
  return {
    gap, sides, repaired, revised, total: today.difference.plus(sum(outside.map((c) => c.amount))),
    components: [...(isNone(today.difference) ? [] : [...ofSide('before'), ...ofSide('after')]), ...outside],
  };
}

// ---- class and decisions ----

export interface AlignVerdict { cls: RepairClass; choices?: readonly string[]; note: string }

/** Class and decisions of one component; the first rule that holds wins. */
export function classifyComponent(f: {
  cause: AlignCause; side: Side | null; amount: Decimal;
  /** Period of the day of the journal. */
  today: PeriodStatus['cls'];
  /** Why the component has no day to be posted on (correctionTarget refused it). */
  dayRefused?: string | null;
  /** Document-typed ledger rows on the account are decided first. */
  outsideFirst: boolean;
  /** The account would end further from its value book, by this component alone and by all it may write together. */
  worse: boolean;
  /** Another component of the account goes the other way. */
  opposite: boolean;
  /** AlignFacts.mixedGroup holds the account. */
  mixedGroup: boolean;
  overAligned: boolean;
  /** Why the default counter account cannot be used. */
  refusal: string | null;
}): AlignVerdict {
  const owner = OWNER[f.cause];
  const named = ['skip', COUNTER];
  if (owner) return { cls: 'handled-elsewhere', note: owner };
  if (f.amount.isZero()) return { cls: 'review', note: 'nothing to post: the value book holds this amount as well' };
  if (f.today) return { cls: f.today, note: 'the day of the journal is in no open period: open one and run again' };
  if (f.dayRefused) return { cls: 'review', note: `no day to post it on: ${f.dayRefused}` };
  if (f.outsideFirst && f.side !== null) return { cls: 'review', note: 'ledger rows outside a journal are on the account: decide those first, then run again' };
  if (f.worse) return { cls: 'review', note: 'it would take the account further from its value book, also with the others that may be written: clear what other scripts own on it first' };
  if (f.side === null) return { cls: 'review', choices: named, note: `ledger rows outside a journal: clean them up separately, or ${COUNTER}<account number> takes them off the balance sheet. The other components of the account wait, unless they go the other way: decide those together` };
  if (f.overAligned) return { cls: 'review', choices: named, note: `an earlier alignment that is no longer due, its documents changed since: undo its run, or name the counter account it used with ${COUNTER}<account number>` };
  if (f.mixedGroup) return { cls: 'review', choices: named, note: `not the account of a role or an item, and its group holds cash or employee advances as well, so the balance may be no stock at all: investigate, then ${COUNTER}<account number>` };
  if (f.cause === 'unexplained' && f.side === 'after') return { cls: 'review', choices: named, note: `arose after the baseline without a known cause: investigate, it is not swept away; ${COUNTER}<account number> once the cause is known` };
  if (f.refusal) return { cls: 'review', choices: named, note: `no default counter account (${f.refusal}): name one with ${COUNTER}<account number>` };
  const asked = ['skip', 'apply', COUNTER];
  if (f.opposite) return { cls: 'review', choices: asked, note: 'another component of the account goes the other way and may be the same documents, e.g. dated after the baseline but already in its value: compare them first. Decisions that together take the account further from its value book are refused' };
  if (f.cause === 'cogs-journal' && f.side === 'after') return { cls: 'review', choices: asked, note: 'a difference after the baseline, which this journal explains only if the value book does not hold it: investigate, then apply' };
  return { cls: 'repair', choices: ['apply', 'skip', COUNTER], note: `apply, or ${COUNTER}<account number> for another counter account` };
}

interface Counter { id: string; label: string }

/**
 * Where a component is posted (rule 23, plan 1.8, correctionTarget): one of an open year in that year, on its last
 * day or today while it runs; one of a closed year or of no known year against Retained Earnings in the oldest
 * year still open, on its last day once it has ended. So while 2026 is open, a difference of 2026 or earlier is
 * dated 31 December 2026, and the 2026 ledger meets the value book at its year end. Asked once per origin year.
 */
function postingTargets(tx: Tx, now: Date): (c: Component) => Promise<CorrectionTarget> {
  const asked = new Map<string, Promise<CorrectionTarget>>();
  const today = businessToday(now);
  const ask = async (fiscalYearId: string | null): Promise<CorrectionTarget> => {
    if (fiscalYearId === null) return retainedEarningsCorrectionNoLock(tx, now);
    const { endDay } = fiscalYearRange(await tx.fiscalYear.findUniqueOrThrow({ where: { id: fiscalYearId } }));
    return correctionTargetNoLock(tx, endDay < today ? endDay : today, now);
  };
  return ({ origin }) => {
    const fiscalYearId = origin && !origin.closed ? origin.fiscalYearId : null;
    const key = fiscalYearId ?? '';
    if (!asked.has(key)) asked.set(key, ask(fiscalYearId));
    return asked.get(key)!;
  };
}

const dateOf = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/** Class of a refused day: a lock or a missing year as for a day of the plan, anything else is for the accountant. */
const REFUSED_CLASS: Readonly<Record<string, PeriodStatus['cls']>> = { [CORRECTION_LOCKED]: 'period-locked', [FISCAL_YEAR_MISSING]: 'no-fiscal-year' };

/** Default counter account per component, read once per role. */
function defaultCounters(tx: Tx): (c: Component, target: CorrectionTarget) => Promise<Counter | string> {
  const read = new Map<string, Promise<Counter | string>>();
  const load = (role: SystemAccountRole): Promise<Counter | string> => postableMappedAccount(tx, role).then(
    (a) => ({ id: a.id, label: `${a.accountNumber} ${a.name}` }),
    (e: unknown) => { if (e instanceof BusinessError) return e.code ?? e.message; throw e; },
  );
  return async ({ cause, side, origin }, target) => {
    if (side === null || (cause === 'unexplained' && side === 'after')) return 'the accountant names it';
    const retained = target.kind === 'POST' ? target.contra === 'RETAINED_EARNINGS' : !origin || origin.closed;
    const role = retained ? 'RETAINED_EARNINGS' : OPEN_YEAR_ROLE[cause];
    if (!role) return 'the documents name no account for it';
    if (!read.has(role)) read.set(role, load(role));
    return read.get(role)!;
  };
}

/** The ledger above the value book (+) is credited, below it (-) debited. */
function journalOf(accountId: string, amount: Decimal, counterId: string, origin: { fiscalYearId: string; closed: boolean } | null, chosen: boolean): RepairJournalShape {
  const [stock, counter] = amount.isNegative() ? (['debit', 'credit'] as const) : (['credit', 'debit'] as const);
  return {
    lines: [{ accountId, [stock]: amount.abs() }, { accountId: counterId, [counter]: amount.abs() }], allowInventory: 'align', plCounterApproved: chosen,
    ...(origin ? { origin: { fiscalYearId: origin.fiscalYearId, closed: origin.closed } } : {}),
  };
}

type Judged = Component & { counter: Counter | string; verdict: AlignVerdict; day: string | null; period: PeriodStatus };

const impactOf = ({ gap, total }: AccountSplit, amount: Decimal): ImpactRow[] =>
  [{ scope: 'register', role: 'Inventory on the balance sheet', key: gap.accountId, label: gap.accountNumber, before: money(total), after: money(total.minus(amount)) }];

interface Judging {
  now: Date;
  /** Period of today, for a component without a day. */
  today: PeriodStatus;
  mixedGroup: boolean;
  counterOf: ReturnType<typeof defaultCounters>;
  targetOf: ReturnType<typeof postingTargets>;
}

/** Counter account, day, class and decisions of every component of the account, judged side by side. */
async function judgeAccount(tx: Tx, split: AccountSplit, { now, today, mixedGroup, counterOf, targetOf }: Judging): Promise<Judged[]> {
  const components = split.components.map((c) => ({ ...c, amount: c.amount.toDecimalPlaces(2) }));
  const furtherOff = (written: readonly Component[]): boolean => worsens(impactOf(split, sum(written.map((c) => c.amount))));
  const outside = components.filter((c) => c.side === null);
  // Rows that hide a part of the other components cannot be taken off alone: then all are decided together.
  const outsideFirst = outside.length > 0 && !furtherOff(outside);
  const togetherWorse = furtherOff(outsideFirst ? outside : components.filter((c) => !OWNER[c.cause]));
  const opposite = components.some((c) => c.amount.gt(0)) && components.some((c) => c.amount.lt(0));
  const judged: Judged[] = [];
  for (const c of components) {
    const target = await targetOf(c);
    const day = target.kind === 'POST' ? target.day : null;
    const period = day ? await periodStatusNoLock(tx, [{ date: dateOf(day) }]) : { ...today, cls: REFUSED_CLASS[target.kind === 'REFUSED' ? target.code : ''] ?? null };
    const counter = await counterOf(c, target);
    const refused = typeof counter === 'string' || c.amount.isZero() || !day
      ? null : await checkRepairJournal(tx, { ...journalOf(split.gap.accountId, c.amount, counter.id, c.origin, false), date: dateOf(day), now });
    const verdict = classifyComponent({
      cause: c.cause, side: c.side, amount: c.amount, today: period.cls, outsideFirst, opposite, mixedGroup, worse: togetherWorse && furtherOff([c]), overAligned: c.overAligned ?? false,
      refusal: typeof counter === 'string' ? counter : refused && (refused.code ?? refused.message),
      dayRefused: target.kind === 'REFUSED' && !period.cls ? `${target.code}: ${target.message}` : null,
    });
    judged.push({ ...c, counter, verdict, day, period });
  }
  return judged;
}

const counterIdOf = ({ counter }: Judged): string | null => (typeof counter === 'string' ? null : counter.id);

async function accountRows(tx: Tx, split: AccountSplit, judging: Judging): Promise<RepairPlanRow[]> {
  const { gap: { accountId, accountNumber, name, baselineDay, today: figures }, total, sides, repaired, revised } = split;
  const judged = await judgeAccount(tx, split, judging);
  // The decisions of an account were judged together, so any change to one component changes every row of it.
  const account = judged.map((c) => [c.key, c.amount.toFixed(2), counterIdOf(c), c.origin?.closed ?? null, c.verdict.cls, c.verdict.choices ?? [], c.day]);
  return judged.map((c): RepairPlanRow => {
    const { verdict, amount, counter, period } = c;
    return {
      key: c.key, cls: verdict.cls, action: 'align-account', cause: c.side ? `${c.cause}-${c.side}` : c.cause, choices: verdict.choices, amount: money(amount),
      fingerprint: rowFingerprint(verdict.cls, 'align-account', [c.key, account]),
      fiscalYear: period.fiscalYear, yearClosed: period.yearClosed, originFiscalYear: c.origin?.name ?? null, originClosed: c.origin?.closed ?? false,
      ...(verdict.choices ? { impact: impactOf(split, amount) } : {}),
      detail: {
        document: c.documents || null, accounts: `${accountNumber} ${name}`, counter_default: typeof counter === 'string' ? null : counter.label,
        account_id: accountId, counter_id: counterIdOf(c), origin_fy_id: c.origin?.fiscalYearId ?? null, posting_day: c.day,
        found: c.found.toFixed(2), also_in_value_book: isNone(c.found.minus(c.amount)) ? null : c.found.minus(c.amount).toFixed(2),
        ledger_journals: figures.gl.toFixed(2), ledger_outside_journals: figures.nonJournalOther.toFixed(2), ledger_document_duplicates: figures.docTypedDuplicate.toFixed(2),
        value_book: figures.bookValue.toFixed(2), delivered_not_invoiced: figures.doUninvoiced.toFixed(2), gap_on_balance_sheet: total.toFixed(2),
        baseline: baselineDay, gap_before_baseline: sides.before.toFixed(2), gap_after_baseline: sides.after.toFixed(2), corrected_by_repairs: repaired.toFixed(2),
        revisions_in_baseline: revised.toFixed(2), note: verdict.note,
      },
    };
  });
}

/** One row per account and component; none for an account without a gap. Reads only, without locks. */
export async function planInventoryGlAlign(tx: Tx, now: Date, scope: AlignScope = {}, loaded?: AlignFacts): Promise<RepairPlanRow[]> {
  const facts = loaded ?? await loadAlignFacts(tx, now, scope);
  const today = await periodStatusNoLock(tx, [{ date: repairDate({ now }) }]);
  const shared = { now, today, counterOf: defaultCounters(tx), targetOf: postingTargets(tx, now) };
  const rows: RepairPlanRow[] = [];
  for (const gap of facts.gaps) rows.push(...await accountRows(tx, splitAccount(gap, facts), { ...shared, mixedGroup: facts.mixedGroup.has(gap.accountId) }));
  return rows;
}

// ---- the journal of one row ----

/** The journal the row posts under its decision; `counter:` in the decision or the counter column names another account. */
async function decidedJournal(tx: Tx, { row, decision, counter }: ApprovedRow): Promise<RepairJournalShape> {
  const { account_id: accountId, counter_id: byDefault, origin_fy_id: originId, posting_day: day } = row.detail;
  if (typeof day !== 'string') throw new Error(`${row.key} has no day to post it on`);
  const accountNumber = decision.startsWith(COUNTER) ? decision.slice(COUNTER.length) : counter;
  const named = accountNumber ? await tx.account.findUnique({ where: { accountNumber }, select: { id: true, name: true } }) : null;
  if (accountNumber && !named) throw new Error(`"${accountNumber}" names no account of the chart`);
  // Stock on another inventory account would be off by the same amount.
  if (named && (await inventoryAccountsAmong(tx, [named.id])).size > 0) throw inventoryRefusal(`${accountNumber} ${named.name}`);
  const origin = originId === null ? null : { fiscalYearId: String(originId), closed: row.originClosed };
  return { ...journalOf(String(accountId), new Decimal(row.amount!.toFixed(2)), named?.id ?? String(byDefault), origin, named !== null), date: dateOf(day) };
}

/**
 * key -> impact of every row to write, each from where the rows before it leave its account. Refuses decisions
 * that take an account further from its value book. The apply needs no second look: the fingerprint of a row
 * holds every component of its account, and one batch writes all of them (RepairStep.together).
 */
export async function impactTogether(_tx: Tx, items: readonly ApprovedRow[]): Promise<ReadonlyMap<string, readonly ImpactRow[]>> {
  const start = { now: new Map<string, ImpactRow>(), rows: new Map<string, readonly ImpactRow[]>() };
  const { now, rows } = items.reduce(({ now: ends, rows: done }, { row }) => {
    const [own] = row.impact ?? [];
    const from = ends.get(own.key);
    const step = { ...own, before: from?.after ?? own.before, after: (from?.after ?? own.before).minus(row.amount!) };
    return { now: new Map([...ends, [own.key, { ...step, before: from?.before ?? own.before }]]), rows: new Map([...done, [row.key, [step]]]) };
  }, start);
  const off = [...now.values()].filter((i) => worsens([i]));
  if (off.length > 0) throw new Error(`These decisions take an account further from its value book, decide its other rows as well or skip more of them: ${off.map((i) => `${i.label} ${i.before.toFixed(2)} -> ${i.after.toFixed(2)}`).join(', ')}`);
  return rows;
}

async function preview(tx: Tx, item: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  const journal = await decidedJournal(tx, item);
  const refusal = await checkRepairJournal(tx, { ...journal, now });
  if (refusal) throw new Error(`"${item.decision}" of ${item.row.key} would be refused: ${refusal.code ?? refusal.message}`);
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: journal.lines.map((l) => l.accountId) } } })).map((a) => [a.id, a]));
  return journal.lines.map(({ accountId, debit, credit }) => {
    const { accountNumber, name: accountName, rootType } = accounts.get(accountId)!;
    return { accountNumber, accountName, rootType, fiscalYear: item.row.fiscalYear ?? '', debit: new Prisma.Decimal(String(debit ?? 0)), credit: new Prisma.Decimal(String(credit ?? 0)) };
  });
}

/** Another finding may come up under a component that was aligned before; its journal gets the next number. */
async function journalId(tx: Tx, key: string): Promise<string> {
  const prefix = `REPAIR:${INVENTORY_ALIGN_SCRIPT}:${ALIGN_KIND}:`;
  const posted = await tx.journalEntry.findMany({ where: { sourceKey: { startsWith: `${prefix}${key}` }, status: 'Submitted' }, select: { sourceKey: true } });
  const used = new Set(posted.map((j) => j.sourceKey!.slice(prefix.length)));
  let id = key;
  for (let n = 2; used.has(id); n += 1) id = `${key}-${n}`;
  return id;
}

async function apply(tx: Tx, item: ApprovedRow, ctx: RepairRunContext): Promise<StepResult> {
  const { row } = item;
  const { journalId: entityId } = await postRepairJournal(tx, ctx, {
    ...await decidedJournal(tx, item), kind: ALIGN_KIND, id: await journalId(tx, row.key), createdBy: ctx.operatorId, now: ctx.now,
    narration: `buku besar persediaan ${row.detail.accounts} mengikuti buku nilai, ${row.cause}${row.originFiscalYear ? ` ${row.originFiscalYear}` : ''}`,
  });
  await recordRepairItem(tx, ctx, { action: row.action, entityType: 'JournalEntry', entityId, before: null, after: { status: 'Submitted' }, undo: { kind: 'void-journal' } });
  return { journalIds: [entityId] };
}

const undo: UndoHandlers = {
  'void-journal': {
    periods: (tx, { entityId }) => tx.journalEntry.findMany({ where: { id: entityId }, select: { date: true, fiscalYearId: true } }),
    current: (tx, { entityId }) => tx.journalEntry.findUnique({ where: { id: entityId }, select: { status: true } }),
    undo: async (tx, { entityId }, ctx) => {
      await voidRepairJournal(tx, entityId, cancelTrail(ctx.operatorId, `Undo perbaikan data lama (${INVENTORY_ALIGN_SCRIPT}, ${ctx.approvalRef})`));
    },
  },
};

/** Everything of the script but its name and version; `scope` limits it to the accounts of a test. */
export function inventoryGlAlignRepair(scope: AlignScope = {}) {
  const step: RepairStep = {
    ledger: true,
    together: ({ row }) => String(row.detail.account_id),
    lock: async (tx, items) => { await lockInventoryRows(tx, { itemIds: await itemsOn(tx, items.map((i) => String(i.row.detail.account_id))) }); },
    // Split again under the locks, with the value of the items held.
    current: async (tx, _items, { now, runId }) => {
      const facts = await loadAlignFacts(tx, now, scope, runId);
      if (facts.blockers.length > 0) throw new Error(`The inventory ledger cannot be aligned yet: ${facts.blockers.join('; ')}`);
      return new Map((await planInventoryGlAlign(tx, now, scope, facts)).map((r) => [r.key, r.fingerprint]));
    },
    apply,
  };
  return {
    plan: (tx: Tx, { now }: { now: Date }) => planInventoryGlAlign(tx, now, scope),
    blockers: async (tx: Tx, { now, resumeRunId }: { now: Date; resumeRunId?: string | null }) => (await loadAlignFacts(tx, now, scope, resumeRunId)).blockers,
    impactTogether, preview, step, undo,
  };
}
