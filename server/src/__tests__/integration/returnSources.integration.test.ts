/**
 * Integration test (audit #15 and #16): the documents a return or a refund can come from are found by
 * number or party whatever their age, with the right to make the return alone. Inside a rollback
 * transaction, fiscal year 2546.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type InvoiceStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { createPurchaseFlowWorld, invoiceReceipt, payPurchaseInvoices, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import salesReturns from '../../routes/salesReturns';
import purchaseReturns from '../../routes/purchaseReturns';
import payments from '../../routes/payments';
import { requirePerm } from '../../middleware/auth';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2546;
const day = (md: string) => `${YEAR}-${md}`;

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

const ROLLBACK = new Error('rollback');
async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  await prisma.$transaction(async (tx) => {
    state.tx = tx;
    try {
      await fn(tx, await createPurchaseFlowWorld(tx, YEAR));
    } finally {
      state.tx = null;
      systemAccounts.invalidateCache();
      invalidatePermissionCache();
    }
    throw ROLLBACK;
  }, { timeout: 60000 }).catch((e: unknown) => { if (e !== ROLLBACK) throw e; });
}

async function mayRead(module: string, who: { userId: string; role: string }): Promise<boolean> {
  let passed = false;
  const res = { status: () => res, json: () => res };
  await requirePerm(module as never)({ method: 'GET', user: who } as never, res as never, () => { passed = true; });
  return passed;
}

const numbers = (body: { data: { number: string }[] }) => body.data.map((r) => r.number);

d('documents a return can come from', () => {
  it('sales: a role with only the return right finds an old invoice by number or Customer; Draft and Cancelled are left out', async () => {
    await inWorld(async (tx, w) => {
      const customer = await tx.party.create({ data: { name: 'IT-RS Customer Lama', partyType: 'Customer', isActive: true } });
      const invoice = (invoiceNumber: string, md: string, status: InvoiceStatus) => tx.salesInvoice.create({
        data: { invoiceNumber, date: new Date(`${day(md)}T00:00:00Z`), partyId: customer.id, grandTotal: 1000, outstanding: 0, status, fiscalYearId: w.fyId, createdBy: w.userId },
      });
      await invoice('IT-RS-0001', '01-05', 'Paid');
      await invoice('IT-RS-0002', '02-05', 'Cancelled');
      await invoice('IT-RS-0003', '02-06', 'Draft');
      await invoice('IT-RS-0004', '03-05', 'Submitted');
      const staff = await createCapUser(tx, [], { perms: { sales_return: 'edit' } });
      expect([await mayRead('sales_return', staff), await mayRead('sales_invoice', staff)]).toEqual([true, false]);
      const ask = async (query: Record<string, string>) => (await callRoute(salesReturns, 'get', '/invoices', { ...staff, query })).body;

      const found = await ask({ search: 'it-rs-0001' });
      expect(found).toMatchObject({ total: 1, page: 1, limit: 50, data: [{ number: 'IT-RS-0001', status: 'Paid', party: { name: customer.name } }] });
      expect(Object.keys(found.data[0]).sort()).toEqual(['date', 'id', 'number', 'party', 'status']);
      expect(numbers(await ask({ search: 'customer lama' }))).toEqual(['IT-RS-0004', 'IT-RS-0001']);
      expect(await ask({ search: 'customer lama', limit: '1', page: '2' })).toMatchObject({ total: 2, data: [{ number: 'IT-RS-0001' }] });
      expect(await ask({ search: 'IT-RS-9999' })).toMatchObject({ total: 0, data: [] });
    });
  });

  it('purchase: invoices, and STT only while something is left to bill', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      const { sttNumber } = await tx.goodsReceipt.findFirstOrThrow({ where: { items: { some: { id: stt.lines[0].id } } } });
      const staff = await createCapUser(tx, [], { perms: { purchase_return: 'edit' } });
      const ask = async (query: Record<string, string>) => callRoute(purchaseReturns, 'get', '/sources', { ...staff, query });

      expect((await ask({ kind: 'receipt', search: sttNumber })).body).toMatchObject({ total: 1, data: [{ number: sttNumber, status: null, party: { id: w.supplierA.id } }] });
      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 100, rate: 5_000 }] });
      expect((await ask({ kind: 'receipt', search: sttNumber })).body.total).toBe(0);
      expect(numbers((await ask({ search: pi.invoiceNumber })).body)).toEqual([pi.invoiceNumber]);
      expect(await ask({ kind: 'po' })).toMatchObject({ status: 400, body: { error: expect.stringContaining('kind') } });
    });
  });

  it('payments: filtered by party, type, status and number; unfiltered as before', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 100, rate: 5_000 }] });
      await payPurchaseInvoices(tx, w, { day: day('03-06'), amount: 100_000 });
      const paid = await tx.payment.findFirstOrThrow({ where: { partyId: w.supplierA.id } });
      const ask = async (query: Record<string, string>) => callRoute(payments, 'get', '/', { userId: w.userId, query });
      const mine = { partyId: w.supplierA.id, paymentType: 'Pay', status: 'Submitted' };

      expect((await ask({ ...mine, search: paid.paymentNumber.toLowerCase() })).body).toMatchObject({ total: 1, data: [{ id: paid.id }] });
      expect((await ask({ ...mine, paymentType: 'Receive' })).body.total).toBe(0);
      expect((await ask({ ...mine, search: 'tidak-ada' })).body.total).toBe(0);
      expect((await ask({})).body.total).toBe(await tx.payment.count());
      expect((await ask({ status: 'Lunas' })).status).toBe(400);
    });
  });
});
