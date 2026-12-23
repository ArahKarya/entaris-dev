// The stored outstanding of the parties a manual, import or recurring journal adjusts (plan step 11,
// PR-11.L2). Their subledger follows the ledger rows, so a resync recalculates receivable_outstanding,
// payable_outstanding and outstanding_amount, as every posting does. That takes older drift of the party
// along, which no difference in `impact` shows: the plan names the columns before and after, the audit row
// keeps them, and the undo writes the old ones back.

import { Prisma } from '@prisma/client';
import { loadOutstandingFigures, recalcPartyOutstanding } from '../../utils/accountBalance';
import { computePartySides, writePartySides, type PartySideFigures, type PartySides } from '../ledger/partySides';
import type { LedgerRow } from './aleResyncFacts';
import { writeRepairAudit, type AuditContext } from './repairAuditRow';
import type { PartyBaseline } from './repairImpact';
import type { Tx } from './repairPlan';

/** The three columns as text, as the audit row holds them. */
export type StoredSides = Record<'receivable' | 'payable' | 'outstanding', string>;
export type StoredOutstanding = Record<string, StoredSides>;

const textOf = (s: PartySides): StoredSides => ({ receivable: s.receivable.toFixed(2), payable: s.payable.toFixed(2), outstanding: s.outstanding.toFixed(2) });
const storedOf = ({ party }: PartySideFigures): PartySides =>
  ({ receivable: party.receivableOutstanding, payable: party.payableOutstanding, outstanding: party.outstandingAmount });
const same = (a: StoredSides, b: StoredSides): boolean => a.receivable === b.receivable && a.payable === b.payable && a.outstanding === b.outstanding;

/** Party id -> its formula input, and its columns as the rows judged so far leave them. */
export type OutstandingPreview = ReadonlyMap<string, PartySideFigures & { now: PartySides }>;

export async function loadOutstandingPreview(tx: Tx, partyIds: readonly string[]): Promise<OutstandingPreview> {
  const figures = await loadOutstandingFigures(tx, partyIds);
  return new Map([...figures].map(([id, f]) => [id, { ...f, now: storedOf(f) }]));
}

/** The parties of `change` as a resync of it leaves them; without I/O. */
export function outstandingAfter(preview: OutstandingPreview, change: readonly LedgerRow[], roles: PartyBaseline['roles']): OutstandingPreview {
  const moved = (partyId: string, role: 'AR' | 'AP'): Prisma.Decimal => change
    .filter((r) => r.partyId === partyId && roles.get(r.accountId) === role)
    .reduce((sum, r) => (role === 'AR' ? sum.plus(r.debit).minus(r.credit) : sum.plus(r.credit).minus(r.debit)), new Prisma.Decimal(0));
  return new Map([...new Set(change.flatMap((r) => r.partyId ?? []))].flatMap((id) => {
    const old = preview.get(id);
    if (!old) return [];
    const input = { ...old.input, adjAr: moved(id, 'AR').plus(old.input.adjAr), adjAp: moved(id, 'AP').plus(old.input.adjAp) };
    return [[id, { ...old, input, now: computePartySides(input) }] as const];
  }));
}

/** 'PT Uji receivable 500.00 -> 400.00' for every column a row moves, or null. */
export function outstandingText(before: OutstandingPreview, after: OutstandingPreview): string | null {
  return [...after].flatMap(([id, { party, now }]) => {
    const [old, next] = [textOf(before.get(id)?.now ?? now), textOf(now)];
    return (['receivable', 'payable'] as const).filter((side) => old[side] !== next[side]).map((side) => `${party.name} ${side} ${old[side]} -> ${next[side]}`);
  }).join(', ') || null;
}

/** The columns as stored, holding the party rows from here on (after the account rows, as postJournal does). */
async function lockStored(tx: Tx, partyIds: readonly string[]): Promise<StoredOutstanding> {
  const ids = [...partyIds];
  await tx.$queryRaw`SELECT id FROM parties WHERE id = ANY(${ids}::text[]) ORDER BY id FOR NO KEY UPDATE`;
  const figures = await loadOutstandingFigures(tx, ids);
  return Object.fromEntries([...figures].map(([id, f]) => [id, textOf(storedOf(f))]));
}

/** Recalculates the parties; returns their columns before and after, for the audit row. */
export async function recalcOutstanding(tx: Tx, partyIds: readonly string[]): Promise<{ before: StoredOutstanding; after: StoredOutstanding }> {
  const before = await lockStored(tx, partyIds);
  for (const id of Object.keys(before).sort()) await recalcPartyOutstanding(tx, id);
  return { before, after: await lockStored(tx, partyIds) };
}

/**
 * Undoes recalcOutstanding once the ledger rows are back. A party still as the resync left it gets its old
 * columns, drift included. One that a document or journal has recalculated since has lost the drift anyway,
 * so it is recalculated, with an audit row of its own: refusing would block the undo after any new invoice.
 */
export async function restoreOutstanding(
  tx: Tx, { before, after }: { before: StoredOutstanding; after: StoredOutstanding }, ctx: AuditContext, action: string,
): Promise<void> {
  const now = await lockStored(tx, Object.keys(after));
  for (const id of Object.keys(now).sort()) {
    if (same(now[id], after[id])) {
      const figures = (await loadOutstandingFigures(tx, [id])).get(id)!;
      const sides = { receivable: new Prisma.Decimal(before[id].receivable), payable: new Prisma.Decimal(before[id].payable), outstanding: new Prisma.Decimal(before[id].outstanding) };
      await writePartySides(tx, { ...figures, sides });
    } else {
      await recalcPartyOutstanding(tx, id);
      const [party] = Object.values(await lockStored(tx, [id]));
      await writeRepairAudit(tx, ctx, { action, entityType: 'Party', entityId: id, before: now[id], after: party, part: 'undo-item' });
    }
  }
}
