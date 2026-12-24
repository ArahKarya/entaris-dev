// The inventory ledger follows the value book, per account and component (E3-R15; plan step 11, PR-11.I2).
// Core of scripts/repair/e11-inventory-gl-align.ts, the last script of the inventory stage.
//
// Target: what the balance sheet shows on an inventory account = value of its items + goods delivered and
// not invoiced yet. The gap splits at the account's valuation baseline. On each side the documents that
// explain it come off with their full amount, old settlement journals only as far as what is left goes their
// way: beyond that the value book holds them as well. What remains before the baseline goes to Retained
// Earnings, what remains after it has a cause that is still at work and is only reported (open question #6).
// The stock is never touched.
//
// Components that go opposite ways are written only on a decision of their own, and a set of decisions that
// takes the account further from its value book is refused (impactTogether).

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { cancelTrail } from '../../utils/cancelClaim';
import { BusinessError } from '../../utils/errors';
import type { SystemAccountRole } from '../../types/systemAccounts';
import type { InventoryAccountGap } from '../audit/legacyInventoryComponents';
import { INVENTORY_GL_TOLERANCE, type OutsideRows } from '../inventory/inventoryGlCheck';
import { lockInventoryRows } from '../inventory/stockLocks';
import { postableMappedAccount } from '../ledger/systemRoleAccounts';
import {
  ALIGN_KIND, EXPLAINED, MAY_BE_IN_BOOK, itemsOn, loadAlignFacts, sideOf, type AlignFacts, type AlignPart, type AlignScope, type AlignmentPosted, type ExplainedCause, type Side,
} from './inventoryGlAlignFacts';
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
}

// ---- splitting the gap ----

const isJournalOf = (key: string, { id }: AlignmentPosted): boolean => id.startsWith(key) && /^(-\d+)?$/.test(id.slice(key.length));

const names = (references: readonly string[]): string => {
  const all = [...new Set(references)];
  return all.slice(0, 5).join(', ') + (all.length > 5 ? `, ... (${all.length})` : '');
};

/** Causes no run of this script writes. */
const onlyReported = (cause: AlignCause, side: Side | null): boolean => OWNER[cause] !== undefined || (cause === 'unexplained' && side === 'after');

/** Lets each found amount draw on the gap in turn, as far as the gap goes in its direction. */
export function drawOn(gap: Decimal, found: readonly Decimal[]): { taken: Decimal[]; left: Decimal } {
  return found.reduce<{ taken: Decimal[]; left: Decimal }>(({ taken, left }, amount) => {
    const take = amount.times(left).lte(0) ? ZERO : amount.abs().lt(left.abs()) ? amount : left;
    return { taken: [...taken, take], left: left.minus(take) };
  }, { taken: [], left: gap });
}

/** Documents of one cause and origin year on one side of the baseline, less what alignments posted for them. */
function explainedOn(gap: InventoryAccountGap, side: Side, { parts, effects, yearOf }: AlignFacts): Omit<Component, 'amount'>[] {
  const own = parts.filter((p) => p.accountId === gap.accountId && sideOf(p.date, gap.baselineDay) === side);
  const groups = new Map<string, { cause: ExplainedCause; origin: Component['origin']; parts: AlignPart[] }>();
  for (const cause of EXPLAINED) {
    for (const part of own.filter((p) => p.cause === cause)) {
      const year = yearOf(part.originDate);
      const key = `${gap.accountId}-${cause}-${side}-${year?.id ?? 'none'}`;
      groups.set(key, { cause, origin: year && { fiscalYearId: year.id, name: year.name, closed: year.isClosed }, parts: [...(groups.get(key)?.parts ?? []), part] });
    }
  }
  return [...groups].map(([key, { cause, origin, parts: members }]) => ({
    key, cause, side, origin, documents: names(members.map((m) => m.reference)),
    found: sum([...members.map((m) => m.amount), ...effects.posted.filter((p) => isJournalOf(key, p)).map((p) => p.amount)]),
  }));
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
  /** Difference of the journals before the baseline, with the repairs of it, and after it. */
  sides: Record<Side, Decimal>;
  repaired: Decimal;
  components: Component[];
  /** Amounts a run without an end has written: its other rows are judged as if these were still there. */
  written: Decimal[];
}

