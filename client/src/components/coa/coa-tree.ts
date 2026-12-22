/**
 * Pure helpers for the Bagan Akun (COA) tree: normalising the GET /coa payload,
 * group subtotals, filtering while keeping ancestors visible, flattening the
 * visible rows for the treegrid, and encoding the expanded state in the URL.
 * No React here — everything is unit tested in coa-tree.test.ts.
 */
import { toNumber } from '@/lib/format';
import i18n from '@/i18n';
import { deriveRootType } from '@/lib/accountRules';

export const ROOT_TYPES = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'] as const;
export type RootType = (typeof ROOT_TYPES)[number];

/** Labels resolve on every read so they follow the UI language. */
export const ROOT_TYPE_LABELS: Readonly<Record<RootType, string>> = Object.defineProperties(
  {} as Record<RootType, string>,
  Object.fromEntries(
    ROOT_TYPES.map((r) => [r, { enumerable: true, get: () => i18n.t(`finance:coaTree.rootType.${r}`) }]),
  ),
);

export function rootTypeLabel(rootType: string): string {
  return isRootType(rootType) ? ROOT_TYPE_LABELS[rootType] : rootType;
}

export function isRootType(value: string): value is RootType {
  return (ROOT_TYPES as readonly string[]).includes(value);
}

/**
 * Root type implied by the first segment of an account number (the server derives it from the
 * same table, lib/accountRules.ts): 1 Aset, 2 Kewajiban, 3 Ekuitas, 4 + 7 Pendapatan, 5, 6, 8 Beban.
 * Null when not derivable.
 */
export function rootTypeFromNumber(accountNumber: string): RootType | null {
  return deriveRootType(accountNumber);
}

/** Account as returned by GET /api/coa (balance is a Prisma Decimal string). */
export interface CoaAccount {
  id: string;
  accountNumber: string;
  name: string;
  accountType: string;
  rootType: string;
  isGroup: boolean;
  isActive: boolean;
  balance: number | string | null;
  parentId: string | null;
  description?: string | null;
  /** An active ledger row freezes the number prefix and the group flag. */
  locked?: boolean;
  /**
   * What the Saldo column shows when the server sends it: the current fiscal year from the ledger for
   * revenue and expense accounts, the year's profit for the current-profit account. Null on a balance
   * sheet account, and on a revenue/expense account when no fiscal year holds today. Absent on an older payload.
   */
  periodBalance?: number | string | null;
  /** Name of the fiscal year behind periodBalance. */
  periodYearName?: string | null;
  /** True on revenue, expense and current-profit rows: a null periodBalance then means "no fiscal year", not "balance sheet". */
  periodApplies?: boolean;
  /** Stored report attributes (E2-R22); null = inherit from the parent. Absent on an older payload. */
  reportGroup?: string | null;
  cashFlowCategory?: string | null;
  /** Effective report attributes from the server resolver, with where each value comes from. */
  reportAttributes?: {
    reportGroup: ResolvedAttribute;
    cashFlowCategory: ResolvedAttribute;
  };
  children?: CoaAccount[];
}

/** One effective report attribute: OWN on the account, INHERITED from `from`, or the seed PATTERN `from`. */
export interface ResolvedAttribute {
  value: string | null;
  source: 'OWN' | 'INHERITED' | 'PATTERN' | null;
  from: string | null;
}

export interface CoaNode {
  id: string;
  accountNumber: string;
  name: string;
  rootType: string;
  isGroup: boolean;
  isActive: boolean;
  /** Own balance, in the account's normal-balance direction (+ = normal side). */
  balance: number;
  /** Own balance plus all descendants, in this account's normal direction. */
  subtotal: number;
  /**
   * Own amount of the Saldo column: periodBalance when the server sent one, else the stored balance;
   * null for a revenue/expense account without a fiscal year to show.
   */
  shown: number | null;
  /** shown plus all descendants' (like subtotal); null when shown is null. */
  shownSubtotal: number | null;
  /** Fiscal year behind a period amount, null when shown is the stored balance. */
  periodYearName: string | null;
  /** 0 for top-level accounts. */
  depth: number;
  parentId: string | null;
  /** The raw account (without children) for the edit/balance dialogs. */
  account: CoaAccount;
  children: CoaNode[];
}

