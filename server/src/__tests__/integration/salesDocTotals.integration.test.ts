/**
 * Integration test: one formula for the totals of every sales document, never negative (E4-R12,
 * plan step 8 PR-8.V2, owner decisions #10 and #32).
 *
 * Rollback transaction (fixtures of helpers/salesFlowFixture.ts, fiscal year 2319; SALES and AR
 * mapped to leaf accounts of the fixture):
 * - an Invoice of 1.000.000 with a header discount of 1.500.000: 400 SALES_DOC_TOTAL_NEGATIVE, no
 *   invoice; the same for a Quotation, a Proforma and a Sales Order;
 * - a Sales Order of 10.000.000 - 1.000.000 + PPN 11% = 10.100.000, the line `amount` 999 sent by
 *   the client ignored, equal to the Invoice of the same lines; edited the same way (PUT);
 * - an older negative Invoice (stored before the constraint: the test drops the constraint, makes
 *   the invoice negative and adds the constraint back NOT VALID, as the migration does): an edit is
 *   400 SALES_DOC_TOTAL_NEGATIVE, not 500, and the invoice can still be cancelled;
 * - an older negative Sales Order with an active Surat Jalan: cancelling the SJ (which rewrites the
 *   SO status) is 400 SALES_DOC_TOTAL_NEGATIVE with nothing changed, the blocked path of the deploy
 *   gate in MIGRATION.md; once the accountant corrects the SO total the SJ cancels;
 * - the quotation sweeper leaves an older negative Sent quotation out instead of failing the batch:
 *   the positive overdue one expires and the positive expiring one is notified;
 * - the four constraints exist NOT VALID with the Cancelled clause, and the health check warns that
 *   they are not validated yet (e11-sales-total-validate).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type RootType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import salesRouter from '../../routes/sales';
import salesOrdersRouter from '../../routes/salesOrders';
import quotationsRouter from '../../routes/quotations';
import proformaInvoicesRouter from '../../routes/proformaInvoices';
import deliveryOrdersRouter from '../../routes/deliveryOrders';
import { expireOverdueQuotations, notifyExpiringQuotations } from '../../jobs/quotationSweeper';
import { SALES_DOC_TOTAL_CONSTRAINTS, SALES_DOC_TOTAL_NEGATIVE } from '../../services/salesDocTotals';
import { checkRequiredConstraints } from '../../routes/health/schemaGuards';
import { systemAccounts } from '../../services/systemAccounts';
import { createSalesFlowWorld, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const Y = 2319;
const DAY = `${Y}-05-20`;
const LATER = `${Y}-06-20`;
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends SalesFlowWorld {
  sales: { id: string };
  ar: { id: string };
  ppn: { id: string };
}

let seq = 0;
async function account(tx: Tx, rootType: RootType, label: string, role: string) {
  const created = await tx.account.create({
    data: { name: `IT-${Y} ${label}`, accountNumber: `IT${Y}-${label}-${Date.now()}-${++seq}`, accountType: rootType, rootType },
    select: { id: true },
  });
  await tx.systemAccountMapping.deleteMany({ where: { role } });
  await tx.systemAccountMapping.create({ data: { role, accountId: created.id } });
  return created;
}

async function inTx(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const base = await createSalesFlowWorld(tx, Y);
        const sales = await account(tx, 'REVENUE', 'SALES', 'SALES');
        const ar = await account(tx, 'ASSET', 'AR', 'AR');
        const ppn = await account(tx, 'LIABILITY', 'PPN', 'TAX_OUTPUT');
        systemAccounts.invalidateCache();
        await fn(tx, { ...base, sales, ar, ppn });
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

const line = (rate: number, extra: Record<string, unknown> = {}) => ({ itemName: 'Jasa uji', itemType: 'service', quantity: 1, rate, ...extra });

function postInvoice(w: World, body: Record<string, unknown>): Promise<RouteResult> {
  return callRoute(salesRouter, 'post', '/', { userId: w.userId, body: { date: DAY, partyId: w.customer.id, ...body } });
}

function expectNegativeRefusal(res: RouteResult) {
  expect(res.status).toBe(400);
  expect(res.body.code).toBe(SALES_DOC_TOTAL_NEGATIVE);
}

/**
 * Makes a stored document negative as if it was saved before the constraint: drops the
 * constraint, runs `set` on the row, adds the constraint back NOT VALID as the migration does.
 */
