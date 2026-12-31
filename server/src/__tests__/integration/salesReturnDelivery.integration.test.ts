/**
 * Returns of goods that are not billed yet (step 12, rule 28 and plan section 1.3 rule 2): each note type gets its
 * own account back, goods given away with their PPN; quantities, cents, refusals, cancel, approval and the
 * screens. Rollback transactions, fiscal year 2691.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, inSavepoint, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/approvalNotice', () => ({ notifyApprovers: vi.fn(), notifyRequester: vi.fn() }));

import router from '../../routes/salesReturns';
import { createCapUser } from '../helpers/rbacFixture';
import { expectBookInLedger, inCostWorld, refusalOf, type CostWorld } from '../helpers/deliveryCostWorld';
import { addItem, bookOf, deliver, glBalance, invoiceDelivery, receiveStock } from '../helpers/salesFlowFixture';
import { legacyJournal } from '../helpers/repairFixture';
import { partlyBilledNote, v425Note } from '../helpers/v425SalesFixture';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { cancelDeliveryOrderInTx } from '../../services/deliveryOrderCancel';
import { DO_IN_USE, DO_RELEASED } from '../../services/deliveryOrderRules';
import { DELIVERY_BILLING_OLD_REST } from '../../services/deliveryOrderBilling';
import { DO_COST_PENDING, type NoteType } from '../../services/deliveryCost';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { cancelSalesReturnInTx } from '../../services/salesReturnCancel';
import { SALES_RETURN_BEFORE_DELIVERY, SALES_RETURN_EXCEEDS_OPEN } from '../../services/salesReturnDeliveryPlan';
import { SALES_RETURN_DUPLICATE_LINE } from '../../services/salesReturnPlan';
import { postedSalesCost } from '../../services/reports/postedSalesCost';
import { salesReturnApprovalView } from '../../services/salesReturnApprovalView';
import { decideApproval } from '../../services/approvalDecision';
import { invalidatePermissionCache } from '../../services/permissionService';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2691;
const IN_DAY = `${Y}-03-01`;
const DAY = `${Y}-03-10`;
const LATER = `${Y}-04-03`;

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

const inWorld = (fn: (tx: Tx, w: CostWorld) => Promise<void>, opts: { nextYear?: boolean } = {}) => inCostWorld(prisma, Y, async (tx, w) => {
  state.tx = tx;
  try {
    await fn(tx, w);
  } finally {
    state.tx = null;
    invalidatePermissionCache();
  }
}, opts);
const stock = (tx: Tx, w: CostWorld, qty: number, avg: number) => receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty, avg, day: IN_DAY });
const note = (tx: Tx, w: CostWorld, noteType: NoteType, qty: number) => submitDeliveryOrderInTx(tx, {
  date: DAY, partyId: w.customer.id, noteType,
  items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: qty, unit: 'kg' }],
}, w.userId);
type Note = { id: string; items: { id: string }[] };
type LineMore = { restock?: boolean; warehouseId?: string };
const bodyOf = (sj: Note, qty: number, more: { date?: string } & LineMore = {}) => {
  const { date = LATER, ...line } = more;
  return { deliveryOrderId: sj.id, date, items: [{ deliveryOrderItemId: sj.items[0].id, quantity: qty, ...line }] };
};
const giveBack = async (tx: Tx, w: CostWorld, sj: Note, qty: number, more: { date?: string } & LineMore = {}) => (await submitSalesReturnInTx(tx, bodyOf(sj, qty, more), w.userId))!;
const addAccount = async (tx: Tx, name: string, rootType: 'ASSET' | 'REVENUE') =>
  (await tx.account.create({ data: { name: `IT ${name}`, accountNumber: `IT-RD-${name}`, accountType: rootType, rootType } })).id;
const lineOf = (tx: Tx, sj: Note) => tx.deliveryOrderItem.findUniqueOrThrow({ where: { id: sj.items[0].id } });
const statusOf = async (tx: Tx, sj: Note) => (await tx.deliveryOrder.findUniqueOrThrow({ where: { id: sj.id } })).billingStatus;

/** Debit less credit per account of the active journals of a return. */
async function journalOf(tx: Tx, returnNumber: string) {
  const journals = await tx.journalEntry.findMany({ where: { entryNumber: { in: [`JV-${returnNumber}`, `JV-COGS-${returnNumber}`] }, status: 'Submitted' }, include: { items: true } });
  const net = new Map<string, number>();
  for (const l of journals.flatMap((j) => j.items)) net.set(l.accountId, (net.get(l.accountId) ?? 0) + Number(l.debit) - Number(l.credit));
  return { numbers: journals.map((j) => j.entryNumber), days: journals.map((j) => j.date.toISOString().slice(0, 10)), net: Object.fromEntries(net) };
}

