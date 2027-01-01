// Goods of a Customer processed for them (titipan maklon) that an installation kept on an item of its own and sent back
// on Surat Jalan at Rp 0 before version 5 (owner decision 21). The owner names the items
// and their Customer in a file (--items, the format of prisma/pre-upgrade/lib/zeroNotes.mjs); per item:
//
//   ITEM-<itemId>  repair  convert-to-consignment  apply (default) | skip
//       The item becomes the Customer's consignment item as rule 21 has it: a variant of a new own base item
//       (`<code>-DASAR`, same unit, account and VAT status, no stock), owner = the first Customer named for it. Its
//       stock, average and history stay on it. Its Surat Jalan at Rp 0 to the Customers named for it become
//       consignment returns: no price needed, no accrual (NotBillable when not billed), no cost journal (a note whose
//       cost was never posted is marked ZERO; `value_out_unbilled` shows what left the value book without a journal,
//       which e11-inventory-gl-align settles). Journals, stock and balances are not touched.
//            review                             the item or a Customer cannot be found, the item is another
//                                               Customer's already, or a note of it carries a month-end accrual
//   DO-<noteId>    review  leave   a Rp 0 note of such an item to a Customer the file does not name, or one sold at a price
//   SO-<orderId>   review  leave   an open Sales Order of such an item: close its rest, goods of a Customer are not sold
//
// Runbook stage R5, before e12-delivery-cost-transition.
import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { consignmentVariantName } from '../consignmentVariant';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { ApprovedRow } from './repairApproval';
import type { RepairRunContext, RepairStep } from './repairBatch';
import type { UndoHandlers } from './repairUndo';
import { rowFingerprint, type RepairPlanRow, type Tx } from './repairPlan';

export const CONSIGNMENT_CONVERSION_SCRIPT = 'e12-consignment-conversion';
const FREE = 'gratis';
const BASE_SUFFIX = '-DASAR';

/** One line of the owner's file: an item code and the Customer whose goods it holds. */
export interface OwnerItem {
  code: string;
  owner: string;
}

/** The owner's file; lines marked `gratis` are not goods of a Customer and are left out. */
export function parseOwnerItems(text: string): OwnerItem[] {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#')).flatMap((line, n) => {
    const [code, owner, ...rest] = line.split(';').map((p) => p.trim());
    if (!code || !owner || rest.length > 0) throw new Error(`items file line ${n + 1}: write "<item code>;<Customer name>" or "<item code>;${FREE}"`);
    return owner.toLowerCase() === FREE ? [] : [{ code, owner }];
  });
}

export const readOwnerItemsFile = (path: string | undefined): OwnerItem[] => {
  if (!path) throw new Error(`${CONSIGNMENT_CONVERSION_SCRIPT} needs --items <file>: the items the owner names as goods of a Customer`);
  return parseOwnerItems(readFileSync(path, 'utf8'));
};

interface Party { id: string; name: string }

interface NoteFacts {
  id: string;
  doNumber: string;
  date: Date;
  partyId: string;
  party: string;
  billingStatus: string;
  costPostedBy: string | null;
  free: boolean;
  /** Every stock line of the note is an item named for this Customer. */
  onlyNamed: boolean;
  valueOut: Prisma.Decimal;
  accrued: boolean;
}

interface Candidate {
  item: { id: string; code: string; name: string; consignmentOwnerId: string | null; currentStock: Prisma.Decimal; unit: string } | null;
  code: string;
  owners: (Party | { missing: string })[];
  notes: NoteFacts[];
}

const isParty = (p: Party | { missing: string }): p is Party => 'id' in p;

async function findCustomer(tx: Tx, name: string): Promise<Party | { missing: string }> {
  const rows = await tx.party.findMany({ where: { name: { equals: name, mode: 'insensitive' }, partyType: { in: ['Customer', 'Both'] } }, select: { id: true, name: true } });
  return rows.length === 1 ? rows[0] : { missing: `${name} (${rows.length === 0 ? 'no such Customer' : 'more than one'})` };
}

