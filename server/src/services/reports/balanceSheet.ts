// Balance sheet as of a business day (GET /api/reports/balance-sheet), with the equity section split
// the way an accountant reads it:
// - Current-year profit (Laba Tahun Berjalan) = revenue minus expense from the start of the fiscal
//   year that holds the day, without close-journal rows. It replaces the CURRENT_PROFIT account in
//   its place inside its group. A day without a fiscal year counts from 1 January of its year.
// - Retained earnings (Laba Ditahan) replaces the RETAINED_EARNINGS account and is a composite: the
//   account's own balance, any posting to CURRENT_PROFIT other than a close journal, and the profit
//   of earlier years that no close journal has moved yet. Each part is a child row. On the last day
//   of a closed year the report shows the books before that year's close (owner decision 1), so the
//   close journals dated inside the report's own fiscal year are left out of the parts.
// Group balances are summed bottom-up from the rows shown, so a header always equals its rows; a
// posting made directly to a group account shows as its own row. Total equity is still all equity
// ledger rows plus all-time profit, the same total as before the split.
// Balances come from the active ledger rows through services/ledger/ledgerQueries.ts (PR-9.G3; the
// figures are the same as the earlier own aggregates). `groups` splits assets and liabilities into
// current and non-current (E2-R22, SAK EP) by each account's effective report group
// (services/coa/reportAttributes.ts), never by its number; an account without one, or one under a
// parent of another root type, lands in an "unclassified" group of its side and in
// meta.unclassified with its reason. The legacy trees stay as they were.
import { Prisma, type RootType } from '@prisma/client';
import { systemAccounts } from '../systemAccounts';
import { accountBalancesAsOf, accountMovements, type Movement } from '../ledger/ledgerQueries';
import { resolveReportAttributes, type ReportGroup } from '../coa/reportAttributes';
import { placeLooseAccounts } from '../coa/accountPlacement';
import { compareAccountNumber } from '../../utils/accountSort';
import { startOfBusinessDay } from '../../utils/businessDate';
import { fiscalYearOn, fiscalYearRange } from '../../utils/periodGuard';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;
const ZERO = new Prisma.Decimal(0);

/** What a row is: a chart-of-accounts account, one of the two equity composites, or a part of one. */
export type BsNodeKind = 'account' | 'retainedEarnings' | 'currentProfit' | 'detail';

/** Which part a 'detail' row is. */
export type BsDetail = 'retainedAccount' | 'otherCurrentProfit' | 'unclosedProfit' | 'groupDirect';

export interface BsNode {
  id: string;
  /** Account name, or a fixed Indonesian label on synthetic rows (the server PDF and AIRA read it). */
  name: string;
  accountNumber?: string;
  isGroup: boolean;
  balance: number;
  children: BsNode[];
  kind: BsNodeKind;
  detail?: BsDetail;
  /** Account whose ledger a drill-down opens; null when the row has no single account. */
  accountId: string | null;
  /** False when the row cannot be drilled into. */
  selectable: boolean;
  /** The account sits under a group of another root type (data to fix); it is still counted here. */
  rootTypeMismatch?: boolean;
}

export type EquityRole = 'CURRENT_PROFIT' | 'RETAINED_EARNINGS';

export interface BalanceSheetMeta {
  asOf: string;
  /** First business day counted in current-year profit. */
  currentProfitFrom: string;
  /** Fiscal year holding `asOf`; null when none exists (current-year profit then starts on 1 January). */
  fiscalYear: { id: string; name: string; isClosed: boolean } | null;
  /** Equity system-account roles without a mapping; their rows are shown at the end of equity. */
  equityMappingMissing: EquityRole[];
  /**
   * Accounts with a balance in an unclassified group: no effective current / non-current group
   * (reason noGroup), or placed under a parent of another root type (reason rootTypeMismatch).
   */
  unclassified: BsUnclassified[];
}

export type BsGroupKey =
  | 'CURRENT_ASSET' | 'NON_CURRENT_ASSET' | 'UNCLASSIFIED_ASSET'
  | 'CURRENT_LIABILITY' | 'NON_CURRENT_LIABILITY' | 'UNCLASSIFIED_LIABILITY';

