// The inventory-components section of the read-only audit of old inventory data (legacyInventoryAudit.ts;
// plan step 11, PR-11.0b, open question #6): what the difference between the ledger and the value book of
// each inventory account is made of, for the accountant and for the alignment of 11.I2.
//
// The gap of an account today splits at its valuation baseline: what was there at the end of the baseline
// day is old data, the rest arose afterwards and has to be investigated. Step 11 repair journals are dated
// the day they are posted, so once repairs ran they are in the part after the baseline as well.
//
// Two kinds of components. The classes of inventoryGlAudit.ts: B and C add up to the gap, A and R are
// outside it (document-typed ledger rows, notes not yet invoiced). The `cause-*` ones name documents whose
// effect is already inside a class B or C amount: they explain part of the gap and are never added to it.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayRange } from '../../utils/businessDate';
import { businessDay } from '../../utils/periodGuard';
import { findInventoryGlAuditRows } from '../inventory/inventoryGlAudit';
import { findInventoryGlDiffs, inventoryAccountSet, type InventoryGlDiff } from '../inventory/inventoryGlCheck';
import { VALUATION_BASELINE_REFERENCE } from '../inventory/inventoryValueMath';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { findBatchCostRuns, findProductionOutputUsed } from '../production/productionAudit';
import { legacyRevisionsSql, piServiceLinesSql } from '../purchasing/purchaseAuditSql';
import { finding, originYears, type LegacyInventoryFinding, type OriginYear, type Tx } from './legacyInventoryAuditTypes';

export interface InventoryAccountGap {
  accountId: string;
  accountNumber: string;
  name: string;
  today: InventoryGlDiff;
  /** Day of the account's latest valuation baseline (the latest of all accounts when it has none); null without any. */
  baselineDay: string | null;
  /** At the end of that day. */
  atBaseline: InventoryGlDiff | null;
  /** today.difference - atBaseline.difference; null without a baseline. */
  afterBaseline: Decimal | null;
}

export type InventoryComponentCause =
  | `class-${'a' | 'b' | 'c' | 'r'}-${string}`
  | 'cause-batch-cost-run'
  | 'cause-run-cancelled-or-edited'
  | 'cause-pi-service-line'
  | 'cause-cancelled-pi-revision';

export interface InventoryComponent extends OriginYear {
  /** null: the item has no inventory account. */
  accountId: string | null;
  cause: InventoryComponentCause;
  /** Document, journal or movement number. */
  reference: string;
  date: Date | null;
  /** Effect on ledger - value book; null when it cannot be valued. */
  amount: Decimal | null;
  /** The item's ValuationBaseline row was written after it and took its difference in: before the baseline, whatever its date. */
  inBaseline?: boolean;
}

const baselineWhere = { referenceType: VALUATION_BASELINE_REFERENCE, isCancelled: false } satisfies Prisma.StockMovementWhereInput;

/** The gap of every inventory account today and at its valuation baseline. */
export async function findInventoryAccountGaps(tx: Tx): Promise<InventoryAccountGap[]> {
  const { accounts } = await findInventoryGlDiffs(tx);
  const role = await inventoryAccountFor(tx, { accountId: null });
  const baselines = await tx.stockMovement.findMany({ where: baselineWhere, select: { date: true, item: { select: { accountId: true } } } });
  const latest = (dates: readonly Date[]) => dates.map((d) => businessDay(d)).sort().at(-1) ?? null;
  const anyDay = latest(baselines.map((b) => b.date));
  const dayOf = new Map(accounts.map((a) => [a.accountId, latest(baselines.filter((b) => (b.item.accountId ?? role) === a.accountId).map((b) => b.date)) ?? anyDay]));

  const atBaseline = new Map<string | null, InventoryGlDiff>();
  for (const day of new Set([...dayOf.values()].filter((d): d is string => d !== null))) {
    const accountIds = accounts.flatMap((a) => (a.accountId !== null && dayOf.get(a.accountId) === day ? [a.accountId] : []));
    const then = await findInventoryGlDiffs(tx, { accountIds, asOf: businessDayRange(day).lt });
    then.accounts.forEach((row) => atBaseline.set(row.accountId, row));
  }
  return accounts.flatMap((today) => {
    if (today.accountId === null) return [];
    const before = atBaseline.get(today.accountId) ?? null;
    return [{
      accountId: today.accountId, accountNumber: today.accountNumber, name: today.name, today,
      baselineDay: dayOf.get(today.accountId) ?? null, atBaseline: before, afterBaseline: before && today.difference.minus(before.difference),
    }];
  });
}

type Part = Omit<InventoryComponent, keyof OriginYear>;

