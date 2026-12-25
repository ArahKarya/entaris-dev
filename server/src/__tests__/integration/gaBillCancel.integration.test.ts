/**
 * Integration test: cancelling and racing a vehicle tax or material request bill (services/gaFinance.ts).
 * - the cancel of a bill on a purchase invoice whose price was revised (3 jt to 3,5 jt) cancels the
 *   invoice through the purchase module, revision journal and record included, so the AP subledger
 *   stays equal to the GL; the voided journals carry the user and reason;
 * - without doc.cancel (asked by the purchase module's cancel) it is refused with 403 and nothing
 *   changes; a bill paid by journal needs no doc.cancel;
 * - a pay or cancel started while another holds the bill waits and then sees its result (one journal,
 *   never two), and a cancel started while a payment holds the invoice refuses the paid invoice.
 * The service log has the same cases in gaVehicleJournal and gaVehicleJournalRace.
 * The first group lives in rollback transactions (fixture year 2542); the races need committed rows
 * on several connections, created for real in fixture year 2543 and deleted after.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertApClean } from '../helpers/purchaseFlowFixture';
import { createReportWorld, mapCashAccount } from '../helpers/reportFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import eamRouter from '../../routes/paymentRequestEam';
import {
  GA_SERVICE_LOG_INVOICE_CANCEL_FORBIDDEN, cancelMaterialRequestPaymentInTx, cancelVehicleTaxPaymentInTx,
  payMaterialRequestInTx, payVehicleTaxInTx,
} from '../../services/gaFinance';
import { revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { systemAccounts } from '../../services/systemAccounts';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2542;
const RACE_YEAR = 2543;
const AMOUNT = 3_000_000;
const REVISED = 3_500_000;

type Kind = 'VEHICLE_TAX' | 'MATERIAL_REQUEST';
type User = { userId: string; role: string };
const KINDS: readonly Kind[] = ['VEHICLE_TAX', 'MATERIAL_REQUEST'];

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A vehicle with one unpaid bill of AMOUNT; every code carries `t`. */
async function createBill(tx: Tx, kind: Kind, year: number, userId: string, t: string): Promise<string> {
  const day = new Date(`${year}-03-10`);
  const category = await tx.gaAssetCategory.create({ data: { code: `IT${year}-C-${t}`, name: 'Kendaraan uji' } });
  const branch = await tx.gaBranch.create({ data: { code: `IT${year}-B-${t}`, name: 'Cabang uji' } });
  const asset = await tx.gaAsset.create({ data: { code: `IT${year}-A-${t}`, name: 'Mobil uji', categoryId: category.id, branchId: branch.id } });
  if (kind === 'VEHICLE_TAX') {
    return (await tx.gaVehicleTax.create({ data: { assetId: asset.id, type: 'PAJAK_KENDARAAN', periodYear: year, amount: AMOUNT, dueDate: day } })).id;
  }
  return (await tx.gaMaterialRequest.create({
    data: {
      code: `IT${year}-MR-${t}`, status: 'APPROVED', assetId: asset.id, requestedById: userId, approvedAt: day,
      items: { create: [{ itemName: 'Filter', quantity: 1, uom: 'pcs', unitPrice: AMOUNT }] },
    },
  })).id;
}

const readBill = (tx: Tx, kind: Kind, id: string) =>
  kind === 'VEHICLE_TAX'
    ? tx.gaVehicleTax.findUniqueOrThrow({ where: { id }, select: { status: true, journalEntryId: true, purchaseInvoiceId: true } })
    : tx.gaMaterialRequest.findUniqueOrThrow({ where: { id }, select: { status: true, journalEntryId: true, purchaseInvoiceId: true } });

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World { expenseId: string; cashId: string; supplierId: string; finance: User; financeCancel: User; userId: string }

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createReportWorld(tx, YEAR);
      await mapCashAccount(tx, base.accounts.cash.id);
      systemAccounts.invalidateCache();
      const supplier = await tx.party.create({ data: { name: `IT-${YEAR} Samsat ${tag()}`, partyType: 'Supplier', isActive: true } });
      const perms = { payment_request: 'edit' } as const;
      await fn(tx, {
        expenseId: base.accounts.expense.id, cashId: base.accounts.cash.id, supplierId: supplier.id, userId: base.userId,
        finance: await createCapUser(tx, [], { perms }),
        financeCancel: await createCapUser(tx, ['doc.cancel'], { perms }),
      });
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

const payRoute = (w: World, kind: Kind, id: string, method: 'JOURNAL' | 'PURCHASE_INVOICE') =>
  callRoute(eamRouter, 'post', '/:kind/:id/pay', {
    ...w.finance, params: { kind, id },
    body: {
      method, date: `${YEAR}-03-10`, accountId: w.expenseId,
      ...(method === 'JOURNAL' ? { creditAccountId: w.cashId } : { partyId: w.supplierId }),
    },
  });

const cancelRoute = (user: User, kind: Kind, id: string) =>
  callRoute(eamRouter, 'post', '/:kind/:id/cancel', { ...user, params: { kind, id }, body: { reason: 'Salah tagihan' } });

