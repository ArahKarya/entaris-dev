// Multi-step profit and loss (GET /api/reports/profit-loss; E2-R22, SAK EP; plan step 9 PR-9.G2).
// Movements come from the active ledger rows through ledgerQueries.accountMovements, sections from
// each account's effective report group (services/coa/reportAttributes.ts), never from its number:
//   Revenue - COGS = Gross profit; - Operating expenses = Operating profit; + Other income
//   - Other expenses - Finance costs (+/- unclassified) = Profit before tax; - Income tax = Net profit.
// A revenue or expense account without an effective report group goes to an "unclassified" section
// that still counts in profit before tax, and is listed in meta.unclassified for the accountant.
// Close journals are not left out: the year close moves 3.4 to 3.2 only and never touches revenue or
// expense accounts (open question #2 default), so P/L from the fiscal-year start equals the balance
// sheet's current-year profit.
// The legacy fields (revenue/expense trees, totalRevenue, totalExpense, netProfit) stay for AIRA and
// older readers: trees per root type with a group's own postings folded into its balance (no detail
// rows, as before), net profit = revenue - expense over every P/L ledger row.
import { Prisma, type RootType } from '@prisma/client';
import { accountMovements, type DayRange, type Movement } from '../ledger/ledgerQueries';
import { resolveReportAttributes, type AttributeAccount, type ReportGroup } from '../coa/reportAttributes';
import { placeLooseAccounts } from '../coa/accountPlacement';
import { compareAccountNumber } from '../../utils/accountSort';

type Db = Parameters<typeof accountMovements>[0];
type Decimal = Prisma.Decimal;
const ZERO = new Prisma.Decimal(0);

export type PlSectionKey =
  | 'REVENUE' | 'COGS' | 'OPERATING_EXPENSE' | 'OTHER_INCOME' | 'OTHER_EXPENSE' | 'FINANCE_COST'
  | 'UNCLASSIFIED_REVENUE' | 'UNCLASSIFIED_EXPENSE' | 'INCOME_TAX';
export type PlSubtotalKey = 'GROSS_PROFIT' | 'OPERATING_PROFIT' | 'PROFIT_BEFORE_TAX' | 'NET_PROFIT';

/** Fixed Indonesian labels (AIRA and the PDF fallback read them; the client labels lines by key). */
export const PL_LABELS: Readonly<Record<PlSectionKey | PlSubtotalKey, string>> = {
  REVENUE: 'Pendapatan Usaha',
  COGS: 'Harga Pokok Penjualan',
  GROSS_PROFIT: 'Laba Kotor',
  OPERATING_EXPENSE: 'Beban Usaha',
  OPERATING_PROFIT: 'Laba Usaha',
  OTHER_INCOME: 'Pendapatan Lain-lain',
  OTHER_EXPENSE: 'Beban Lain-lain',
  FINANCE_COST: 'Beban Keuangan',
  UNCLASSIFIED_REVENUE: 'Pendapatan Belum Diklasifikasi',
  UNCLASSIFIED_EXPENSE: 'Beban Belum Diklasifikasi',
  PROFIT_BEFORE_TAX: 'Laba Sebelum Pajak',
  INCOME_TAX: 'Beban Pajak Penghasilan',
  NET_PROFIT: 'Laba Bersih',
};

export interface PlNode {
  id: string;
  name: string;
  accountNumber?: string;
  isGroup: boolean;
  /** Revenue accounts credit - debit, expense accounts debit - credit. */
  balance: number;
  children: PlNode[];
  kind: 'account' | 'detail';
  /** 'groupDirect': postings made to the group account itself. */
  detail?: 'groupDirect';
  accountId: string;
  selectable: boolean;
}

export interface PlSection {
  type: 'section';
  key: PlSectionKey;
  label: string;
  /** How the section total enters profit. */
  effect: 'ADD' | 'SUBTRACT';
  accounts: PlNode[];
  total: number;
}

export interface PlSubtotal {
  type: 'subtotal';
  key: PlSubtotalKey;
  label: string;
  amount: number;
}

export type PlLine = PlSection | PlSubtotal;

export interface PlSummary {
  revenue: number;
  cogs: number;
  grossProfit: number;
  operatingExpense: number;
  operatingProfit: number;
  otherIncome: number;
  otherExpense: number;
  financeCost: number;
  /** Unclassified revenue minus unclassified expense. */
  unclassified: number;
  profitBeforeTax: number;
  incomeTax: number;
  netProfit: number;
}

export interface PlUnclassified {
  id: string;
  accountNumber: string;
  name: string;
  rootType: RootType;
  balance: number;
}

export interface ProfitLossResult {
  revenue: PlNode[];
  expense: PlNode[];
  totalRevenue: number;
  totalExpense: number;
  netProfit: number;
  /** The statement in reading order: sections and the subtotals between them. */
  statement: PlLine[];
  summary: PlSummary;
  meta: {
    startDate: string | null;
    endDate: string | null;
    /** Revenue/expense accounts with movement in the range and no effective report group. */
    unclassified: PlUnclassified[];
  };
}

