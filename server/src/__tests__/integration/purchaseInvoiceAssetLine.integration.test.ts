/**
 * E8-R4 (PR-10.A5): fixed assets bought through a Purchase Invoice, through the real routes.
 * - A 120 jt machine line on a fixed asset account: Dr asset / Cr payable 120 jt, no stock; two assets
 *   of 60 jt are registered from it (LINK_PI), a third is refused; the invoice detail shows what is left.
 * - biayaLain never takes a fixed asset account, nor does a line on an account without the role.
 * - A fixed asset line never credits its account and has no PPN or PPh.
 * - While an asset is registered the invoice cannot be cancelled; it can once the registration is taken back.
 * - The price of a fixed asset line is never revised, registered or not, so the register equals the GL on
 *   every date; a line on another account still can.
 * - Months before the cut-over date, and an invoice dated after the first depreciation, as for a linked journal.
 * - Committed race: a cancel that starts during an uncommitted registration is refused.
 * Fixture year 2450: rollback transactions, and committed rows deleted afterwards for the race.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, client: null as PrismaClient | null }));
/** The rollback transaction while one is open, else the real client (the race needs separate connections). */
vi.mock('../../lib/prisma', () => {
  const inTx = txPrismaProxy(state);
  return {
    prisma: new Proxy({} as PrismaClient, {
      get: (_target, key: string) => {
        const target = (state.tx ? inTx : state.client) as unknown as Record<string, unknown>;
        const value = target[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }),
  };
});
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import coaRouter from '../../routes/coa';
import fixedAssetsRouter from '../../routes/fixedAssets';
import purchaseRouter from '../../routes/purchase';
import purchaseReturnsRouter from '../../routes/purchaseReturns';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { ACCOUNT_ROOT_TYPE } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import {
  ACQUISITION_EXCEEDS_INVOICE, ACQUISITION_INVOICE_INACTIVE, ACQUISITION_INVOICE_NO_ASSET_LINE, ACQUISITION_INVOICE_TOO_LATE,
  PI_ASSET_LINE_NOT_REVISABLE, PI_LINE_HAS_FIXED_ASSET,
} from '../../services/assets/assetPurchaseInvoice';
import { registerFixedAssetInTx } from '../../services/assets/fixedAssetAcquisition';
import { CLOSED_MONTHS_UNDECIDED } from '../../services/assets/fixedAssetOpening';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { PI_ASSET_LINE_NEGATIVE, PI_ASSET_LINE_TAX } from '../../services/purchaseInvoiceLineAccounts';
import { PURCHASE_RETURN_SERVICE_LINE } from '../../services/purchaseReturnSources';
import { assertApClean, piServiceLine } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, createReportWorld, leaf, setCutoverDay } from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, createAssetAccounts, createRegisterWorld, registerDifferences, type RegisterWorld, depreciateFromNextMonth,
} from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2450;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
/** Purchase price revisions are dated by the clock. */
const NOW = new Date(`${day('05-20')}T03:00:00.000Z`);

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
  state.client = prisma;
});

afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends RegisterWorld {
  actor: { userId: string; role: string };
}

const inventoryDifference = async (tx: Tx) => (await findInventoryGlDiffs(tx)).total.difference.toString();

