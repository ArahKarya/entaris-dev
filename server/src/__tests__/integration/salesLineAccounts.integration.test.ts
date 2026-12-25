/**
 * Integration test: the revenue account of a sales invoice line and of a service item (E4-R11, plan
 * step 8 PR-8.V1). Every line account passes SALES_LINE_RULE (services/ledger/accountGuard.ts) when
 * the invoice is submitted, the account of a service item too (it is checked again when used, not
 * only when the service is saved), and an unknown account or service is refused instead of falling
 * back to Penjualan.
 *
 * Rollback transaction (fixtures of helpers/salesFlowFixture.ts, fiscal year 2318; SALES and
 * SERVICE_REVENUE mapped to leaf revenue accounts of the fixture):
 * - a line of 5.000.000 on a CASH account: 400 ACCOUNT_ROOT_TYPE, no invoice;
 * - a service item on an expense account (saved before this rule): 400 ACCOUNT_ROOT_TYPE, and
 *   POST /service-items refuses the same account;
 * - a line on an active revenue account: CR that account 5.000.000, DR AR 5.000.000;
 * - an unknown account, an unknown service item (with or without an account on the line): 400,
 *   no fallback to Penjualan;
 * - biaya lain on a zero-amount line goes to SALES; an inactive SALES account: 400 ACCOUNT_INACTIVE;
 * - a revenue account mapped to TAX_OUTPUT: 400 ACCOUNT_CONTROL, on a line and on a service item;
 * - the sales discount account (contra revenue) stays accepted (plan §2.9): CR that account;
 * - a service item whose revenue account was deactivated after it was saved: 400 ACCOUNT_INACTIVE;
 * - a service item deleted through the UI (soft delete, isActive=false): 400, not billed;
 * - an invoice made from a Quotation or a Sent Proforma whose stored line account is a group
 *   account (older modals looked 4.1/4.2 up by number): the convert payload carries no account, so
 *   the lines go to the SALES / SERVICE_REVENUE roles instead of a stuck 400 ACCOUNT_GROUP;
 * - lines without an account: a service to SERVICE_REVENUE, goods by name to SALES, as before.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type RootType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import salesRouter from '../../routes/sales';
import serviceItemsRouter from '../../routes/serviceItems';
import quotationsRouter from '../../routes/quotations';
import proformaInvoicesRouter from '../../routes/proformaInvoices';
import { SALES_LINE_SERVICE_NOT_FOUND } from '../../services/salesInvoiceSubmit';
import { ACCOUNT_CONTROL, ACCOUNT_INACTIVE, ACCOUNT_NOT_FOUND, ACCOUNT_ROOT_TYPE } from '../../services/ledger/accountGuard';
import { systemAccounts } from '../../services/systemAccounts';
import { createCapUser } from '../helpers/rbacFixture';
import { createSalesFlowWorld, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const Y = 2318;
const DAY = `${Y}-04-15`;
const JT = 1_000_000;
const MISSING_ID = '00000000-0000-4000-8000-000000002318';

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
  serviceRevenue: { id: string };
  ar: { id: string };
}

let seq = 0;
async function account(
  tx: Tx, rootType: RootType, label: string, opts: { role?: string; isActive?: boolean; isGroup?: boolean } = {},
) {
  const created = await tx.account.create({
    data: {
      name: `IT-${Y} ${label}`, accountNumber: `IT${Y}-${label}-${Date.now()}-${++seq}`,
      accountType: rootType, rootType, isActive: opts.isActive ?? true, isGroup: opts.isGroup ?? false,
    },
    select: { id: true },
  });
  if (opts.role) {
    await tx.systemAccountMapping.deleteMany({ where: { role: opts.role } });
    await tx.systemAccountMapping.create({ data: { role: opts.role, accountId: created.id } });
  }
  return created;
}

async function inTx(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const base = await createSalesFlowWorld(tx, Y);
        const sales = await account(tx, 'REVENUE', 'SALES', { role: 'SALES' });
        const serviceRevenue = await account(tx, 'REVENUE', 'JASA', { role: 'SERVICE_REVENUE' });
        const ar = await account(tx, 'ASSET', 'AR', { role: 'AR' });
        systemAccounts.invalidateCache();
        await fn(tx, { ...base, sales, serviceRevenue, ar });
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

type Line = Record<string, unknown>;

function postInvoice(w: World, line: Line): Promise<RouteResult> {
  return callRoute(salesRouter, 'post', '/', {
    userId: w.userId,
    body: { date: DAY, partyId: w.customer.id, items: [{ itemName: 'Baris uji', quantity: 1, rate: 5 * JT, ...line }] },
  });
}

async function serviceItem(tx: Tx, accountId: string) {
  return tx.serviceItem.create({
    data: { code: `SV${Y}-${Date.now()}-${++seq}`, name: `Jasa uji ${Y}`, unit: 'ls', accountId },
    select: { id: true },
  });
}

/** The revenue journal of the invoice: its ledger rows, which must balance. */
async function revenueRows(tx: Tx, invoiceNumber: string) {
  const je = await tx.journalEntry.findFirstOrThrow({ where: { entryNumber: `JV-${invoiceNumber}` }, select: { id: true } });
  const rows = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: je.id },
    select: { accountId: true, debit: true, credit: true },
  });
  const debit = rows.reduce((s, r) => s + Number(r.debit), 0);
  const credit = rows.reduce((s, r) => s + Number(r.credit), 0);
  expect(debit).toBeCloseTo(credit, 2);
  return rows;
}