export interface PlAccount extends AttributeAccount {
  name: string;
  isGroup: boolean;
}

/** Sections and subtotals in reading order; an optional section shows only when it has movement. */
const LAYOUT: ReadonlyArray<{ key: PlSectionKey; effect: 'ADD' | 'SUBTRACT'; optional?: true } | { subtotal: PlSubtotalKey }> = [
  { key: 'REVENUE', effect: 'ADD' },
  { key: 'COGS', effect: 'SUBTRACT' },
  { subtotal: 'GROSS_PROFIT' },
  { key: 'OPERATING_EXPENSE', effect: 'SUBTRACT' },
  { subtotal: 'OPERATING_PROFIT' },
  { key: 'OTHER_INCOME', effect: 'ADD' },
  { key: 'OTHER_EXPENSE', effect: 'SUBTRACT' },
  { key: 'FINANCE_COST', effect: 'SUBTRACT' },
  { key: 'UNCLASSIFIED_REVENUE', effect: 'ADD', optional: true },
  { key: 'UNCLASSIFIED_EXPENSE', effect: 'SUBTRACT', optional: true },
  { subtotal: 'PROFIT_BEFORE_TAX' },
  { key: 'INCOME_TAX', effect: 'SUBTRACT' },
  { subtotal: 'NET_PROFIT' },
];

const PL_ROOTS: ReadonlySet<RootType> = new Set(['REVENUE', 'EXPENSE']);

/** Natural balance of a P/L account: revenue credit - debit, expense debit - credit. */
function natural(rootType: RootType, m: Movement | undefined): Decimal {
  if (!m) return ZERO;
  return rootType === 'REVENUE' ? m.credit.sub(m.debit) : m.debit.sub(m.credit);
}

const PL_GROUPS: ReadonlySet<ReportGroup> = new Set(['REVENUE', 'COGS', 'OPERATING_EXPENSE', 'OTHER_INCOME', 'OTHER_EXPENSE', 'FINANCE_COST', 'INCOME_TAX']);

/** The resolver only returns a group that fits the root type, so a P/L account gets a P/L group or none. */
function sectionOf(account: PlAccount, group: ReportGroup | null): PlSectionKey {
  if (group && PL_GROUPS.has(group)) return group as PlSectionKey;
  return account.rootType === 'REVENUE' ? 'UNCLASSIFIED_REVENUE' : 'UNCLASSIFIED_EXPENSE';
}

interface Draft extends Omit<PlNode, 'balance' | 'children'> {
  balance: Decimal;
  children: Draft[];
}

const toPublic = (n: Draft): PlNode => ({ ...n, balance: n.balance.toNumber(), children: n.children.map(toPublic) });
const sumOf = (nodes: readonly Draft[]) => nodes.reduce((s, n) => s.add(n.balance), ZERO);

/**
 * Account tree of the accounts `inTree` accepts (sorted input): children are accepted children only,
 * an account whose parent is missing or not accepted stands under the accepted group its number
 * belongs to (placeLooseAccounts), else it is a root. A group's balance is its own postings
 * plus its children; with `groupDirect` the own postings also show as a 'groupDirect' row (statement
 * sections), without it they fold into the group as the old route did (legacy trees). Zero accounts
 * are dropped, groups kept (the old P/L tree did the same).
 */
function buildTree(
  accounts: readonly PlAccount[],
  inTree: (a: PlAccount) => boolean,
  own: (a: PlAccount) => Decimal,
  groupDirect: boolean,
): Draft[] {
  const members = placeLooseAccounts(accounts.filter(inTree));
  const ids = new Set(members.map((a) => a.id));
  const childrenOf = new Map<string, PlAccount[]>();
  for (const a of members) {
    if (a.parentId && ids.has(a.parentId)) childrenOf.set(a.parentId, [...(childrenOf.get(a.parentId) ?? []), a]);
  }
  const build = (list: readonly PlAccount[]): Draft[] =>
    list
      .map((a) => node(a, own(a), build(childrenOf.get(a.id) ?? []), groupDirect))
      .filter((n) => n.isGroup || !n.balance.isZero());
  return build(members.filter((a) => !a.parentId || !ids.has(a.parentId)));
}

function node(a: PlAccount, ownBalance: Decimal, children: Draft[], groupDirect: boolean): Draft {
  const rows = [...children];
  if (groupDirect && rows.length > 0 && !ownBalance.isZero()) {
    rows.push({
      id: `${a.id}:direct`, name: 'Saldo Langsung Grup', accountNumber: a.accountNumber, isGroup: false,
      balance: ownBalance, children: [], kind: 'detail', detail: 'groupDirect', accountId: a.id, selectable: true,
    });
  }
  return {
    id: a.id, name: a.name, accountNumber: a.accountNumber, isGroup: a.isGroup,
    balance: ownBalance.add(sumOf(children)), children: rows, kind: 'account', accountId: a.id, selectable: !a.isGroup,
  };
}