/** Debit-normal for ASSET/EXPENSE, credit-normal otherwise (mirrors server computeImpact). */
export function normalSide(rootType: string): 'D' | 'K' {
  return rootType === 'ASSET' || rootType === 'EXPENSE' ? 'D' : 'K';
}

/** Amounts below half a cent count as zero (Decimal strings such as "0.00"). */
export function isZero(n: number): boolean {
  return Math.abs(n) < 0.005;
}

/** Own Saldo-column amount: the period balance if sent, null for P&L without a year, else the stored balance. */
function shownOf(acc: CoaAccount, balance: number): number | null {
  if (acc.periodBalance === undefined) return balance;
  if (acc.periodBalance !== null) return toNumber(acc.periodBalance) ?? 0;
  return acc.periodApplies || acc.rootType === 'REVENUE' || acc.rootType === 'EXPENSE' ? null : balance;
}

/**
 * Builds the normalised tree with depth and group subtotals. A child whose
 * normal side differs from its parent's is subtracted (keeps the subtotal in
 * the parent's direction).
 */
export function buildCoaTree(accounts: readonly CoaAccount[], depth = 0): CoaNode[] {
  return accounts.map((acc) => {
    const children = buildCoaTree(acc.children ?? [], depth + 1);
    const balance = toNumber(acc.balance) ?? 0;
    const side = normalSide(acc.rootType);
    const subtotal = children.reduce(
      (sum, child) => sum + (normalSide(child.rootType) === side ? child.subtotal : -child.subtotal),
      balance,
    );
    const shown = shownOf(acc, balance);
    const shownSubtotal =
      shown === null
        ? null
        : children.reduce(
            (sum, child) =>
              sum + (normalSide(child.rootType) === side ? (child.shownSubtotal ?? 0) : -(child.shownSubtotal ?? 0)),
            shown,
          );
    const { children: _omit, ...account } = acc;
    void _omit;
    return {
      id: acc.id,
      accountNumber: acc.accountNumber,
      name: acc.name,
      rootType: acc.rootType,
      isGroup: acc.isGroup,
      isActive: acc.isActive,
      balance,
      subtotal,
      shown,
      shownSubtotal,
      periodYearName: acc.periodBalance != null ? (acc.periodYearName ?? null) : null,
      depth,
      parentId: acc.parentId,
      account,
      children,
    };
  });
}

/** Amount shown in the Saldo column: subtotal for groups, own amount for details (0 when there is none to show). */
export function displayBalance(node: CoaNode): number {
  return (node.isGroup || node.children.length > 0 ? node.shownSubtotal : node.shown) ?? 0;
}

/** False for a revenue/expense row with no fiscal year to show; the Saldo cell then reads "—". */
export function hasDisplayBalance(node: CoaNode): boolean {
  return (node.isGroup || node.children.length > 0 ? node.shownSubtotal : node.shown) !== null;
}

/** Depth-first, in tree order. */
export function walkTree(nodes: readonly CoaNode[]): CoaNode[] {
  return nodes.flatMap((n) => [n, ...walkTree(n.children)]);
}

export function countAccounts(nodes: readonly CoaNode[]): number {
  return nodes.reduce((sum, n) => sum + 1 + countAccounts(n.children), 0);
}

/** Account counts per root type (for the filter chips). */
export function countByRootType(nodes: readonly CoaNode[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n of walkTree(nodes)) out[n.rootType] = (out[n.rootType] ?? 0) + 1;
  return out;
}

export interface CoaFilter {
  /** Matched against account number and name, case-insensitive. */
  query?: string;
  rootType?: string;
  /** Keep only accounts with a non-zero (sub)total. */
  nonZeroOnly?: boolean;
}

export interface FilterResult {
  nodes: CoaNode[];
  /** Ids of accounts that matched the search text directly (highlighted). */
  matchIds: Set<string>;
  /** Accounts kept (matches, their ancestors and descendants of matched groups). */
  visibleCount: number;
}