/** Fixed Indonesian labels (AIRA and the PDF fallback read them; the client labels groups by key). */
export const BS_GROUP_LABELS: Readonly<Record<BsGroupKey, string>> = {
  CURRENT_ASSET: 'Aset Lancar',
  NON_CURRENT_ASSET: 'Aset Tidak Lancar',
  UNCLASSIFIED_ASSET: 'Aset Belum Diklasifikasi',
  CURRENT_LIABILITY: 'Liabilitas Jangka Pendek',
  NON_CURRENT_LIABILITY: 'Liabilitas Jangka Panjang',
  UNCLASSIFIED_LIABILITY: 'Liabilitas Belum Diklasifikasi',
};

export interface BsGroup {
  key: BsGroupKey;
  section: 'ASSET' | 'LIABILITY';
  label: string;
  accounts: BsNode[];
  /** Subtotal; the groups of a section add up to its legacy total. */
  total: number;
}

/**
 * Why an account is unclassified: noGroup = set its report group in the chart of accounts;
 * rootTypeMismatch = it sits under a parent of another root type, so its own group cannot apply
 * there and the fix is moving it under a parent of its own root type.
 */
export type BsUnclassifiedReason = 'noGroup' | 'rootTypeMismatch';

export interface BsUnclassified {
  id: string;
  accountNumber: string;
  name: string;
  rootType: RootType;
  balance: number;
  reason: BsUnclassifiedReason;
}

export interface BalanceSheetResult {
  assets: BsNode[];
  liabilities: BsNode[];
  equity: BsNode[];
  totalAssets: number;
  totalLiabilities: number;
  totalEquity: number;
  /** Assets then liabilities, current before non-current; an unclassified group only when it has rows. */
  groups: BsGroup[];
  meta: BalanceSheetMeta;
}

export interface BsAccount {
  id: string;
  name: string;
  accountNumber: string;
  isGroup: boolean;
  parentId: string | null;
  rootType: RootType;
}

export interface EquityInput {
  /** Asset, liability and equity accounts, sorted by account number. */
  accounts: readonly BsAccount[];
  /** Own ledger balance per account, signed by its root type (debit - credit for assets). */
  own: ReadonlyMap<string, Decimal>;
  /** Revenue minus expense over all dates up to the report day. */
  plAll: Decimal;
  /** Revenue minus expense from the fiscal-year start, without close journals. */
  currentProfit: Decimal;
  /** Ledger rows of close journals on the CURRENT_PROFIT account (credit - debit). */
  closingOnCurrentProfit: Decimal;
  /** The part of closingOnCurrentProfit dated inside the report's own fiscal year (its own close). */
  closingInYear: Decimal;
  currentProfitAccountId: string | null;
  retainedEarningsAccountId: string | null;
}

/** A row while it is assembled: balance kept as a Decimal until the response is built. */
interface Draft extends Omit<BsNode, 'balance' | 'children'> {
  balance: Decimal;
  children: Draft[];
}

type Replace = (account: BsAccount, children: Draft[]) => Draft;

const sum = (nodes: readonly Draft[]): Decimal => nodes.reduce((s, n) => s.add(n.balance), ZERO);

function toPublic(node: Draft): BsNode {
  return { ...node, balance: node.balance.toNumber(), children: node.children.map(toPublic) };
}

function childrenIndex(accounts: readonly BsAccount[]): Map<string | null, BsAccount[]> {
  const index = new Map<string | null, BsAccount[]>();
  for (const a of accounts) {
    const list = index.get(a.parentId) ?? [];
    list.push(a);
    index.set(a.parentId, list);
  }
  return index;
}

/** Ids of the accounts shown under `rootType`: its top-level accounts and everything beneath them. */
function sectionIds(index: Map<string | null, BsAccount[]>, rootType: RootType): Set<string> {
  const ids = new Set<string>();
  const walk = (list: readonly BsAccount[]) => {
    for (const a of list) {
      ids.add(a.id);
      walk(index.get(a.id) ?? []);
    }
  };
  walk((index.get(null) ?? []).filter((a) => a.rootType === rootType));
  return ids;
}

/**
 * Account tree of one root type. Top level holds only accounts of that root type; beneath them every
 * child is kept, a child of another root type flagged rootTypeMismatch. A group's balance is the sum
 * of the rows shown under it, its own postings as a 'groupDirect' row. Zero accounts are dropped,
 * groups and synthetic rows are kept.
 */
