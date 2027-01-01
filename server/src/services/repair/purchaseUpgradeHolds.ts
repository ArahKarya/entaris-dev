// Purchase Invoices the v5 upgrade held (purchase_upgrade_holds, services/purchaseUpgradeHold.ts): the columns the
// migrations could not fill, filled with the accountant's choice. Columns only: no journal, no stock, no balance.
//
//   PI-<invoiceId>-LANDED   review  price-revised-landed-cost       landed_share of the item lines
//         '' (undecided) | spread-current  the pool (biaya lain + lines without item) spread by the current amounts,
//                                           the last line the rest, as the migration does for an unrevised Invoice
//                        | zero            no landed cost in the item lines (the pool stayed on its own lines)
//                        | shares:a;b;...  the accountant's amounts, one per item line in the order of `lines`
//   PI-<invoiceId>-ACCRUAL  review  accrual-debit-matches-no-basis  accrual_reversed of the STT lines
//         '' (undecided) | posted  the 2.2.3 debit of the Invoice journal, spread by the STT accrual of each line
//                        | stt     STT quantity x locked cost        | invoice  Invoice quantity x locked cost
//
// `left_on_accrual` shows what of the STT accrual stays on 2.2.3 under each choice. The journals stay as they
// are: a difference between them and the choice is the accountant's to correct (e11-correction-journals).
import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { ApprovedRow } from './repairApproval';
import type { RepairRunContext, RepairStep } from './repairBatch';
import type { UndoHandlers } from './repairUndo';
import { rowFingerprint, type RepairPlanRow, type Tx } from './repairPlan';

export { UPGRADE_HOLD_SCRIPT } from '../purchaseUpgradeHold';

const LANDED = 'LANDED';
const ACCRUAL = 'ACCRUAL';
const SOURCE_OF = { [LANDED]: 'purchase_line_accounts', [ACCRUAL]: 'purchase_partial_billing' } as const;
type Kind = keyof typeof SOURCE_OF;

const keyOf = (invoiceId: string, kind: Kind): string => `PI-${invoiceId}-${kind}`;
function parseKey(key: string): { invoiceId: string; kind: Kind } {
  const m = /^PI-(.+)-(LANDED|ACCRUAL)$/.exec(key);
  if (!m) throw new Error(`Not a row of the upgrade holds: ${key}`);
  return { invoiceId: m[1], kind: m[2] as Kind };
}

interface Line {
  id: string;
  itemName: string;
  hasItem: boolean;
  onReceipt: boolean;
  amount: Decimal;
  landedShare: Decimal | null;
  isLandedCost: boolean;
  accrualReversed: Decimal | null;
  byStt: Decimal;
  byInvoice: Decimal;
}

interface Held {
  holdId: string;
  invoiceId: string;
  invoiceNumber: string;
  date: Date;
  supplier: string;
  biayaLain: Decimal;
  kind: Kind;
  facts: Record<string, unknown>;
  lines: Line[];
}

const dec = (v: Prisma.Decimal | string | number | null): Decimal | null => (v === null ? null : new Decimal(v.toString()));
const money = (v: Decimal | null): string | null => (v === null ? null : v.toFixed(2));

