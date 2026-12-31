/**
 * Integration test: tax status of the company and VAT status of items (step 12, rule 1), through the
 * routes. Rollback transactions, fiscal years 2693 (closed or locked) and 2694.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import inventoryItemsRouter from '../../routes/inventory/items';
import salesRouter from '../../routes/sales';
import serviceItemsRouter from '../../routes/serviceItems';
import settingsRouter from '../../routes/settings';
import { mappedAccount } from '../../services/systemAccounts';
import { closedThenOpenYears } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { call, inRollback, inSalesVatWorld } from '../helpers/salesVatFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2694;

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

interface Actors { editor: { userId: string; role: string }; admin: { userId: string; role: string } }
const EMPTY = { taxStatus: null, pkpSince: null, pkpUntil: null, defaultVatPct: null, sharedVatCreditPct: null, deliveryAccrualFrom: null, purchaseMonthDepreciationFrom: null };

const withActors = (fn: (tx: Tx, a: Actors) => Promise<void>) => () => inRollback(prisma, state, async (tx) => {
  await tx.companySettings.upsert({ where: { slug: 'default' }, update: { ...EMPTY, onboardedAt: null }, create: { slug: 'default', companyName: 'IT' } });
  await fn(tx, {
    editor: await createCapUser(tx, [], { perms: { settings: 'edit' } }),
    admin: await createCapUser(tx, [], { superAdmin: true }),
  });
});

const put = async (actor: { userId: string; role: string }, body: Record<string, unknown>, status = 200) => {
  const res = await callRoute(settingsRouter, 'put', '/company', { ...actor, body: { companyName: 'IT', ...body } });
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
const finishSetup = async (actor: { userId: string; role: string }) => callRoute(settingsRouter, 'post', '/company/onboarding', actor);
const day = (value: string | null) => value?.slice(0, 10) ?? null;

d('company tax settings', () => {
  it('a new installation cannot finish the setup without a status, and can with one', withActors(async (tx, { editor }) => {
    const refused = await finishSetup(editor);
    expect([refused.status, refused.body.code]).toEqual([400, 'COMPANY_TAX_STATUS_REQUIRED']);
    expect((await tx.companySettings.findUniqueOrThrow({ where: { slug: 'default' } })).onboardedAt).toBeNull();
    await put(editor, { taxStatus: 'NON_PKP' });
    expect((await finishSetup(editor)).body.onboardedAt).toBeTruthy();
  }));

  it('an installation set up before the status existed is not asked again', withActors(async (tx, { editor }) => {
    const at = new Date('2026-01-05T00:00:00Z');
    await tx.companySettings.update({ where: { slug: 'default' }, data: { onboardedAt: at } });
    expect((await finishSetup(editor)).body.onboardedAt).toEqual(at);
  }));

  it('saves the status, keeps every field left out, and clears only what is sent as null', withActors(async (_tx, { editor }) => {
    const saved = await put(editor, { taxStatus: 'PKP', pkpSince: `${Y}-01-01`, defaultVatPct: 11, sharedVatCreditPct: 60 });
    expect([saved.taxStatus, day(saved.pkpSince.toISOString()), Number(saved.defaultVatPct), Number(saved.sharedVatCreditPct)]).toEqual(['PKP', `${Y}-01-01`, 11, 60]);
    const kept = await put(editor, { address: 'Jalan Baru' });
    expect([kept.address, kept.taxStatus, day(kept.pkpSince.toISOString()), Number(kept.defaultVatPct), Number(kept.sharedVatCreditPct)]).toEqual(['Jalan Baru', 'PKP', `${Y}-01-01`, 11, 60]);
    expect((await put(editor, { sharedVatCreditPct: null })).sharedVatCreditPct).toBeNull();
  }));

  it('refuses PKP without a start, an end before the start, and PKP without VAT accounts', withActors(async (tx, { editor }) => {
    expect((await put(editor, { taxStatus: 'PKP' }, 400)).code).toBe('COMPANY_PKP_SINCE_REQUIRED');
    expect((await put(editor, { taxStatus: 'NON_PKP', pkpSince: `${Y}-05-01`, pkpUntil: `${Y}-04-30` }, 400)).code).toBe('COMPANY_PKP_DATES');
    await tx.systemAccountMapping.deleteMany({ where: { role: 'TAX_INPUT' } });
    expect((await put(editor, { taxStatus: 'PKP', pkpSince: `${Y}-01-01` }, 400)).code).toBe('ACCOUNT_MAPPING_MISSING');
    await put(editor, { taxStatus: 'NON_PKP' });
  }));

  it('only a Super Admin moves the two start dates; sending them unchanged is fine', withActors(async (_tx, { editor, admin }) => {
    const dates = { deliveryAccrualFrom: `${Y}-02-01`, purchaseMonthDepreciationFrom: `${Y}-02-15` };
    for (const [field, value] of Object.entries(dates)) {
      expect((await put(editor, { [field]: value }, 403)).code).toBe('COMPANY_START_DATES_SUPER_ADMIN');
    }
    await put(admin, dates);
    const kept = await put(editor, dates);
    expect([day(kept.deliveryAccrualFrom.toISOString()), day(kept.purchaseMonthDepreciationFrom.toISOString())]).toEqual(Object.values(dates));
    await put(admin, { deliveryAccrualFrom: `${Y}-02-02` }, 400);
  }));

  it('a change does not reach a closed year or a locked month; the first answer may', withActors(async (tx, { editor, admin }) => {
    await closedThenOpenYears(tx, Y - 1);
    await put(editor, { taxStatus: 'PKP', pkpSince: `${Y - 1}-07-01` });
    expect((await put(editor, { pkpSince: `${Y - 1}-08-01` }, 400)).code).toBe('COMPANY_TAX_PERIOD_CLOSED');
    await put(editor, { taxStatus: 'NON_PKP', pkpUntil: `${Y}-03-31` });
    await tx.periodLock.upsert({ where: { id: 1 }, update: { lockDate: new Date(`${Y}-04-30`) }, create: { id: 1, lockDate: new Date(`${Y}-04-30`) } });
    expect((await put(editor, { pkpUntil: `${Y}-02-28` }, 400)).code).toBe('COMPANY_TAX_PERIOD_CLOSED');
    expect((await put(admin, { deliveryAccrualFrom: `${Y}-04-01` }, 400)).code).toBe('COMPANY_TAX_PERIOD_CLOSED');
    await put(admin, { deliveryAccrualFrom: `${Y}-05-01` });
  }));

  it('days with posted output VAT cannot become Non PKP; the documents are named', () => inSalesVatWorld(prisma, state, Y, async (tx, w) => {
    const editor = await createCapUser(tx, [], { perms: { settings: 'edit' } });
    await tx.companySettings.upsert({ where: { slug: 'default' }, update: EMPTY, create: { slug: 'default', companyName: 'IT' } });
    const invoice = await call(w, salesRouter, 'post', '/', { date: w.day, partyId: w.customer.id, items: [{ itemName: 'Jasa', itemType: 'service', quantity: 1, rate: 1_000, taxPct: 11 }] }, 201);
    for (const body of [{ taxStatus: 'NON_PKP' }, { taxStatus: 'PKP', pkpSince: `${Y}-05-21` }]) {
      const refused = await put(editor, body, 400);
      expect(refused.code).toBe('COMPANY_VAT_DOCUMENTS_EXIST');
      expect(refused.error).toContain(invoice.invoiceNumber);
    }
    await put(editor, { taxStatus: 'PKP', pkpSince: `${Y}-05-20` });
    expect((await put(editor, { taxStatus: 'NON_PKP' }, 400)).code).toBe('COMPANY_VAT_DOCUMENTS_EXIST');
    await put(editor, { taxStatus: 'NON_PKP', pkpUntil: `${Y}-05-20` });
  }));

  it('days with credited input VAT cannot become Non PKP either: Purchase Invoices and assets are named', () => inSalesVatWorld(prisma, state, Y, async (tx, w) => {
    const editor = await createCapUser(tx, [], { perms: { settings: 'edit' } });
    await tx.companySettings.upsert({ where: { slug: 'default' }, update: { ...EMPTY, taxStatus: 'PKP', pkpSince: new Date(`${Y}-01-01`) }, create: { slug: 'default', companyName: 'IT' } });
    const at = new Date(`${Y}-01-10`);
    const base = { fiscalYearId: w.fyId, createdBy: w.userId };
    const tag = Date.now();
    const bought = (n: string, vatCredited: number, status: 'Submitted' | 'Cancelled' = 'Submitted') => tx.purchaseInvoice.create({ data: {
      ...base, invoiceNumber: `PI-${tag}-${n}`, date: at, partyId: w.supplier.id, status, grandTotal: 11_100_000, outstanding: 0,
      items: { create: [{ itemName: 'Jasa', quantity: 1, unit: 'Jasa', rate: 10_000_000, amount: 11_100_000, vatAmount: 1_100_000, vatTreatment: vatCredited > 0 ? 'CREDITABLE' : 'NON_CREDITABLE', vatCredited, accountId: w.accounts.cogs.id }] },
    } });
    const credited = await bought('A', 1_100_000);
    await bought('B', 0);
    await bought('C', 1_100_000, 'Cancelled');
    const asset = await tx.fixedAsset.create({ data: {
      ...base, assetNumber: `FA-${tag}`, name: 'Mesin', category: 'Mesin', acquisitionDate: at, acquisitionCost: 10_000_000, bookValue: 10_000_000, usefulLifeMonths: 48, depreciationMethod: 'none',
      purchasePrice: 10_000_000, vatAmount: 1_100_000, vatCredited: 1_100_000, vatTreatment: 'CREDITABLE', assetAccountId: w.accounts.inventory.id,
    } });
    const refused = await put(editor, { pkpSince: `${Y}-02-01` }, 400);
    expect(refused.code).toBe('COMPANY_VAT_DOCUMENTS_EXIST');
    expect(refused.error).toContain(`Ada 2 dokumen dengan PPN keluaran atau PPN masukan yang dikreditkan pada hari yang akan menjadi Non PKP: ${credited.invoiceNumber}, ${asset.assetNumber}.`);
    await put(editor, { pkpSince: `${Y}-01-10` });
  }));
});

d('VAT status of items and services', () => {
  const itemOf = (code: string) => ({ code, name: code, unit: 'kg' });

  it('is saved on create and edit, kept when left out, and found by the filter', withActors(async (tx, { admin }) => {
    const code = `IT-VS-${Date.now()}`;
    const made = await call(admin, inventoryItemsRouter, 'post', '/', { ...itemOf(code), vatStatus: 'EXEMPT' }, 201);
    expect(made.vatStatus).toBe('EXEMPT');
    expect((await call(admin, inventoryItemsRouter, 'put', '/:id', { name: 'Baru' }, 200, made.id)).vatStatus).toBe('EXEMPT');
    expect((await call(admin, inventoryItemsRouter, 'put', '/:id', { vatStatus: null }, 200, made.id)).vatStatus).toBeNull();
    const listed = async (vatStatus: string) => (await callRoute(inventoryItemsRouter, 'get', '/', { ...admin, query: { search: code, vatStatus } })).body.data?.length;
    expect([await listed('empty'), await listed('TAXABLE')]).toEqual([1, 0]);

    const account = await mappedAccount(tx, 'SERVICE_REVENUE');
    const service = await call(admin, serviceItemsRouter, 'post', '/', { code, name: code, unit: 'Jasa', accountId: account.id, vatStatus: 'TAXABLE' }, 201);
    expect(service.vatStatus).toBe('TAXABLE');
    expect((await call(admin, serviceItemsRouter, 'patch', '/:id', { vatStatus: 'NOT_TAXABLE' }, 200, service.id)).vatStatus).toBe('NOT_TAXABLE');
  }));

  it('is set on many items at once, all or none', withActors(async (tx, { admin }) => {
    const ids = await Promise.all([1, 2].map(async (n) => (await tx.inventoryItem.create({ data: itemOf(`IT-VS${n}-${Date.now()}`) })).id));
    const set = (body: unknown, status: number) => call(admin, inventoryItemsRouter, 'put', '/vat-status', body, status);
    expect(await set({ ids, vatStatus: 'TAXABLE' }, 200)).toEqual({ updated: 2 });
    expect((await set({ ids: [...ids, '00000000-0000-4000-8000-000000000000'], vatStatus: 'EXEMPT' }, 404)).code).toBe('ITEM_VAT_STATUS_ITEM_MISSING');
    expect((await tx.inventoryItem.findMany({ where: { id: { in: ids } } })).map((i) => i.vatStatus)).toEqual(['TAXABLE', 'TAXABLE']);
    await set({ ids: [], vatStatus: 'EXEMPT' }, 400);
  }));
});