function buildSection(
  index: Map<string | null, BsAccount[]>,
  own: ReadonlyMap<string, Decimal>,
  rootType: RootType,
  replace: ReadonlyMap<string, Replace> = new Map(),
): Draft[] {
  const build = (list: readonly BsAccount[]): Draft[] =>
    list
      .map((a): Draft => {
        const children = build(index.get(a.id) ?? []);
        const swap = replace.get(a.id);
        const node = swap ? swap(a, children) : accountNode(a, own.get(a.id) ?? ZERO, children);
        return a.rootType === rootType ? node : { ...node, rootTypeMismatch: true };
      })
      .filter((n) => n.kind !== 'account' || n.isGroup || !n.balance.isZero());
  return build((index.get(null) ?? []).filter((a) => a.rootType === rootType));
}

function accountNode(a: BsAccount, ownBalance: Decimal, children: Draft[]): Draft {
  const rows = [...children];
  if (rows.length > 0 && !ownBalance.isZero()) {
    rows.push({
      id: `${a.id}:direct`,
      name: 'Saldo Langsung Grup',
      accountNumber: a.accountNumber,
      isGroup: false,
      balance: ownBalance,
      children: [],
      kind: 'detail',
      detail: 'groupDirect',
      accountId: a.id,
      selectable: true,
    });
  }
  return {
    id: a.id,
    name: a.name,
    accountNumber: a.accountNumber,
    isGroup: a.isGroup,
    balance: rows.length > 0 ? sum(rows) : ownBalance,
    children: rows,
    kind: 'account',
    accountId: a.id,
    selectable: !a.isGroup,
  };
}

/** Asset or liability tree. */
export function assembleSection(
  accounts: readonly BsAccount[],
  own: ReadonlyMap<string, Decimal>,
  rootType: 'ASSET' | 'LIABILITY',
): BsNode[] {
  return buildSection(childrenIndex(accounts), own, rootType).map(toPublic);
}

function detailNode(detail: BsDetail, name: string, balance: Decimal, accountId: string | null): Draft {
  return {
    id: `retained-earnings:${detail}`,
    name,
    isGroup: false,
    balance,
    children: [],
    kind: 'detail',
    detail,
    accountId,
    selectable: accountId !== null,
  };
}

/**
 * Equity tree with the current-year profit and retained-earnings rows in place of their accounts.
 * A role without a mapping, or mapped to an account outside the equity tree, gets its row at the
 * top level instead.
 */
export function assembleEquity(input: EquityInput): BsNode[] {
  const index = childrenIndex(input.accounts);
  const inTree = sectionIds(index, 'EQUITY');
  const cpId = input.currentProfitAccountId && inTree.has(input.currentProfitAccountId) ? input.currentProfitAccountId : null;
  const reId = input.retainedEarningsAccountId && inTree.has(input.retainedEarningsAccountId) ? input.retainedEarningsAccountId : null;
  const ownOf = (id: string | null) => (id ? (input.own.get(id) ?? ZERO) : ZERO);
  // Close journals on CURRENT_PROFIT only count when that account is shown here. A close is negative
  // for a profit: it nets the closed years out of the unclosed part. The report year's own close
  // (pre-closing view) is taken back out of the 3.2 balance, measured on its 3.4 side so the parts
  // still add up to the same total.
  const closing = cpId ? input.closingOnCurrentProfit : ZERO;
  const ownClose = cpId ? input.closingInYear : ZERO;
  const priorProfit = input.plAll.sub(input.currentProfit);

  const details = [
    detailNode('retainedAccount', 'Saldo Akun Laba Ditahan', ownOf(reId).add(ownClose), reId),
    detailNode('otherCurrentProfit', 'Posting Lain ke Laba Tahun Berjalan', ownOf(cpId).sub(closing), cpId),
    detailNode('unclosedProfit', 'Laba Tahun Lalu Belum Ditutup', priorProfit.add(closing).sub(ownClose), null),
  ].filter((n) => !n.balance.isZero());

  const retained = (account: BsAccount | null, children: Draft[]): Draft => {
    const rows = [...details, ...children];
    return {
      id: 'retained-earnings',
      name: 'Laba Ditahan',
      accountNumber: account?.accountNumber,
      isGroup: false,
      balance: sum(rows),
      children: rows,
      kind: 'retainedEarnings',
      accountId: account?.id ?? null,
      selectable: false,
    };
  };
  const current = (account: BsAccount | null, children: Draft[]): Draft => ({
    // Id kept from the old report: AIRA output and tests look the row up by it.
    id: 'current-profit',
    name: 'Laba Tahun Berjalan',
    accountNumber: account?.accountNumber,
    isGroup: false,
    balance: input.currentProfit.add(sum(children)),
    children,
    kind: 'currentProfit',
    accountId: null,
    selectable: false,
  });

  const replace = new Map<string, Replace>();
  if (reId) replace.set(reId, retained);
  if (cpId) replace.set(cpId, current);
  const tree = buildSection(index, input.own, 'EQUITY', replace);
  if (!reId) tree.push(retained(null, []));
  if (!cpId) tree.push(current(null, []));
  return tree.map(toPublic);
}