async function expectRefused(tx: Tx, w: World, res: RouteResult, code: string) {
  expect(res.status).toBe(400);
  expect(res.body.code).toBe(code);
  expect(await tx.salesInvoice.count({ where: { partyId: w.customer.id } })).toBe(0);
}

d('sales invoice line accounts (E4-R11, PR-8.V1)', () => {
  it('a line of 5.000.000 on a cash account is refused with 400, no invoice', async () => {
    await inTx(async (tx, w) => {
      const cash = await account(tx, 'ASSET', 'KAS', { role: 'CASH' });
      const res = await postInvoice(w, { itemType: 'service', accountId: cash.id });
      await expectRefused(tx, w, res, ACCOUNT_ROOT_TYPE);
      expect(res.body.error).toContain('Baris 1 (Baris uji)');
    });
  });

  it('a service item on an expense account is refused when used, and POST /service-items refuses that account', async () => {
    await inTx(async (tx, w) => {
      const expense = await account(tx, 'EXPENSE', 'BEBAN');
      const svc = await serviceItem(tx, expense.id);
      await expectRefused(tx, w, await postInvoice(w, { itemType: 'service', serviceItemId: svc.id }), ACCOUNT_ROOT_TYPE);

      const created = await callRoute(serviceItemsRouter, 'post', '/', {
        userId: w.userId, body: { code: `SV${Y}-NEW-${++seq}`, name: 'Jasa beban', unit: 'ls', accountId: expense.id },
      });
      expect(created.status).toBe(400);
      expect(created.body.code).toBe(ACCOUNT_ROOT_TYPE);
    });
  });

  it('a line on an active revenue account credits that account 5.000.000', async () => {
    await inTx(async (tx, w) => {
      const revenue = await account(tx, 'REVENUE', 'PENDAPATAN');
      const res = await postInvoice(w, { itemType: 'service', accountId: revenue.id });
      expect(res.status).toBe(201);
      const rows = await revenueRows(tx, res.body.invoiceNumber);
      expect(rows.filter((r) => Number(r.credit) > 0)).toEqual([
        expect.objectContaining({ accountId: revenue.id, credit: expect.anything() }),
      ]);
      expect(Number(rows.find((r) => r.accountId === revenue.id)!.credit)).toBe(5 * JT);
      expect(Number(rows.find((r) => r.accountId === w.ar.id)!.debit)).toBe(5 * JT);
      expect(rows.some((r) => r.accountId === w.sales.id || r.accountId === w.serviceRevenue.id)).toBe(false);
    });
  });

  it('a service item on an active revenue account credits the service account', async () => {
    await inTx(async (tx, w) => {
      const revenue = await account(tx, 'REVENUE', 'JASA-KHUSUS');
      const svc = await serviceItem(tx, revenue.id);
      const res = await postInvoice(w, { itemType: 'service', serviceItemId: svc.id });
      expect(res.status).toBe(201);
      const rows = await revenueRows(tx, res.body.invoiceNumber);
      expect(Number(rows.find((r) => r.accountId === revenue.id)!.credit)).toBe(5 * JT);
    });
  });

  it('an unknown account or service item is refused instead of falling back to Penjualan', async () => {
    await inTx(async (tx, w) => {
      await expectRefused(tx, w, await postInvoice(w, { itemType: 'service', accountId: MISSING_ID }), ACCOUNT_NOT_FOUND);
      await expectRefused(tx, w, await postInvoice(w, { itemType: 'service', serviceItemId: MISSING_ID }), SALES_LINE_SERVICE_NOT_FOUND);
    });
  });

  it('an unknown service item is refused with its code even when the line also carries a valid account', async () => {
    await inTx(async (tx, w) => {
      const revenue = await account(tx, 'REVENUE', 'JASA-HAPUS');
      const res = await postInvoice(w, { itemType: 'service', serviceItemId: MISSING_ID, accountId: revenue.id });
      await expectRefused(tx, w, res, SALES_LINE_SERVICE_NOT_FOUND);
      expect(res.body.error).toContain('Baris 1 (Baris uji)');
    });
  });

  it('biaya lain of 100.000 on a zero-amount line is refused when it would go to an inactive SALES account', async () => {
    await inTx(async (tx, w) => {
      await tx.account.update({ where: { id: w.sales.id }, data: { isActive: false } });
      const res = await callRoute(salesRouter, 'post', '/', {
        userId: w.userId,
        body: {
          date: DAY, partyId: w.customer.id, biayaLain: 100_000,
          items: [{ itemName: 'Jasa gratis', itemType: 'service', quantity: 1, rate: 0 }],
        },
      });
      await expectRefused(tx, w, res, ACCOUNT_INACTIVE);
      expect(res.body.error).toContain('Potongan/biaya lain');
    });
  });

  it('a revenue account mapped as a tax account is refused on a line and on a service item', async () => {
    await inTx(async (tx, w) => {
      const tax = await account(tx, 'REVENUE', 'PPN', { role: 'TAX_OUTPUT' });
      await expectRefused(tx, w, await postInvoice(w, { itemType: 'service', accountId: tax.id }), ACCOUNT_CONTROL);
      const created = await callRoute(serviceItemsRouter, 'post', '/', {
        userId: w.userId, body: { code: `SV${Y}-TAX-${++seq}`, name: 'Jasa pajak', unit: 'ls', accountId: tax.id },
      });
      expect(created.status).toBe(400);
      expect(created.body.code).toBe(ACCOUNT_CONTROL);
    });
  });

  it('the sales discount account (contra revenue) stays accepted on a line and on a service item', async () => {
    await inTx(async (tx, w) => {
      const discount = await account(tx, 'REVENUE', 'DISKON', { role: 'SALES_DISCOUNT' });
      const res = await postInvoice(w, { itemType: 'service', accountId: discount.id });
      expect(res.status).toBe(201);
      const rows = await revenueRows(tx, res.body.invoiceNumber);
      expect(Number(rows.find((r) => r.accountId === discount.id)!.credit)).toBe(5 * JT);
      const created = await callRoute(serviceItemsRouter, 'post', '/', {
        userId: w.userId, body: { code: `SV${Y}-DISC-${++seq}`, name: 'Jasa diskon', unit: 'ls', accountId: discount.id },
      });
      expect(created.status).toBe(201);
    });
  });

  it('a service item whose revenue account was deactivated after it was saved is refused when used', async () => {
    await inTx(async (tx, w) => {
      const revenue = await account(tx, 'REVENUE', 'LAMA');
      const created = await callRoute(serviceItemsRouter, 'post', '/', {
        userId: w.userId, body: { code: `SV${Y}-OLD-${++seq}`, name: 'Jasa lama', unit: 'ls', accountId: revenue.id },
      });
      expect(created.status).toBe(201);
      await tx.account.update({ where: { id: revenue.id }, data: { isActive: false } });
      await expectRefused(tx, w, await postInvoice(w, { itemType: 'service', serviceItemId: created.body.id }), ACCOUNT_INACTIVE);
    });
  });

  it('lines without an account still go to SERVICE_REVENUE (service) and SALES (goods by name)', async () => {
    await inTx(async (tx, w) => {
      const res = await callRoute(salesRouter, 'post', '/', {
        userId: w.userId,
        body: {
          date: DAY, partyId: w.customer.id,
          items: [
            { itemName: 'Jasa giling', itemType: 'service', quantity: 1, rate: 3 * JT },
            { itemName: 'Karung bekas', itemType: 'product', quantity: 1, rate: 2 * JT },
          ],
        },
      });
      expect(res.status).toBe(201);
      const rows = await revenueRows(tx, res.body.invoiceNumber);
      expect(Number(rows.find((r) => r.accountId === w.serviceRevenue.id)!.credit)).toBe(3 * JT);
      expect(Number(rows.find((r) => r.accountId === w.sales.id)!.credit)).toBe(2 * JT);
      expect(Number(rows.find((r) => r.accountId === w.ar.id)!.debit)).toBe(5 * JT);
    });
  });
  it('a service item deleted through the UI (isActive=false) is refused with its code, not billed', async () => {
    await inTx(async (tx, w) => {
      const revenue = await account(tx, 'REVENUE', 'GILING');
      const svc = await serviceItem(tx, revenue.id);
      // The built-in roles are made at boot, not by the seed.
      const actor = await createCapUser(tx, ['doc.cancel'], { superAdmin: true });
      const deleted = await callRoute(serviceItemsRouter, 'delete', '/:id', { ...actor, params: { id: svc.id } });
      expect(deleted.status).toBeLessThan(300);
      expect((await tx.serviceItem.findUniqueOrThrow({ where: { id: svc.id } })).isActive).toBe(false);
      const res = await postInvoice(w, { itemType: 'service', serviceItemId: svc.id, accountId: revenue.id });
      await expectRefused(tx, w, res, SALES_LINE_SERVICE_NOT_FOUND);
      expect(res.body.error).toContain('Baris 1 (Baris uji): layanan sudah tidak aktif');
    });
  });

  /** Posts the items of a convert payload the way the Quotation / Proforma drawers do. */
  async function invoiceFromPayload(w: World, payload: { items: Line[] }): Promise<RouteResult> {
    return callRoute(salesRouter, 'post', '/', {
      userId: w.userId, body: { date: DAY, partyId: w.customer.id, items: payload.items },
    });
  }

  const docLines = (groupId: string) => [
    { itemName: 'Beras', itemType: 'product', quantity: 1, rate: 3 * JT, accountId: groupId },
    { itemName: 'Jasa sortir', itemType: 'service', quantity: 1, rate: 2 * JT, accountId: groupId },
  ];

  async function expectRoleAccounts(tx: Tx, w: World, res: RouteResult) {
    expect(res.status).toBe(201);
    const rows = await revenueRows(tx, res.body.invoiceNumber);
    expect(Number(rows.find((r) => r.accountId === w.sales.id)!.credit)).toBe(3 * JT);
    expect(Number(rows.find((r) => r.accountId === w.serviceRevenue.id)!.credit)).toBe(2 * JT);
    expect(Number(rows.find((r) => r.accountId === w.ar.id)!.debit)).toBe(5 * JT);
  }

  it('an invoice from a Quotation whose line account is a group account uses the role accounts', async () => {
    await inTx(async (tx, w) => {
      const group = await account(tx, 'REVENUE', 'GRUP-QO', { isGroup: true });
      const created = await callRoute(quotationsRouter, 'post', '/', {
        userId: w.userId,
        body: { date: DAY, validUntil: DAY, partyId: w.customer.id, items: docLines(group.id) },
      });
      expect(created.status).toBe(201);
      await tx.quotation.update({ where: { id: created.body.id }, data: { status: 'Accepted' } });
      const payload = await callRoute(quotationsRouter, 'get', '/:id/convert-payload', {
        userId: w.userId, params: { id: created.body.id },
      });
      expect(payload.status).toBe(200);
      expect(payload.body.items.map((it: Line) => it.accountId)).toEqual([null, null]);
      await expectRoleAccounts(tx, w, await invoiceFromPayload(w, payload.body));
    });
  });

  it('an invoice from a Sent Proforma whose line account is a group account uses the role accounts', async () => {
    await inTx(async (tx, w) => {
      const group = await account(tx, 'REVENUE', 'GRUP-PRO', { isGroup: true });
      const created = await callRoute(proformaInvoicesRouter, 'post', '/', {
        userId: w.userId,
        body: { date: DAY, validUntil: DAY, partyId: w.customer.id, items: docLines(group.id) },
      });
      expect(created.status).toBe(201);
      await tx.proformaInvoice.update({ where: { id: created.body.id }, data: { status: 'Sent' } });
      const payload = await callRoute(proformaInvoicesRouter, 'get', '/:id/convert-payload', {
        userId: w.userId, params: { id: created.body.id },
      });
      expect(payload.status).toBe(200);
      expect(payload.body.items.map((it: Line) => it.accountId)).toEqual([null, null]);
      await expectRoleAccounts(tx, w, await invoiceFromPayload(w, payload.body));
    });
  });
});
