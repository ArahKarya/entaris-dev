/**
 * scripts/repair/e12-consignment-conversion.ts, fixture years 2698 to 2700 (transition year 2699). Data shaped like the
 * real data, invented: one item family (two items) processed for one Customer and sent back on 300
 * Surat Jalan at Rp 0 (Sales Order lines at Rp 0), 12 of them in December, all billed by an Invoice of Rp 0 with the
 * cost posted by it; one more in December without an order, not billed, its cost never posted; two at Rp 0 of the
 * family to another Customer; one sold at a price; and an open Sales Order of the family.
 * Before: the unbilled note stops the month lock (price missing), blocks the year close (cost pending), is on the list
 * of unbilled notes and waits in the transition. The conversion, with the owner's file, makes both items that Customer's consignment
 * items and their notes consignment returns: nothing is needed or posted for them any more, journals, stock and
 * balances stay, the other Customer's and the priced notes are listed and left as sales. Undo brings it all back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import '../../services/closeCheckPlugins';
import { consignmentConversionScript } from '../../scripts/repair/e12-consignment-conversion';
import { parseOwnerItems, type OwnerItem } from '../../services/repair/consignmentConversion';
import { planDeliveryCostTransition } from '../../services/repair/deliveryCostTransition';
import { runCloseChecklist } from '../../services/fiscalYearClose';
import { checkMonthAccrual } from '../../services/revenueAccrual';
import { insertRow } from '../helpers/repairFixture';
import { assertDryRunWritesNothing, assertUndoRestores, runRepairInTx } from '../helpers/repairRun';
import { inTransitionWorld, oldNote, type TransitionWorld } from '../helpers/transitionFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const T = 2699;
const NOTES = 300;
const DECEMBER = 12;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

interface Family {
  items: { id: string; code: string }[];
  other: { id: string; name: string };
  unbilled: { id: string; number: string };
  otherNotes: string[];
  priced: string;
  order: string;
  entries: OwnerItem[];
}

/** A shape real data can have, in invented data; the world's item is the first of the family. */
async function family(tx: Tx, w: TransitionWorld): Promise<Family> {
  const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id }, select: { id: true, code: true, accountId: true } });
  const small = await tx.inventoryItem.create({ data: { code: `${item.code}-10`, name: 'Beras Titipan 10 Kg', unit: 'kg', accountId: item.accountId } });
  const other = await tx.party.create({ data: { name: `Customer Lain ${item.code}`, partyType: 'Customer', isActive: true } });
  const book = { fiscal_year_id: w.fyId, created_by: w.userId, updated_at: 'now', status: 'Submitted' };
  const order = (partyId: string, status: string) => insertRow(tx, 'sales_orders', { ...book, status, so_number: `SO-T-${partyId.slice(0, 6)}-${status}`, date: `${T}-06-01`, party_id: partyId, subtotal: 0, grand_total: 0 });
  const orderLine = (orderId: string, itemId: string, rate: number) => insertRow(tx, 'sales_order_items', { sales_order_id: orderId, inventory_item_id: itemId, item_name: 'Beras', quantity: 100_000, unit: 'kg', rate, amount: 0 });
  const free = await order(w.customer.id, 'FullyDelivered');
  const [free50, free10] = [await orderLine(free, item.id, 0), await orderLine(free, small.id, 0)];
  const invoice = await insertRow(tx, 'sales_invoices', { ...book, status: 'Paid', invoice_number: `SI-T-FREE-${item.code}`, date: `${T}-12-28`, party_id: w.customer.id, grand_total: 0, outstanding: 0 });
  await tx.$executeRaw`
    INSERT INTO delivery_orders (id, do_number, date, party_id, status, invoice_id, sales_order_id, fiscal_year_id, created_by, updated_at, cost_posted_by, billing_status)
    SELECT 'tt-' || ${item.id} || '-' || n, 'SJ-T-' || ${item.code} || '-' || n,
           (CASE WHEN n <= ${DECEMBER} THEN make_date(${T}, 12, 1) + n ELSE make_date(${T}, 6, 1) + (n % 150) END) + time '03:00',
           ${w.customer.id}, 'Submitted', ${invoice}, ${free}, ${w.fyId}, ${w.userId}, now(), 'INVOICE', 'Billed'
      FROM generate_series(1, ${NOTES}) n`;
  await tx.$executeRaw`
    INSERT INTO delivery_order_items (id, delivery_order_id, inventory_item_id, warehouse_id, item_name, quantity, unit, sales_order_item_id, qty_invoiced)
    SELECT 'tti-' || ${item.id} || '-' || n, 'tt-' || ${item.id} || '-' || n, CASE WHEN n % 3 = 0 THEN ${small.id} ELSE ${item.id} END, ${w.warehouseA.id},
           'Beras', 50, 'kg', CASE WHEN n % 3 = 0 THEN ${free10} ELSE ${free50} END, 50
      FROM generate_series(1, ${NOTES}) n`;
  // A note real data can hold: December, no order, not billed, its cost never posted.
  const unbilled = await oldNote(tx, w, `${T}-12-30`, 6);
  // Rp 0 to another Customer, and one sold at a price to the owner.
  const otherOrder = await order(other.id, 'FullyDelivered');
  const otherLine = await orderLine(otherOrder, item.id, 0);
  const priced = await orderLine(await order(w.customer.id, 'Submitted'), item.id, 9000);
  const note = async (partyId: string, line: string, n: string) => {
    const id = await insertRow(tx, 'delivery_orders', { ...book, do_number: `SJ-T-X-${n}-${item.code}`, date: `${T}-07-0${n}`, party_id: partyId, cost_posted_by: 'INVOICE', billing_status: 'Billed' });
    await insertRow(tx, 'delivery_order_items', { delivery_order_id: id, inventory_item_id: item.id, warehouse_id: w.warehouseA.id, item_name: 'Beras', quantity: 5, unit: 'kg', sales_order_item_id: line, qty_invoiced: 5 });
    return id;
  };
  const otherNotes = [await note(other.id, otherLine, '1'), await note(other.id, otherLine, '2')];
  const pricedNote = await note(w.customer.id, priced, '3');
  const customer = await tx.party.findUniqueOrThrow({ where: { id: w.customer.id }, select: { name: true } });
  const entries = parseOwnerItems(`# pemilik\n${item.code};${customer.name}\n${small.code};${customer.name}\nLAIN-1;gratis\n`);
  const openOrder = await tx.salesOrder.findFirstOrThrow({ where: { items: { some: { id: priced } } }, select: { id: true } });
  return { items: [item, small], other, unbilled, otherNotes, priced: pricedNote, order: openOrder.id, entries };
}