const GROUP_LAYOUT: ReadonlyArray<{ section: 'ASSET' | 'LIABILITY'; keys: readonly BsGroupKey[]; unclassified: BsGroupKey }> = [
  { section: 'ASSET', keys: ['CURRENT_ASSET', 'NON_CURRENT_ASSET'], unclassified: 'UNCLASSIFIED_ASSET' },
  { section: 'LIABILITY', keys: ['CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY'], unclassified: 'UNCLASSIFIED_LIABILITY' },
];

/**
 * Current / non-current groups of the asset and liability sections. Each section holds exactly the
 * accounts of its legacy tree (a child of another root type included, flagged rootTypeMismatch), so
 * the groups of a section add up to its legacy total. An account goes to the group of its effective
 * report group when that group belongs to the section, else to the section's unclassified group.
 * Inside a group the tree keeps the chart's nesting among the group's own accounts: an account whose
 * parent sits in another group starts a tree of its own (1.2.3 under 1.2 is a non-current root while
 * 1.2 stays current). A row with nothing under it and a zero balance is dropped, groups included, so a
 * container such as 1 Aset (no group of its own) does not show as an empty unclassified row.
 */
export function assembleGroups(
  accounts: readonly BsAccount[],
  own: ReadonlyMap<string, Decimal>,
  reportGroupOf: ReadonlyMap<string, ReportGroup | null>,
): { groups: BsGroup[]; unclassified: BsUnclassified[] } {
  const index = childrenIndex(accounts);
  const groups: BsGroup[] = [];
  const unclassified: BsUnclassified[] = [];
  for (const { section, keys, unclassified: other } of GROUP_LAYOUT) {
    const inSection = sectionIds(index, section);
    const keyOf = new Map<string, BsGroupKey>();
    for (const a of accounts) {
      if (!inSection.has(a.id)) continue;
      const group = reportGroupOf.get(a.id) ?? null;
      keyOf.set(a.id, keys.find((k) => k === group) ?? other);
    }
    const build = (list: readonly BsAccount[], key: BsGroupKey): Draft[] =>
      list
        .filter((a) => keyOf.get(a.id) === key)
        .map((a): Draft => {
          const node = accountNode(a, own.get(a.id) ?? ZERO, build(index.get(a.id) ?? [], key));
          return a.rootType === section ? node : { ...node, rootTypeMismatch: true };
        })
        .filter((n) => n.children.length > 0 || !n.balance.isZero());
    for (const key of [...keys, other]) {
      const roots = accounts.filter((a) => keyOf.get(a.id) === key && (a.parentId === null || keyOf.get(a.parentId) !== key));
      const tree = build(roots, key);
      if (key === other && tree.length === 0) continue;
      groups.push({ key, section, label: BS_GROUP_LABELS[key], accounts: tree.map(toPublic), total: sum(tree).toNumber() });
    }
    for (const a of accounts) {
      const balance = own.get(a.id) ?? ZERO;
      if (keyOf.get(a.id) !== other || balance.isZero()) continue;
      const reason: BsUnclassifiedReason = a.rootType === section ? 'noGroup' : 'rootTypeMismatch';
      unclassified.push({ id: a.id, accountNumber: a.accountNumber, name: a.name, rootType: a.rootType, balance: balance.toNumber(), reason });
    }
  }
  return { groups, unclassified };
}

const BS_ROOTS: ReadonlySet<RootType> = new Set(['ASSET', 'LIABILITY', 'EQUITY']);
const PL_ROOTS: ReadonlySet<RootType> = new Set(['REVENUE', 'EXPENSE']);

/** Credit - debit: profit of revenue and expense rows, or an equity account's balance. */
const creditLess = (m: Movement | undefined): Decimal => (m ? m.credit.sub(m.debit) : ZERO);

