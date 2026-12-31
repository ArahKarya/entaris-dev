/**
 * Step 12 number 34: the VAT of a fixed asset. Fixture year 2477, rolled back.
 * - A machine of 100 jt with 11 jt PPN over 96 months: the three treatments, by the asset form and by a
 *   Purchase Invoice, give the same cost, input VAT and schedule.
 * - The cost is derived: typed next to the price it is refused. A company that is not PKP credits nothing.
 * - The split is stored on the asset, so a later change of the settings changes nothing.
 * - An asset linked to a journal, to an invoice or taken over as opening takes no VAT fields.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type VatTreatment } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import fixedAssetsRouter from '../../routes/fixedAssets';
import purchaseRouter from '../../routes/purchase';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { ASSET_VAT_MISMATCH, ASSET_VAT_NOT_APPLICABLE, ASSET_VAT_STATUS_UNSET } from '../../services/assets/assetPurchaseVat';
import { VAT_CREDIT_NOT_PKP } from '../../services/purchasing/purchaseLineVat';
import { VAT_SHARE_NOT_SET, VAT_TREATMENT_REQUIRED } from '../../services/vat/inputVat';
import { PI_ASSET_LINE_TAX } from '../../services/purchaseInvoiceLineAccounts';
import { translateMessage } from '../../i18n/translateMessage';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { setCompanyVat } from '../helpers/purchaseVatFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertRegistersMatchGl, createRegisterWorld, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2477;
const JT = 1_000_000;
const DAY = `${Y}-03-05`;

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

class RollbackSentinel extends Error {}
interface World extends RegisterWorld { actor: { userId: string; role: string }; inputVat: string }

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  const reset = () => { invalidatePermissionCache(); systemAccounts.invalidateCache(); };
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${Y}-05-20T03:00:00Z`) });
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      reset();
      const base = await createRegisterWorld(tx, Y);
      const actor = await createCapUser(tx, ['doc.cancel', 'journal.control', 'approval.bypass'], { perms: { purchase_invoice: 'edit', fixed_assets: 'edit' } });
      const before = await registerDifferences(tx, `${Y}-12-31`, ['assets']);
      await fn(tx, { ...base, actor, inputVat: (await mappedAccount(tx, 'TAX_INPUT')).id });
      await assertRegistersMatchGl(tx, `${Y}-12-31`, { registers: ['assets'], before });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    reset();
  }
}

const register = (w: World, over: Record<string, unknown>): Promise<RouteResult> => callRoute(fixedAssetsRouter, 'post', '/', {
  ...w.actor,
  body: {
    name: 'IT-34 Mesin', category: 'IT-34', acquisitionDate: DAY, usefulLifeMonths: 96, assetAccountId: w.registers.fixedAsset.id,
    depreciationAccountId: w.registers.depreciationExpense.id, accumulatedDepAccountId: w.registers.accumulated.id,
    acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id, ...over,
  },
});
const MACHINE = { purchasePrice: 100 * JT, vatPct: 11 };
const submit = (w: World, line: Record<string, unknown>): Promise<RouteResult> => callRoute(purchaseRouter, 'post', '/', {
  ...w.actor, body: { date: DAY, partyId: w.supplier.id, items: [{ ...piServiceLine(w.registers.fixedAsset.id, { itemName: 'Mesin', rate: 100 * JT }), taxPct: 11, ...line }] },
});

const linesOf = async (tx: Tx, where: { id: string } | { entryNumber: string }) =>
  (await tx.journalItem.findMany({ where: { journalEntry: where } })).map((i) => [i.accountId, Number(i.debit) - Number(i.credit)] as const);
const sumsOf = async (tx: Tx, where: { id: string } | { entryNumber: string }): Promise<Record<string, number>> =>
  (await linesOf(tx, where)).reduce<Record<string, number>>((sums, [id, amount]) => ({ ...sums, [id]: (sums[id] ?? 0) + amount }), {});
const scheduleOf = async (tx: Tx, id: string) =>
  (await tx.depreciationEntry.findMany({ where: { fixedAssetId: id }, orderBy: { seq: 'asc' } })).map((e) => Number(e.amount));
const refused = (code: string) => ({ status: 400, body: { code } });
function created(r: RouteResult): RouteResult['body'] {
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

const CASES: ReadonlyArray<{ treatment: VatTreatment; cost: number; credited: number; monthly: number }> = [
  { treatment: 'CREDITABLE', cost: 100 * JT, credited: 11 * JT, monthly: 1_041_666.66 },
  { treatment: 'NON_CREDITABLE', cost: 111 * JT, credited: 0, monthly: 1_156_250 },
  { treatment: 'SHARED', cost: 104_400_000, credited: 6_600_000, monthly: 1_087_500 },
];

d('the VAT of a fixed asset (step 12, number 34)', () => {
  it.each(CASES)('$treatment: the form and the Purchase Invoice give one cost, one input VAT and one schedule', async ({ treatment, cost, credited, monthly }) => {
    await inWorld(async (tx, w) => {
      await setCompanyVat(tx, Y, { taxStatus: 'PKP', sharedPct: 60 });
      const byForm = created(await register(w, { ...MACHINE, vatTreatment: treatment }));
      expect(await sumsOf(tx, { id: byForm.acquisitionJournalEntryId })).toEqual({
        [w.registers.fixedAsset.id]: cost, [w.accounts.cash.id]: -111 * JT, ...(credited > 0 ? { [w.inputVat]: credited } : {}),
      });
      expect([byForm.acquisitionCost, byForm.purchasePrice, byForm.vatPct, byForm.vatAmount, byForm.vatCredited].map(Number)).toEqual([cost, 100 * JT, 11, 11 * JT, credited]);
      expect([byForm.vatTreatment, byForm.vatSharePct && Number(byForm.vatSharePct)]).toEqual([treatment, treatment === 'SHARED' ? 60 : null]);

      const invoice = created(await submit(w, { vatTreatment: treatment }));
      const booked = await sumsOf(tx, { entryNumber: `JV-${invoice.invoiceNumber}` });
      expect([booked[w.registers.fixedAsset.id], booked[w.inputVat] ?? 0]).toEqual([cost, credited]);
      const link = { acquisitionSource: 'LINK_PI', counterAccountId: undefined, acquisitionPurchaseInvoiceId: invoice.id };
      expect((await register(w, { ...link, acquisitionCost: cost + 1 })).body.code).toBe('ACQUISITION_EXCEEDS_INVOICE');
      const byInvoice = created(await register(w, { ...link, acquisitionCost: cost }));
      // The VAT stays on the invoice line: the asset stores none, so no report counts it twice.
      expect([byInvoice.purchasePrice, Number(byInvoice.vatAmount), byInvoice.vatTreatment]).toEqual([null, 0, null]);

      const schedule = await scheduleOf(tx, byForm.id);
      expect([schedule.length, schedule[0]]).toEqual([96, monthly]);
      expect(schedule.reduce((sum, a) => sum + a, 0)).toBeCloseTo(cost, 2);
      expect(await scheduleOf(tx, byInvoice.id)).toEqual(schedule);
    });
  });

  it('a company that is not PKP: the PPN is part of the cost, crediting it is refused', async () => {
    await inWorld(async (tx, w) => {
      await setCompanyVat(tx, Y, { taxStatus: 'NON_PKP', sharedPct: 60 });
      for (const vatTreatment of ['CREDITABLE', 'SHARED']) {
        const r = await register(w, { ...MACHINE, vatTreatment });
        expect(r).toMatchObject(refused(VAT_CREDIT_NOT_PKP));
        expect(translateMessage(r.body.error, 'en')).toMatch(/not VAT registered/);
        expect(await submit(w, { vatTreatment })).toMatchObject(refused(VAT_CREDIT_NOT_PKP));
      }
      expect(await tx.fixedAsset.count({ where: { category: 'IT-34' } })).toBe(0);
      const asset = created(await register(w, MACHINE));
      expect(asset).toMatchObject({ vatTreatment: 'NON_CREDITABLE' });
      expect([asset.acquisitionCost, asset.vatAmount, asset.vatCredited].map(Number)).toEqual([111 * JT, 11 * JT, 0]);
      expect((await scheduleOf(tx, asset.id))[0]).toBe(1_156_250);
      const invoice = created(await submit(w, {}));
      expect((await sumsOf(tx, { entryNumber: `JV-${invoice.invoiceNumber}` }))[w.registers.fixedAsset.id]).toBe(111 * JT);
      created(await register(w, { acquisitionSource: 'LINK_PI', counterAccountId: undefined, acquisitionPurchaseInvoiceId: invoice.id, acquisitionCost: 111 * JT }));
    });
  });

  it('a PKP company is always asked; the cost is never typed next to the price; the stored split stays', async () => {
    await inWorld(async (tx, w) => {
      await setCompanyVat(tx, Y, { taxStatus: 'PKP' });
      expect(await register(w, MACHINE)).toMatchObject(refused(VAT_TREATMENT_REQUIRED));
      expect(await register(w, { ...MACHINE, vatTreatment: 'SHARED' })).toMatchObject(refused(VAT_SHARE_NOT_SET));
      expect((await register(w, { ...MACHINE, vatTreatment: 'CREDITABLE', acquisitionCost: 100 * JT })).body.error).toMatch(/jangan keduanya/);
      expect((await register(w, {})).body.error).toMatch(/^Isi harga perolehan/);
      expect(await register(w, { acquisitionCost: 100 * JT, vatPct: 11, vatTreatment: 'CREDITABLE' })).toMatchObject(refused(ASSET_VAT_NOT_APPLICABLE));
      expect(await register(w, { ...MACHINE, vatAmount: 12 * JT, vatTreatment: 'CREDITABLE' })).toMatchObject(refused(ASSET_VAT_MISMATCH));

      await setCompanyVat(tx, Y, { taxStatus: 'PKP', sharedPct: 60 });
      // The Supplier rounded the PPN: its amount wins.
      const asset = created(await register(w, { purchasePrice: 999_995.45, vatPct: 11, vatAmount: 109_999, vatTreatment: 'SHARED' }));
      expect([asset.vatAmount, asset.vatCredited, asset.acquisitionCost].map(Number)).toEqual([109_999, 65_999.4, 1_043_995.05]);
      await setCompanyVat(tx, Y, { taxStatus: 'NON_PKP', sharedPct: 10 });
      const later = await tx.fixedAsset.findUniqueOrThrow({ where: { id: asset.id } });
      expect([later.vatSharePct, later.vatCredited, later.acquisitionCost].map(Number)).toEqual([60, 65_999.4, 1_043_995.05]);
      // Without PPN nothing is asked.
      expect(created(await register(w, { purchasePrice: 5 * JT }))).toMatchObject({ vatTreatment: null });
    });
  });

  it('refuses VAT fields where the PPN is elsewhere, and PPh on an asset line', async () => {
    await inWorld(async (tx, w) => {
      await setCompanyVat(tx, Y, { taxStatus: 'PKP', sharedPct: 60 });
      for (const over of [{ acquisitionSource: 'LINK_PI', acquisitionPurchaseInvoiceId: w.fy.id }, { acquisitionSource: 'OPENING', openingAccumulated: 0, remainingMonths: 96 }]) {
        expect(await register(w, { ...MACHINE, vatTreatment: 'CREDITABLE', counterAccountId: undefined, ...over })).toMatchObject(refused(ASSET_VAT_NOT_APPLICABLE));
      }
      expect(await submit(w, { vatTreatment: 'CREDITABLE', pphPct: 2 })).toMatchObject(refused(PI_ASSET_LINE_TAX));
      await setCompanyVat(tx, Y, { taxStatus: null });
      expect(await submit(w, {})).toMatchObject(refused(PI_ASSET_LINE_TAX));
      for (const over of [{}, { vatTreatment: 'CREDITABLE' }]) {
        const r = await register(w, { ...MACHINE, ...over });
        expect(r).toMatchObject(refused(ASSET_VAT_STATUS_UNSET));
        expect(translateMessage(r.body.error, 'en')).toMatch(/is not set in Settings > Company/);
      }
      created(await register(w, { purchasePrice: 5 * JT }));
    });
  });
});
