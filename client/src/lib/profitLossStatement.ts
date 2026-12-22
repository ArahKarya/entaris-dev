/**
 * Multi-step profit and loss (GET /reports/profit-loss `statement`, E2-R22) as one flat row list.
 * The report page, its Excel export and the PDF (also rendered by the server bundle) all read these
 * rows, so the three show the same lines in the same order. Labels are left to the caller: section,
 * total and subtotal rows carry the line key, account rows the account name.
 */

export type PlSectionKey =
  | 'REVENUE' | 'COGS' | 'OPERATING_EXPENSE' | 'OTHER_INCOME' | 'OTHER_EXPENSE' | 'FINANCE_COST'
  | 'UNCLASSIFIED_REVENUE' | 'UNCLASSIFIED_EXPENSE' | 'INCOME_TAX';
export type PlSubtotalKey = 'GROSS_PROFIT' | 'OPERATING_PROFIT' | 'PROFIT_BEFORE_TAX' | 'NET_PROFIT';
export type PlLineKey = PlSectionKey | PlSubtotalKey;

export interface PlNode {
  id: string;
  name: string;
  accountNumber?: string;
  isGroup?: boolean;
  balance: number;
  children?: PlNode[];
  kind?: 'account' | 'detail';
  /** 'groupDirect': postings made to the group account itself. */
  detail?: 'groupDirect';
  accountId?: string;
  selectable?: boolean;
}

export type PlLine =
  | { type: 'section'; key: PlSectionKey; label: string; effect: 'ADD' | 'SUBTRACT'; accounts: PlNode[]; total: number }
  | { type: 'subtotal'; key: PlSubtotalKey; label: string; amount: number };

export interface PlUnclassified {
  id: string;
  accountNumber: string;
  name: string;
  rootType: 'REVENUE' | 'EXPENSE';
  balance: number;
}

/**
 * section: heading; group/item: account rows (level from 1); groupDirect: a group's own postings;
 * empty: a section without accounts; sectionTotal: the section's total; subtotal: gross, operating
 * and before-tax profit; net: net profit.
 */
export type PlRowKind = 'section' | 'group' | 'item' | 'groupDirect' | 'empty' | 'sectionTotal' | 'subtotal' | 'net';

export interface PlRow {
  key: string;
  kind: PlRowKind;
  lineKey: PlLineKey;
  /** Account name on account rows. */
  name?: string;
  code?: string;
  level: number;
  amount: number | null;
  /** Account whose ledger a drill-down opens (item and groupDirect rows). */
  accountId?: string;
}

function accountRows(nodes: readonly PlNode[], lineKey: PlSectionKey, level: number): PlRow[] {
  return nodes.flatMap((node): PlRow[] => {
    const children = node.children ?? [];
    const kind: PlRowKind = node.detail === 'groupDirect' ? 'groupDirect' : children.length > 0 || node.isGroup ? 'group' : 'item';
    const drill = kind !== 'group' && node.selectable !== false ? (node.accountId ?? node.id) : undefined;
    return [
      { key: node.id, kind, lineKey, name: node.name, code: node.accountNumber, level, amount: node.balance, accountId: drill },
      ...accountRows(children, lineKey, level + 1),
    ];
  });
}

export function plStatementRows(statement: readonly PlLine[] | null | undefined): PlRow[] {
  return (statement ?? []).flatMap((line): PlRow[] => {
    if (line.type === 'subtotal') {
      return [{ key: line.key, kind: line.key === 'NET_PROFIT' ? 'net' : 'subtotal', lineKey: line.key, level: 0, amount: line.amount }];
    }
    const body = line.accounts.length > 0
      ? accountRows(line.accounts, line.key, 1)
      : [{ key: `${line.key}:empty`, kind: 'empty' as const, lineKey: line.key, level: 1, amount: null }];
    return [
      { key: `${line.key}:head`, kind: 'section', lineKey: line.key, level: 0, amount: null },
      ...body,
      { key: `${line.key}:total`, kind: 'sectionTotal', lineKey: line.key, level: 0, amount: line.total },
    ];
  });
}

/** Labels of the non-account rows in one language namespace (the page's reports, the PDF's pdf). */
export interface PlLabels {
  line: (key: PlLineKey) => string;
  sectionTotal: (section: string) => string;
  empty: string;
  groupDirect: string;
}

export function plRowLabel(row: PlRow, labels: PlLabels): string {
  switch (row.kind) {
    case 'section':
    case 'subtotal':
    case 'net':
      return labels.line(row.lineKey);
    case 'sectionTotal':
      return labels.sectionTotal(labels.line(row.lineKey));
    case 'empty':
      return labels.empty;
    case 'groupDirect':
      return labels.groupDirect;
    default:
      return row.name ?? '';
  }
}