/** Submitted sales notes with a line of the item, and whether each went at Rp 0. */
async function notesOf(tx: Tx, itemId: string, named: ReadonlyMap<string, ReadonlySet<string>>): Promise<NoteFacts[]> {
  const rows = await tx.$queryRaw<Array<{
    id: string; do_number: string; date: Date; party_id: string; party: string; billing_status: string; cost_posted_by: string | null;
    free: boolean; item_ids: string[]; value_out: Prisma.Decimal; accrued: boolean;
  }>>`
    SELECT n.id, n.do_number, n.date, n.party_id, p.name AS party, n.billing_status, n.cost_posted_by,
           bool_and(l.inventory_item_id IS NULL OR
             (o.id IS NOT NULL AND o.rate * (100 - o.discount) = 0)
             OR (o.id IS NULL AND COALESCE(l.price * (100 - COALESCE(l.price_discount, 0)), 0) = 0
                 AND NOT EXISTS (SELECT 1 FROM sales_invoice_items s JOIN sales_invoices v ON v.id = s.sales_invoice_id
                                  WHERE s.delivery_order_item_id = l.id AND v.status::text NOT IN ('Draft', 'Cancelled') AND v.grand_total > 0))) AS free,
           array_agg(DISTINCT l.inventory_item_id) FILTER (WHERE l.inventory_item_id IS NOT NULL) AS item_ids,
           COALESCE((SELECT -SUM(m.value_delta) FROM stock_movements m WHERE m.reference_type = 'DeliveryOrder' AND m.reference_id = n.id
                      AND NOT m.is_cancelled AND m.journal_entry_id IS NULL AND n.cost_posted_by IS NULL), 0) AS value_out,
           EXISTS (SELECT 1 FROM delivery_accruals a WHERE a.delivery_order_id = n.id AND a.status = 'Active') AS accrued
      FROM delivery_orders n
      JOIN parties p ON p.id = n.party_id
      JOIN delivery_order_items l ON l.delivery_order_id = n.id
      LEFT JOIN sales_order_items o ON o.id = l.sales_order_item_id
     WHERE n.status = 'Submitted' AND n.note_type = 'SALES'
       AND EXISTS (SELECT 1 FROM delivery_order_items x WHERE x.delivery_order_id = n.id AND x.inventory_item_id = ${itemId})
     GROUP BY n.id, p.name
     ORDER BY n.date, n.do_number`;
  return rows.map((r) => ({
    id: r.id, doNumber: r.do_number, date: r.date, partyId: r.party_id, party: r.party, billingStatus: r.billing_status, costPostedBy: r.cost_posted_by,
    free: r.free, onlyNamed: r.item_ids.every((id) => named.get(r.party_id)?.has(id) ?? false),
    valueOut: new Prisma.Decimal(r.value_out), accrued: r.accrued,
  }));
}

async function candidates(tx: Tx, entries: readonly OwnerItem[]): Promise<Candidate[]> {
  const codes = [...new Set(entries.map((e) => e.code))];
  const items = await tx.inventoryItem.findMany({
    where: { code: { in: codes } }, select: { id: true, code: true, name: true, consignmentOwnerId: true, currentStock: true, unit: true },
  });
  const owners = new Map<string, Party | { missing: string }>();
  for (const e of entries) if (!owners.has(e.owner.toLowerCase())) owners.set(e.owner.toLowerCase(), await findCustomer(tx, e.owner));
  // Customer id -> item ids named for them: a note converts only when all its goods are named for its Customer.
  const named = new Map<string, Set<string>>();
  for (const e of entries) {
    const owner = owners.get(e.owner.toLowerCase())!;
    const item = items.find((i) => i.code === e.code);
    if (isParty(owner) && item) named.set(owner.id, new Set([...(named.get(owner.id) ?? []), item.id]));
  }
  const out: Candidate[] = [];
  for (const code of codes) {
    const item = items.find((i) => i.code === code) ?? null;
    const its = entries.filter((e) => e.code === code).map((e) => owners.get(e.owner.toLowerCase())!);
    out.push({ item, code, owners: its, notes: item ? await notesOf(tx, item.id, named) : [] });
  }
  return out;
}