/** The lines of the Invoices in the order the old submit read them back (insertion order). */
async function linesOf(tx: Tx, invoiceIds: readonly string[]): Promise<Map<string, Line[]>> {
  const rows = await tx.$queryRaw<Array<{
    invoice_id: string; id: string; item_name: string; has_item: boolean; on_receipt: boolean; amount: Prisma.Decimal; landed_share: Prisma.Decimal | null;
    is_landed_cost: boolean; accrual_reversed: Prisma.Decimal | null; by_stt: Prisma.Decimal; by_invoice: Prisma.Decimal;
  }>>`
    SELECT pii.purchase_invoice_id AS invoice_id, pii.id, pii.item_name, pii.inventory_item_id IS NOT NULL AS has_item,
           pii.goods_receipt_item_id IS NOT NULL AS on_receipt, pii.amount, pii.landed_share, pii.is_landed_cost, pii.accrual_reversed,
           CASE WHEN gr.is_legacy_backfill OR pi.is_legacy_stock_flow OR gri.id IS NULL THEN 0 ELSE ROUND(gri.quantity * gri.locked_unit_cost, 2) END AS by_stt,
           CASE WHEN gr.is_legacy_backfill OR pi.is_legacy_stock_flow OR gri.id IS NULL THEN 0 ELSE ROUND(pii.quantity * gri.locked_unit_cost, 2) END AS by_invoice
      FROM purchase_invoice_items pii
      JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
      LEFT JOIN goods_receipt_items gri ON gri.id = pii.goods_receipt_item_id
      LEFT JOIN goods_receipts gr ON gr.id = gri.goods_receipt_id
     WHERE pii.purchase_invoice_id = ANY(${[...invoiceIds]}::text[])
     ORDER BY pii.purchase_invoice_id, pii.ctid`;
  const out = new Map<string, Line[]>();
  for (const r of rows) {
    const list = out.get(r.invoice_id) ?? [];
    list.push({
      id: r.id, itemName: r.item_name, hasItem: r.has_item, onReceipt: r.on_receipt, amount: dec(r.amount)!, landedShare: dec(r.landed_share),
      isLandedCost: r.is_landed_cost, accrualReversed: dec(r.accrual_reversed), byStt: dec(r.by_stt)!, byInvoice: dec(r.by_invoice)!,
    });
    out.set(r.invoice_id, list);
  }
  return out;
}

async function loadHeld(tx: Tx, invoiceIds?: readonly string[]): Promise<Held[]> {
  const holds = await tx.purchaseUpgradeHold.findMany({
    where: { decidedAt: null, purchaseInvoice: { status: { not: 'Cancelled' } }, ...(invoiceIds ? { purchaseInvoiceId: { in: [...invoiceIds] } } : {}) },
    select: {
      id: true, source: true, facts: true,
      purchaseInvoice: { select: { id: true, invoiceNumber: true, date: true, biayaLain: true, supplier: { select: { name: true } } } },
    },
    orderBy: { id: 'asc' },
  });
  const lines = await linesOf(tx, holds.map((h) => h.purchaseInvoice.id));
  return holds.map((h) => ({
    holdId: h.id, invoiceId: h.purchaseInvoice.id, invoiceNumber: h.purchaseInvoice.invoiceNumber, date: h.purchaseInvoice.date,
    supplier: h.purchaseInvoice.supplier.name, biayaLain: dec(h.purchaseInvoice.biayaLain)!,
    kind: h.source === SOURCE_OF.LANDED ? LANDED : ACCRUAL, facts: (h.facts ?? {}) as Record<string, unknown>, lines: lines.get(h.purchaseInvoice.id) ?? [],
  }));
}

