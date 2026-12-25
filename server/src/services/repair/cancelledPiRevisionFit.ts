// Which decisions of 11.S4 fit together (plan step 11 §1 rule 9 i, PR-11.S4). The plan judges every journal
// on its own against today's difference and item value, because nobody knows yet which ones the accountant
// will take. Two journals can each be right alone and too much together: then the choice between them is the
// accountant's, and the script refuses both at once. Reads only.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { findInventoryGlDiffs } from '../inventory/inventoryGlCheck';
import { loadRevisionFacts, revisionJournalId, revisionJournalKey, type ItemShare, type RevisionFacts } from './cancelledPiRevisionFacts';
import type { ApprovedRow } from './repairApproval';
import { INVENTORY_VS_GL, loadPartyBaseline, partyImpactOf, worsens, type ImpactRow, type PartyBaseline, type PartyChange } from './repairImpact';
import type { ImpactRow as PlanImpactRow, Tx } from './repairPlan';

/** The decision under which the item values stay as they are. */
export const VOID_ONLY = 'void-only';

export interface DecidedRevision {
  facts: RevisionFacts;
  decision: string;
  /** The accountant took a row shown as party-worse: it may widen the difference, but not take more than an item is worth. */
  hidden?: boolean;
}

const zero = new Decimal(0);
const money = (v: Decimal): Prisma.Decimal => new Prisma.Decimal(v.toFixed(2));

/** The impact as a plan row and the effective CSV carry it. */
export const planImpact = (rows: readonly ImpactRow[]): PlanImpactRow[] => rows.map((i) => ({ ...i, before: money(i.before), after: money(i.after) }));

/** The payable leaves by the same amount whether the journal is voided or corrected today. */
export function payableChange({ payable }: RevisionFacts): PartyChange {
  if (!payable) return { lines: [] };
  const { accountId, partyId, delta } = payable;
  return { lines: [{ accountId, partyId, ...(delta.isNegative() ? { credit: delta.negated() } : { debit: delta }) }] };
}

const stockValueOf = ({ item }: ItemShare): Decimal => new Decimal(item.stockValue.toString());

/** Whether every item can give up the parts taken from it and keep a value; a part that raises the value helps no other. */
export function keepsValue(shares: readonly ItemShare[]): boolean {
  const taken = shares.filter((s) => s.inStock.gt(0));
  return taken.every((s) => taken.filter((o) => o.item.id === s.item.id).reduce((left, o) => left.minus(o.inStock), stockValueOf(s)).gt(0));
}

/**
 * Keys of the rows that are too much next to the others: with all of `decided` written, leaving this one out
 * would end the Supplier's payable closer to its subledger, or an item gives up more than it is worth. When
 * there are none, the rows fit in every order.
 */
export function misfits(baseline: PartyBaseline, decided: readonly DecidedRevision[]): ReadonlySet<string> {
  const rows = decided.map(({ facts, decision, hidden = false }) => ({
    hidden, key: revisionJournalKey(facts.journal.id), impact: partyImpactOf(baseline, payableChange(facts)), shares: decision === VOID_ONLY ? [] : facts.shares,
  }));
  const total = (i: ImpactRow): Decimal =>
    rows.flatMap((r) => r.impact).filter((o) => o.role === i.role && o.key === i.key).reduce((end, o) => end.plus(o.after).minus(o.before), i.before);
  const tooMuch = rows.filter(({ hidden, impact, shares }) => {
    const last = impact.map((i) => ({ ...i, before: total(i).minus(i.after).plus(i.before), after: total(i) }));
    const items = new Set(shares.filter((s) => s.inStock.gt(0)).map((s) => s.item.id));
    return (!hidden && worsens(last)) || !keepsValue(rows.flatMap((r) => r.shares).filter((s) => items.has(s.item.id)));
  });
  return new Set(tooMuch.map((r) => r.key));
}

/** The facts of the decided rows as they are now, and their Suppliers' differences; a row that is gone is left out. */
async function readDecided(tx: Tx, items: readonly ApprovedRow[]): Promise<{ baseline: PartyBaseline; decided: DecidedRevision[] }> {
  const facts = await loadRevisionFacts(tx, { journalIds: items.map((i) => revisionJournalId(i.row.key)) });
  const byKey = new Map(facts.map((f) => [revisionJournalKey(f.journal.id), f]));
  return {
    baseline: await loadPartyBaseline(tx, facts.map(payableChange)),
    decided: items.flatMap(({ row, decision }) => { const own = byKey.get(row.key); return own ? [{ facts: own, decision, hidden: row.cause === 'party-worse' }] : []; }),
  };
}

export async function misfitsOf(tx: Tx, items: readonly ApprovedRow[]): Promise<ReadonlySet<string>> {
  const { baseline, decided } = await readDecided(tx, items);
  return misfits(baseline, decided);
}

/** What the row does under its decision: the payable, and Inventory vs GL, which only void-only moves without the value book. */
function changesOf(baseline: PartyBaseline, gaps: ReadonlyMap<string | null, Decimal>, { facts, decision }: DecidedRevision): ImpactRow[] {
  return [...partyImpactOf(baseline, payableChange(facts)), ...facts.stock.map(({ accountId, accountNumber, amount }): ImpactRow => {
    const before = gaps.get(accountId) ?? zero;
    return { scope: 'register', role: INVENTORY_VS_GL, key: accountId, label: accountNumber, before, after: decision === VOID_ONLY ? before.minus(amount) : before };
  })];
}

/** key -> impact of every row to write, each from where the rows before it leave the difference. Refuses decisions that do not fit together. */
export async function impactTogether(tx: Tx, items: readonly ApprovedRow[]): Promise<ReadonlyMap<string, readonly PlanImpactRow[]>> {
  const { baseline, decided } = await readDecided(tx, items);
  const refused = misfits(baseline, decided);
  if (refused.size > 0) throw new Error(`These decisions do not fit together, skip one or more of them: ${[...refused].join(', ')}`);
  const accountIds = [...new Set(decided.flatMap((r) => r.facts.stock.map((s) => s.accountId)))];
  const { accounts } = accountIds.length > 0 ? await findInventoryGlDiffs(tx, { accountIds }) : { accounts: [] };
  const gaps = new Map(accounts.map((a) => [a.accountId, a.difference]));
  const start = { now: new Map<string, Decimal>(), rows: new Map<string, readonly PlanImpactRow[]>() };
  return decided.reduce(({ now, rows }, row) => {
    const own = changesOf(baseline, gaps, row).map((i): ImpactRow => {
      const before = now.get(`${i.role}|${i.key}`) ?? i.before;
      return { ...i, before, after: before.plus(i.after).minus(i.before) };
    });
    return { now: new Map([...now, ...own.map((i) => [`${i.role}|${i.key}`, i.after] as const)]), rows: new Map([...rows, [revisionJournalKey(row.facts.journal.id), planImpact(own)]]) };
  }, start).rows;
}