const converts = (c: Candidate) => (n: NoteFacts): boolean => n.free && n.onlyNamed && c.owners.some((o) => isParty(o) && o.id === n.partyId);

function problemOf(c: Candidate): string | null {
  if (!c.item) return `no item has the code "${c.code}"`;
  const missing = c.owners.filter((o) => !isParty(o)).map((o) => (o as { missing: string }).missing);
  if (missing.length > 0) return `Customer not found: ${missing.join(', ')}`;
  const first = c.owners[0] as Party;
  if (c.item.consignmentOwnerId && c.item.consignmentOwnerId !== first.id) return 'the item holds goods of another Customer already';
  const accrued = c.notes.filter((n) => converts(c)(n) && n.accrued).map((n) => n.doNumber);
  if (accrued.length > 0) return `month-end accrual stands on ${accrued.join(', ')}: take the month's accrual back first`;
  return null;
}

const money = (d: Prisma.Decimal): string => d.toFixed(2);

function itemRow(c: Candidate, today: string): RepairPlanRow {
  const problem = problemOf(c);
  const converting = c.item ? c.notes.filter(converts(c)) : [];
  const owners = c.owners.filter(isParty);
  const done = !problem && c.item!.consignmentOwnerId !== null && converting.length === 0;
  const cls = problem ? 'review' : done ? 'handled-elsewhere' : 'repair';
  const facts = [c.code, c.item?.id ?? null, c.item?.consignmentOwnerId ?? null, owners.map((o) => o.id),
    converting.map((n) => [n.id, n.billingStatus, n.costPostedBy, n.accrued]), problem];
  const december = converting.filter((n) => businessDayOf(n.date).slice(5, 7) === '12').length;
  const unbilled = converting.filter((n) => n.billingStatus === 'Unbilled');
  return {
    key: c.item ? `ITEM-${c.item.id}` : `CODE-${Buffer.from(c.code).toString('hex')}`, cls, action: 'convert-to-consignment',
    cause: problem ? 'cannot-convert' : done ? 'converted' : 'owner-named',
    fingerprint: rowFingerprint(cls, 'convert-to-consignment', facts),
    fiscalYear: null, yearClosed: false, originFiscalYear: null, originClosed: false, amount: null,
    detail: {
      document: c.item ? `${c.item.code} ${c.item.name}` : c.code, date: today, accounts: null, party: owners[0]?.name ?? null,
      other_customers: owners.slice(1).map((o) => o.name).join(', ') || null, stock: c.item ? `${c.item.currentStock.toFixed(3)} ${c.item.unit}` : null,
      base_item: c.item ? `${c.item.code}${BASE_SUFFIX}` : null, notes_to_return: converting.length, notes_in_december: december,
      notes_unbilled: unbilled.length, value_out_unbilled: money(unbilled.reduce((s, n) => s.plus(n.valueOut), new Prisma.Decimal(0))),
      note: problem ?? (done ? 'converted already' : 'goods of the Customer: the item becomes theirs and its Rp 0 notes consignment returns'),
    },
  };
}