async function storeOlderNegative(tx: Tx, table: 'sales_invoices' | 'quotations' | 'sales_orders', id: string, set: string) {
  const name = `${table}_grand_total_nonneg_check`;
  await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DROP CONSTRAINT "${name}"`);
  await tx.$executeRawUnsafe(`UPDATE "${table}" SET ${set} WHERE id = $1`, id);
  await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ADD CONSTRAINT "${name}"
    CHECK ("grand_total" >= 0 OR "status" = 'Cancelled') NOT VALID`);
}

const soBody = (w: World, extra: Record<string, unknown> = {}) => ({
  date: DAY, partyId: w.customer.id, taxPct: 11, potongan: 1 * JT,
  items: [{ itemName: 'Beras', quantity: 10, unit: 'kg', rate: 1 * JT, discount: 0, amount: 999 }],
  ...extra,
});

d('sales document totals (E4-R12, PR-8.V2)', () => {
  it('an Invoice of 1 jt with a discount of 1,5 jt is refused with 400, no invoice', async () => {
    await inTx(async (tx, w) => {
      const res = await postInvoice(w, { items: [line(1 * JT)], potongan: 1.5 * JT });
      expectNegativeRefusal(res);
      expect(res.body.error).toBe('Potongan Rp 1500000.00 melebihi subtotal Rp 1000000.00.');
      expect(await tx.salesInvoice.count({ where: { partyId: w.customer.id } })).toBe(0);
      expect(await tx.journalEntry.count({ where: { fiscalYearId: w.fyId } })).toBe(0);
    });
  });

  it('a Quotation, a Proforma and a Sales Order with a discount above the subtotal are refused', async () => {
    await inTx(async (tx, w) => {
      const doc = { date: DAY, validUntil: LATER, partyId: w.customer.id, items: [line(1 * JT)], potongan: 1.5 * JT };
      expectNegativeRefusal(await callRoute(quotationsRouter, 'post', '/', { userId: w.userId, body: doc }));
      expectNegativeRefusal(await callRoute(proformaInvoicesRouter, 'post', '/', { userId: w.userId, body: doc }));
      expectNegativeRefusal(await callRoute(salesOrdersRouter, 'post', '/', {
        userId: w.userId, body: soBody(w, { items: [{ itemName: 'Beras', quantity: 1, unit: 'kg', rate: 1 * JT }], potongan: 1.5 * JT }),
      }));
      // A negative biaya lain that takes the total below zero is refused the same way.
      expectNegativeRefusal(await postInvoice(w, { items: [line(1 * JT)], biayaLain: -1.2 * JT }));
      expect(await tx.quotation.count({ where: { partyId: w.customer.id } })).toBe(0);
      expect(await tx.proformaInvoice.count({ where: { partyId: w.customer.id } })).toBe(0);
      expect(await tx.salesOrder.count({ where: { partyId: w.customer.id } })).toBe(0);
    });
  });

  it('a Sales Order of 10 jt - 1 jt + PPN 11% is 10,1 jt, ignores the line amount 999 and equals its Invoice', async () => {
    await inTx(async (tx, w) => {
      const so = await callRoute(salesOrdersRouter, 'post', '/', { userId: w.userId, body: soBody(w) });
      expect(so.status).toBe(201);
      expect(Number(so.body.subtotal)).toBe(10 * JT);
      expect(Number(so.body.grandTotal)).toBe(10.1 * JT);
      expect(Number(so.body.items[0].amount)).toBe(10 * JT);

      const inv = await postInvoice(w, { items: [line(1 * JT, { quantity: 10, taxPct: 11 })], potongan: 1 * JT });
      expect(inv.status).toBe(201);
      expect(Number(inv.body.grandTotal)).toBe(10.1 * JT);
      const je = await tx.journalEntry.findFirstOrThrow({ where: { entryNumber: `JV-${inv.body.invoiceNumber}` }, select: { id: true } });
      const ppn = await tx.accountingLedgerEntry.aggregate({
        where: { referenceType: 'JournalEntry', referenceId: je.id, accountId: w.ppn.id }, _sum: { credit: true },
      });
      expect(Number(ppn._sum.credit)).toBe(1.1 * JT);

      // The edit uses the same formula; a discount above the subtotal is refused there too.
      const edited = await callRoute(salesOrdersRouter, 'put', '/:id', {
        userId: w.userId, params: { id: so.body.id },
        body: soBody(w, { items: [{ itemName: 'Beras', quantity: 5, unit: 'kg', rate: 1 * JT, discount: 10, amount: 1 }] }),
      });
      expect(edited.status).toBe(200);
      expect(Number(edited.body.items[0].amount)).toBe(4.5 * JT);
      expect(Number(edited.body.grandTotal)).toBe(4.5 * JT * 1.11 - 1 * JT);
      expectNegativeRefusal(await callRoute(salesOrdersRouter, 'put', '/:id', {
        userId: w.userId, params: { id: so.body.id }, body: soBody(w, { potongan: 20 * JT }),
      }));
    });
  });

  it('an older negative Invoice cannot be edited (400, not 500) and can still be cancelled', async () => {
    await inTx(async (tx, w) => {
      const inv = await postInvoice(w, { items: [line(1 * JT)] });
      expect(inv.status).toBe(201);
      await storeOlderNegative(tx, 'sales_invoices', inv.body.id, 'grand_total = -500000, outstanding = -500000');

      // The refused UPDATE aborts the statement; a savepoint keeps this rollback transaction usable.
      await tx.$executeRawUnsafe('SAVEPOINT before_edit');
      const edit = await callRoute(salesRouter, 'put', '/:id', { userId: w.userId, params: { id: inv.body.id }, body: { notes: 'ubah' } });
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT before_edit');
      expectNegativeRefusal(edit);
      expect((await tx.salesInvoice.findUniqueOrThrow({ where: { id: inv.body.id } })).notes).toBeNull();

      // requireCap('doc.cancel'): a role of its own, the built-in roles are not seeded on a fresh database.
      const canceller = await createCapUser(tx, ['doc.cancel']);
      const cancel = await callRoute(salesRouter, 'post', '/:id/cancel', { ...canceller, params: { id: inv.body.id }, body: { reason: 'invoice lama negatif' } });
      expect(cancel.status).toBe(200);
      const after = await tx.salesInvoice.findUniqueOrThrow({ where: { id: inv.body.id } });
      expect(after.status).toBe('Cancelled');
      expect(Number(after.grandTotal)).toBe(-500000);
    });
  });

  it('an older negative Sales Order blocks its SJ cancel with a coded 400 until the accountant corrects the total', async () => {
    await inTx(async (tx, w) => {
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 10, avg: 5000, date: DAY, userId: w.userId });
      const so = await callRoute(salesOrdersRouter, 'post', '/', {
        userId: w.userId,
        body: { date: DAY, partyId: w.customer.id, items: [{ itemName: w.item.name, inventoryItemId: w.item.id, quantity: 2, unit: 'kg', rate: 1 * JT }] },
      });
      expect(so.status).toBe(201);
      expect((await callRoute(salesOrdersRouter, 'post', '/:id/submit', { userId: w.userId, params: { id: so.body.id } })).status).toBe(200);
      const sj = await callRoute(salesOrdersRouter, 'post', '/:id/generate-do', {
        userId: w.userId, params: { id: so.body.id },
        body: { date: DAY, items: [{ salesOrderItemId: so.body.items[0].id, quantity: 1, warehouseId: w.warehouseA.id }] },
      });
      expect(sj.status).toBe(201);
      // Saved before PR-8.V2: biaya lain had no minimum, 2 jt - 2,2 jt = -200.000.
      await storeOlderNegative(tx, 'sales_orders', so.body.id, 'biaya_lain = -2200000, grand_total = -200000');

      const canceller = await createCapUser(tx, ['doc.cancel']);
      const blocked = await callRoute(deliveryOrdersRouter, 'post', '/:id/cancel', { ...canceller, params: { id: sj.body.id } });
      expectNegativeRefusal(blocked);
      expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: sj.body.id } })).status).not.toBe('Cancelled');
      const stuck = await tx.salesOrder.findUniqueOrThrow({ where: { id: so.body.id }, include: { items: true } });
      expect(stuck.status).toBe('PartiallyDelivered');
      expect(Number(stuck.items[0].deliveredQty)).toBe(1);
      expect(Number((await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } })).currentStock)).toBe(9);

      // The accountant corrects the total (MIGRATION.md); the SJ then cancels and the SO goes back.
      await tx.$executeRaw`UPDATE sales_orders SET biaya_lain = 0, grand_total = subtotal WHERE id = ${so.body.id}`;
      const cancelled = await callRoute(deliveryOrdersRouter, 'post', '/:id/cancel', { ...canceller, params: { id: sj.body.id } });
      expect(cancelled.status).toBe(200);
      expect((await tx.salesOrder.findUniqueOrThrow({ where: { id: so.body.id } })).status).toBe('Submitted');
      expect(Number((await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } })).currentStock)).toBe(10);
      await assertLedgerInvariant(tx, [w.item.id]);
    });
  });

  it('the quotation sweeper skips an older negative Sent quotation and still expires and notifies the others', async () => {
    await inTx(async (tx, w) => {
      const make = async () => {
        const q = await callRoute(quotationsRouter, 'post', '/', {
          userId: w.userId, body: { date: DAY, validUntil: LATER, partyId: w.customer.id, items: [line(1 * JT)] },
        });
        expect(q.status).toBe(201);
        return q.body.id as string;
      };
      const past = new Date(Date.now() - 86_400_000);
      const soon = new Date(Date.now() + 86_400_000);
      const [overdueOk, overdueNeg, soonOk, soonNeg] = [await make(), await make(), await make(), await make()];
      await tx.quotation.updateMany({ where: { id: { in: [overdueOk, overdueNeg] } }, data: { status: 'Sent', validUntil: past } });
      await tx.quotation.updateMany({ where: { id: { in: [soonOk, soonNeg] } }, data: { status: 'Sent', validUntil: soon } });
      await storeOlderNegative(tx, 'quotations', overdueNeg, 'potongan = 1050000, grand_total = -50000');
      await storeOlderNegative(tx, 'quotations', soonNeg, 'potongan = 1050000, grand_total = -50000');

      // Before the fix one negative row failed the whole UPDATE (23514) and the batch expired nothing.
      expect(await expireOverdueQuotations()).toBeGreaterThanOrEqual(1);
      expect(await notifyExpiringQuotations()).toBeGreaterThanOrEqual(1);

      const status = async (id: string) => tx.quotation.findUniqueOrThrow({ where: { id }, select: { status: true, expiryNotifiedAt: true } });
      expect((await status(overdueOk)).status).toBe('Expired');
      expect((await status(overdueNeg)).status).toBe('Sent');
      expect((await status(soonOk)).expiryNotifiedAt).not.toBeNull();
      expect((await status(soonNeg)).expiryNotifiedAt).toBeNull();
    });
  });

  it('the four constraints exist NOT VALID with the Cancelled clause and the health check is yellow', async () => {
    await inTx(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ table: string; name: string; validated: boolean; def: string }>>`
        SELECT c.relname AS "table", k.conname AS "name", k.convalidated AS "validated", pg_get_constraintdef(k.oid) AS "def"
          FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
         WHERE k.conname LIKE '%_grand_total_nonneg_check' ORDER BY c.relname`;
      expect(rows.map((r) => `${r.table}.${r.name}`)).toEqual(
        SALES_DOC_TOTAL_CONSTRAINTS.map((c) => `${c.table}.${c.name}`).sort(),
      );
      for (const r of rows) {
        expect(r.validated).toBe(false);
        expect(r.def).toMatch(/grand_total >= \(?0\)?.*OR.*status.*'Cancelled'/);
        expect(r.def).toContain('NOT VALID');
      }
      expect(await checkRequiredConstraints()).toMatchObject({ name: 'Required Database Constraints', status: 'warning', count: 4 });
    });
  });
});