/** `total` over `weights`, rounded half up to 2 places, the last one the rest. */
function spread(total: Decimal, weights: readonly Decimal[]): Decimal[] {
  const sum = weights.reduce((s, w) => s.plus(w), new Decimal(0));
  if (weights.length === 0) return [];
  if (sum.isZero()) return weights.map((_, i) => (i === weights.length - 1 ? total : new Decimal(0)));
  const parts = weights.slice(0, -1).map((w) => total.times(w).div(sum).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
  return [...parts, total.minus(parts.reduce((s, p) => s.plus(p), new Decimal(0)))];
}

const itemLines = (h: Held): Line[] => h.lines.filter((l) => l.hasItem);
const receiptLines = (h: Held): Line[] => h.lines.filter((l) => l.onReceipt);
const poolOf = (h: Held): Decimal => h.lines.filter((l) => !l.hasItem).reduce((s, l) => s.plus(l.amount), h.biayaLain);
const postedOf = (h: Held): Decimal => new Decimal(String(h.facts.posted ?? 0));

/** The values a decision writes: landed shares of the item lines, or accrual_reversed of the STT lines. */
export function valuesOf(h: Held, decision: string): Decimal[] {
  if (h.kind === LANDED) {
    const items = itemLines(h);
    if (decision === 'spread-current') return spread(poolOf(h), items.map((l) => l.amount));
    if (decision === 'zero') return items.map(() => new Decimal(0));
    if (decision.startsWith('shares:')) {
      const parts = decision.slice('shares:'.length).split(';').map((p) => p.trim());
      if (parts.length !== items.length || parts.some((p) => !/^-?\d+(\.\d{1,2})?$/.test(p))) {
        throw new Error(`${h.invoiceNumber}: shares needs ${items.length} amounts with at most 2 decimals, separated by ";"`);
      }
      return parts.map((p) => new Decimal(p));
    }
  } else {
    const lines = receiptLines(h);
    if (decision === 'posted') return spread(postedOf(h), lines.map((l) => l.byStt));
    if (decision === 'stt') return lines.map((l) => l.byStt);
    if (decision === 'invoice') return lines.map((l) => l.byInvoice);
  }
  throw new Error(`${h.invoiceNumber}: unknown decision "${decision}"`);
}

const joined = (values: readonly Decimal[]): string => values.map((v) => v.toFixed(2)).join(';');

function planRow(h: Held): RepairPlanRow {
  const landed = h.kind === LANDED;
  const targets = landed ? itemLines(h) : receiptLines(h);
  const options = landed ? ['spread-current', 'zero'] : ['posted', 'stt', 'invoice'];
  const shown = Object.fromEntries(options.map((o) => [o.replace('-', '_'), joined(valuesOf(h, o))]));
  const accrualTotal = targets.reduce((s, l) => s.plus(l.byStt), new Decimal(0));
  const left = landed ? {} : Object.fromEntries(options.map((o) => [`left_on_accrual_${o}`, accrualTotal.minus(valuesOf(h, o).reduce((s, v) => s.plus(v), new Decimal(0))).toFixed(2)]));
  const facts = [h.holdId, h.kind, h.facts, h.biayaLain.toFixed(2), h.lines.map((l) => [l.id, l.hasItem, l.onReceipt, money(l.amount), money(l.landedShare), l.isLandedCost, money(l.accrualReversed), money(l.byStt), money(l.byInvoice)])];
  return {
    key: keyOf(h.invoiceId, h.kind), cls: 'review', action: landed ? 'fill-landed-share' : 'fill-accrual-reversed',
    cause: landed ? 'price-revised-landed-cost' : 'accrual-debit-matches-no-basis', fingerprint: rowFingerprint('review', landed ? 'fill-landed-share' : 'fill-accrual-reversed', facts),
    fiscalYear: null, yearClosed: false, originFiscalYear: null, originClosed: false,
    amount: new Prisma.Decimal((landed ? poolOf(h) : postedOf(h)).toFixed(2)),
    choices: landed ? ['', 'spread-current', 'zero', 'shares:'] : ['', 'posted', 'stt', 'invoice'],
    detail: {
      document: h.invoiceNumber, date: businessDayOf(h.date), party: h.supplier, accounts: null,
      lines: targets.map((l) => `${l.itemName} ${l.amount.toFixed(2)}`).join(' | '),
      ...(landed ? { pool: poolOf(h).toFixed(2) } : { posted_2_2_3: postedOf(h).toFixed(2), stt_accrual: accrualTotal.toFixed(2) }),
      ...shown, ...left,
      note: 'the journals stay as they are; choose what the columns record, a difference to the journals is corrected separately',
    },
  };
}

/** One row per held Invoice and column. Reads only, without locks. */
export async function planPurchaseUpgradeHolds(tx: Tx, scope: { invoiceIds?: readonly string[] } = {}): Promise<RepairPlanRow[]> {
  return (await loadHeld(tx, scope.invoiceIds)).map(planRow);
}

interface ColumnState {
  hold: { decision: string | null; runId: string | null };
  lines: Array<{ id: string; landedShare: string | null; isLandedCost: boolean; accrualReversed: string | null }>;
}

async function stateOf(tx: Tx, invoiceId: string, kind: Kind): Promise<ColumnState | null> {
  const hold = await tx.purchaseUpgradeHold.findUnique({
    where: { purchaseInvoiceId_source: { purchaseInvoiceId: invoiceId, source: SOURCE_OF[kind] } }, select: { decision: true, runId: true },
  });
  if (!hold) return null;
  const lines = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: invoiceId }, orderBy: { id: 'asc' }, select: { id: true, landedShare: true, isLandedCost: true, accrualReversed: true } });
  return { hold, lines: lines.map((l) => ({ id: l.id, landedShare: l.landedShare?.toFixed(2) ?? null, isLandedCost: l.isLandedCost, accrualReversed: l.accrualReversed?.toFixed(2) ?? null })) };
}