function noteRows(c: Candidate): RepairPlanRow[] {
  if (!c.item || problemOf(c)) return [];
  return c.notes.filter((n) => !converts(c)(n)).map((n) => {
    const namedHere = c.owners.some((o) => isParty(o) && o.id === n.partyId);
    const cause = !n.free ? 'sold-at-a-price' : !namedHere ? 'other-customer' : 'with-other-goods';
    const note = {
      'sold-at-a-price': 'sold at a price: stays a sale',
      'other-customer': 'Rp 0 to a Customer the file does not name for this item: name them, or it stays a sale at Rp 0',
      'with-other-goods': 'the note also carries goods not named for this Customer: stays a sale',
    }[cause];
    return {
      key: `DO-${n.id}`, cls: 'review', action: 'leave', cause, fingerprint: rowFingerprint('review', 'leave', [n.id, cause]),
      fiscalYear: null, yearClosed: false, originFiscalYear: null, originClosed: false, amount: null,
      detail: { document: n.doNumber, date: businessDayOf(n.date), accounts: null, party: n.party, item: c.item!.code, note },
    };
  });
}

async function orderRows(tx: Tx, c: Candidate): Promise<RepairPlanRow[]> {
  if (!c.item || problemOf(c)) return [];
  const orders = await tx.salesOrder.findMany({
    where: { status: { notIn: ['Cancelled', 'FullyDelivered'] }, items: { some: { inventoryItemId: c.item.id } } },
    select: { id: true, soNumber: true, date: true, customer: { select: { name: true } } }, orderBy: { soNumber: 'asc' },
  });
  return orders.map((o) => ({
    key: `SO-${o.id}-${c.item!.id}`, cls: 'review', action: 'leave', cause: 'open-order', fingerprint: rowFingerprint('review', 'leave', [o.id, c.item!.id]),
    fiscalYear: null, yearClosed: false, originFiscalYear: null, originClosed: false, amount: null,
    detail: { document: o.soNumber, date: businessDayOf(o.date), accounts: null, party: o.customer.name, item: c.item!.code, note: 'open Sales Order of goods of a Customer: close its rest; their return goes on a consignment return note' },
  }));
}

/** Every row of the conversion for the owner's items. Reads only, without locks. */
export async function planConsignmentConversion(tx: Tx, entries: readonly OwnerItem[], now: Date): Promise<RepairPlanRow[]> {
  const rows: RepairPlanRow[] = [];
  for (const c of await candidates(tx, entries)) rows.push(itemRow(c, businessDayOf(now)), ...noteRows(c), ...(await orderRows(tx, c)));
  return rows;
}

interface ConversionState {
  item: { id: string; name: string; baseItemId: string | null; consignmentOwnerId: string | null };
  notes: Array<{ id: string; noteType: string; billingStatus: string; costPostedBy: string | null }>;
}

async function stateOf(tx: Tx, itemId: string, noteIds: readonly string[]): Promise<ConversionState> {
  const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: itemId }, select: { id: true, name: true, baseItemId: true, consignmentOwnerId: true } });
  const notes = await tx.deliveryOrder.findMany({ where: { id: { in: [...noteIds] } }, orderBy: { id: 'asc' }, select: { id: true, noteType: true, billingStatus: true, costPostedBy: true } });
  return { item, notes };
}

async function freeBaseCode(tx: Tx, code: string): Promise<string> {
  const taken = new Set((await tx.inventoryItem.findMany({ where: { code: { startsWith: `${code}${BASE_SUFFIX}` } }, select: { code: true } })).map((i) => i.code));
  let candidate = `${code}${BASE_SUFFIX}`;
  for (let n = 2; taken.has(candidate); n++) candidate = `${code}${BASE_SUFFIX}${n}`;
  return candidate;
}

