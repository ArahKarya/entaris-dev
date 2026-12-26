/**
 * Integration test: sales documents as the user meets them (UI audit findings 53, 54, 55 and 58).
 * Rollback transaction, fixtures of helpers/salesFlowFixture.ts, fiscal year 2341.
 * - 55: a quotation can be sent, accepted and is not expired by the sweeper on its last valid day;
 *   the day after it is refused and expired.
 * - 53: the form's convert payload adds no Customer; saving the quotation with inquiryId does, and
 *   links the inquiry; a second quotation is refused; the default payload (AIRA) works as before.
 * - 54: a deposit on a proforma of the same quotation counts for the Sales Order; with two active
 *   orders it is reported as shared.
 * - 58: returns that wait for approval (screen and AIRA) are listed with status=PendingApproval, for
 *   whoever may see the request; the detail has the date of the invoice.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import inquiriesRouter from '../../routes/inquiries';
import quotationsRouter from '../../routes/quotations';
import salesOrdersRouter from '../../routes/salesOrders';
import salesReturnsRouter from '../../routes/salesReturns';
import { expireOverdueQuotations } from '../../jobs/quotationSweeper';
import { addDays, businessToday } from '../../utils/businessDate';
import { systemAccounts } from '../../services/systemAccounts';
import { createCapUser } from '../helpers/rbacFixture';
import { createSalesFlowWorld, deliver, invoiceDelivery, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2341;
const DAY = `${Y}-04-15`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

async function inTx(fn: (tx: Tx, w: SalesFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx, await createSalesFlowWorld(tx, Y));
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const line = { itemType: 'product', itemName: 'Beras curah', quantity: 10, unit: 'Kg', rate: 1_350_000 };
let seq = 0;

function quotation(tx: Tx, w: SalesFlowWorld, over: { status?: 'Draft' | 'Sent' | 'Accepted'; validUntil?: string } = {}) {
  return tx.quotation.create({
    data: {
      quotationNumber: `QO-IT-${Y}-${++seq}`, date: new Date(DAY), validUntil: new Date(over.validUntil ?? DAY),
      partyId: w.customer.id, status: over.status ?? 'Draft', subtotal: 13_500_000, grandTotal: 13_500_000,
      fiscalYearId: w.fyId, createdBy: w.userId,
      items: { create: [{ itemName: 'Beras curah', quantity: 10, unit: 'Kg', rate: 1_350_000, amount: 13_500_000 }] },
    },
  });
}

d('55: the last valid day of a quotation', () => {
  const today = businessToday();

  it('sends and accepts it today, and refuses it the day after', () => inTx(async (tx, w) => {
    const q = await quotation(tx, w, { validUntil: today });
    const sent = await callRoute(quotationsRouter, 'patch', '/:id/send', { userId: w.userId, params: { id: q.id } });
    expect(sent).toMatchObject({ status: 200, body: { status: 'Sent' } });
    const accepted = await callRoute(quotationsRouter, 'patch', '/:id/accept', { userId: w.userId, params: { id: q.id } });
    expect(accepted).toMatchObject({ status: 200, body: { status: 'Accepted' } });

    const late = await quotation(tx, w, { validUntil: addDays(today, -1) });
    expect((await callRoute(quotationsRouter, 'patch', '/:id/send', { userId: w.userId, params: { id: late.id } })).status).toBe(400);
    const lateSent = await quotation(tx, w, { validUntil: addDays(today, -1), status: 'Sent' });
    expect((await callRoute(quotationsRouter, 'patch', '/:id/accept', { userId: w.userId, params: { id: lateSent.id } })).status).toBe(400);
  }));

  it('is expired by the sweeper only after that day', () => inTx(async (tx, w) => {
    const open = await quotation(tx, w, { validUntil: today, status: 'Sent' });
    const past = await quotation(tx, w, { validUntil: addDays(today, -1), status: 'Sent' });
    await expireOverdueQuotations();
    expect((await tx.quotation.findUniqueOrThrow({ where: { id: open.id } })).status).toBe('Sent');
    expect((await tx.quotation.findUniqueOrThrow({ where: { id: past.id } })).status).toBe('Expired');
  }));
});

d('53: a quotation from an inquiry', () => {
  const inquiry = (tx: Tx, w: SalesFlowWorld, name: string) => tx.inquiry.create({
    data: {
      inquiryNumber: `INQ-IT-${Y}-${++seq}`, date: new Date(DAY), prospectName: name, prospectPhone: '0812000111',
      itemsText: 'Beras 2 ton', notes: 'Minta harga terbaik', fiscalYearId: w.fyId, createdBy: w.userId,
    },
  });
  const customers = (tx: Tx, name: string) => tx.party.count({ where: { name } });

  it('adds the Customer when the quotation is saved, not before', () => inTx(async (tx, w) => {
    const name = `Prospek IT ${Y}-${++seq}`;
    const inq = await inquiry(tx, w, name);
    const payload = await callRoute(inquiriesRouter, 'get', '/:id/convert-payload', { userId: w.userId, params: { id: inq.id }, query: { createCustomer: 'false' } });
    expect(payload).toMatchObject({ status: 200, body: { partyId: null, partyName: name, itemsText: 'Beras 2 ton' } });
    expect(await customers(tx, name)).toBe(0);

    const body = { date: DAY, validUntil: DAY, inquiryId: inq.id, items: [line] };
    const saved = await callRoute(quotationsRouter, 'post', '/', { userId: w.userId, body });
    expect(saved).toMatchObject({ status: 201, body: { customer: { name, phone: '0812000111', partyType: 'Customer' } } });
    expect(await customers(tx, name)).toBe(1);
    expect(await tx.inquiry.findUniqueOrThrow({ where: { id: inq.id } })).toMatchObject({
      status: 'Dikonversi', quotationId: (saved.body as { id: string }).id, partyId: (saved.body as { partyId: string }).partyId,
    });

    const again = await callRoute(quotationsRouter, 'post', '/', { userId: w.userId, body });
    expect(again).toMatchObject({ status: 400, body: { code: 'INQUIRY_NOT_CONVERTIBLE' } });
  }));

  it('takes the Customer the user chose instead', () => inTx(async (tx, w) => {
    const name = `Prospek IT ${Y}-${++seq}`;
    const inq = await inquiry(tx, w, name);
    const saved = await callRoute(quotationsRouter, 'post', '/', { userId: w.userId, body: { date: DAY, validUntil: DAY, inquiryId: inq.id, partyId: w.customer.id, items: [line] } });
    expect(saved).toMatchObject({ status: 201, body: { partyId: w.customer.id } });
    expect(await customers(tx, name)).toBe(0);
    expect((await tx.inquiry.findUniqueOrThrow({ where: { id: inq.id } })).partyId).toBe(w.customer.id);
  }));

  it('still needs a Customer without an inquiry, and the payload of the AIRA tool still adds one', () => inTx(async (tx, w) => {
    const none = await callRoute(quotationsRouter, 'post', '/', { userId: w.userId, body: { date: DAY, validUntil: DAY, items: [line] } });
    expect(none.status).toBe(400);
    const name = `Prospek IT ${Y}-${++seq}`;
    const inq = await inquiry(tx, w, name);
    const payload = await callRoute(inquiriesRouter, 'get', '/:id/convert-payload', { userId: w.userId, params: { id: inq.id } });
    expect(payload).toMatchObject({ status: 200, body: { partyId: expect.any(String) } });
    expect(await customers(tx, name)).toBe(1);
  }));
});

d('54: a deposit on the proforma of the same quotation', () => {
  it('counts for the Sales Order, and is shared once there are two orders', () => inTx(async (tx, w) => {
    const q = await quotation(tx, w, { status: 'Accepted' });
    const pf = await tx.proformaInvoice.create({
      data: {
        proformaNumber: `PRO-IT-${Y}-${++seq}`, date: new Date(DAY), validUntil: new Date(DAY), partyId: w.customer.id, status: 'Sent',
        quotationId: q.id, subtotal: 13_500_000, grandTotal: 13_500_000, requestedAmount: 5_000_000, fiscalYearId: w.fyId, createdBy: w.userId,
      },
    });
    await tx.payment.create({
      data: {
        paymentNumber: `PAY-IT-${Y}-${++seq}`, date: new Date(DAY), paymentType: 'CustomerDeposit', partyId: w.customer.id, amount: 5_000_000,
        accountId: w.accounts.inventory.id, proformaInvoiceId: pf.id, status: 'Submitted', fiscalYearId: w.fyId, createdBy: w.userId,
      },
    });
    const order = (n: number) => tx.salesOrder.create({
      data: {
        soNumber: `PSN-IT-${Y}-${n}`, date: new Date(DAY), partyId: w.customer.id, quotationId: q.id, status: 'Submitted',
        subtotal: 13_500_000, grandTotal: 13_500_000, fiscalYearId: w.fyId, createdBy: w.userId,
      },
    });
    const first = await order(1);
    const read = () => callRoute(salesOrdersRouter, 'get', '/:id', { userId: w.userId, params: { id: first.id } });
    expect(await read()).toMatchObject({
      status: 200,
      body: {
        depositSummary: { received: 5_000_000, remaining: 8_500_000, depositRemaining: 5_000_000 },
        depositPayments: [{ proformaInvoice: { proformaNumber: pf.proformaNumber } }], sharedProformaDeposits: null,
      },
    });

    const second = await order(2);
    expect(await read()).toMatchObject({
      status: 200,
      body: { depositSummary: { received: 0 }, depositPayments: [], sharedProformaDeposits: { otherOrders: [second.soNumber], deposits: [{}] } },
    });
  }));
});

d('58: returns that wait for approval', () => {
  it('lists the requests of the screen and of AIRA with Customer, invoice and lines; others only see their own', () => inTx(async (tx, w) => {
    await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 1000, day: DAY });
    const note = await deliver(tx, w, DAY, [{ qty: 10 }]);
    const invoice = await invoiceDelivery(tx, w, DAY, note, { rate: 5000 });
    const [item] = await tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice.id } });
    const asker = await createCapUser(tx, []);
    const other = await createCapUser(tx, []);
    const viewer = await createCapUser(tx, ['approval.view_all']);
    const body = { salesInvoiceId: invoice.id, date: `${Y}-04-16`, reason: 'Karung sobek', items: [{ salesInvoiceItemId: item.id, quantity: 2 }] };
    expect((await callRoute(salesReturnsRouter, 'post', '/', { ...asker, body })).status).toBe(202);
    const ai = await tx.approvalRequest.create({
      data: { documentType: 'ai_tool:sret_create', status: 'Pending', requestedBy: other.userId, amount: 5000, via: 'mcp', payload: { tool: 'sret_create', args: { ...body, date: `${Y}-04-17` } } },
    });
    await tx.approvalRequest.create({ data: { documentType: 'SalesReturn', status: 'Rejected', requestedBy: asker.userId, amount: 1, payload: body } });

    const list = (who: { userId: string; role: string }, query: Record<string, string> = {}) =>
      callRoute(salesReturnsRouter, 'get', '/', { ...who, query: { status: 'PendingApproval', partyId: w.customer.id, ...query } });
    const mine = await list(asker);
    expect(mine).toMatchObject({
      status: 200,
      body: {
        total: 1,
        data: [{
          returnNumber: null, status: 'PendingApproval', requestStatus: 'Pending', viaAira: false, date: `${Y}-04-16`, reason: 'Karung sobek', totalReturn: 10_000,
          customer: { id: w.customer.id }, salesInvoice: { id: invoice.id }, items: [{ quantity: 2, unit: 'kg' }],
        }],
      },
    });
    expect((await list(other)).body.data).toMatchObject([{ id: ai.id, viaAira: true, date: `${Y}-04-17` }]);
    expect((await list(viewer)).body.total).toBe(2);
    expect((await list(viewer, { endDate: `${Y}-04-16` })).body.total).toBe(1);
    expect((await list(viewer, { search: invoice.invoiceNumber })).body.total).toBe(2);
    expect((await list(viewer, { startDate: '16-04' })).status).toBe(400);
  }));

  it('leaves the posted returns to the plain list, and the detail has what the credit note needs', () => inTx(async (tx, w) => {
    await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 1000, day: DAY });
    const note = await deliver(tx, w, DAY, [{ qty: 10 }]);
    const invoice = await invoiceDelivery(tx, w, DAY, note, { rate: 5000 });
    const [item] = await tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice.id } });
    const poster = await createCapUser(tx, ['approval.bypass', 'approval.view_all']);
    const made = await callRoute(salesReturnsRouter, 'post', '/', { ...poster, body: { salesInvoiceId: invoice.id, date: `${Y}-04-16`, items: [{ salesInvoiceItemId: item.id, quantity: 2 }] } });
    expect(made.status).toBe(201);
    expect((await callRoute(salesReturnsRouter, 'get', '/', { ...poster, query: { status: 'PendingApproval', partyId: w.customer.id } })).body.total).toBe(0);
    const detail = await callRoute(salesReturnsRouter, 'get', '/:id', { ...poster, params: { id: (made.body as { id: string }).id } });
    expect(detail).toMatchObject({
      status: 200,
      body: { salesInvoice: { invoiceNumber: invoice.invoiceNumber, date: expect.any(Date) }, items: [{ itemName: w.item.name }], journal: { items: expect.any(Array) } },
    });
  }));
});