const notesOf = (tx: Tx, f: Family) => tx.deliveryOrder.groupBy({
  by: ['noteType', 'billingStatus', 'costPostedBy'], where: { items: { some: { inventoryItemId: { in: f.items.map((i) => i.id) } } } }, _count: true,
  orderBy: [{ noteType: 'asc' }, { billingStatus: 'asc' }, { costPostedBy: 'asc' }],
});

const books = async (tx: Tx) => ({
  ledger: await tx.accountingLedgerEntry.aggregate({ _sum: { debit: true, credit: true }, _count: true }),
  journals: await tx.journalEntry.count(),
  stock: await tx.inventoryItem.aggregate({ _sum: { currentStock: true, stockValue: true } }),
  movements: await tx.stockMovement.count(),
});

/** What stands in the way of the unbilled note: month lock, year close, transition. */
async function waitsFor(tx: Tx, w: TransitionWorld, f: Family): Promise<string[]> {
  const found: string[] = [];
  // The accrual only looks at months that are over: the lock is checked on a day of the year after.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(w.now);
  try {
    if ((await checkMonthAccrual(tx, `${T}-12`)).some((r) => r.deliveryOrderId === f.unbilled.id)) found.push('month-lock');
  } finally {
    vi.useRealTimers();
  }
  const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } });
  const list = await runCloseChecklist(tx, fy);
  for (const check of list.checks) {
    if (check.items.some((i) => i.key.includes(f.unbilled.id))) found.push(check.id);
  }
  if ((await planDeliveryCostTransition(tx, w.now, { deliveryOrderIds: [f.unbilled.id] })).some((r) => r.key.includes(f.unbilled.id))) found.push('transition');
  return found.sort();
}