/** The gap of one account in components that add up to it, in the order they are written. */
export function splitAccount(gap: InventoryAccountGap, facts: AlignFacts): AccountSplit {
  const { accountId, today, atBaseline } = gap;
  const documentRows = (cause: OutsideRows, amount: Decimal): Component => ({ key: `${accountId}-${cause}`, cause, side: null, origin: null, found: amount, amount, documents: '' });
  const outside = [documentRows('document-rows', today.nonJournalOther), documentRows('document-duplicates', today.docTypedDuplicate)].filter((c) => !isNone(c.amount));
  const written = facts.effects.posted.filter((p) => p.open && p.accountId === accountId).map((p) => p.amount.negated());
  const repaired = facts.effects.before.get(accountId) ?? ZERO;
  const before = atBaseline ? atBaseline.difference.plus(repaired) : ZERO;
  const sides = { before, after: today.difference.minus(before) };

  const ofSide = (side: Side): Component[] => {
    const explained = explainedOn(gap, side, facts).filter((c) => !isNone(c.found));
    const capped = explained.map((c) => MAY_BE_IN_BOOK.some((cause) => cause === c.cause));
    const { taken, left } = drawOn(sides[side].minus(sum(explained.filter((_, i) => !capped[i]).map((c) => c.found))), explained.map((c, i) => (capped[i] ? c.found : ZERO)));
    const rest: Component = { key: `${accountId}-unexplained-${side}`, cause: 'unexplained', side, origin: null, found: left, amount: left, documents: findingsOn(gap, side, facts) };
    return [...explained.map((c, i) => ({ ...c, amount: capped[i] ? taken[i] : c.found })), ...(isNone(left) ? [] : [rest])];
  };
  return {
    gap, sides, repaired, written, total: today.difference.plus(sum(outside.map((c) => c.amount))),
    components: [...(isNone(today.difference) && written.length === 0 ? [] : [...ofSide('before'), ...ofSide('after')]), ...outside],
  };
}

// ---- class and decisions ----

export interface AlignVerdict { cls: RepairClass; choices?: readonly string[]; note: string }

/** Class and decisions of one component; the first rule that holds wins. */
export function classifyComponent(f: {
  cause: AlignCause; side: Side | null; amount: Decimal;
  /** Period of today, the day of the journal. */
  today: PeriodStatus['cls'];
  /** Document-typed ledger rows on the account wait for a decision. */
  outsideRows: boolean;
  /** The account would end further from its value book, by this component alone and by all it may write together. */
  worse: boolean;
  /** Another component of the account goes the other way. */
  opposite: boolean;
  /** Why the default counter account cannot be used. */
  refusal: string | null;
}): AlignVerdict {
  const owner = OWNER[f.cause];
  const named = ['skip', COUNTER];
  if (owner) return { cls: 'handled-elsewhere', note: owner };
  if (f.amount.isZero()) return { cls: 'review', note: 'nothing to post: the value book holds this amount as well' };
  if (onlyReported(f.cause, f.side)) return { cls: 'review', note: 'arose after the baseline without a known cause: investigate, it is not swept away' };
  if (f.today) return { cls: f.today, note: 'today is in no open period: open one and run again' };
  if (f.outsideRows && f.side !== null) return { cls: 'review', note: 'ledger rows outside a journal are on the account: decide those first, then run again' };
  if (f.worse) return { cls: 'review', note: 'it would take the account further from its value book, also with the others that may be written: clear what arose after the baseline or outside a journal first' };
  if (f.side === null) return { cls: 'review', choices: named, note: `ledger rows outside a journal: clean them up separately, or ${COUNTER}<account number> takes them off the balance sheet. The other components of the account wait` };
  if (f.refusal) return { cls: 'review', choices: named, note: `no default counter account (${f.refusal}): name one with ${COUNTER}<account number>` };
  const asked = ['skip', 'apply', COUNTER];
  if (f.opposite) return { cls: 'review', choices: asked, note: 'another component of the account goes the other way and may be the same documents, e.g. dated after the baseline but already in its value: compare them first. Decisions that together take the account further from its value book are refused' };
  if (f.cause === 'cogs-journal' && f.side === 'after') return { cls: 'review', choices: asked, note: 'a difference after the baseline, which this journal explains only if the value book does not hold it: investigate, then apply' };
  return { cls: 'repair', choices: ['apply', 'skip', COUNTER], note: `apply, or ${COUNTER}<account number> for another counter account` };
}