d('cancelling a vehicle tax or material request bill', () => {
  it.each(KINDS)('%s: the cancel of a revised invoice voids the revision journal with the invoice', async (kind) => {
    // The revision is dated now: keep it in the fixture year.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${YEAR}-04-10T03:00:00Z`));
    try {
      await inWorld(async (tx, w) => {
        const id = await createBill(tx, kind, YEAR, w.userId, tag());
        const paid = await payRoute(w, kind, id, 'PURCHASE_INVOICE');
        expect(paid.status, JSON.stringify(paid.body)).toBe(200);
        const billed = await readBill(tx, kind, id);
        const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: billed.purchaseInvoiceId! }, include: { items: true } });
        await revisePurchaseInvoiceInTx(tx, {
          invoiceId: pi.id, lines: [{ itemId: pi.items[0].id, newRate: REVISED }], reason: 'Denda susulan',
        }, w.finance.userId);
        const revision = await tx.journalEntry.findFirstOrThrow({ where: { narration: { startsWith: `Revisi harga ${pi.invoiceNumber} (` } } });
        await assertApClean(tx, [w.supplierId]);

        const res = await cancelRoute(w.financeCancel, kind, id);
        expect(res.status, JSON.stringify(res.body)).toBe(200);

        const after = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
        expect([after.status, Number(after.outstanding)]).toEqual(['Cancelled', 0]);
        for (const journalId of [billed.journalEntryId!, revision.id]) {
          const je = await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId } });
          expect([je.status, je.cancelledById, je.cancelReason]).toEqual(['Cancelled', w.financeCancel.userId, 'Salah tagihan']);
        }
        expect(await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: pi.id, status: 'Active' } })).toBe(0);
        expect(await readBill(tx, kind, id)).toEqual({
          status: kind === 'VEHICLE_TAX' ? 'IN_PROCESS' : 'APPROVED', journalEntryId: null, purchaseInvoiceId: null,
        });
        expect(Number((await tx.account.findUniqueOrThrow({ where: { id: w.expenseId } })).balance)).toBe(0);
        await assertApClean(tx, [w.supplierId]);
      });
    } finally {
      vi.useRealTimers();
    }
  }, 120_000);

  it.each(KINDS)('%s: cancelling its invoice needs doc.cancel, cancelling its journal does not', async (kind) => {
    await inWorld(async (tx, w) => {
      const id = await createBill(tx, kind, YEAR, w.userId, tag());
      expect((await payRoute(w, kind, id, 'PURCHASE_INVOICE')).status).toBe(200);
      const billed = await readBill(tx, kind, id);

      const refused = await cancelRoute(w.finance, kind, id);
      expect([refused.status, refused.body.code]).toEqual([403, GA_SERVICE_LOG_INVOICE_CANCEL_FORBIDDEN]);
      const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: billed.purchaseInvoiceId! } });
      expect([pi.status, Number(pi.outstanding)]).toEqual(['Submitted', AMOUNT]);
      expect(await readBill(tx, kind, id)).toEqual(billed);

      expect((await cancelRoute(w.financeCancel, kind, id)).status).toBe(200);
      expect((await payRoute(w, kind, id, 'JOURNAL')).status).toBe(200);
      const { journalEntryId } = await readBill(tx, kind, id);
      expect((await cancelRoute(w.finance, kind, id)).status).toBe(200);
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: journalEntryId! } })).status).toBe('Cancelled');
      await assertApClean(tx, [w.supplierId]);
    });
  }, 120_000);
});

/** Whether `p` is still waiting after `ms`: the racing writer must be. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

/**
 * A committed bill; `journalId` is a Draft journal without lines, so no balance moves. `linked` puts it
 * on the bill, `invoiced` a Submitted invoice too.
 */