const script = (f: Family) => consignmentConversionScript(f.entries);
const inWorld = (fn: (tx: Tx, w: TransitionWorld, f: Family) => Promise<void>) => inTransitionWorld(prisma, state, T, async (tx, w) => {
  await tx.companySettings.updateMany({ where: { slug: 'default' }, data: { deliveryAccrualFrom: new Date(`${T}-12-01`) } });
  await fn(tx, w, await family(tx, w));
});

d('consignment conversion of the owner-named items (titipan maklon)', () => {
  it('lists one row per item with the counts, the notes left as sales and the open order, and writes nothing', async () => {
    await inWorld(async (tx, w, f) => {
      expect(await waitsFor(tx, w, f)).toEqual(['do-cost-pending', 'do-uninvoiced', 'month-lock', 'transition']);
      const { plan } = await assertDryRunWritesNothing(script(f), { now: w.now }, tx);
      const row = (key: string) => plan.rows.find((r) => r.key === key);
      expect(row(`ITEM-${f.items[0].id}`)).toMatchObject({
        cls: 'repair', action: 'convert-to-consignment',
        detail: expect.objectContaining({ base_item: `${f.items[0].code}-DASAR`, notes_to_return: 201, notes_in_december: 9, notes_unbilled: 1, value_out_unbilled: '6000.00' }),
      });
      expect(row(`ITEM-${f.items[1].id}`)?.detail).toMatchObject({ notes_to_return: 100, notes_in_december: 4, notes_unbilled: 0 });
      expect(f.otherNotes.map((id) => row(`DO-${id}`)?.cause)).toEqual(['other-customer', 'other-customer']);
      expect(row(`DO-${f.priced}`)?.cause).toBe('sold-at-a-price');
      expect(row(`SO-${f.order}-${f.items[0].id}`)?.cause).toBe('open-order');
    });
  });

  it('makes the items the Customer consignment items and their Rp 0 notes consignment returns: nothing waits, journals and stock stay', async () => {
    await inWorld(async (tx, w, f) => {
      const before = await books(tx);
      const approved = await runRepairInTx(script(f), { mode: 'dry-run', now: w.now }, tx);
      const run = await runRepairInTx(script(f), { mode: 'apply', now: w.now, approved }, tx);
      expect(run.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);

      const items = await tx.inventoryItem.findMany({ where: { id: { in: f.items.map((i) => i.id) } }, include: { baseItem: true } });
      for (const item of items) {
        expect(item.consignmentOwnerId).toBe(w.customer.id);
        expect(item.baseItem).toMatchObject({ code: `${item.code}-DASAR`, consignmentOwnerId: null, unit: item.unit, accountId: item.accountId });
        expect(item.name).toMatch(/\(Titipan: /);
      }
      expect(await notesOf(tx, f)).toEqual([
        { noteType: 'CONSIGNMENT_RETURN', billingStatus: 'Billed', costPostedBy: 'INVOICE', _count: 300 },
        { noteType: 'CONSIGNMENT_RETURN', billingStatus: 'NotBillable', costPostedBy: 'ZERO', _count: 1 },
        { noteType: 'SALES', billingStatus: 'Billed', costPostedBy: 'INVOICE', _count: 3 },
      ]);
      expect(await books(tx)).toEqual(before);
      expect(await waitsFor(tx, w, f)).toEqual([]);

      const again = await runRepairInTx(script(f), { mode: 'dry-run', now: w.now }, tx);
      expect(again.plan.rows.filter((r) => r.key.startsWith('ITEM-')).map((r) => r.cls)).toEqual(['handled-elsewhere', 'handled-elsewhere']);
    });
  });

  it('is taken back whole by an undo', async () => {
    await inWorld(async (tx, w, f) => {
      await assertUndoRestores(script(f), { now: w.now }, tx, async () => ({
        notes: await notesOf(tx, f),
        items: await tx.inventoryItem.findMany({ where: { id: { in: f.items.map((i) => i.id) } }, orderBy: { id: 'asc' }, select: { name: true, baseItemId: true, consignmentOwnerId: true } }),
        bases: await tx.inventoryItem.count({ where: { code: { endsWith: '-DASAR' } } }),
      }));
    });
  });
});