/** Class A, B, C and R findings of the inventory vs ledger audit. */
async function classParts(tx: Tx, idByNumber: ReadonlyMap<string, string>): Promise<Part[]> {
  const rows = await findInventoryGlAuditRows(tx);
  // An invariant break names its item, not an account.
  const codes = rows.flatMap((r) => (r.accountNumber === null && r.itemCode ? [r.itemCode] : []));
  const items = await tx.inventoryItem.findMany({ where: { code: { in: codes } }, select: { code: true, accountId: true } });
  const role = await inventoryAccountFor(tx, { accountId: null });
  const byItem = new Map(items.map((i) => [i.code, i.accountId ?? role]));
  return rows.map((r) => ({
    accountId: (r.accountNumber === null ? byItem.get(r.itemCode ?? '') : idByNumber.get(r.accountNumber)) ?? null,
    cause: `class-${r.class.toLowerCase() as 'a' | 'b' | 'c' | 'r'}-${r.kind}`, reference: r.reference, date: r.date, amount: r.amount,
  }));
}

/** Whether something of an item happened before its ValuationBaseline row was written, which took the difference in. */
async function writtenBeforeBaseline(tx: Tx, itemIds: readonly string[]): Promise<(itemId: string, at: Date) => boolean> {
  const baselines = await tx.stockMovement.groupBy({
    by: ['itemId'], where: { ...baselineWhere, itemId: { in: [...new Set(itemIds)] } }, _max: { createdAt: true },
  });
  const baselineAt = new Map(baselines.map((b) => [b.itemId, b._max.createdAt]));
  return (itemId, at) => {
    const written = baselineAt.get(itemId);
    return written ? at < written : false;
  };
}

/** Production runs costed at the batch (E6-R3), and those cancelled or edited after their output went out (E6-R10). */
async function productionParts(tx: Tx): Promise<Part[]> {
  const runs = (await findBatchCostRuns(tx)).filter((r) => !new Decimal(r.difference).isZero());
  const used = (await findProductionOutputUsed(tx)).findings.filter((f) => f.estimatedTrueUp === null || !new Decimal(f.estimatedTrueUp).isZero());
  const items = await tx.inventoryItem.findMany({ where: { id: { in: used.map((f) => f.itemId) } }, select: { id: true, accountId: true } });
  const role = await inventoryAccountFor(tx, { accountId: null });
  const accountOf = new Map(items.map((i) => [i.id, i.accountId ?? role]));
  const inBaseline = await writtenBeforeBaseline(tx, [...runs, ...used].map((r) => r.itemId));
  // Costed at the batch before the value ledger only. A later input went out at the book average, whatever the
  // replay says. An item without a baseline row needs no other cut: the release wrote one wherever the
  // movements did not explain the value.
  const batch = runs.filter((r) => inBaseline(r.itemId, r.postedAt));
  return [
    // Crediting the ledger above the average leaves it short by the same amount. No average to compare with: not valued.
    ...batch.map((r): Part => ({
      accountId: r.accountId, cause: 'cause-batch-cost-run', reference: r.runNumber, date: r.date, inBaseline: true,
      amount: new Decimal(r.replayedAverage).isZero() ? null : new Decimal(r.difference).negated(),
    })),
    // The true-up the cancel missed would have debited the ledger. The gap arose at the cancel, not at the run.
    ...used.map((f): Part => ({
      accountId: accountOf.get(f.itemId) ?? null, cause: 'cause-run-cancelled-or-edited', reference: f.runNumber, date: f.cancelledAt, inBaseline: inBaseline(f.itemId, f.cancelledAt),
      amount: f.estimatedTrueUp === null ? null : new Decimal(f.estimatedTrueUp).negated(),
    })),
  ];
}

/**
 * What the journals of invoices with service lines on an inventory account put there without a value row. Not
 * the amount of the lines: a price revision changes that and posts to 5.11, and an invoice without a journal
 * has only document-typed rows. Beside goods the journal holds their value as well, so the lines are the limit.
 */
async function serviceLineParts(tx: Tx): Promise<Part[]> {
  const found = await tx.$queryRaw<{ key: string; ledger_net: string }[]>(piServiceLinesSql());
  const netOf = new Map(found.map((r) => [r.key, new Decimal(r.ledger_net)]));
  const lines = await tx.purchaseInvoiceItem.findMany({
    // Landed cost is in the value of the goods it was spread over, by a Revaluation of its own.
    where: { id: { in: [...netOf.keys()] }, isLandedCost: false, purchaseInvoice: { status: { not: 'Draft' } } },
    select: {
      id: true, accountId: true, amount: true, purchaseInvoiceId: true,
      purchaseInvoice: { select: { invoiceNumber: true, date: true, items: { where: { OR: [{ inventoryItemId: { not: null } }, { goodsReceiptItemId: { not: null } }] }, select: { id: true } } } },
    },
  });
  const groups = lines.reduce((all, l) => {
    const key = `${l.purchaseInvoiceId}|${l.accountId}`;
    return new Map([...all, [key, [...(all.get(key) ?? []), l]]]);
  }, new Map<string, typeof lines>());
  return [...groups.values()].flatMap((own): Part[] => {
    const [{ id, accountId, purchaseInvoice: { invoiceNumber, date, items } }] = own;
    const net = netOf.get(id)!;
    const billed = own.reduce((sum, l) => sum.plus(l.amount.toString()), new Decimal(0));
    const amount = items.length === 0 ? net : net.times(billed).lte(0) ? new Decimal(0) : net.abs().lt(billed.abs()) ? net : billed;
    return amount.isZero() ? [] : [{ accountId, cause: 'cause-pi-service-line', reference: invoiceNumber, date, amount }];
  });
}