/**
 * Balance sheet at the end of business day `day`. Reads only; never throws on a missing equity
 * mapping. Every figure comes from the active ledger rows through ledgerQueries:
 * - own balance per account: accountBalancesAsOf(day), signed by root type;
 * - all-time profit: the revenue and expense rows up to `day`;
 * - current-year profit: accountMovements from the fiscal-year start to `day` without close journals;
 * - close journals on CURRENT_PROFIT (all, and those inside the report's year): the same reads with
 *   and without close journals, the difference being the close rows.
 */
export async function computeBalanceSheet(db: Tx, { day }: { day: string }): Promise<BalanceSheetResult> {
  const [fy, cpMapped, reMapped] = await Promise.all([
    fiscalYearOn(db, startOfBusinessDay(day)),
    systemAccounts.getAccounts('CURRENT_PROFIT'),
    systemAccounts.getAccounts('RETAINED_EARNINGS'),
  ]);
  const currentProfitFrom = fy ? fiscalYearRange(fy).startDay : `${day.slice(0, 4)}-01-01`;
  const cpId = cpMapped[0]?.id ?? null;
  const reId = reMapped[0]?.id ?? null;
  const cpOnly = cpId ? [cpId] : [];
  const thisYear = { start: currentProfitFrom, end: day };

  const [chart, balances, cpWithoutClose, yearWithoutClose, cpYear] = await Promise.all([
    db.account.findMany({
      select: { id: true, name: true, accountNumber: true, isGroup: true, parentId: true, rootType: true, reportGroup: true, cashFlowCategory: true },
      // compareAccountNumber cannot order non-numeric numbers; the database order keeps their rows stable.
      orderBy: { accountNumber: 'asc' },
    }),
    accountBalancesAsOf(db, day),
    accountBalancesAsOf(db, day, { accountIds: cpOnly, excludeSourceTypes: ['FY_CLOSE'] }),
    accountMovements(db, thisYear, { excludeSourceTypes: ['FY_CLOSE'] }),
    accountMovements(db, thisYear, { accountIds: cpOnly }),
  ]);

  // Placed over the whole chart: only an account without any parent moves, so no section total changes.
  const accounts = placeLooseAccounts(chart).filter((a) => BS_ROOTS.has(a.rootType)).sort((a, b) => compareAccountNumber(a.accountNumber, b.accountNumber));
  const own = new Map<string, Decimal>();
  for (const a of accounts) {
    const b = balances.get(a.id);
    if (b) own.set(a.id, b.balance);
  }
  const profitOf = (rows: ReadonlyMap<string, Movement>) =>
    chart.filter((a) => PL_ROOTS.has(a.rootType)).reduce((s, a) => s.add(creditLess(rows.get(a.id))), ZERO);
  const closing = cpId ? creditLess(balances.get(cpId)).sub(creditLess(cpWithoutClose.get(cpId))) : ZERO;
  const closingInYear = cpId ? creditLess(cpYear.get(cpId)).sub(creditLess(yearWithoutClose.get(cpId))) : ZERO;

  const assets = assembleSection(accounts, own, 'ASSET');
  const liabilities = assembleSection(accounts, own, 'LIABILITY');
  const equity = assembleEquity({
    accounts,
    own,
    plAll: profitOf(balances),
    currentProfit: profitOf(yearWithoutClose),
    closingOnCurrentProfit: closing,
    closingInYear,
    currentProfitAccountId: cpId,
    retainedEarningsAccountId: reId,
  });
  const attributes = resolveReportAttributes(chart);
  const { groups, unclassified } = assembleGroups(
    accounts,
    own,
    new Map(accounts.map((a) => [a.id, attributes.get(a.id)?.reportGroup.value ?? null])),
  );
  const total = (nodes: BsNode[]) => nodes.reduce((s, n) => s.add(n.balance), ZERO).toNumber();
  const equityMappingMissing: EquityRole[] = [];
  if (!cpId) equityMappingMissing.push('CURRENT_PROFIT');
  if (!reId) equityMappingMissing.push('RETAINED_EARNINGS');

  return {
    assets,
    liabilities,
    equity,
    totalAssets: total(assets),
    totalLiabilities: total(liabilities),
    totalEquity: total(equity),
    groups,
    meta: {
      asOf: day,
      currentProfitFrom,
      fiscalYear: fy ? { id: fy.id, name: fy.name, isClosed: fy.isClosed } : null,
      equityMappingMissing,
      unclassified,
    },
  };
}
