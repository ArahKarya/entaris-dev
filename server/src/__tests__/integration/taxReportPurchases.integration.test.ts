/**
 * Input PPN in the tax report (step 12, lane L12; design-vat P1 to P7 and A1). Rollback transactions, fiscal
 * years 2682 (purchases) and 2683 (assets), documents through the real services. After every scenario: report
 * plus manual journals = 1.5.3, in every month.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type VatTreatment } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import fixedAssetsRouter from '../../routes/fixedAssets';
import purchaseRouter from '../../routes/purchase';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { invalidatePermissionCache } from '../../services/permissionService';
import { revisePurchaseInvoiceInTx, type ReviseLineInput } from '../../services/purchaseInvoiceRevise';
import { submitPurchaseReturnInTx } from '../../services/purchaseReturnSubmit';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { piServiceLine, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';
import { bill, inPurchaseWorld, receive, setCompanyVat, type BillLine, type CompanyVat } from '../helpers/purchaseVatFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createRegisterWorld, type RegisterWorld } from '../helpers/registerFixture';
import { expectAgrees, manualJournal, taxReport, taxRows } from '../helpers/taxReportFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2682;
const [MAR, APR, JUN] = [`${Y}-03`, `${Y}-04`, `${Y}-06`];
const PKP: CompanyVat = { taxStatus: 'PKP', sharedPct: 60 };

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

const inWorld = (vat: CompanyVat, fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) =>
  inPurchaseWorld(prisma, state, Y, async (tx, w) => { await setCompanyVat(tx, Y, vat); await fn(tx, w); });
async function billed(tx: Tx, w: PurchaseFlowWorld, line: BillLine) {
  const invoice = await bill(tx, w, `${MAR}-10`, (await receive(tx, w, `${MAR}-10`)).line.id, line);
  return { invoice, line: invoice.items[0]! };
}
const report = (tx: Tx) => taxReport(tx, `${MAR}-01`, `${JUN}-30`);
/** [credited, in cost] per month, after checking it with the ledger. */
async function vat(tx: Tx): Promise<[number, number][]> {
  const body = await report(tx);
  await expectAgrees(tx, body, [MAR, APR, JUN], { input: (await mappedAccount(tx, 'TAX_INPUT')).id });
  return [MAR, APR, JUN].map((m) => {
    const row = body.months.find((r) => r.month === m);
    return [row?.ppnMasukan ?? 0, row?.ppnDiBiaya ?? 0];
  });
}
/** Dated on the clock of the world, 15 June. */
const revise = (tx: Tx, w: PurchaseFlowWorld, invoiceId: string, line: ReviseLineInput) =>
  revisePurchaseInvoiceInTx(tx, { invoiceId, lines: [line], reason: 'Supplier mengoreksi harga final' }, w.userId);
const giveBack = (tx: Tx, w: PurchaseFlowWorld, invoiceId: string, lineId: string) =>
  submitPurchaseReturnInTx(tx, { date: `${APR}-01`, purchaseInvoiceId: invoiceId, items: [{ purchaseInvoiceItemId: lineId, quantity: 10 }] }, w.userId);