/** Runs `fn` in a rolled back world; afterwards payables, stock book, reports and asset register agree with the GL. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>, { registered = true }: { registered?: boolean } = {}) {
  const reset = () => {
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  };
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await depreciateFromNextMonth(tx);
      reset();
      vi.useFakeTimers({ toFake: ['Date'], now: NOW });
      try {
        const base = await createRegisterWorld(tx, Y);
        const actor = await createCapUser(tx, ['doc.cancel', 'journal.control', 'approval.bypass'], {
          perms: { purchase_invoice: 'edit', fixed_assets: 'edit' },
        });
        const before = await registerDifferences(tx, day('12-31'), ['assets']);
        const [stockBefore, movements] = [await inventoryDifference(tx), await tx.stockMovement.count()];
        await fn(tx, { ...base, actor });
        expect(await inventoryDifference(tx)).toBe(stockBefore);
        expect(await tx.stockMovement.count()).toBe(movements);
        await assertApClean(tx, [base.supplier.id]);
        if (registered) await assertRegistersMatchGl(tx, day('12-31'), { registers: ['assets'], before });
        await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties: [base.supplier.id] });
      } finally {
        state.tx = null;
        vi.useRealTimers();
        reset();
      }
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const submitInvoice = (w: World, lines: ReadonlyArray<{ accountId: string; itemName: string; rate: number; taxPct?: number; pphPct?: number }>, over: Record<string, unknown> = {}) =>
  callRoute(purchaseRouter, 'post', '/', {
    ...w.actor, body: { date: day('03-05'), partyId: w.supplier.id, items: lines.map(({ accountId, ...l }) => piServiceLine(accountId, l)), ...over },
  });
const machine = (w: World, rate = 120 * JT) => ({ accountId: w.registers.fixedAsset.id, itemName: 'Mesin giling', rate });
const invoiced = async (w: World, ...args: Parameters<typeof submitInvoice> extends [World, ...infer R] ? R : never) => {
  const r = await submitInvoice(w, ...args);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; invoiceNumber: string; items: Array<{ id: string; accountId: string }> };
};

const register = (w: World, purchaseInvoiceId: string, cost: number, over: Record<string, unknown> = {}): Promise<RouteResult> =>
  callRoute(fixedAssetsRouter, 'post', '/', {
    ...w.actor,
    body: {
      name: 'IT-A5 Mesin', category: 'IT-A5', acquisitionDate: day('03-05'), acquisitionCost: cost, usefulLifeMonths: 60,
      assetAccountId: w.registers.fixedAsset.id, depreciationAccountId: w.registers.depreciationExpense.id,
      accumulatedDepAccountId: w.registers.accumulated.id,
      acquisitionSource: 'LINK_PI', acquisitionPurchaseInvoiceId: purchaseInvoiceId, ...over,
    },
  });
const takeBack = (w: World, id: string) => callRoute(fixedAssetsRouter, 'post', '/:id/cancel-registration', {
  ...w.actor, params: { id }, body: { reason: 'Salah pilih akun' },
});
const cancelInvoice = (w: World, id: string) => callRoute(purchaseRouter, 'post', '/:id/cancel', { ...w.actor, params: { id }, body: {} });
const revise = (w: World, id: string, itemId: string, rate: number) => callRoute(purchaseRouter, 'post', '/:id/revise-price', {
  ...w.actor, params: { id }, body: { lines: [{ itemId, newRate: rate }], reason: 'Harga final dari Supplier' },
});
const fixedAssetsOf = async (w: World, id: string) =>
  (await callRoute(purchaseRouter, 'get', '/:id', { ...w.actor, params: { id } })).body.fixedAssets;

const glOf = async (tx: Tx, accountId: string) =>
  Number((await accountBalancesAsOf(tx, day('12-31'), { accountIds: [accountId] })).get(accountId)?.balance ?? 0);
const refused = (code: string) => ({ status: 400, body: { code } });

d('a fixed asset line on a Purchase Invoice (E8-R4)', () => {
  it('120 jt: Dr asset / Cr payable; two assets of 60 jt are registered, a third is refused', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await invoiced(w, [machine(w)]);
      const journal = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${invoice.invoiceNumber}` }, include: { items: true } });
      const payable = await systemAccounts.getAccount('AP');
      expect(journal.items.map((i) => [i.accountId, Number(i.debit), Number(i.credit)]).sort((a, b) => Number(b[1]) - Number(a[1]))).toEqual([
        [w.registers.fixedAsset.id, 120 * JT, 0], [payable.id, 0, 120 * JT],
      ]);
      const account = { accountId: w.registers.fixedAsset.id, itemNames: ['Mesin giling'], booked: 120 * JT };
      expect(await fixedAssetsOf(w, invoice.id)).toMatchObject({ accounts: [{ ...account, registered: 0, left: 120 * JT }], assets: [] });

      const first = await register(w, invoice.id, 60 * JT);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(first.body).toMatchObject({
        acquisitionSource: 'LINK_PI',
        acquisitionJournalEntry: { id: journal.id },
        acquisitionPurchaseInvoice: { id: invoice.id, invoiceNumber: invoice.invoiceNumber },
      });
      const second = await register(w, invoice.id, 60 * JT);
      expect(second.status, JSON.stringify(second.body)).toBe(201);
      expect(await register(w, invoice.id, 1)).toMatchObject(refused(ACQUISITION_EXCEEDS_INVOICE));

      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(120 * JT);
      expect(await fixedAssetsOf(w, invoice.id)).toMatchObject({
        accounts: [{ ...account, registered: 120 * JT, left: 0 }],
        assets: [{ id: first.body.id, acquisitionCost: 60 * JT, status: 'Active' }, { id: second.body.id }],
      });
    });
  });

  it('the assets of one file share what the invoice booked', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await invoiced(w, [machine(w)]);
      const row = (name: string, cost: number) => ({
        name, category: 'IT-A5', acquisitionDate: day('03-05'), acquisitionCost: cost, depreciationMethod: 'none', assetAccountId: w.registers.fixedAsset.id,
      });
      const importer = await createCapUser(tx, [], { superAdmin: true });
      const importFile = (assets: object[]) => callRoute(fixedAssetsRouter, 'post', '/import', {
        ...importer, body: { acquisitionSource: 'LINK_PI', acquisitionPurchaseInvoiceId: invoice.id, assets },
      });
      expect(await importFile([row('A', 60 * JT), row('B', 61 * JT)])).toMatchObject(refused(ACQUISITION_EXCEEDS_INVOICE));
      expect(await tx.fixedAsset.count({ where: { acquisitionPurchaseInvoiceId: invoice.id } })).toBe(0);
      const both = await importFile([row('A', 60 * JT), row('B', 60 * JT)]);
      expect(both.status, JSON.stringify(both.body)).toBeLessThan(300);
      expect(await tx.fixedAsset.count({ where: { acquisitionPurchaseInvoiceId: invoice.id, acquisitionSource: 'LINK_PI' } })).toBe(2);
    });
  });

  it('refuses biayaLain on the asset account and a line on an account without the role; also before queueing for approval', async () => {
    await inWorld(async (tx, w) => {
      const unmapped = await leaf(tx, 'ASET-LAIN', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      const service = { accountId: w.accounts.expense.id, itemName: 'Pasang mesin', rate: 5 * JT };
      const asset = w.registers.fixedAsset.id;
      expect(await submitInvoice(w, [service], { biayaLain: 2 * JT, biayaLainAccountId: asset })).toMatchObject(refused(ACCOUNT_ROOT_TYPE));
      expect(await submitInvoice(w, [machine(w)], { biayaLain: 2 * JT, biayaLainAccountId: asset })).toMatchObject(refused(ACCOUNT_ROOT_TYPE));
      expect(await submitInvoice(w, [{ ...machine(w), accountId: unmapped.id }])).toMatchObject(refused(ACCOUNT_ROOT_TYPE));

      const staff = await createCapUser(tx, [], { perms: { purchase_invoice: 'edit' } });
      const queue = (accountId: string) => submitInvoice({ ...w, actor: staff }, [{ ...machine(w), accountId }]);
      expect(await queue(unmapped.id)).toMatchObject(refused(ACCOUNT_ROOT_TYPE));
      expect((await queue(asset)).status).toBe(202);
      expect(await glOf(tx, asset)).toBe(0);

      const idsOf = async (rule: string) => new Set(((await callRoute(coaRouter, 'get', '/flat', { ...w.actor, query: { rule } })).body as Array<{ id: string }>).map((a) => a.id));
      const [forLine, forAsset] = [await idsOf('purchase_line'), await idsOf('purchase_asset_line')];
      expect([forLine.has(asset), forLine.has(w.accounts.expense.id)]).toEqual([false, true]);
      expect([asset, w.accounts.expense.id, unmapped.id, w.registers.accumulated.id].map((id) => forAsset.has(id))).toEqual([true, false, false, false]);
    });
  });

  it('a registered asset holds the invoice and the price of its line; taking the registration back frees both', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await invoiced(w, [machine(w), { accountId: w.accounts.expense.id, itemName: 'Pasang mesin', rate: 5 * JT }]);
      const lineOn = (accountId: string) => invoice.items.find((i) => i.accountId === accountId)!.id;
      const assetLine = lineOn(w.registers.fixedAsset.id);
      const asset = await register(w, invoice.id, 120 * JT);
      expect(asset.status, JSON.stringify(asset.body)).toBe(201);

      const cancelled = await cancelInvoice(w, invoice.id);
      expect(cancelled, JSON.stringify(cancelled.body)).toMatchObject(refused(PI_LINE_HAS_FIXED_ASSET));
      expect(cancelled.body.error).toContain(asset.body.assetNumber);
      expect(await revise(w, invoice.id, assetLine, 110 * JT)).toMatchObject(refused(PI_LINE_HAS_FIXED_ASSET));
      const returned = await callRoute(purchaseReturnsRouter, 'post', '/', {
        ...w.actor, body: { date: day('04-01'), purchaseInvoiceId: invoice.id, reason: 'Mesin rusak', items: [{ purchaseInvoiceItemId: assetLine, quantity: 1 }] },
      });
      expect(returned, JSON.stringify(returned.body)).toMatchObject(refused(PURCHASE_RETURN_SERVICE_LINE));
      const service = await revise(w, invoice.id, lineOn(w.accounts.expense.id), 6 * JT);
      expect(service.status, JSON.stringify(service.body)).toBe(200);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(120 * JT);

      expect((await takeBack(w, asset.body.id)).status).toBe(200);
      const accepted = await cancelInvoice(w, invoice.id);
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(0);
      expect(await glOf(tx, w.accounts.expense.id)).toBe(0);
      expect(await register(w, invoice.id, 120 * JT)).toMatchObject(refused(ACQUISITION_INVOICE_INACTIVE));
    });
  });

  it('the price of an asset line is not revised before the registration either; cancel and re-enter keeps register = GL on every date', async () => {
    await inWorld(async (tx, w) => {
      const days = ['03-04', '03-05', '03-31', '05-19', '05-20'].map(day);
      const before = new Map<string, Awaited<ReturnType<typeof registerDifferences>>>();
      for (const on of days) before.set(on, await registerDifferences(tx, on, ['assets']));
      const invoice = await invoiced(w, [machine(w), { accountId: w.accounts.expense.id, itemName: 'Pasang mesin', rate: 5 * JT }]);
      const lineOn = (accountId: string) => invoice.items.find((i) => i.accountId === accountId)!.id;
      const assetLine = lineOn(w.registers.fixedAsset.id);
      for (const rate of [130 * JT, 100 * JT]) {
        expect(await revise(w, invoice.id, assetLine, rate)).toMatchObject(refused(PI_ASSET_LINE_NOT_REVISABLE));
      }
      expect((await revise(w, invoice.id, lineOn(w.accounts.expense.id), 6 * JT)).status).toBe(200);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(120 * JT);

      expect((await cancelInvoice(w, invoice.id)).status).toBe(200);
      const corrected = await invoiced(w, [machine(w, 130 * JT)]);
      expect(await register(w, corrected.id, 131 * JT)).toMatchObject(refused(ACQUISITION_EXCEEDS_INVOICE));
      expect((await register(w, corrected.id, 130 * JT)).status).toBe(201);
      for (const on of days) await assertRegistersMatchGl(tx, on, { registers: ['assets'], before: before.get(on) });
    });
  });

  it('refuses a line that credits the asset account, and PPN or PPh on it; a deduction next to the machine lowers its cost', async () => {
    await inWorld(async (tx, w) => {
      const rebate = { accountId: w.registers.fixedAsset.id, itemName: 'Potongan harga mesin', rate: -5 * JT };
      const service = { accountId: w.accounts.expense.id, itemName: 'Servis', rate: 20 * JT };
      expect(await submitInvoice(w, [service, rebate])).toMatchObject(refused(PI_ASSET_LINE_NEGATIVE));
      expect(await submitInvoice(w, [{ ...machine(w), taxPct: 11 }])).toMatchObject(refused(PI_ASSET_LINE_TAX));
      expect(await submitInvoice(w, [{ ...machine(w), pphPct: 2 }])).toMatchObject(refused(PI_ASSET_LINE_TAX));
      const staff = await createCapUser(tx, [], { perms: { purchase_invoice: 'edit' } });
      expect(await submitInvoice({ ...w, actor: staff }, [service, rebate])).toMatchObject(refused(PI_ASSET_LINE_NEGATIVE));
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(0);

      const invoice = await invoiced(w, [machine(w), rebate]);
      expect(await register(w, invoice.id, 120 * JT)).toMatchObject(refused(ACQUISITION_EXCEEDS_INVOICE));
      expect((await register(w, invoice.id, 115 * JT)).status).toBe(201);
    });
  });

  it('refuses another asset account, an invoice dated after the first depreciation, and a missing or unused field', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await invoiced(w, [machine(w)], { date: day('05-05') });
      const other = await createAssetAccounts(tx);
      expect(await register(w, invoice.id, JT, { acquisitionDate: day('05-05'), assetAccountId: other.asset.id }))
        .toMatchObject(refused(ACQUISITION_INVOICE_NO_ASSET_LINE));
      expect(await register(w, invoice.id, JT, { acquisitionDate: day('03-05') })).toMatchObject(refused(ACQUISITION_INVOICE_TOO_LATE));
      expect((await register(w, invoice.id, JT, { acquisitionPurchaseInvoiceId: null })).status).toBe(400);
      expect((await register(w, invoice.id, JT, { acquisitionDate: day('05-05'), closedMonths: 'IN_OPENING' })).status).toBe(400);
    }, { registered: false });
  });

  it('months before the cut-over date are asked about and caught up', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await invoiced(w, [machine(w)]);
      await setCutoverDay(tx, day('05-01'));
      expect(await register(w, invoice.id, 120 * JT)).toMatchObject({ status: 409, body: { code: CLOSED_MONTHS_UNDECIDED } });
      const late = await register(w, invoice.id, 120 * JT, { closedMonths: 'ARREARS' });
      expect(late.status, JSON.stringify(late.body)).toBe(201);
      expect(await glOf(tx, w.registers.accumulated.id)).toBe(-2 * JT);
    });
  });
});

d('committed race on one invoice', () => {
  it('a cancel that starts while a registration is not committed yet waits, then is refused', async () => {
    const db = prisma as unknown as Tx;
    const base = await createReportWorld(db, Y);
    const accounts = await createAssetAccounts(db);
    systemAccounts.invalidateCache();
    const actor = await createCapUser(db, ['doc.cancel', 'approval.bypass'], { perms: { purchase_invoice: 'edit' } });
    const w = { ...base, actor, registers: { fixedAsset: accounts.asset } } as unknown as World;
    try {
      const invoice = await invoiced(w, [machine(w)]);
      let cancel!: Promise<RouteResult>;
      await prisma.$transaction(async (tx) => {
        await registerFixedAssetInTx(tx, {
          name: 'IT-A5 Mesin', category: 'IT-A5', acquisitionCost: 120 * JT, salvageValue: 0, usefulLifeMonths: 60,
          assetAccountId: accounts.asset.id, depreciationAccountId: accounts.expense.id, accumulatedDepAccountId: accounts.accum.id,
          acquisitionDay: day('03-05'), acquisition: { source: 'LINK_PI', purchaseInvoiceId: invoice.id },
        }, base.userId);
        cancel = cancelInvoice(w, invoice.id);
        await new Promise((r) => setTimeout(r, 400));
      }, { timeout: 15_000 });
      expect(await cancel).toMatchObject(refused(PI_LINE_HAS_FIXED_ASSET));

      // Takes the payable back out of the shared account, whose stored balance outlives the rows deleted below.
      await prisma.fixedAsset.updateMany({ where: { fiscalYearId: base.fy.id }, data: { status: 'Cancelled' } });
      expect((await cancelInvoice(w, invoice.id)).status).toBe(200);
    } finally {
      const inYear = { fiscalYearId: base.fy.id };
      const accountIds = [accounts.asset.id, accounts.accum.id, accounts.expense.id, ...Object.values(base.accounts).map((a) => a.id)];
      await prisma.depreciationEntry.deleteMany({ where: { fixedAsset: inYear } });
      await prisma.fixedAsset.deleteMany({ where: inYear });
      await prisma.accountingLedgerEntry.deleteMany({ where: inYear });
      await prisma.journalItem.deleteMany({ where: { journalEntry: inYear } });
      await prisma.journalEntry.deleteMany({ where: inYear });
      await prisma.purchaseInvoice.deleteMany({ where: inYear });
      await prisma.systemAccountMapping.deleteMany({ where: { accountId: { in: accountIds } } });
      await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
      await prisma.party.deleteMany({ where: { id: { in: [base.customer.id, base.supplier.id] } } });
      await prisma.fiscalYear.delete({ where: { id: base.fy.id } });
      await prisma.user.delete({ where: { id: actor.userId } });
      await prisma.role.delete({ where: { key: actor.role } });
      systemAccounts.invalidateCache();
    }
  });
});