async function applyHold(tx: Tx, { row, decision }: ApprovedRow, ctx: RepairRunContext): Promise<void> {
  const { invoiceId, kind } = parseKey(row.key);
  const [held] = await loadHeld(tx, [invoiceId]);
  if (!held || held.kind !== kind) throw new Error(`${row.key}: the hold is decided or gone since the plan`);
  const values = valuesOf(held, decision);
  const before = await stateOf(tx, invoiceId, kind);
  if (kind === LANDED) {
    const items = itemLines(held);
    for (const [i, line] of items.entries()) await tx.purchaseInvoiceItem.update({ where: { id: line.id }, data: { landedShare: values[i].toFixed(2) } });
    const landed = !values.reduce((s, v) => s.plus(v), new Decimal(0)).isZero();
    await tx.purchaseInvoiceItem.updateMany({ where: { purchaseInvoiceId: invoiceId, inventoryItemId: null, goodsReceiptItemId: null }, data: { isLandedCost: landed } });
  } else {
    for (const [i, line] of receiptLines(held).entries()) await tx.purchaseInvoiceItem.update({ where: { id: line.id }, data: { accrualReversed: values[i].toFixed(2) } });
  }
  await tx.purchaseUpgradeHold.update({ where: { id: held.holdId }, data: { decidedAt: ctx.now, decision, runId: ctx.runId } });
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: 'PurchaseInvoice', entityId: invoiceId, before, after: await stateOf(tx, invoiceId, kind), undo: { kind: 'restore-columns', source: kind },
  });
}

export function purchaseUpgradeHoldsStep(): RepairStep {
  const invoiceIds = (items: readonly ApprovedRow[]): string[] => items.map((i) => parseKey(i.row.key).invoiceId).sort();
  return {
    ledger: false,
    lock: async (tx, items) => {
      const ids = invoiceIds(items);
      await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
    },
    current: async (tx, items) => new Map((await planPurchaseUpgradeHolds(tx, { invoiceIds: invoiceIds(items) })).map((r) => [r.key, r.fingerprint])),
    apply: applyHold,
  };
}

const kindOfItem = (item: RepairItemRecord): Kind => {
  const source = (item.undo as { source?: unknown } | null)?.source;
  if (source !== LANDED && source !== ACCRUAL) throw new Error(`The audit row of ${item.entityId} names no hold to restore`);
  return source;
};

/** Undo: the columns as the upgrade left them, and the hold undecided again. */
export const purchaseUpgradeHoldsUndo: UndoHandlers = {
  'restore-columns': {
    periods: async () => [],
    lock: async (tx, items) => {
      const ids = [...new Set(items.map((i) => i.entityId))].sort();
      await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
    },
    current: (tx, item) => stateOf(tx, item.entityId, kindOfItem(item)),
    undo: async (tx, item) => {
      const before = item.before as ColumnState;
      for (const line of before.lines) {
        await tx.purchaseInvoiceItem.update({ where: { id: line.id }, data: { landedShare: line.landedShare, isLandedCost: line.isLandedCost, accrualReversed: line.accrualReversed } });
      }
      await tx.purchaseUpgradeHold.update({
        where: { purchaseInvoiceId_source: { purchaseInvoiceId: item.entityId, source: SOURCE_OF[kindOfItem(item)] } }, data: { decidedAt: null, decision: null, runId: null },
      });
    },
  },
};