d('tax report: purchases', () => {
  it.each<[VatTreatment, number, number]>([['CREDITABLE', 110_000, 0], ['NON_CREDITABLE', 0, 110_000], ['SHARED', 66_000, 44_000]])(
    '%s: credited %i, in the cost %i', (vatTreatment, credited, inCost) => inWorld(PKP, async (tx, w) => {
      const { invoice } = await billed(tx, w, { vatTreatment });
      expect(await vat(tx)).toEqual([[credited, inCost], [0, 0], [0, 0]]);
      expect((await taxRows(tx, `${MAR}-01`, `${MAR}-31`)).rows).toEqual([
        expect.objectContaining({ side: 'input', kind: 'PURCHASE_INVOICE', number: invoice.invoiceNumber, base: 1_000_000, vat: credited, inCost }),
      ]);
      expect((await report(tx)).totals.net).toBe(0 - credited);
      await cancelPurchaseInvoiceInTx(tx, invoice.id, w.userId);
      expect(await vat(tx)).toEqual([[0, 0], [0, 0], [0, 0]]);
    }),
  );

  it.each<[string, CompanyVat]>([['Non PKP', { taxStatus: 'NON_PKP' }], ['without a tax status, as before step 12', { taxStatus: null }]])(
    '%s: nothing is credited, and both columns together are all PPN of the Invoice', (_name, company) => inWorld(company, async (tx, w) => {
      await billed(tx, w, {});
      expect(await vat(tx)).toEqual([[0, 110_000], [0, 0], [0, 0]]);
    }),
  );

  it('a return takes its part back a month later, with its number', () => inWorld(PKP, async (tx, w) => {
    const { invoice, line } = await billed(tx, w, { vatTreatment: 'SHARED' });
    const ret = await giveBack(tx, w, invoice.id, line.id);
    expect(await vat(tx)).toEqual([[66_000, 44_000], [-6_600, 0], [0, 0]]);
    expect((await taxRows(tx, `${APR}-01`, `${APR}-30`)).rows).toEqual([
      expect.objectContaining({ kind: 'PURCHASE_RETURN', number: ret.returnNumber, sourceNumber: invoice.invoiceNumber, base: -100_000, vat: -6_600 }),
    ]);
  }));

  it('a price revision counts on its own day and leaves the month of the Invoice alone', () => inWorld(PKP, async (tx, w) => {
    const { invoice, line } = await billed(tx, w, { vatTreatment: 'CREDITABLE' });
    await revise(tx, w, invoice.id, { itemId: line.id, newRate: 10_200 });
    expect(await vat(tx)).toEqual([[110_000, 0], [0, 0], [2_200, 0]]);
    expect((await taxRows(tx, `${MAR}-01`, `${MAR}-31`)).rows[0]).toMatchObject({ base: 1_000_000, vat: 110_000 });
    expect((await taxRows(tx, `${JUN}-01`, `${JUN}-30`)).rows).toEqual([
      expect.objectContaining({ kind: 'PURCHASE_REVISION', number: invoice.invoiceNumber, day: `${JUN}-15`, base: 20_000, vat: 2_200 }),
    ]);
  }));

  it('a treatment changed by a revision takes the credited PPN back in its own month, without a change of the base', () => inWorld(PKP, async (tx, w) => {
    const { invoice, line } = await billed(tx, w, { vatTreatment: 'CREDITABLE' });
    await revise(tx, w, invoice.id, { itemId: line.id, newRate: 10_000, vatTreatment: 'NON_CREDITABLE' });
    expect((await vat(tx)).map(([credited]) => credited)).toEqual([110_000, 0, -110_000]);
    expect((await taxRows(tx, `${JUN}-01`, `${JUN}-30`)).rows[0]).toMatchObject({ base: 0, vat: -110_000 });
  }));

  it('a manual journal on 1.5.3 stands beside the total', () => inWorld(PKP, async (tx, w) => {
    await billed(tx, w, { vatTreatment: 'CREDITABLE' });
    const inputVat = (await mappedAccount(tx, 'TAX_INPUT')).id;
    await manualJournal(tx, w.userId, `${APR}-20`, w.accounts.ppv.id, inputVat, 110_000);
    expect(await vat(tx)).toEqual([[110_000, 0], [0, 0], [0, 0]]);
    expect((await report(tx)).totals).toMatchObject({ ppnMasukan: 110_000, jurnalManual: { keluaran: 0, masukan: -110_000 } });
  }));
});

const AY = 2683;
const JT = 1_000_000;
class Rollback extends Error {}
interface AssetWorld extends RegisterWorld { actor: { userId: string; role: string } }

async function inAssetWorld(fn: (tx: Tx, w: AssetWorld) => Promise<void>) {
  const reset = () => { invalidatePermissionCache(); systemAccounts.invalidateCache(); };
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${AY}-05-20T03:00:00Z`) });
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      reset();
      const base = await createRegisterWorld(tx, AY);
      await setCompanyVat(tx, AY, PKP);
      await fn(tx, { ...base, actor: await createCapUser(tx, ['doc.cancel', 'approval.bypass'], { perms: { purchase_invoice: 'edit', fixed_assets: 'edit' } }) });
      throw new Rollback();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    reset();
  }
}

function created(r: RouteResult): RouteResult['body'] {
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

d('tax report: assets', () => {
  const register = async (w: AssetWorld, over: Record<string, unknown>) => created(await callRoute(fixedAssetsRouter, 'post', '/', {
    ...w.actor,
    body: {
      name: 'IT mesin', category: 'IT-L12', acquisitionDate: `${AY}-03-05`, usefulLifeMonths: 96, assetAccountId: w.registers.fixedAsset.id,
      depreciationAccountId: w.registers.depreciationExpense.id, accumulatedDepAccountId: w.registers.accumulated.id, ...over,
    },
  }));
  const march = async (tx: Tx) => {
    const body = await taxReport(tx, `${AY}-03-01`, `${AY}-03-31`);
    await expectAgrees(tx, body, [`${AY}-03`], { input: (await mappedAccount(tx, 'TAX_INPUT')).id });
    return [body.totals.ppnMasukan, body.totals.ppnDiBiaya, (await taxRows(tx, `${AY}-03-01`, `${AY}-03-31`)).rows.map((r) => r.kind)];
  };

  it('an asset with its own journal is an event; one bought on a Purchase Invoice counts once, on the Invoice', () => inAssetWorld(async (tx, w) => {
    await register(w, { acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id, purchasePrice: 100 * JT, vatPct: 11, vatTreatment: 'SHARED' });
    expect(await march(tx)).toEqual([6.6 * JT, 4.4 * JT, ['ASSET']]);
    const invoice = created(await callRoute(purchaseRouter, 'post', '/', {
      ...w.actor,
      body: { date: `${AY}-03-05`, partyId: w.supplier.id, items: [{ ...piServiceLine(w.registers.fixedAsset.id, { itemName: 'Mesin', rate: 100 * JT }), taxPct: 11, vatTreatment: 'CREDITABLE' }] },
    }));
    await register(w, { acquisitionSource: 'LINK_PI', acquisitionPurchaseInvoiceId: invoice.id, acquisitionCost: 100 * JT });
    const [credited, inCost, kinds] = await march(tx);
    expect([credited, inCost]).toEqual([17.6 * JT, 4.4 * JT]);
    expect([...(kinds as string[])].sort()).toEqual(['ASSET', 'PURCHASE_INVOICE']);
  }));
});
