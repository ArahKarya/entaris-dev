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
 * - the four constraints exist NOT VALID with the Cancelled clause, and the health check is ok.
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
import { SALES_DOC_TOTAL_CONSTRAINTS, SALES_DOC_TOTAL_NEGATIVE } from '../../services/salesDocTotals';
import { checkRequiredConstraints } from '../../routes/health/schemaGuards';
import { systemAccounts } from '../../services/systemAccounts';
import { createSalesFlowWorld, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';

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
      // Stored before the constraint existed: drop it, make the invoice negative, add it back NOT VALID.
      await tx.$executeRawUnsafe('ALTER TABLE "sales_invoices" DROP CONSTRAINT "sales_invoices_grand_total_nonneg_check"');
      await tx.$executeRaw`UPDATE sales_invoices SET grand_total = -500000, outstanding = -500000 WHERE id = ${inv.body.id}`;
      await tx.$executeRawUnsafe(`ALTER TABLE "sales_invoices" ADD CONSTRAINT "sales_invoices_grand_total_nonneg_check"
        CHECK ("grand_total" >= 0 OR "status" = 'Cancelled') NOT VALID`);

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

  it('the four constraints exist NOT VALID with the Cancelled clause and the health check is ok', async () => {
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
      expect(await checkRequiredConstraints()).toMatchObject({ name: 'Required Database Constraints', status: 'ok', count: 0 });
    });
  });
});
