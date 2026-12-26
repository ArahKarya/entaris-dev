/**
 * Rows of the project guarantee list (GET /project-guarantees): the ids matching the filters in the
 * order of the list, and the full rows of any part of them. The list reads one page, the Excel file all.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { parseSort } from '../../utils/listQuery';
import {
  buildProjectGuaranteeWhere, DEFAULT_PROJECT_GUARANTEE_SORT, dueBoundaries, guaranteeFigures, pageGuarantees,
  PROJECT_GUARANTEE_SORT_FIELDS, toGuaranteeLightRow, type GuaranteeLightRow,
} from '../projectGuaranteeList';
import type { GuaranteeStanding } from './guaranteeAsOf';
import { loadGuaranteesAsOf } from './guaranteeListAsOf';

type Db = Prisma.TransactionClient | PrismaClient;

export const GUARANTEE_LIST_INCLUDE = {
  party: { select: { id: true, name: true } },
  settlements: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.ProjectGuaranteeInclude;

type GuaranteeWithSettlements = Prisma.ProjectGuaranteeGetPayload<{ include: typeof GUARANTEE_LIST_INCLUDE }>;

/** Account names (plain-scalar FKs) for the guarantees and their settlements (and `more` ids), in one query. */
export async function loadAccountMap(db: Db, guarantees: GuaranteeWithSettlements[], more: readonly (string | null)[] = []) {
  const accountIds = [
    ...new Set(
      guarantees.flatMap((g) => [
        g.accountId,
        ...g.settlements.flatMap((s) => [s.returnAccountId, s.forfeitAccountId]),
      ]).concat(more).filter((id): id is string => !!id),
    ),
  ];
  const accounts = await db.account.findMany({
    where: { id: { in: accountIds } },
    select: { id: true, accountNumber: true, name: true },
  });
  return new Map(accounts.map((a) => [a.id, a]));
}

type AccountMap = Awaited<ReturnType<typeof loadAccountMap>>;

/** Row shape returned by both list modes: the guarantee + account names + computed figures. */
export function enrichGuarantee(g: GuaranteeWithSettlements, accountMap: AccountMap) {
  return {
    ...g,
    account: g.accountId ? accountMap.get(g.accountId) ?? null : null,
    settlements: g.settlements.map((s) => ({
      ...s,
      returnAccount: s.returnAccountId ? accountMap.get(s.returnAccountId) ?? null : null,
      forfeitAccount: s.forfeitAccountId ? accountMap.get(s.forfeitAccountId) ?? null : null,
    })),
    ...guaranteeFigures(g.amount, g.status, g.settlements),
  };
}

/**
 * The row as it stood on the as-of day: figures and settlements of that day, `statusAsOf` beside the
 * stored `status`, and the account that held the remainder.
 */
function enrichAsOf(g: GuaranteeWithSettlements, accountMap: AccountMap, standing: GuaranteeStanding) {
  const row = enrichGuarantee(g, accountMap);
  return {
    ...row,
    settlements: row.settlements.filter((s) => standing.settlementIds.has(s.id)),
    totalReturned: standing.returned.toNumber(),
    totalForfeited: standing.forfeited.toNumber(),
    outstanding: standing.outstanding.toNumber(),
    statusAsOf: standing.status,
    guaranteeAccount: standing.holdingAccountId ? accountMap.get(standing.holdingAccountId) ?? null : null,
    comparedToGl: standing.comparedToGl,
  };
}

/** Light projection for paging / summary (see services/projectGuaranteeList). */
export async function loadGuaranteeLightRows(db: Db, where: Prisma.ProjectGuaranteeWhereInput, now: Date): Promise<GuaranteeLightRow[]> {
  const rows = await db.projectGuarantee.findMany({
    where,
    select: {
      id: true,
      guaranteeNumber: true,
      date: true,
      expectedReturnDate: true,
      status: true,
      amount: true,
      projectName: true,
      party: { select: { name: true } },
      settlements: { select: { returnAmount: true, forfeitAmount: true, isCancelled: true } },
    },
  });
  const bounds = dueBoundaries(now);
  return rows.map((r) => toGuaranteeLightRow(r, bounds));
}

/** Every matching id, in the order the `sort` param asks for. */
function sortedIds(light: readonly GuaranteeLightRow[], query: Record<string, unknown>): string[] {
  const sort = parseSort(query.sort, PROJECT_GUARANTEE_SORT_FIELDS, DEFAULT_PROJECT_GUARANTEE_SORT);
  return pageGuarantees(light, { sort, skip: 0, limit: light.length }).ids;
}

const loadByIds = async (db: Db, ids: readonly string[]) => {
  const rows = await db.projectGuarantee.findMany({ where: { id: { in: [...ids] } }, include: GUARANTEE_LIST_INCLUDE });
  return new Map(rows.map((r) => [r.id, r]));
};

/** The guarantees matching the list filters as they stand now; `load` keeps the order of its ids. */
export async function findGuarantees(db: Db, query: Record<string, unknown>, now: Date) {
  const filter = buildProjectGuaranteeWhere(query, now);
  if (!filter.ok) return filter;
  const light = await loadGuaranteeLightRows(db, filter.where, now);
  const dueById = new Map(light.map((r) => [r.id, r.dueState]));
  const load = async (ids: readonly string[]) => {
    const byId = await loadByIds(db, ids);
    const accountMap = await loadAccountMap(db, [...byId.values()]);
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [{ ...enrichGuarantee(row, accountMap), dueState: dueById.get(id) ?? null }] : [];
    });
  };
  return { ok: true as const, ids: sortedIds(light, query), load };
}

/** The same at the end of the day `asOf`, with the figures of that day. */
export async function findGuaranteesAsOf(db: Db, query: Record<string, unknown>, asOf: string) {
  const loaded = await loadGuaranteesAsOf(db, query, asOf);
  if (!loaded.ok) return loaded;
  const { rows: light, standings } = loaded.view;
  const dueById = new Map(light.map((r) => [r.id, r.dueState]));
  const load = async (ids: readonly string[]) => {
    const byId = await loadByIds(db, ids);
    const accountMap = await loadAccountMap(db, [...byId.values()], ids.map((id) => standings.get(id)?.holdingAccountId ?? null));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      const standing = standings.get(id);
      return row && standing ? [{ ...enrichAsOf(row, accountMap, standing), dueState: dueById.get(id) ?? null }] : [];
    });
  };
  return { ok: true as const, view: loaded.view, ids: sortedIds(light, query), load };
}
