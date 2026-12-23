// The document sections of the read-only audit of old inventory data (legacyInventoryAudit.ts):
// opening-stock-dupes, opname-revaluation, sjs-linked-short and do-partial-billed.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDay } from '../../utils/periodGuard';
import { opnameRevaluations } from '../inventory/opnameSummary';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { deliveryBillingSql } from './salesPaymentAuditSql';
import { finding, originYears, type LegacyInventoryFinding, type Tx } from './legacyInventoryAuditTypes';

const money = (v: { toString(): string }): string => new Decimal(v.toString()).toFixed(2);

const itemSelect = { select: { code: true, name: true, accountId: true, account: { select: { accountNumber: true } } } } as const;

/** Number of the account an item's stock is on: its own, else the INVENTORY account (one read per run). */
async function accountNumbers(tx: Tx): Promise<(item: { account: { accountNumber: string } | null }) => string | null> {
  const role = await inventoryAccountFor(tx, { accountId: null });
  const account = role ? await tx.account.findUnique({ where: { id: role }, select: { accountNumber: true } }) : null;
  return (item) => item.account?.accountNumber ?? account?.accountNumber ?? null;
}

interface Opening {
  warehouseId: string | null;
  quantity: Prisma.Decimal;
  valueDelta: Prisma.Decimal;
}

/** Why an opening is listed, given the older ones of its item. An import may hold one row per warehouse, so only an exact repeat is called one. */
function openingCause(row: Opening, older: readonly Opening[]): string {
  if (older.length === 0) return 'first-opening';
  if (older.some((o) => o.warehouseId === row.warehouseId && o.quantity.equals(row.quantity) && o.valueDelta.equals(row.valueDelta))) return 'repeated-opening';
  const elsewhere = row.warehouseId !== null && older.every((o) => o.warehouseId !== null && o.warehouseId !== row.warehouseId);
  return elsewhere ? 'opening-other-warehouse' : 'opening-differs';
}

/**
 * E3-R18: the opening balance movements of every item that has more than one active (the old import could
 * run twice). The oldest one is `first-opening`; a later one is `repeated-opening` when an older one has the
 * same warehouse, quantity and value, `opening-other-warehouse` when it is the first in its warehouse (it can
 * be legitimate stock), else `opening-differs`. Which one is wrong is the accountant's call.
 */
export async function openingStockDupes(tx: Tx): Promise<LegacyInventoryFinding[]> {
  const active = { referenceType: 'OpeningBalance', isCancelled: false };
  const items = await tx.stockMovement.groupBy({ by: ['itemId'], where: active, having: { itemId: { _count: { gt: 1 } } } });
  const rows = await tx.stockMovement.findMany({
    where: { ...active, itemId: { in: items.map((i) => i.itemId) } },
    select: {
      id: true, movementNumber: true, date: true, itemId: true, warehouseId: true, quantity: true, valueDelta: true, item: itemSelect,
      warehouse: { select: { name: true } }, journalEntry: { select: { entryNumber: true, status: true } },
    },
    orderBy: [{ item: { code: 'asc' } }, { createdAt: 'asc' }, { movementNumber: 'asc' }],
  });
  const [origin, accountOf] = [await originYears(tx), await accountNumbers(tx)];
  return rows.map((r) => {
    const own = rows.filter((o) => o.itemId === r.itemId);
    const index = own.indexOf(r);
    return finding({
      cause: openingCause(r, own.slice(0, index)), key: r.id, document: r.movementNumber, date: businessDay(r.date), ...origin(r.date),
      account: accountOf(r.item), item: r.item.code, quantity: r.quantity.toString(), amount: money(r.valueDelta),
      detail: `${r.item.name}: opening ${index + 1} of ${own.length}, ${r.warehouse?.name ?? 'no warehouse'}, `
        + `journal ${r.journalEntry ? `${r.journalEntry.entryNumber} ${r.journalEntry.status}` : 'none'}`,
    });
  });
}

/** Counts read per query: each one adds its journal numbers to the filter. */
const OPNAME_BATCH = 200;