export function hasActiveFilter(filter: CoaFilter): boolean {
  return Boolean(filter.query?.trim() || filter.rootType || filter.nonZeroOnly);
}

export function matchesQuery(node: Pick<CoaNode, 'accountNumber' | 'name'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return node.accountNumber.toLowerCase().includes(q) || node.name.toLowerCase().includes(q);
}

/**
 * Filters the tree, keeping every ancestor of a kept account so the hierarchy
 * stays readable. A group that matches the search text keeps its descendants
 * (subject to the other filters). Returns new nodes; the input is untouched.
 */
export function filterCoaTree(nodes: readonly CoaNode[], filter: CoaFilter): FilterResult {
  const query = filter.query?.trim() ?? '';
  const matchIds = new Set<string>();
  let visibleCount = 0;

  const passesOther = (n: CoaNode) =>
    (!filter.rootType || n.rootType === filter.rootType) && (!filter.nonZeroOnly || !isZero(displayBalance(n)));

  const visit = (list: readonly CoaNode[], ancestorMatched: boolean): CoaNode[] => {
    const out: CoaNode[] = [];
    for (const n of list) {
      const direct = query !== '' && matchesQuery(n, query);
      const textOk = query === '' || direct || ancestorMatched;
      const children = visit(n.children, ancestorMatched || direct);
      const selfKept = textOk && passesOther(n);
      if (selfKept || children.length > 0) {
        if (direct && passesOther(n)) matchIds.add(n.id);
        visibleCount += 1;
        out.push({ ...n, children });
      }
    }
    return out;
  };

  return { nodes: visit(nodes, false), matchIds, visibleCount };
}

export interface FlatRow {
  node: CoaNode;
  /** aria-level, 1-based. */
  level: number;
  posInSet: number;
  setSize: number;
  hasChildren: boolean;
  expanded: boolean;
  parentId: string | null;
}

/** Visible rows in display order; children are emitted only under expanded parents. */
export function flattenVisible(nodes: readonly CoaNode[], isExpanded: (node: CoaNode) => boolean): FlatRow[] {
  const out: FlatRow[] = [];
  const visit = (list: readonly CoaNode[], level: number, parentId: string | null) => {
    list.forEach((node, i) => {
      const hasChildren = node.children.length > 0;
      const expanded = hasChildren && isExpanded(node);
      out.push({
        node,
        level,
        posInSet: i + 1,
        setSize: list.length,
        hasChildren,
        expanded,
        parentId,
      });
      if (expanded) visit(node.children, level + 1, node.id);
    });
  };
  visit(nodes, 1, null);
  return out;
}

// Expanded state ↔ URL (?open=)
// absent → default (top-level accounts open) · "*" → all · "" → none
// otherwise a comma separated list of account numbers.

export const EXPAND_ALL = '*';

/** Account numbers of every node that has children. */
export function expandableNumbers(nodes: readonly CoaNode[]): string[] {
  return walkTree(nodes)
    .filter((n) => n.children.length > 0)
    .map((n) => n.accountNumber);
}