interface Counter { id: string; label: string }

/** Default counter account per component, read once per role. */
function defaultCounters(tx: Tx): (c: Component) => Promise<Counter | string> {
  const read = new Map<string, Promise<Counter | string>>();
  const load = (role: SystemAccountRole): Promise<Counter | string> => postableMappedAccount(tx, role).then(
    (a) => ({ id: a.id, label: `${a.accountNumber} ${a.name}` }),
    (e: unknown) => { if (e instanceof BusinessError) return e.code ?? e.message; throw e; },
  );
  return async ({ cause, side, origin }) => {
    if (side === null) return 'the accountant names it';
    const role = !origin || origin.closed ? 'RETAINED_EARNINGS' : OPEN_YEAR_ROLE[cause];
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

async function accountRows(tx: Tx, split: AccountSplit, today: PeriodStatus, now: Date, counterOf: ReturnType<typeof defaultCounters>): Promise<RepairPlanRow[]> {
  const { gap: { accountId, accountNumber, name, baselineDay, today: figures }, total, sides, repaired, components, written } = split;
  const outsideRows = components.some((c) => c.side === null);
  const impactOf = (amount: Decimal, from = total): ImpactRow[] => [{ scope: 'register', role: 'Inventory on the balance sheet', key: accountId, label: accountNumber, before: money(from), after: money(from.minus(amount)) }];
  // The gap as the run found it: writing one row leaves the class, the choices and the fingerprint of the others as approved.
  const amounts = [...written, ...components.map((c) => c.amount)].map((a) => a.toDecimalPlaces(2)).filter((a) => !a.isZero());
  const found = sum(amounts);
  const opposite = amounts.some((a) => a.isPositive()) && amounts.some((a) => a.isNegative());
  const furtherOff = (amount: Decimal): boolean => worsens(impactOf(amount, found));
  const togetherWorse = furtherOff(sum([...written, ...components.filter((c) => (outsideRows ? c.side === null : !onlyReported(c.cause, c.side))).map((c) => c.amount)]));
  const rows: RepairPlanRow[] = [];
  for (const c of components) {
    const amount = c.amount.toDecimalPlaces(2);
    const counter = await counterOf(c);
    const refused = typeof counter === 'string' || amount.isZero() ? null : await checkRepairJournal(tx, { ...journalOf(accountId, amount, counter.id, c.origin, false), now });
    const verdict = classifyComponent({
      cause: c.cause, side: c.side, amount, today: today.cls, outsideRows, opposite, worse: togetherWorse && furtherOff(amount),
      refusal: typeof counter === 'string' ? counter : refused && (refused.code ?? refused.message),
    });
    const counterId = typeof counter === 'string' ? null : counter.id;
    rows.push({
      key: c.key, cls: verdict.cls, action: 'align-account', cause: c.side ? `${c.cause}-${c.side}` : c.cause, choices: verdict.choices, amount: money(amount),
      fingerprint: rowFingerprint(verdict.cls, 'align-account', [c.key, amount.toFixed(2), counterId, c.origin?.closed ?? null, verdict.choices ?? [], amounts.map((a) => a.toFixed(2)).sort()]),
      fiscalYear: today.fiscalYear, yearClosed: today.yearClosed, originFiscalYear: c.origin?.name ?? null, originClosed: c.origin?.closed ?? false,
      ...(verdict.choices ? { impact: impactOf(amount) } : {}),
      detail: {
        document: c.documents || null, accounts: `${accountNumber} ${name}`, counter_default: typeof counter === 'string' ? null : counter.label,
        account_id: accountId, counter_id: counterId, origin_fy_id: c.origin?.fiscalYearId ?? null,
        found: c.found.toFixed(2), also_in_value_book: isNone(c.found.minus(c.amount)) ? null : c.found.minus(c.amount).toFixed(2),
        ledger_journals: figures.gl.toFixed(2), ledger_outside_journals: figures.nonJournalOther.toFixed(2), ledger_document_duplicates: figures.docTypedDuplicate.toFixed(2),
        value_book: figures.bookValue.toFixed(2), delivered_not_invoiced: figures.doUninvoiced.toFixed(2), gap_on_balance_sheet: total.toFixed(2),
        baseline: baselineDay, gap_before_baseline: sides.before.toFixed(2), gap_after_baseline: sides.after.toFixed(2), corrected_by_repairs: repaired.toFixed(2), note: verdict.note,
      },
    });
  }
  return rows;
}

/** One row per account and component; none for an account without a gap. Reads only, without locks. */
export async function planInventoryGlAlign(tx: Tx, now: Date, scope: AlignScope = {}, loaded?: AlignFacts): Promise<RepairPlanRow[]> {
  const facts = loaded ?? await loadAlignFacts(tx, now, scope);
  const today = await periodStatusNoLock(tx, [{ date: repairDate({ now }) }]);
  const counterOf = defaultCounters(tx);
  const rows: RepairPlanRow[] = [];
  for (const gap of facts.gaps) rows.push(...await accountRows(tx, splitAccount(gap, facts), today, now, counterOf));
  return rows;
}

// ---- the journal of one row ----

/** The journal the row posts under its decision; `counter:` in the decision or the counter column names another account. */
async function decidedJournal(tx: Tx, { row, decision, counter }: ApprovedRow): Promise<RepairJournalShape> {
  const { account_id: accountId, counter_id: byDefault, origin_fy_id: originId } = row.detail;
  const accountNumber = decision.startsWith(COUNTER) ? decision.slice(COUNTER.length) : counter;
  const named = accountNumber ? await tx.account.findUnique({ where: { accountNumber }, select: { id: true, name: true } }) : null;
  if (accountNumber && !named) throw new Error(`"${accountNumber}" names no account of the chart`);
  // Stock on another inventory account would be off by the same amount.
  if (named && (await inventoryAccountsAmong(tx, [named.id])).size > 0) throw inventoryRefusal(`${accountNumber} ${named.name}`);
  const origin = originId === null ? null : { fiscalYearId: String(originId), closed: row.originClosed };
  return journalOf(String(accountId), new Decimal(row.amount!.toFixed(2)), named?.id ?? String(byDefault), origin, named !== null);
}

/**
 * key -> impact of every row to write, each from where the rows before it leave its account. Refuses decisions
 * that take an account further from its value book. The apply needs no second look: the fingerprint of a row
 * holds the amounts of all components of its account.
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
    lock: async (tx, items) => { await lockInventoryRows(tx, { itemIds: await itemsOn(tx, items.map((i) => String(i.row.detail.account_id))) }); },
    // Split again under the locks, with the value of the items held.
    current: async (tx, _items, { now }) => {
      const facts = await loadAlignFacts(tx, now, scope);
      if (facts.blockers.length > 0) throw new Error(`The inventory ledger cannot be aligned yet: ${facts.blockers.join('; ')}`);
      return new Map((await planInventoryGlAlign(tx, now, scope, facts)).map((r) => [r.key, r.fingerprint]));
    },
    apply,
  };
  return {
    plan: (tx: Tx, { now }: { now: Date }) => planInventoryGlAlign(tx, now, scope),
    blockers: async (tx: Tx, { now }: { now: Date }) => (await loadAlignFacts(tx, now, scope)).blockers,
    impactTogether, preview, step, undo,
  };
}