/**
 * The statement from the chart (every account, so attributes can be inherited) and the movements per
 * account in the range. Pure.
 */
export function assembleProfitLoss(
  chart: readonly PlAccount[],
  movements: ReadonlyMap<string, Movement>,
  range: { startDate: string | null; endDate: string | null },
): ProfitLossResult {
  const attributes = resolveReportAttributes(chart);
  const accounts = chart.filter((a) => PL_ROOTS.has(a.rootType)).sort((a, b) => compareAccountNumber(a.accountNumber, b.accountNumber));
  const own = (a: PlAccount) => natural(a.rootType, movements.get(a.id));
  const section = new Map(accounts.map((a) => [a.id, sectionOf(a, attributes.get(a.id)?.reportGroup.value ?? null)]));

  const totals = new Map<PlSectionKey, Decimal>();
  for (const a of accounts) {
    const key = section.get(a.id)!;
    totals.set(key, (totals.get(key) ?? ZERO).add(own(a)));
  }
  const total = (k: PlSectionKey) => totals.get(k) ?? ZERO;

  const grossProfit = total('REVENUE').sub(total('COGS'));
  const operatingProfit = grossProfit.sub(total('OPERATING_EXPENSE'));
  const unclassified = total('UNCLASSIFIED_REVENUE').sub(total('UNCLASSIFIED_EXPENSE'));
  const profitBeforeTax = operatingProfit.add(total('OTHER_INCOME')).sub(total('OTHER_EXPENSE')).sub(total('FINANCE_COST')).add(unclassified);
  const netProfit = profitBeforeTax.sub(total('INCOME_TAX'));
  const subtotals: Record<PlSubtotalKey, Decimal> = {
    GROSS_PROFIT: grossProfit, OPERATING_PROFIT: operatingProfit, PROFIT_BEFORE_TAX: profitBeforeTax, NET_PROFIT: netProfit,
  };

  const statement: PlLine[] = [];
  for (const item of LAYOUT) {
    if ('subtotal' in item) {
      statement.push({ type: 'subtotal', key: item.subtotal, label: PL_LABELS[item.subtotal], amount: subtotals[item.subtotal].toNumber() });
      continue;
    }
    const inSection = (a: PlAccount) => section.get(a.id) === item.key;
    if (item.optional && !accounts.some((a) => inSection(a) && movements.has(a.id))) continue;
    const tree = buildTree(accounts, inSection, own, true);
    statement.push({
      type: 'section', key: item.key, label: PL_LABELS[item.key], effect: item.effect,
      accounts: tree.map(toPublic), total: total(item.key).toNumber(),
    });
  }

  const byRoot = (rootType: RootType) => buildTree(accounts, (a) => a.rootType === rootType, own, false);
  const rootTotal = (rootType: RootType) => accounts.filter((a) => a.rootType === rootType).reduce((s, a) => s.add(own(a)), ZERO);
  const totalRevenue = rootTotal('REVENUE');
  const totalExpense = rootTotal('EXPENSE');

  return {
    revenue: byRoot('REVENUE').map(toPublic),
    expense: byRoot('EXPENSE').map(toPublic),
    totalRevenue: totalRevenue.toNumber(),
    totalExpense: totalExpense.toNumber(),
    netProfit: totalRevenue.sub(totalExpense).toNumber(),
    statement,
    summary: {
      revenue: total('REVENUE').toNumber(),
      cogs: total('COGS').toNumber(),
      grossProfit: grossProfit.toNumber(),
      operatingExpense: total('OPERATING_EXPENSE').toNumber(),
      operatingProfit: operatingProfit.toNumber(),
      otherIncome: total('OTHER_INCOME').toNumber(),
      otherExpense: total('OTHER_EXPENSE').toNumber(),
      financeCost: total('FINANCE_COST').toNumber(),
      unclassified: unclassified.toNumber(),
      profitBeforeTax: profitBeforeTax.toNumber(),
      incomeTax: total('INCOME_TAX').toNumber(),
      netProfit: netProfit.toNumber(),
    },
    meta: {
      ...range,
      unclassified: accounts
        .filter((a) => section.get(a.id)!.startsWith('UNCLASSIFIED') && movements.has(a.id))
        .map((a) => ({ id: a.id, accountNumber: a.accountNumber, name: a.name, rootType: a.rootType, balance: own(a).toNumber() })),
    },
  };
}

/** Profit and loss over inclusive business days; a missing end is unbounded, a missing start counts from the first row. */
export async function computeProfitLoss(db: Db, range: DayRange): Promise<ProfitLossResult> {
  const [chart, movements] = await Promise.all([
    db.account.findMany({
      select: { id: true, name: true, accountNumber: true, isGroup: true, parentId: true, rootType: true, reportGroup: true, cashFlowCategory: true },
    }),
    accountMovements(db, range),
  ]);
  return assembleProfitLoss(chart, movements, { startDate: range.start ?? null, endDate: range.end ?? null });
}