async function lockBooks(tx: Tx, until: string) {
  await tx.periodLock.deleteMany({});
  await tx.periodLock.create({ data: { lockDate: new Date(until) } as never });
}

/** The world's item is taxable and the company PKP at 11%. */
async function makePkp(tx: Tx, w: CostWorld) {
  await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: 'TAXABLE' } });
  const settings = await tx.companySettings.findFirst({ select: { id: true } });
  const data = { taxStatus: 'PKP' as const, pkpSince: new Date(`${Y}-01-01`), pkpUntil: null, defaultVatPct: 11 };
  if (settings) await tx.companySettings.update({ where: { id: settings.id }, data });
  else await tx.companySettings.create({ data: { name: 'IT', ...data } as never });
}

d('return of a Surat Jalan that is not billed yet', () => {
  it('each type gets its own account back on the return date, without 4.3 or receivable', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 6000);
    const accounts: [NoteType, string, string][] = [
      ['SALES', w.accounts.cogs.id, 'JV-COGS-'], ['SAMPLE', w.sample, 'JV-'], ['DONATION', w.donation, 'JV-'], ['REPLACEMENT', w.replacement, 'JV-'],
    ];
    for (const [type, account, prefix] of accounts) {
      const sj = await note(tx, w, type, 10);
      const ret = await giveBack(tx, w, sj, 4);
      expect(ret).toMatchObject({ deliveryOrderId: sj.id, salesInvoiceId: null });
      expect([ret.totalReturn, ret.arReducedAmount, ret.creditCreatedAmount].map(Number)).toEqual([0, 0, 0]);
      expect(await journalOf(tx, ret.returnNumber), type).toEqual({
        numbers: [`${prefix}${ret.returnNumber}`], days: [LATER], net: { [w.accounts.inventory.id]: 24_000, [account]: -24_000 },
      });
      expect((await glBalance(tx, account)).toNumber()).toBe(36_000);
      expect(Number((await lineOf(tx, sj)).qtyReturnedUnbilled)).toBe(4);
      expect(await statusOf(tx, sj)).toBe(type === 'SALES' ? 'Unbilled' : 'NotBillable');
      await expectBookInLedger(tx, w);
    }
  }));

  it('a consignment return gives HPP back', () => inWorld(async (tx, w) => {
    await stock(tx, w, 10, 100);
    const base = await addItem(tx, 'BASIS', w.accounts.inventory.id);
    await tx.$executeRaw`UPDATE inventory_items SET consignment_owner_id = ${w.customer.id}, base_item_id = ${base.id} WHERE id = ${w.item.id}`;
    const ret = await giveBack(tx, w, await note(tx, w, 'CONSIGNMENT_RETURN', 4), 1);
    expect((await journalOf(tx, ret.returnNumber)).net).toEqual({ [w.accounts.inventory.id]: 100, [w.accounts.cogs.id]: -100 });
  }));

  it('goods given away bring their PPN back: a sample of 200.000 and 22.000, in parts to the last cent', () => inWorld(async (tx, w) => {
    await makePkp(tx, w);
    await stock(tx, w, 3, 66_666.67);
    const sj = await note(tx, w, 'SAMPLE', 3);
    const given = (await glBalance(tx, w.sample)).toNumber();
    const vat = Number((await lineOf(tx, sj)).vatAmount);
    expect(vat).toBe(22_000);
    const first = await giveBack(tx, w, sj, 1);
    const third = Math.round((vat / 3) * 100) / 100;
    expect((await journalOf(tx, first.returnNumber)).net).toEqual({
      [w.accounts.inventory.id]: 66_666.67, [w.taxOutput]: third, [w.sample]: -(66_666.67 + third),
    });
    expect(Number(first.taxAmount)).toBe(third);
    await giveBack(tx, w, sj, 1);
    await giveBack(tx, w, sj, 1);
    expect(given).toBeGreaterThan(0);
    expect([await glBalance(tx, w.sample), await glBalance(tx, w.taxOutput)].map(Number)).toEqual([0, 0]);
    await expectBookInLedger(tx, w);
  }));

  it('damaged goods stay out of stock and their cost stays; the PPN of a sample still comes back', () => inWorld(async (tx, w) => {
    await makePkp(tx, w);
    await stock(tx, w, 100, 1000);
    const [sale, sample] = [await note(tx, w, 'SALES', 10), await note(tx, w, 'SAMPLE', 10)];
    const before = await bookOf(tx, w.item.id);
    const damaged = await giveBack(tx, w, sale, 4, { restock: false });
    expect((await journalOf(tx, damaged.returnNumber)).numbers).toEqual([]);
    const given = await giveBack(tx, w, sample, 5, { restock: false });
    expect((await journalOf(tx, given.returnNumber)).net).toEqual({ [w.taxOutput]: 550, [w.sample]: -550 });
    expect(await bookOf(tx, w.item.id)).toEqual(before);
    expect(Number((await lineOf(tx, sale)).qtyReturnedUnbilled)).toBe(4);
  }));

  it('returns only what is left of the line, and an Invoice then bills only the rest', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const sj = await deliver(tx, w, DAY, [{ qty: 100 }]);
    await invoiceDelivery(tx, w, DAY, sj, { rate: 2000, qty: 60 });
    expect(await refusalOf(tx, () => giveBack(tx, w, sj, 41))).toMatchObject({ code: SALES_RETURN_EXCEEDS_OPEN, message: expect.stringContaining('(40)') });
    await giveBack(tx, w, sj, 10);
    expect(await statusOf(tx, sj)).toBe('Partial');
    await expect(inSavepoint(tx, () => invoiceDelivery(tx, w, LATER, sj, { rate: 2000, qty: 31 }))).rejects.toThrow();
    await invoiceDelivery(tx, w, LATER, sj, { rate: 2000, qty: 30 });
    expect(await statusOf(tx, sj)).toBe('Billed');
    expect((await glBalance(tx, w.accounts.cogs.id)).toNumber()).toBe(90_000);
    await expectBookInLedger(tx, w);
  }));

  it('a cancel opens the quantity again and voids the journal; a note with a return is not cancelled', () => inWorld(async (tx, w) => {
    await makePkp(tx, w);
    await stock(tx, w, 100, 1000);
    for (const type of ['SALES', 'SAMPLE'] as const) {
      const sj = await note(tx, w, type, 10);
      const ret = await giveBack(tx, w, sj, 10);
      if (type === 'SALES') expect(await statusOf(tx, sj)).toBe('Closed');
      expect(await refusalOf(tx, () => cancelDeliveryOrderInTx(tx, sj.id, w.userId))).toMatchObject({ code: DO_IN_USE });
      await cancelSalesReturnInTx(tx, ret.id, { cancelledById: w.userId, cancelReason: 'salah catat' });
      expect((await journalOf(tx, ret.returnNumber)).numbers).toEqual([]);
      expect(Number((await lineOf(tx, sj)).qtyReturnedUnbilled)).toBe(0);
      expect(await statusOf(tx, sj)).toBe(type === 'SALES' ? 'Unbilled' : 'NotBillable');
      await expectBookInLedger(tx, w);
      await cancelDeliveryOrderInTx(tx, sj.id, w.userId);
      expect((await glBalance(tx, type === 'SALES' ? w.accounts.cogs.id : w.sample)).toNumber()).toBe(0);
    }
    expect((await glBalance(tx, w.taxOutput)).toNumber()).toBe(0);
  }));

  it('refuses a cancelled or released note, a day before the delivery and the same line twice', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const sj = await note(tx, w, 'SALES', 10);
    expect(await refusalOf(tx, () => giveBack(tx, w, sj, 1, { date: `${Y}-03-09` }))).toMatchObject({ code: SALES_RETURN_BEFORE_DELIVERY });
    const twice = bodyOf(sj, 1);
    expect(await refusalOf(tx, () => submitSalesReturnInTx(tx, { ...twice, items: [...twice.items, ...twice.items] }, w.userId))).toMatchObject({ code: SALES_RETURN_DUPLICATE_LINE });
    await tx.deliveryOrder.update({ where: { id: sj.id }, data: { billingStatus: 'NotBillable' } });
    expect(await refusalOf(tx, () => giveBack(tx, w, sj, 1))).toMatchObject({ code: DO_RELEASED });
    await tx.deliveryOrder.update({ where: { id: sj.id }, data: { billingStatus: 'Unbilled' } });
    await cancelDeliveryOrderInTx(tx, sj.id, w.userId);
    expect((await refusalOf(tx, () => giveBack(tx, w, sj, 1))).message).toContain('sudah dibatalkan');
  }));

  it('an old note posts its waiting cost first; refused when its year no longer takes it', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const waiting = async () => {
      const old = await v425Note(tx, { fyId: w.fyId, userId: w.userId }, {
        partyId: w.customer.id, day: DAY, lines: [{ itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 10, unitCost: 1000 }],
      });
      return { id: old.id, items: old.lines };
    };
    const [sj, late] = [await waiting(), await waiting()];
    await giveBack(tx, w, sj, 4);
    expect(await tx.deliveryOrder.findUniqueOrThrow({ where: { id: sj.id } })).toMatchObject({ costPostedBy: 'BILLING', cogsJournalId: expect.any(String) });
    expect((await glBalance(tx, w.accounts.cogs.id)).toNumber()).toBe(6000);
    await lockBooks(tx, `${Y}-12-31`);
    expect(await refusalOf(tx, () => giveBack(tx, w, late, 4, { date: `${Y + 1}-01-08` }))).toMatchObject({ code: DO_COST_PENDING, message: expect.stringContaining('buat retur lagi') });
  }, { nextYear: true }));

  it('the rest of a note that an old Invoice billed in part waits for the decision of the transition', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const [receivable, revenue] = [await addAccount(tx, 'AR', 'ASSET'), await addAccount(tx, 'REV', 'REVENUE')];
    const old = await partlyBilledNote(tx, { fyId: w.fyId, userId: w.userId }, {
      partyId: w.customer.id, day: DAY, itemId: w.item.id, warehouseId: w.warehouseA.id, billedQty: 6, unbilledQty: 4, unitCost: 1000, rate: 2000,
      accounts: { receivable, revenue, cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id },
    });
    expect(await refusalOf(tx, () => giveBack(tx, w, { id: old.deliveryOrderId, items: [{ id: old.unbilledLineId }] }, 1))).toMatchObject({ code: DELIVERY_BILLING_OLD_REST });
  }));

  it('the rest of such a note goes back to the account the transition gave its cost, not to HPP', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const [receivable, revenue] = [await addAccount(tx, 'AR', 'ASSET'), await addAccount(tx, 'REV', 'REVENUE')];
    const old = await partlyBilledNote(tx, { fyId: w.fyId, userId: w.userId }, {
      partyId: w.customer.id, day: DAY, itemId: w.item.id, warehouseId: w.warehouseA.id, billedQty: 6, unbilledQty: 4, unitCost: 1000, rate: 2000,
      accounts: { receivable, revenue, cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id },
    });
    const { id: cogsJournalId } = await legacyJournal(tx, { fyId: w.fyId, userId: w.userId }, {
      day: DAY, entryNumber: 'JV-PERALIHAN-UJI', lines: [{ accountId: w.openingEquity, debit: 4000 }, { accountId: w.accounts.inventory.id, credit: 4000 }],
    });
    await tx.deliveryOrder.update({ where: { id: old.deliveryOrderId }, data: { cogsJournalId } });
    const ret = await giveBack(tx, w, { id: old.deliveryOrderId, items: [{ id: old.unbilledLineId }] }, 1);
    expect((await journalOf(tx, ret.returnNumber)).net).toEqual({ [w.accounts.inventory.id]: 1000, [w.openingEquity]: -1000 });
  }));

  it('goods back into negative stock settle it, and book stays equal to the ledger', () => inWorld(async (tx, w) => {
    await stock(tx, w, 10, 1000);
    const sj = await note(tx, w, 'SALES', 10);
    await submitDeliveryOrderInTx(tx, {
      date: DAY, partyId: w.customer.id, allowNegativeStock: true, negativeStockReason: 'uji stok minus',
      items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 5, unit: 'kg' }],
    } as never, w.userId);
    await giveBack(tx, w, sj, 8);
    await expectBookInLedger(tx, w);
  }));

  it('the cost reports take the return of a sale off HPP, not that of a sample', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    await giveBack(tx, w, await note(tx, w, 'SALES', 10), 4);
    await giveBack(tx, w, await note(tx, w, 'SAMPLE', 10), 4);
    const cost = await postedSalesCost(tx, { gte: new Date(`${Y}-01-01`), lt: new Date(`${Y + 1}-01-01`) });
    const item = cost.items.find((i) => i.itemId === w.item.id)!;
    expect([item.salesCogs, item.returnCogs, item.returnRevenue, item.returnedQty].map(Number)).toEqual([10_000, 4000, 0, 0]);
    expect(cost.gl.total.toNumber()).toBe(6000);
  }));
});