/** Service lines of purchase invoices debited to an inventory account (E5-R10), and price revisions still active on a cancelled one (E5-R13). */
async function purchaseParts(tx: Tx, accountIds: readonly string[]): Promise<Part[]> {
  const revisions = (await tx.$queryRaw<{ key: string; cause: string; document: string; date: Date }[]>(legacyRevisionsSql()))
    .filter((r) => r.cause === 'cancelled-invoice-active-revision');
  const byJournal = new Map(revisions.map((r) => [r.key, r]));
  const posted = await tx.accountingLedgerEntry.groupBy({
    by: ['referenceId', 'accountId'],
    where: { referenceType: 'JournalEntry', referenceId: { in: [...byJournal.keys()] }, isCancelled: false, accountId: { in: [...accountIds] } },
    _sum: { debit: true, credit: true },
  });
  return [
    ...(await serviceLineParts(tx)),
    ...posted.flatMap((p): Part[] => {
      const journal = byJournal.get(p.referenceId);
      const amount = new Decimal(p._sum.debit?.toString() ?? 0).minus(p._sum.credit?.toString() ?? 0);
      return journal ? [{ accountId: p.accountId, cause: 'cause-cancelled-pi-revision', reference: journal.document, date: journal.date, amount }] : [];
    }),
  ];
}

/** An old price revision on one inventory account: `amount` is what its active ledger rows hold there. */
export interface RevisionInBaseline {
  journalId: string;
  accountId: string;
  amount: Decimal;
}

/**
 * Price revisions dated after the baseline day of their account but posted before the ValuationBaseline row of
 * their goods was written. That row took their value in and is dated the start of the year, so the ledger has
 * them after the baseline and the value book before it. Not those the value ledger gave a row of their own.
 */
export async function findRevisionsInBaseline(tx: Tx, gaps: readonly InventoryAccountGap[]): Promise<RevisionInBaseline[]> {
  const found = await tx.$queryRaw<{ key: string; invoice_id: string }[]>(legacyRevisionsSql());
  const invoiceOf = new Map(found.map((r) => [r.key, r.invoice_id]));
  const invoiceIds = [...new Set(invoiceOf.values())];
  const goods = await tx.purchaseInvoiceItem.findMany({
    where: { purchaseInvoiceId: { in: invoiceIds }, inventoryItemId: { not: null } }, select: { purchaseInvoiceId: true, inventoryItemId: true, inventoryItem: { select: { accountId: true } } },
  });
  const valued = await tx.stockMovement.findMany({
    where: { referenceType: 'PurchaseInvoice', referenceId: { in: invoiceIds }, movementType: 'Revaluation', isCancelled: false }, select: { referenceId: true, date: true },
  });
  const journals = await tx.journalEntry.findMany({ where: { id: { in: [...invoiceOf.keys()] } }, select: { id: true, date: true, createdAt: true } });
  const posted = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: { in: [...invoiceOf.keys()] }, isCancelled: false, accountId: { in: gaps.map((g) => g.accountId) } },
    select: { referenceId: true, accountId: true, debit: true, credit: true },
  });
  const role = await inventoryAccountFor(tx, { accountId: null });
  const inBaseline = await writtenBeforeBaseline(tx, goods.map((g) => g.inventoryItemId!));
  return gaps.flatMap(({ accountId, baselineDay }) => journals.flatMap((j): RevisionInBaseline[] => {
    const invoiceId = invoiceOf.get(j.id);
    if (!baselineDay || businessDay(j.date) <= baselineDay || valued.some((v) => v.referenceId === invoiceId && businessDay(v.date) > baselineDay)) return [];
    const own = goods.filter((g) => g.purchaseInvoiceId === invoiceId && (g.inventoryItem!.accountId ?? role) === accountId);
    if (!own.some((g) => inBaseline(g.inventoryItemId!, j.createdAt))) return [];
    const rows = posted.filter((p) => p.referenceId === j.id && p.accountId === accountId);
    return [{ journalId: j.id, accountId, amount: rows.reduce((sum, p) => sum.plus(p.debit.toString()).minus(p.credit.toString()), new Decimal(0)) }];
  }));
}