/**
 * E3-R12: stock counts made before the value ledger whose active journal revalued stock. The value went
 * into the average without a Revaluation row, so the count can no longer be cancelled.
 */
export async function opnameRevaluation(tx: Tx): Promise<LegacyInventoryFinding[]> {
  const own = await tx.stockMovement.findMany({
    where: { referenceType: 'StockOpname', movementType: 'Revaluation', adjustsMovementId: null, referenceId: { not: null } },
    select: { referenceId: true }, distinct: ['referenceId'],
  });
  const opnames = await tx.stockOpname.findMany({
    where: { status: { not: 'Draft' }, id: { notIn: own.map((r) => r.referenceId as string) } },
    select: { id: true, opnameNumber: true, date: true, status: true }, orderBy: [{ date: 'asc' }, { opnameNumber: 'asc' }],
  });
  const origin = await originYears(tx);
  const out: LegacyInventoryFinding[] = [];
  for (let i = 0; i < opnames.length; i += OPNAME_BATCH) {
    const batch = opnames.slice(i, i + OPNAME_BATCH);
    const values = await opnameRevaluations(tx, batch);
    out.push(...batch.flatMap((o) => {
      const value = values.get(o.id);
      return value === undefined ? [] : [finding({
        cause: 'revaluation-without-movement', key: o.id, document: o.opnameNumber, date: businessDay(o.date), ...origin(o.date), amount: money(value),
        detail: `${o.status} count: its journal moved the inventory value by ${money(value)} without a Revaluation row`,
      })];
    }));
  }
  return out;
}

interface LinkedNoteRow {
  delivery_order_id: string;
  item_id: string | null;
  item: string;
  unit: string;
  numbers: string;
  first_date: Date;
  do_number: string;
  do_status: string;
  party: string | null;
  sent: string;
  delivered: string | null;
  other_units: string | null;
}

/**
 * E3-R20: temporary notes linked to a Surat Jalan that delivers less than they sent, per item and unit over
 * all notes of that Surat Jalan. Quantities in different units are not compared (`linked-unit-differs`).
 */
export async function sjsLinkedShort(tx: Tx): Promise<LegacyInventoryFinding[]> {
  const unit = (t: string) => Prisma.raw(`lower(btrim(${t}.unit))`);
  const rows = await tx.$queryRaw<LinkedNoteRow[]>`
    WITH sent AS (
      SELECT t.delivery_order_id, i.inventory_item_id AS item_id, MIN(i.item_name) AS item, ${unit('i')} AS unit, SUM(i.quantity) AS qty,
             string_agg(DISTINCT t.number, ', ') AS numbers, MIN(t.date) AS first_date
        FROM temporary_delivery_notes t JOIN temporary_delivery_note_items i ON i.temporary_delivery_note_id = t.id
       WHERE t.status = 'Linked'
       GROUP BY t.delivery_order_id, i.inventory_item_id, ${unit('i')}
    ), delivered AS (
      SELECT d.delivery_order_id, d.inventory_item_id AS item_id, ${unit('d')} AS unit, SUM(d.quantity) AS qty
        FROM delivery_order_items d JOIN delivery_orders o ON o.id = d.delivery_order_id AND o.status::text <> 'Cancelled'
       GROUP BY d.delivery_order_id, d.inventory_item_id, ${unit('d')}
    )
    SELECT s.delivery_order_id, s.item_id, COALESCE(it.code || ' ' || it.name, s.item) AS item, s.unit, s.numbers, s.first_date, o.do_number,
           o.status::text AS do_status, p.name AS party, s.qty::text AS sent, d.qty::text AS delivered,
           (SELECT string_agg(x.qty || ' ' || x.unit, ', ' ORDER BY x.unit) FROM delivered x
             WHERE x.delivery_order_id = s.delivery_order_id AND x.item_id = s.item_id AND x.unit <> s.unit) AS other_units
      FROM sent s
      JOIN delivery_orders o ON o.id = s.delivery_order_id
      LEFT JOIN delivered d ON d.delivery_order_id = s.delivery_order_id AND d.item_id = s.item_id AND d.unit = s.unit
      LEFT JOIN inventory_items it ON it.id = s.item_id
      LEFT JOIN parties p ON p.id = o.party_id
     WHERE COALESCE(d.qty, 0) < s.qty
     ORDER BY s.first_date, o.do_number, item, s.unit`;
  const origin = await originYears(tx);
  return rows.map((r) => {
    const delivered = r.delivered ?? '0';
    const cause = r.delivered !== null ? 'linked-short' : r.other_units ? 'linked-unit-differs' : 'linked-item-missing';
    return finding({
      cause, key: `${r.delivery_order_id}:${r.item_id ?? r.item}:${r.unit}`, document: r.numbers, date: businessDay(r.first_date), ...origin(r.first_date),
      item: r.item, party: r.party, quantity: cause === 'linked-unit-differs' ? null : new Decimal(r.sent).minus(delivered).toString(),
      detail: `sent ${r.sent} ${r.unit}, ${r.do_number} (${r.do_status}) delivers ${delivered} ${r.unit}${r.other_units ? ` and ${r.other_units}` : ''}`,
    });
  });
}

