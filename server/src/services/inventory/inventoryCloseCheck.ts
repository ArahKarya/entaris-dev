// Year-close check of inventory value vs the General Ledger (E3-R15, M-17), plugged into the E1
// checklist with registerCloseCheck and loaded through services/closeCheckPlugins.ts. It reads the
// one finder (inventoryGlCheck.findInventoryGlDiffs) as of the year's end (fy.lt): per inventory
// account, the journal ledger rows against the value book, with delivery notes whose cost was
// not posted by then as reconciliation items (a cost journal dated after the year end still counts).
//
// inventory-vs-gl blocks the close (owner decision #16) and is baseline-aware: differences that
// exist at release are captured once with `e1-close-baseline --check inventory-vs-gl --apply
// --allow-existing` after the accountant reviewed the audit CSV, and only a new difference, or a
// known one that grew or changed sign, blocks (subledgerBaselineCovers, the AR rule). An account's
// difference is cumulative (a balance as of the year end), so its key has no year: one baseline row
// per account.
//
// The book value per account is keyed on each item's account today. After an INVENTORY remap or an
// item account change dated on or after the year end, the per-account split is not exact; those
// rows then move to inventory-vs-gl-notes (warning only) and the total is the item that blocks,
// covered when it is no larger than the sum of the account baselines. Before an item's value book
// starts (its ValuationBaseline day, owner decision #19) there is no value at the year end: the
// account is listed in the notes with that day, without an amount.
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { registerCloseCheck, type CloseCheck, type CloseCheckItem, type CloseCheckYear } from '../fiscalYearClose';
import { subledgerBaselineCovers } from '../ledger/arSubledgerCloseChecks';
import { loadFormerRoleMoves } from '../ledger/partyRules';
import { findInventoryGlDiffs, INVENTORY_GL_TOLERANCE, type InventoryGlDiff, type InventoryGlResult } from './inventoryGlCheck';
import { inventoryAccountFor } from './itemMasterGuard';
import { valuationBaselineDays, valueKnownOn } from './stockAsOf';

type Tx = Prisma.TransactionClient;

/** Blocking, baseline-aware: inventory value vs GL per account at the year end. */
export const INVENTORY_VS_GL = 'inventory-vs-gl';
/** Warning only: accounts whose year-end figure is not exact, or has no value yet. */
export const INVENTORY_VS_GL_NOTES = 'inventory-vs-gl-notes';

const ACCOUNT_KEY_PREFIX = 'Account:';

export interface InventoryCloseFacts {
  diffs: InventoryGlResult;
  /** Accounts holding an item whose value book starts after the year end -> the latest such start day. */
  valueUnknownFrom: ReadonlyMap<string, string>;
  /** An INVENTORY remap or an item account change is dated on or after the year end. */
  accountsMoved: boolean;
  /** Σ the baseline amounts of this check's account items; null when there are none. */
  accountBaselineTotal: Decimal | null;
}

export interface InventoryCloseItems {
  block: CloseCheckItem[];
  notes: CloseCheckItem[];
}

const accountLabel = (r: InventoryGlDiff) => `${r.accountNumber} ${r.name}`;
const overTolerance = (r: InventoryGlDiff) => r.difference.abs().gt(INVENTORY_GL_TOLERANCE);

function accountItem(r: InventoryGlDiff): CloseCheckItem {
  return { key: `${ACCOUNT_KEY_PREFIX}${r.accountId}`, kind: 'Account', label: accountLabel(r), amount: r.difference.toFixed(2) };
}

/**
 * The items of both checks (pure). Accounts whose value is not known at the year end go to the
 * notes without an amount; with them the total is not known either. When accounts moved after the
 * year end, the other accounts go to the notes too and the total blocks, marked baselined when the
 * sum of the account baselines covers it.
 */
export function inventoryCloseItems(f: InventoryCloseFacts, fy: Pick<CloseCheckYear, 'id'>): InventoryCloseItems {
  const block: CloseCheckItem[] = [];
  const notes: CloseCheckItem[] = [];
  for (const r of f.diffs.accounts) {
    const unknownFrom = r.accountId ? f.valueUnknownFrom.get(r.accountId) : undefined;
    if (unknownFrom) {
      notes.push({ key: `${ACCOUNT_KEY_PREFIX}${r.accountId}`, kind: 'ValuationBaseline', label: accountLabel(r), date: unknownFrom });
    } else if (overTolerance(r)) {
      (f.accountsMoved ? notes : block).push(accountItem(r));
    }
  }
  const total = f.diffs.total;
  if (f.accountsMoved && f.valueUnknownFrom.size === 0 && overTolerance(total)) {
    const amount = new Prisma.Decimal(total.difference.toFixed(2));
    const base = f.accountBaselineTotal;
    const covered = base !== null && subledgerBaselineCovers(amount, new Prisma.Decimal(base.toFixed(2)));
    block.push({ key: `Total:${fy.id}`, kind: 'Total', label: 'Total', amount: amount.toFixed(2), ...(covered && { baselined: true }) });
  }
  return { block, notes };
}