/** Every component of every inventory account, one per finding, with the fiscal year it comes from. */
export async function findInventoryComponents(tx: Tx): Promise<InventoryComponent[]> {
  const accounts = await inventoryAccountSet(tx);
  const origin = await originYears(tx);
  const parts = [
    ...(await classParts(tx, new Map(accounts.map((a) => [a.accountNumber, a.id])))),
    ...(await productionParts(tx)),
    ...(await purchaseParts(tx, accounts.map((a) => a.id))),
  ];
  return parts.map((p) => ({ ...p, ...origin(p.date) }));
}

const NAMED = 5;

function gapRows(gap: InventoryAccountGap): LegacyInventoryFinding[] {
  const { today, atBaseline, afterBaseline, baselineDay } = gap;
  const row = (cause: string, amount: Decimal, detail: string, date: string | null = null) =>
    finding({ cause, key: gap.accountId, document: gap.accountNumber, account: gap.accountNumber, date, amount: amount.toFixed(2), detail: `${gap.name}: ${detail}` });
  const figures = (d: InventoryGlDiff) => `ledger ${d.gl.toFixed(2)}, value book ${d.bookValue.toFixed(2)}, delivered not invoiced ${d.doUninvoiced.toFixed(2)}`;
  const outside: LegacyInventoryFinding[] = [
    row('non-journal-other', today.nonJournalOther, 'ledger rows outside a journal: on the balance sheet, not in the gap'),
    row('doc-typed-duplicate', today.docTypedDuplicate, 'document-typed ledger rows also posted by a journal: on the balance sheet, not in the gap'),
    row('phantom-qty-value', today.phantomQtyValue ?? new Decimal(0), 'value of stock no warehouse holds'),
  ].filter((r) => Number(r.amount) !== 0);
  const gaps = [today.difference, atBaseline?.difference, afterBaseline];
  if (outside.length === 0 && gaps.every((g) => !g || g.isZero())) return [];
  return [
    row('gap-today', today.difference, `${figures(today)}${atBaseline ? '' : '; no valuation baseline to split it at'}`),
    ...(atBaseline && afterBaseline ? [
      row('gap-at-baseline', atBaseline.difference, `${figures(atBaseline)}, at the end of the baseline day`, baselineDay),
      row('gap-after-baseline', afterBaseline, 'arose after the baseline: investigate', baselineDay),
    ] : []),
    ...outside,
  ];
}

/** One row per account, cause, origin year and side of the baseline. */
function componentRows(parts: readonly InventoryComponent[], gaps: readonly InventoryAccountGap[]): LegacyInventoryFinding[] {
  const gapOf = new Map(gaps.map((g) => [g.accountId, g]));
  const groups = new Map<string, InventoryComponent[]>();
  for (const p of parts) {
    const baseline = gapOf.get(p.accountId ?? '')?.baselineDay;
    const day = p.date && businessDay(p.date);
    const side = !day ? 'undated' : !baseline ? 'no-baseline' : day > baseline && !p.inBaseline ? 'after-baseline' : 'before-baseline';
    const key = [p.accountId ?? 'no-account', p.cause, p.fiscalYear ?? 'no-year', side].join(':');
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  return [...groups].map(([key, own]) => {
    const [first] = own;
    const valued = own.flatMap((p) => (p.amount ? [p.amount] : []));
    const names = [...new Set(own.map((p) => p.reference))];
    const account = gapOf.get(first.accountId ?? '')?.accountNumber ?? null;
    return finding({
      cause: first.cause, key, document: account ?? '', account, fiscalYear: first.fiscalYear, yearClosed: first.yearClosed,
      amount: valued.length === 0 ? null : valued.reduce((sum, a) => sum.plus(a), new Decimal(0)).toFixed(2),
      detail: `${own.length} finding(s), ${key.slice(key.lastIndexOf(':') + 1)}${valued.length < own.length ? `, ${own.length - valued.length} not valued` : ''}`
        + `${first.cause.startsWith('cause-') ? ', already inside a class b or c amount' : ''}: ${names.slice(0, NAMED).join(', ')}`
        + (names.length > NAMED ? `, ... (${names.length} documents)` : ''),
    });
  }).sort((x, y) => x.document.localeCompare(y.document) || x.key.localeCompare(y.key));
}

/** The section: the gaps per account, then their components. */
export async function inventoryComponents(tx: Tx): Promise<LegacyInventoryFinding[]> {
  const gaps = await findInventoryAccountGaps(tx);
  return [...gaps.flatMap(gapRows), ...componentRows(await findInventoryComponents(tx), gaps)];
}
