// GET /project-guarantees?asOf= and /summary?asOf= (plan step 10 PR-10.J2, E8-R8): the list filters
// applied to the guarantees as they stood at the end of a business day. Status and due filters read the
// standing of that day, not the stored status. Cancelled guarantees are on no date. Read-only.
import Decimal from 'decimal.js';
import type { Prisma, PrismaClient } from '@prisma/client';
import { startOfBusinessDay } from '../../utils/businessDate';
import { firstString, parseDateParam } from '../../utils/listQuery';
import { loadRoleTrail } from '../ledger/roleAccountTrail';
import {
  buildProjectGuaranteeWhere, dueBoundaries, summarizeProjectGuarantees, toGuaranteeLightRow,
  type GuaranteeLightRow, type ProjectGuaranteeSummary,
} from '../projectGuaranteeList';
import { guaranteeStanding, loadGuaranteeFacts, registerPerAccount, UNKNOWN_ACCOUNT, type GuaranteeStanding } from './guaranteeAsOf';

type Db = Prisma.TransactionClient | PrismaClient;

export type AsOfParam = { ok: true; asOf: string | null } | { ok: false; error: string };

export function parseGuaranteeAsOf(query: Record<string, unknown>): AsOfParam {
  const day = parseDateParam(query.asOf);
  if (day === null) return { ok: false, error: 'Parameter asOf harus tanggal YYYY-MM-DD.' };
  return { ok: true, asOf: day ?? null };
}

export interface GuaranteesAsOf {
  asOf: string;
  rows: GuaranteeLightRow[];
  standings: ReadonlyMap<string, GuaranteeStanding>;
  /** Guarantee balance per account holding it, for the rows above. */
  accounts: Array<{ accountId: string | null; outstanding: number }>;
}

/** The guarantees matching the list filters on `asOf`. */
export async function loadGuaranteesAsOf(
  db: Db, query: Record<string, unknown>, asOf: string,
): Promise<{ ok: true; view: GuaranteesAsOf } | { ok: false; error: string }> {
  const dayStart = startOfBusinessDay(asOf);
  const checked = buildProjectGuaranteeWhere(query, dayStart);
  if (!checked.ok) return checked;
  const filter = buildProjectGuaranteeWhere({ ...query, status: undefined, due: undefined }, dayStart);
  if (!filter.ok) return filter;

  const trail = await loadRoleTrail(db, 'PROJECT_GUARANTEE');
  const facts = await loadGuaranteeFacts(db, filter.where);
  const sources = await db.projectGuarantee.findMany({
    where: filter.where,
    select: {
      id: true, guaranteeNumber: true, date: true, expectedReturnDate: true, amount: true, projectName: true,
      party: { select: { name: true } },
    },
  });
  const byId = new Map(sources.map((s) => [s.id, s]));
  const status = firstString(query.status);
  const due = firstString(query.due);
  const bounds = dueBoundaries(dayStart);
  const matching = facts.flatMap((g) => {
    const standing = guaranteeStanding(g, trail, asOf);
    const source = byId.get(g.id);
    if (!standing || !source) return [];
    const settlements = [{ returnAmount: standing.returned, forfeitAmount: standing.forfeited, isCancelled: false }];
    const row = toGuaranteeLightRow({ ...source, status: standing.status, settlements }, bounds);
    return (!status || row.status === status) && (!due || row.dueState === due) ? [{ g, standing, row }] : [];
  });
  const perAccount = registerPerAccount(matching.map((m) => m.g), trail, asOf);
  return {
    ok: true,
    view: {
      asOf,
      rows: matching.map((m) => m.row),
      standings: new Map(matching.map((m) => [m.g.id, m.standing])),
      accounts: [...perAccount]
        .filter(([, figures]) => !figures.register.isZero())
        .map(([accountId, figures]) => ({
          accountId: accountId === UNKNOWN_ACCOUNT ? null : accountId, outstanding: figures.register.toNumber(),
        })),
    },
  };
}

export interface GuaranteeSummaryAsOf extends ProjectGuaranteeSummary {
  asOf: string;
  accounts: Array<{ accountId: string | null; accountNumber: string | null; name: string | null; outstanding: number }>;
  /** Registered guarantees the ledger does not carry yet on that day; not in `accounts`. */
  notComparedCount: number;
  notComparedOutstanding: number;
}

export async function summarizeGuaranteesAsOf(db: Db, view: GuaranteesAsOf): Promise<GuaranteeSummaryAsOf> {
  const ids = view.accounts.flatMap((a) => (a.accountId === null ? [] : [a.accountId]));
  const accounts = await db.account.findMany({ where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true } });
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const notCompared = [...view.standings.values()].filter((s) => !s.comparedToGl);
  return {
    ...summarizeProjectGuarantees(view.rows),
    asOf: view.asOf,
    accounts: view.accounts
      .map((a) => {
        const account = a.accountId === null ? undefined : byId.get(a.accountId);
        return { ...a, accountNumber: account?.accountNumber ?? null, name: account?.name ?? null };
      })
      .sort((x, y) => (x.accountNumber ?? '').localeCompare(y.accountNumber ?? '', 'en', { numeric: true })),
    notComparedCount: notCompared.length,
    notComparedOutstanding: notCompared.reduce((sum, s) => sum.plus(s.outstanding), new Decimal(0)).toNumber(),
  };
}