/** An INVENTORY role move, or an item account change recorded in the audit trail, at or after `lt`. */
export async function inventoryAccountsMovedSince(tx: Tx, lt: Date): Promise<boolean> {
  const roleMoved = (await loadFormerRoleMoves(tx)).some((m) => m.role === 'INVENTORY' && m.movedAt >= lt);
  if (roleMoved) return true;
  // The item PUT (routes/inventory/items.ts) is the only path that changes an item's account; its
  // audit row holds the item before (old_values) and after (new_values).
  const rows = await tx.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n
      FROM audit_trail a
     WHERE a.entity_type = 'inventory' AND a.action = 'UPDATE' AND a.created_at >= ${lt}
       AND a.entity_id IN (SELECT id FROM inventory_items)
       AND a.old_values IS NOT NULL AND (a.new_values -> 'accountId') IS NOT NULL
       AND (a.old_values ->> 'accountId') IS DISTINCT FROM (a.new_values ->> 'accountId')`;
  return (rows[0]?.n ?? 0) > 0;
}

/** Account (the item's own, else the INVENTORY role's) -> latest value-book start day after `endDay`. */
async function accountsBeforeValueBook(tx: Tx, endDay: string): Promise<Map<string, string>> {
  const days = await valuationBaselineDays(tx);
  const late = [...days].filter(([, day]) => !valueKnownOn(day, endDay));
  if (late.length === 0) return new Map();
  const [items, role] = await Promise.all([
    tx.inventoryItem.findMany({ where: { id: { in: late.map(([id]) => id) } }, select: { id: true, accountId: true } }),
    inventoryAccountFor(tx, { accountId: null }),
  ]);
  const accountOf = new Map(items.map((i) => [i.id, i.accountId ?? role]));
  const out = new Map<string, string>();
  for (const [itemId, day] of late) {
    const account = accountOf.get(itemId);
    if (account && (out.get(account) ?? '') < day) out.set(account, day);
  }
  return out;
}

async function accountBaselineTotal(tx: Tx): Promise<Decimal | null> {
  const rows = await tx.closeCheckBaseline.findMany({
    where: { checkId: INVENTORY_VS_GL, itemKey: { startsWith: ACCOUNT_KEY_PREFIX } },
    select: { amount: true },
  });
  return rows.length === 0 ? null : rows.reduce((s, r) => s.plus(r.amount.toString()), new Decimal(0));
}

/** What both checks know about the year end of `fy`: every inventory account, those without a difference included. Read-only. */
export async function inventoryCloseFacts(tx: Tx, fy: CloseCheckYear): Promise<InventoryCloseFacts> {
  const diffs = await findInventoryGlDiffs(tx, { asOf: fy.lt });
  const [valueUnknownFrom, accountsMoved, baselineTotal] = await Promise.all([
    accountsBeforeValueBook(tx, fy.endDay),
    inventoryAccountsMovedSince(tx, fy.lt),
    accountBaselineTotal(tx),
  ]);
  return { diffs, valueUnknownFrom, accountsMoved, accountBaselineTotal: baselineTotal };
}

/** Gathers the facts for `fy` (read-only) and splits them into the two checks' items. */
export async function inventoryCloseCheckItems(tx: Tx, fy: CloseCheckYear): Promise<InventoryCloseItems> {
  return inventoryCloseItems(await inventoryCloseFacts(tx, fy), fy);
}

export const inventoryVsGlCloseCheck: CloseCheck = {
  id: INVENTORY_VS_GL,
  severity: 'block',
  baselineAware: true,
  baselineCovers: subledgerBaselineCovers,
  async run(tx, fy) {
    const { block } = await inventoryCloseCheckItems(tx, fy);
    return { count: block.length, items: block };
  },
};

export const inventoryVsGlNotesCloseCheck: CloseCheck = {
  id: INVENTORY_VS_GL_NOTES,
  severity: 'warn',
  async run(tx, fy) {
    const { notes } = await inventoryCloseCheckItems(tx, fy);
    return { count: notes.length, items: notes };
  },
};

registerCloseCheck(inventoryVsGlCloseCheck);
registerCloseCheck(inventoryVsGlNotesCloseCheck);