/**
 * Lines of a billed Surat Jalan no invoice line picked up (the detection is delivery-billing of the sales
 * audit), with the value their Out movement took from the value book: no COGS was posted for it, so the
 * ledger still holds it (open question #10). Notes made from an invoice are listed apart: their stock-out is
 * the invoice's own.
 */
export async function partiallyBilledDeliveries(tx: Tx): Promise<LegacyInventoryFinding[]> {
  const detected = await tx.$queryRaw<{ key: string; cause: string }[]>(deliveryBillingSql());
  const lines = await tx.deliveryOrderItem.findMany({
    where: { id: { in: detected.filter((r) => r.cause === 'invoiced-line-unbilled').map((r) => r.key) } },
    select: {
      id: true, itemName: true, quantity: true, unit: true, inventoryItem: itemSelect,
      stockMovement: { select: { movementNumber: true, valueDelta: true, isCancelled: true, referenceType: true, journalEntryId: true } },
      deliveryOrder: {
        select: {
          doNumber: true, date: true, customer: { select: { name: true } }, fiscalYear: { select: { name: true, isClosed: true } },
          invoice: { select: { invoiceNumber: true, status: true, date: true } },
        },
      },
    },
    orderBy: [{ deliveryOrder: { date: 'asc' } }, { deliveryOrder: { doNumber: 'asc' } }, { id: 'asc' }],
  });
  const [origin, accountOf] = [await originYears(tx), await accountNumbers(tx)];
  return lines.map((l) => {
    const { deliveryOrder: note, stockMovement: out } = l;
    const live = out && !out.isCancelled ? out : null;
    const cause = live?.referenceType === 'SalesInvoice' ? 'from-invoice-note' : live ? 'line-unbilled' : 'line-unbilled-without-movement';
    const dated = origin(note.date);
    return finding({
      cause, key: l.id, document: note.doNumber, date: businessDay(note.date),
      fiscalYear: note.fiscalYear.name, yearClosed: note.fiscalYear.isClosed || dated.yearClosed === true,
      account: l.inventoryItem && accountOf(l.inventoryItem), item: l.inventoryItem?.code ?? l.itemName, party: note.customer.name,
      quantity: l.quantity.toString(), amount: live ? money(live.valueDelta.negated()) : null,
      detail: `${l.itemName} ${l.quantity} ${l.unit}; note billed on ${note.invoice?.invoiceNumber ?? '-'} (${note.invoice?.status ?? '-'}`
        + `${note.invoice ? `, ${businessDay(note.invoice.date)}` : ''}); movement ${live?.movementNumber ?? 'none'}`
        + (live?.journalEntryId ? ', with a journal of its own' : '')
        + (dated.fiscalYear === note.fiscalYear.name ? '' : `; its date is in ${dated.fiscalYear ?? 'no fiscal year'}`),
    });
  });
}