async function seedBill(kind: Kind, opts: { linked?: boolean; invoiced?: boolean } = {}) {
  const t = tag();
  const admin = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
  const fy = await createFiscalYear(prisma as unknown as Tx, { year: RACE_YEAR });
  const asset = { code: `IT${RACE_YEAR}-A-${t}` };
  const cleanup = async () => {
    await prisma.gaVehicleTax.deleteMany({ where: { asset } });
    await prisma.gaMaterialRequestItem.deleteMany({ where: { materialRequest: { asset } } });
    await prisma.gaMaterialRequest.deleteMany({ where: { asset } });
    await prisma.purchaseInvoice.deleteMany({ where: { invoiceNumber: `IT${RACE_YEAR}-PI-${t}` } });
    await prisma.party.deleteMany({ where: { name: `IT${RACE_YEAR}-Samsat-${t}` } });
    await prisma.gaAsset.deleteMany({ where: asset });
    await prisma.gaBranch.deleteMany({ where: { code: `IT${RACE_YEAR}-B-${t}` } });
    await prisma.gaAssetCategory.deleteMany({ where: { code: `IT${RACE_YEAR}-C-${t}` } });
    await prisma.journalEntry.deleteMany({ where: { entryNumber: `IT${RACE_YEAR}-JV-${t}` } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
  };
  try {
    const id = await createBill(prisma as unknown as Tx, kind, RACE_YEAR, admin.id, t);
    const date = new Date(`${RACE_YEAR}-03-10`);
    const journal = await prisma.journalEntry.create({
      data: { entryNumber: `IT${RACE_YEAR}-JV-${t}`, date, fiscalYearId: fy.id, createdBy: admin.id, narration: 'IT race' },
    });
    const invoice = opts.invoiced
      ? await prisma.purchaseInvoice.create({
        data: {
          invoiceNumber: `IT${RACE_YEAR}-PI-${t}`, date, fiscalYearId: fy.id, createdBy: admin.id,
          partyId: (await prisma.party.create({ data: { name: `IT${RACE_YEAR}-Samsat-${t}`, partyType: 'Supplier' } })).id,
          status: 'Submitted', grandTotal: AMOUNT, outstanding: AMOUNT,
        },
      })
      : null;
    if (opts.linked) await link(prisma as unknown as Tx, kind, id, journal.id, invoice?.id ?? null);
    return { id, userId: admin.id, journalId: journal.id, invoiceId: invoice?.id ?? null, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

async function link(tx: Tx, kind: Kind, id: string, journalEntryId: string | null, purchaseInvoiceId: string | null = null) {
  const data = { journalEntryId, purchaseInvoiceId };
  if (kind === 'VEHICLE_TAX') await tx.gaVehicleTax.update({ where: { id }, data });
  else await tx.gaMaterialRequest.update({ where: { id }, data });
}

/** Runs `write` in its own transaction and keeps it open until `release`. */
async function hold(write: (tx: Tx) => Promise<unknown>) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let written!: () => void;
  const isWritten = new Promise<void>((r) => { written = r; });
  const done = prisma.$transaction(async (t) => {
    await write(t);
    written();
    await held;
  }, { timeout: 20_000 });
  await Promise.race([isWritten, done]);
  return { release, done };
}

const cancelInTx = (kind: Kind, id: string) =>
  prisma.$transaction<unknown>((t) => {
    const cancel = kind === 'VEHICLE_TAX' ? cancelVehicleTaxPaymentInTx : cancelMaterialRequestPaymentInTx;
    return cancel(t, id, { canCancelInvoice: true });
  }, { timeout: 20_000 });

d('vehicle tax and material request bills racing each other', () => {
  it.each(KINDS)('%s: a pay started during another pay waits and refuses the posted bill', async (kind) => {
    const f = await seedBill(kind);
    try {
      const holder = await hold((t) => link(t, kind, f.id, f.journalId));
      // No supplier: a pay that read the bill before the other one would stop at the supplier check instead.
      const args = { kind, id: f.id, method: 'PURCHASE_INVOICE' as const, userId: f.userId };
      const pay = prisma.$transaction<unknown>(
        (t) => (kind === 'VEHICLE_TAX' ? payVehicleTaxInTx(t, args) : payMaterialRequestInTx(t, args)), { timeout: 20_000 },
      );
      pay.catch(() => undefined);
      const waited = await stillPending(pay);
      holder.release();
      await holder.done;
      await expect(pay).rejects.toThrow(/sudah (dibayar\/)?terjurnal/);
      expect(waited).toBe(true);
      expect((await readBill(prisma as unknown as Tx, kind, f.id)).journalEntryId).toBe(f.journalId);
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it.each(KINDS)('%s: a cancel started during another cancel waits and leaves the journal alone', async (kind) => {
    const f = await seedBill(kind, { linked: true });
    try {
      const holder = await hold((t) => link(t, kind, f.id, null));
      const cancel = cancelInTx(kind, f.id);
      cancel.catch(() => undefined);
      await stillPending(cancel);
      holder.release();
      await holder.done;
      await expect(cancel).rejects.toThrow(/belum memiliki jurnal/);
      const je = await prisma.journalEntry.findUniqueOrThrow({ where: { id: f.journalId } });
      expect([je.status, je.cancelledAt]).toEqual(['Draft', null]);
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it.each(KINDS)('%s: a cancel started while a payment holds the invoice waits and refuses the paid invoice', async (kind) => {
    const f = await seedBill(kind, { linked: true, invoiced: true });
    try {
      const holder = await hold((t) => t.purchaseInvoice.update({ where: { id: f.invoiceId! }, data: { status: 'Paid', outstanding: 0 } }));
      const cancel = cancelInTx(kind, f.id);
      cancel.catch(() => undefined);
      await stillPending(cancel);
      holder.release();
      await holder.done;
      await expect(cancel).rejects.toThrow(/sudah dibayar sebagian\/lunas/);
      const inv = await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: f.invoiceId! } });
      expect(inv.status).toBe('Paid');
      expect(await readBill(prisma as unknown as Tx, kind, f.id)).toMatchObject({ journalEntryId: f.journalId, purchaseInvoiceId: f.invoiceId });
    } finally {
      await f.cleanup();
    }
  }, 60_000);
});
