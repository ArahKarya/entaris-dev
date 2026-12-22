/**
 * Balance-sheet current / non-current groups (GET /reports/balance-sheet `groups`, E2-R22) as one
 * flat row list per side. The report page, its Excel export and the PDF (also rendered by the server
 * bundle) all read these rows, so the three show the same lines in the same order. Labels come from
 * the caller: group headings and subtotals by group key, account rows through `node`.
 */

export type BsGroupKey =
  | 'CURRENT_ASSET' | 'NON_CURRENT_ASSET' | 'UNCLASSIFIED_ASSET'
  | 'CURRENT_LIABILITY' | 'NON_CURRENT_LIABILITY' | 'UNCLASSIFIED_LIABILITY';

/** A balance-sheet row as the server sends it (services/reports/balanceSheet.ts). */
export interface BsGroupNode {
  id: string;
  name: string;
  accountNumber?: string;
  isGroup?: boolean;
  balance: number;
  children?: BsGroupNode[];
  kind?: 'account' | 'retainedEarnings' | 'currentProfit' | 'detail';
  detail?: 'retainedAccount' | 'otherCurrentProfit' | 'unclosedProfit' | 'groupDirect';
  accountId?: string | null;
  selectable?: boolean;
  rootTypeMismatch?: boolean;
}

export interface BsGroup {
  key: BsGroupKey;
  section: 'ASSET' | 'LIABILITY';
  label: string;
  accounts: BsGroupNode[];
  total: number;
}

/**
 * An account in an unclassified group (meta.unclassified). reason noGroup: no current / non-current
 * report group yet; rootTypeMismatch: it sits under a parent of another root type (move it).
 * Older servers send no reason; such an entry counts as noGroup.
 */
export interface BsUnclassified {
  id: string;
  accountNumber: string;
  name: string;
  rootType: string;
  balance: number;
  reason?: 'noGroup' | 'rootTypeMismatch';
}

/** Unclassified accounts split by what fixes them, each as "number name" for a notice. */
export function unclassifiedByReason(list: readonly BsUnclassified[] | undefined): { noGroup: string[]; rootTypeMismatch: string[] } {
  const label = (u: BsUnclassified) => `${u.accountNumber} ${u.name}`;
  const all = list ?? [];
  return {
    noGroup: all.filter((u) => u.reason !== 'rootTypeMismatch').map(label),
    rootTypeMismatch: all.filter((u) => u.reason === 'rootTypeMismatch').map(label),
  };
}

/** heading: group name; group/item: account rows (level from 1); empty: no accounts; total: the group's subtotal. */
export type BsGroupRowKind = 'heading' | 'group' | 'item' | 'empty' | 'total';

export interface BsGroupRow {
  key: string;
  kind: BsGroupRowKind;
  groupKey: BsGroupKey;
  label: string;
  code?: string;
  level: number;
  amount: number | null;
  /** Account whose ledger a drill-down opens (item rows; a group's direct posting opens the group). */
  accountId?: string;
}

export interface BsGroupLabels {
  group: (key: BsGroupKey) => string;
  total: (groupLabel: string) => string;
  empty: string;
  node: (node: BsGroupNode) => string;
}

function nodeRows(nodes: readonly BsGroupNode[], groupKey: BsGroupKey, level: number, labels: BsGroupLabels): BsGroupRow[] {
  return nodes.flatMap((n): BsGroupRow[] => {
    const children = n.children ?? [];
    const isGroup = children.length > 0 || !!n.isGroup;
    const row: BsGroupRow = {
      key: `${groupKey}:${n.id}`,
      kind: isGroup ? 'group' : 'item',
      groupKey,
      label: labels.node(n),
      code: n.accountNumber,
      level,
      amount: n.balance,
      accountId: !isGroup && n.selectable !== false ? (n.accountId ?? n.id) : undefined,
    };
    return [row, ...nodeRows(children, groupKey, level + 1, labels)];
  });
}

/** Rows of one side: per group a heading, its account tree (or an empty note) and its subtotal. */
export function bsGroupRows(groups: readonly BsGroup[] | undefined, section: 'ASSET' | 'LIABILITY', labels: BsGroupLabels): BsGroupRow[] {
  return (groups ?? [])
    .filter((g) => g.section === section)
    .flatMap((g): BsGroupRow[] => {
      const label = labels.group(g.key);
      const body = g.accounts.length > 0
        ? nodeRows(g.accounts, g.key, 1, labels)
        : [{ key: `${g.key}:empty`, kind: 'empty' as const, groupKey: g.key, label: labels.empty, level: 1, amount: null }];
      return [
        { key: `${g.key}:heading`, kind: 'heading', groupKey: g.key, label, level: 0, amount: null },
        ...body,
        { key: `${g.key}:total`, kind: 'total', groupKey: g.key, label: labels.total(label), level: 0, amount: g.total },
      ];
    });
}

/** Whether the response carries groups (an older server, or an old cached body, may not). */
export function hasBsGroups(groups: readonly BsGroup[] | undefined): groups is readonly BsGroup[] {
  return Array.isArray(groups) && groups.length > 0;
}