async function convert(tx: Tx, c: Candidate): Promise<{ baseItemId: string; noteIds: string[] }> {
  const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: c.item!.id } });
  const owner = c.owners[0] as Party;
  let baseItemId = item.baseItemId;
  if (!baseItemId) {
    const base = await tx.inventoryItem.create({
      data: {
        code: await freeBaseCode(tx, item.code), name: item.name, unit: item.unit, category: item.category, accountId: item.accountId,
        vatStatus: item.vatStatus, isDummy: item.isDummy,
      },
      select: { id: true },
    });
    baseItemId = base.id;
    await tx.inventoryItem.update({ where: { id: item.id }, data: { baseItemId, consignmentOwnerId: owner.id, name: consignmentVariantName(item.name, owner.name) } });
  }
  const notes = c.notes.filter(converts(c));
  const ids = notes.map((n) => n.id);
  await tx.deliveryOrder.updateMany({ where: { id: { in: ids } }, data: { noteType: 'CONSIGNMENT_RETURN' } });
  await tx.deliveryOrder.updateMany({ where: { id: { in: ids }, billingStatus: 'Unbilled' }, data: { billingStatus: 'NotBillable' } });
  await tx.deliveryOrder.updateMany({ where: { id: { in: ids }, costPostedBy: null }, data: { costPostedBy: 'ZERO' } });
  return { baseItemId, noteIds: ids };
}

const itemIdOf = (key: string): string => key.replace(/^ITEM-/, '');

export function consignmentConversionStep(entries: () => readonly OwnerItem[]): RepairStep {
  return {
    ledger: false,
    lock: async (tx, items) => {
      const ids = items.map((i) => itemIdOf(i.row.key)).sort();
      await tx.$queryRaw`SELECT n.id FROM delivery_orders n WHERE n.status = 'Submitted' AND EXISTS (
        SELECT 1 FROM delivery_order_items l WHERE l.delivery_order_id = n.id AND l.inventory_item_id = ANY(${ids}::text[])) ORDER BY n.id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM inventory_items WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
    },
    current: async (tx, items, ctx) => {
      const keys = new Set(items.map((i) => i.row.key));
      return new Map((await planConsignmentConversion(tx, entries(), ctx.now)).filter((r) => keys.has(r.key)).map((r) => [r.key, r.fingerprint]));
    },
    apply: async (tx: Tx, { row }: ApprovedRow, ctx: RepairRunContext) => {
      const itemId = itemIdOf(row.key);
      const c = (await candidates(tx, entries())).find((x) => x.item?.id === itemId);
      if (!c || problemOf(c)) throw new Error(`${row.key}: cannot be converted any more`);
      const noteIds = c.notes.filter(converts(c)).map((n) => n.id);
      const before = await stateOf(tx, itemId, noteIds);
      const { baseItemId } = await convert(tx, c);
      await recordRepairItem(tx, ctx, {
        action: row.action, entityType: 'InventoryItem', entityId: itemId, before, after: await stateOf(tx, itemId, noteIds),
        undo: { kind: 'restore-columns', createdBaseItemId: before.item.baseItemId ? null : baseItemId },
      });
    },
  };
}

/** Undo: the item own again (the base item it got removed while nothing uses it), the notes sales notes again. */
export const consignmentConversionUndo: UndoHandlers = {
  'restore-columns': {
    periods: async () => [],
    lock: async (tx, items) => {
      const ids = [...new Set(items.map((i) => i.entityId))].sort();
      await tx.$queryRaw`SELECT id FROM inventory_items WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
    },
    current: (tx, item: RepairItemRecord) => stateOf(tx, item.entityId, (item.after as ConversionState).notes.map((n) => n.id)),
    undo: async (tx, item) => {
      const before = item.before as ConversionState;
      for (const n of before.notes) {
        await tx.deliveryOrder.update({ where: { id: n.id }, data: { noteType: n.noteType, billingStatus: n.billingStatus, costPostedBy: n.costPostedBy } });
      }
      await tx.inventoryItem.update({ where: { id: before.item.id }, data: { name: before.item.name, baseItemId: before.item.baseItemId, consignmentOwnerId: before.item.consignmentOwnerId } });
      const created = (item.undo as { createdBaseItemId?: unknown } | null)?.createdBaseItemId;
      if (typeof created === 'string' && (await tx.inventoryItem.count({ where: { baseItemId: created } })) === 0) {
        await tx.inventoryItem.delete({ where: { id: created } });
      }
    },
  },
};