export function parseExpanded(raw: string | null, nodes: readonly CoaNode[]): Set<string> {
  if (raw === null) return new Set(nodes.filter((n) => n.children.length > 0).map((n) => n.accountNumber));
  if (raw === EXPAND_ALL) return new Set(expandableNumbers(nodes));
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function serializeExpanded(expanded: ReadonlySet<string>, nodes: readonly CoaNode[]): string {
  const all = expandableNumbers(nodes);
  const open = all.filter((num) => expanded.has(num));
  if (open.length === 0) return '';
  if (open.length === all.length) return EXPAND_ALL;
  return open.join(',');
}

export function toggleInSet<T>(set: ReadonlySet<T>, value: T, force?: boolean): Set<T> {
  const next = new Set(set);
  const add = force ?? !next.has(value);
  if (add) next.add(value);
  else next.delete(value);
  return next;
}

// Search highlight

export interface TextPart {
  text: string;
  match: boolean;
}

/** Splits `text` around case-insensitive occurrences of `query`. */
export function splitHighlight(text: string, query: string): TextPart[] {
  const q = query.trim().toLowerCase();
  if (!q) return [{ text, match: false }];
  const lower = text.toLowerCase();
  const parts: TextPart[] = [];
  let from = 0;
  let idx = lower.indexOf(q, from);
  while (idx !== -1) {
    if (idx > from) parts.push({ text: text.slice(from, idx), match: false });
    parts.push({ text: text.slice(idx, idx + q.length), match: true });
    from = idx + q.length;
    idx = lower.indexOf(q, from);
  }
  if (from < text.length) parts.push({ text: text.slice(from), match: false });
  return parts;
}

/** Flat export rows. */
export function exportRows(nodes: readonly CoaNode[]) {
  return walkTree(nodes).map((n) => ({
    accountNumber: n.accountNumber,
    name: n.name,
    rootType: n.rootType,
    accountType: n.account.accountType,
    isGroup: n.isGroup ? i18n.t('finance:coaTree.yes') : i18n.t('finance:coaTree.no'),
    // Same figure as the Saldo column: the period balance when the server sent one, empty when there is no year.
    balance: n.account.periodBalance === undefined ? n.account.balance : n.shown === null ? '' : n.account.periodBalance,
  }));
}

/**
 * Parse an amount typed the Indonesian way: "." groups thousands and "," marks
 * decimals ("1.500.000,25"). Plain input ("1500000") and dot-decimals
 * ("1500000.25") still work; a single dot followed by exactly three digits
 * ("1.500") is read as thousands. A leading minus or parentheses make it negative.
 */
export function parseBalanceInput(value: string): number {
  const trimmed = value.trim();
  const negative = /^\(.*\)$/.test(trimmed) || /-/.test(trimmed);
  let s = trimmed.replace(/[^0-9.,]/g, '');
  if (!/[0-9]/.test(s)) return NaN;
  if (s.includes(',')) {
    s = s.replace(/\./g, '').replace(/,/g, '.');
  } else {
    const dots = s.split('.').length - 1;
    if (dots > 1 || /^\d{1,3}\.\d{3}$/.test(s)) s = s.replace(/\./g, '');
  }
  const n = parseFloat(s);
  return negative ? -n : n;
}

/** Accounts that never take an opening balance: opening equity (3.1) and current profit (3.4). */
const NO_OPENING_NUMBERS: ReadonlySet<string> = new Set(['3.1', '3.4']);

/**
 * Whether the opening balance action is offered: balance sheet detail accounts except 3.1/3.4.
 * Control accounts are not known here; GET /coa/:id/opening says so (editable) and the server decides.
 */
export function offersOpeningBalance(node: Pick<CoaNode, 'isGroup' | 'rootType' | 'accountNumber'>): boolean {
  if (node.isGroup) return false;
  if (node.rootType === 'REVENUE' || node.rootType === 'EXPENSE') return false;
  return !NO_OPENING_NUMBERS.has(node.accountNumber);
}

/** Server error message ({ error }) or a fallback. */
export function apiErrorMessage(e: unknown, fallback: string): string {
  return (e as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
}

/** "500000000.00" -> "500000000": the plain number the field starts with. */
export function openingFieldValue(amount: string | null): string {
  return amount === null ? '0' : amount.replace(/\.00$/, '');
}

/** The exact amount PATCH /coa/:id/balance receives: a string with two decimals, no float noise. */
export function openingPayload(parsed: number, reason: string | null) {
  return { balance: parsed.toFixed(2), ...(reason !== null ? { throughLock: { reason } } : {}) };
}

/** True when the typed amount has more than two decimals; the field rejects it instead of rounding. */
export function hasExcessDecimals(value: string): boolean {
  const s = value.trim().replace(/[^0-9.,]/g, '');
  if (s.includes(',')) return (s.split(',').pop() ?? '').length > 2;
  const dots = s.split('.').length - 1;
  if (dots > 1 || /^\d{1,3}\.\d{3}$/.test(s)) return false;
  return (s.split('.')[1] ?? '').length > 2;
}
