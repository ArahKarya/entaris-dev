/**
 * Stock count value summary (E3-R14): surplus, deficit, revaluation and net of each count, and for
 * one count the check against its own journal. Pure arithmetic is in services/stockOpnameList.ts
 * (summarizeOpnameLines); this file holds the two reads it needs.
 */
import { Prisma } from '@prisma/client';
import { findDocumentJournals } from '../ledger/cancelJournals';
import { journalFamilyWhere } from '../../utils/journalFamily';
import {
  OPNAME_REFERENCE_TYPE,
  OPNAME_REVALUATION_LINE,
  summarizeOpnameLines,
  EMPTY_OPNAME_VARIANCE,
  type OpnameVariance,
} from '../stockOpnameList';

type Db = Prisma.TransactionClient;

interface OpnameRef { id: string; opnameNumber: string }

interface AmountLine { accountId: string; debit: Prisma.Decimal | number | string; credit: Prisma.Decimal | number | string }

/**
 * The inventory side of a count's journal lines: accounts that are ASSET and not mapped to
 * INVENTORY_VARIANCE (the offset of every pair). Excluding the variance account keeps the sum right
 * when an old mapping put that role on an ASSET account (the mapping screen now refuses it).
 */
async function inventorySide(db: Db, accountIds: readonly string[]): Promise<Set<string>> {
  if (accountIds.length === 0) return new Set();
  const [assets, variance] = await Promise.all([
    db.account.findMany({ where: { id: { in: [...accountIds] }, rootType: 'ASSET' }, select: { id: true } }),
    db.systemAccountMapping.findMany({ where: { role: 'INVENTORY_VARIANCE' }, select: { accountId: true } }),
  ]);
  const offsets = new Set(variance.map((m) => m.accountId));
  return new Set(assets.map((a) => a.id).filter((id) => !offsets.has(id)));
}

/** Σ (debit − credit) of `lines` on the inventory side. */
async function inventoryNet(db: Db, lines: readonly AmountLine[]): Promise<Prisma.Decimal> {
  const side = await inventorySide(db, [...new Set(lines.map((l) => l.accountId))]);
  return lines
    .filter((l) => side.has(l.accountId))
    .reduce((sum, l) => sum.plus(l.debit).minus(l.credit), new Prisma.Decimal(0));
}

/**
 * Revaluations journalled by counts made before the value ledger: those wrote averageCost directly
 * and a 'Revaluasi nilai …' line pair in JV-<number>, with no Revaluation row (the value-ledger
 * backfill folded them into the ValuationBaseline). Σ (debit − credit) of those lines on the
 * inventory side, per count, from the active journals of all `opnames` in one query.
 */
async function legacyJournalRevaluations(db: Db, opnames: readonly OpnameRef[]): Promise<Map<string, Prisma.Decimal>> {
  if (opnames.length === 0) return new Map();
  const bases = opnames.map((o) => ({ id: o.id, base: `JV-${o.opnameNumber}` }));
  const lines = await db.journalItem.findMany({
    where: {
      description: { startsWith: OPNAME_REVALUATION_LINE },
      journalEntry: { status: { not: 'Cancelled' }, OR: bases.map((b) => journalFamilyWhere(b.base)) },
    },
    select: { accountId: true, debit: true, credit: true, journalEntry: { select: { entryNumber: true } } },
  });
  // A journal belongs to the count whose base it is, or the longest base it extends (`<base>-…`).
  const ownerOf = (entryNumber: string) => bases
    .filter((b) => entryNumber === b.base || entryNumber.startsWith(`${b.base}-`))
    .sort((a, b) => b.base.length - a.base.length)[0]?.id;
  const side = await inventorySide(db, [...new Set(lines.map((l) => l.accountId))]);
  const out = new Map<string, Prisma.Decimal>();
  for (const line of lines) {
    const owner = ownerOf(line.journalEntry.entryNumber);
    if (!owner || !side.has(line.accountId)) continue;
    out.set(owner, (out.get(owner) ?? new Prisma.Decimal(0)).plus(line.debit).minus(line.credit));
  }
  return out;
}

/**
 * The revaluation of each count: Σ value_delta of its own Revaluation rows, rows that adjust no
 * other movement (a cancel's true-up and zero-stock sweep rows do and are the cancel's effect, not
 * the count's). Cancelled rows are included so a cancelled count still shows what it posted, like
 * its lines. A count with no such row takes the revaluation lines of its journal instead
 * (legacyJournalRevaluations).
 */
export async function opnameRevaluations(db: Db, opnames: readonly OpnameRef[]): Promise<Map<string, Prisma.Decimal>> {
  if (opnames.length === 0) return new Map();
  const rows = await db.stockMovement.groupBy({
    by: ['referenceId'],
    where: {
      referenceType: OPNAME_REFERENCE_TYPE,
      referenceId: { in: opnames.map((o) => o.id) },
      movementType: 'Revaluation',
      adjustsMovementId: null,
    },
    _sum: { valueDelta: true },
  });
  const own = new Map(rows.map((r) => [r.referenceId as string, new Prisma.Decimal(r._sum.valueDelta ?? 0)]));
  const legacy = await legacyJournalRevaluations(db, opnames.filter((o) => !own.has(o.id)));
  return new Map([...legacy, ...own]);
}

/**
 * What the count's active journals (JV-<number> and its satellites) moved on the inventory side:
 * Σ (debit − credit) of their lines on the inventory side (inventorySide).
 */
export async function opnameJournalNet(db: Db, opnameNumber: string): Promise<Prisma.Decimal> {
  const journals = await findDocumentJournals(db, `JV-${opnameNumber}`);
  return inventoryNet(db, journals.flatMap((j) => j.items));
}

export interface OpnameSummary extends OpnameVariance {
  /** Net the count's active journals put on the inventory accounts; null when the count is not Submitted. */
  journalNet: number | null;
  /** netValue − journalNet (0.00 when the count and its journal agree); null when not Submitted. */
  difference: number | null;
}

/** The value summary of one count, with its journal check when Submitted. */
export async function opnameSummary(
  db: Db,
  opname: {
    id: string;
    opnameNumber: string;
    status: string;
    items: readonly { difference: Prisma.Decimal | number | string; totalValue: Prisma.Decimal | number | string }[];
  },
): Promise<OpnameSummary> {
  const revaluations = await opnameRevaluations(db, [opname]);
  const variance = summarizeOpnameLines(
    opname.items.map((i) => ({ stockOpnameId: opname.id, difference: i.difference, totalValue: i.totalValue })),
    revaluations,
  ).get(opname.id) ?? EMPTY_OPNAME_VARIANCE;
  if (opname.status !== 'Submitted') return { ...variance, journalNet: null, difference: null };
  const journalNet = await opnameJournalNet(db, opname.opnameNumber);
  const difference = new Prisma.Decimal(variance.netValue).minus(journalNet);
  return { ...variance, journalNet: journalNet.toDecimalPlaces(2).toNumber(), difference: difference.toDecimalPlaces(2).toNumber() };
}
