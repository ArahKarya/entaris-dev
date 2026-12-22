/**
 * Stock count value summary (E3-R14): surplus, deficit, revaluation and net of each count, and for
 * one count the check against its own journal. Pure arithmetic is in services/stockOpnameList.ts
 * (summarizeOpnameLines); this file holds the two reads it needs.
 */
import { Prisma } from '@prisma/client';
import { findDocumentJournals } from '../ledger/cancelJournals';
import { OPNAME_REFERENCE_TYPE, summarizeOpnameLines, EMPTY_OPNAME_VARIANCE, type OpnameVariance } from '../stockOpnameList';

type Db = Prisma.TransactionClient;

/**
 * Σ value_delta of each count's own Revaluation rows: rows that adjust no other movement (a cancel's
 * true-up and zero-stock sweep rows do and are the cancel's effect, not the count's). Cancelled rows
 * are included so a cancelled count still shows what it posted, like its lines.
 */
export async function opnameRevaluations(db: Db, opnameIds: readonly string[]): Promise<Map<string, Prisma.Decimal>> {
  if (opnameIds.length === 0) return new Map();
  const rows = await db.stockMovement.groupBy({
    by: ['referenceId'],
    where: {
      referenceType: OPNAME_REFERENCE_TYPE,
      referenceId: { in: [...opnameIds] },
      movementType: 'Revaluation',
      adjustsMovementId: null,
    },
    _sum: { valueDelta: true },
  });
  return new Map(rows.map((r) => [r.referenceId as string, new Prisma.Decimal(r._sum.valueDelta ?? 0)]));
}

/**
 * What the count's active journals (JV-<number> and its satellites) moved on the inventory side:
 * Σ (debit − credit) of their lines on ASSET accounts. The other side is the variance account.
 */
export async function opnameJournalNet(db: Db, opnameNumber: string): Promise<Prisma.Decimal> {
  const journals = await findDocumentJournals(db, `JV-${opnameNumber}`);
  const accountIds = [...new Set(journals.flatMap((j) => j.items.map((i) => i.accountId)))];
  if (accountIds.length === 0) return new Prisma.Decimal(0);
  const assets = new Set(
    (await db.account.findMany({ where: { id: { in: accountIds }, rootType: 'ASSET' }, select: { id: true } })).map((a) => a.id),
  );
  return journals
    .flatMap((j) => j.items)
    .filter((i) => assets.has(i.accountId))
    .reduce((sum, i) => sum.plus(i.debit).minus(i.credit), new Prisma.Decimal(0));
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
  const revaluations = await opnameRevaluations(db, [opname.id]);
  const variance = summarizeOpnameLines(
    opname.items.map((i) => ({ stockOpnameId: opname.id, difference: i.difference, totalValue: i.totalValue })),
    revaluations,
  ).get(opname.id) ?? EMPTY_OPNAME_VARIANCE;
  if (opname.status !== 'Submitted') return { ...variance, journalNet: null, difference: null };
  const journalNet = await opnameJournalNet(db, opname.opnameNumber);
  const difference = new Prisma.Decimal(variance.netValue).minus(journalNet);
  return { ...variance, journalNet: journalNet.toDecimalPlaces(2).toNumber(), difference: difference.toDecimalPlaces(2).toNumber() };
}