d('screens and approval', () => {
  it('lists the notes with something left, their lines, the preview and the saved return', () => inWorld(async (tx, w) => {
    await makePkp(tx, w);
    await stock(tx, w, 100, 1000);
    const [sale, sample, done] = [await note(tx, w, 'SALES', 10), await note(tx, w, 'SAMPLE', 10), await note(tx, w, 'DONATION', 5)];
    await giveBack(tx, w, done, 5);
    const user = await createCapUser(tx, ['approval.bypass'], { perms: { sales_return: 'edit' } });
    const customer = await tx.party.findUniqueOrThrow({ where: { id: w.customer.id } });
    const ask = async (method: 'get' | 'post', path: string, more: object = {}) => callRoute(router, method, path, { ...user, ...more });

    const found = (await ask('get', '/invoices', { query: { source: 'delivery', search: customer.name } })).body;
    expect(found.data.map((r: { number: string; noteType: string }) => [r.number, r.noteType]).sort()).toEqual([[sale.doNumber, 'SALES'], [sample.doNumber, 'SAMPLE']].sort());
    expect(found).toMatchObject({ total: 2, page: 1 });
    expect((await ask('get', '/invoices', { query: { source: 'delivery', search: '%' } })).body.total).toBe(0);

    const eligible = await ask('get', '/eligible-delivery/:deliveryOrderId', { params: { deliveryOrderId: done.id } });
    expect(eligible.body).toMatchObject({ deliveryOrder: { doNumber: done.doNumber, noteType: 'DONATION' }, lines: [{ quantity: 5, alreadyReturned: 5, billed: 0, closed: 0, remaining: 0 }] });
    expect((await ask('get', '/eligible-delivery/:deliveryOrderId', { params: { deliveryOrderId: 'x' } })).status).toBe(404);

    const body = { ...bodyOf(sample, 5), buyerNoteNumber: ' NR-007 ' };
    expect((await ask('post', '/preview', { body })).body).toMatchObject({
      deliveryOrder: { doNumber: sample.doNumber }, freeGoods: true, stockValue: '5000.00', taxAmount: '550.00', lines: [{ stockValue: '5000.00', taxAmount: '550.00' }],
    });
    const saved = await ask('post', '/', { body });
    expect(saved.status).toBe(201);
    const detail = (await ask('get', '/:id', { params: { id: saved.body.id } })).body;
    expect(detail).toMatchObject({ buyerNoteNumber: 'NR-007', salesInvoice: null, deliveryOrder: { doNumber: sample.doNumber }, journal: { entryNumber: `JV-${saved.body.returnNumber}` } });
    const listed = (await ask('get', '/', { query: { search: sample.doNumber } })).body;
    expect(listed.data).toMatchObject([{ returnNumber: saved.body.returnNumber, deliveryOrder: { doNumber: sample.doNumber } }]);
    const ofSale = await ask('post', '/', { body: bodyOf(sale, 1) });
    expect((await ask('get', '/:id', { params: { id: ofSale.body.id } })).body.journal.entryNumber).toBe(`JV-COGS-${ofSale.body.returnNumber}`);
  }));

  it('waits for approval at the cost of the goods, shows them, and posts on approval', () => inWorld(async (tx, w) => {
    await makePkp(tx, w);
    await stock(tx, w, 100, 1000);
    const sj = await note(tx, w, 'SAMPLE', 10);
    const staff = await createCapUser(tx, [], { perms: { sales_return: 'edit' } });
    const asked = await callRoute(router, 'post', '/', { ...staff, body: bodyOf(sj, 5) });
    expect(asked.status).toBe(202);
    const request = await tx.approvalRequest.findUniqueOrThrow({ where: { id: asked.body.request.id } });
    expect(Number(request.amount)).toBe(5550);
    const waiting = (await callRoute(router, 'get', '/', { ...staff, query: { status: 'PendingApproval', search: sj.doNumber } })).body;
    expect(waiting.data).toMatchObject([{ salesInvoice: null, deliveryOrder: { doNumber: sj.doNumber }, customer: { id: w.customer.id }, items: [{ quantity: 5, unit: 'kg' }] }]);
    const reader = await createCapUser(tx, [], { perms: { sales_return: 'view' } });
    expect(await salesReturnApprovalView(tx, request, reader as never)).toMatchObject({
      invoiceNumber: sj.doNumber, deliveryReturn: true, values: null, problem: null, lines: [{ itemName: w.item.name, quantity: 5, restock: true, total: '5550.00' }],
    });
    const manager = await createCapUser(tx, [], { superAdmin: true });
    expect(await decideApproval({ requestId: request.id, action: 'approve', actorUserId: manager.userId })).toMatchObject({ ok: true, status: 'Approved' });
    const posted = await tx.salesReturn.findFirstOrThrow({ where: { deliveryOrderId: sj.id } });
    expect(posted.createdBy).toBe(staff.userId);
    expect((await journalOf(tx, posted.returnNumber)).net[w.sample]).toBe(-5550);
  }));

  it('a return that puts nothing back in stock waits at the VAT it takes back only', () => inWorld(async (tx, w) => {
    await makePkp(tx, w);
    await stock(tx, w, 100, 1000);
    const sj = await note(tx, w, 'SAMPLE', 10);
    const staff = await createCapUser(tx, [], { perms: { sales_return: 'edit' } });
    const asked = await callRoute(router, 'post', '/', { ...staff, body: bodyOf(sj, 5, { restock: false }) });
    expect(asked.status).toBe(202);
    expect(Number((await tx.approvalRequest.findUniqueOrThrow({ where: { id: asked.body.request.id } })).amount)).toBe(550);
  }));
});
