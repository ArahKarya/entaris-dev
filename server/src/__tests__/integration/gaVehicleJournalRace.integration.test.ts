/**
 * Integration test: writers of one GA vehicle service log racing each other (E7-R6, PR-8.C6 review).
 * Every writer of the log's journal or invoice link locks the log row first, so a writer that starts
 * while another holds the lock waits and then sees the other's result:
 * - the EAM bill queue invoice path started during a direct post refuses "sudah terjurnal" (no
 *   second expense booking, no orphaned journal);
 * - the EAM bill queue cancel started during a direct cancel refuses "belum memiliki jurnal" and
 *   leaves the journal alone;
 * - editing biaya or deleting the log during a direct post is refused, the log keeps its value;
 * - the EAM cancel started while a payment holds the log's purchase invoice waits for that payment
 *   and refuses the paid invoice (no live allocation left on a Cancelled invoice).
 * The holder stands in for the direct post or cancel: it takes the same lock and writes the same
 * link, with a Draft journal without lines so no balance moves.
 *
 * The races need committed rows on several connections, so the fixtures are created for real in
 * fixture year 2357 (its own, §6.3; 2328 is the rollback file's) and deleted after (pattern of
 * fixedAssetDepreciationRace.integration.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';

const state = vi.hoisted(() => ({ client: null as PrismaClient | null }));

// Route handlers use a real client here (not the rollback harness): each `$transaction` is its own
// connection, as in production.
vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const client = state.client;
      if (!client) throw new Error('gaVehicleJournalRace test: no client');
      const value = (client as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
    },
  }),
}));

import vehicleRouter from '../../routes/ga/vehicle';
import { cancelServiceLogInvoiceInTx, payServiceLogViaInvoiceInTx } from '../../services/gaFinance';
import { lockServiceLog } from '../../services/gaVehicleServiceJournal';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2357;
const BIAYA = 3_000_000;

let prisma: PrismaClient;
let pool: Pool;
let userId: string;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  state.client = prisma;
  const user = await prisma.user.findFirst({ where: { role: 'Admin', isActive: true } });
  if (!user) throw new Error('No admin user.');
  userId = user.id;
});

afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Starts `p` and reports whether it settled within `ms`; the racing writer must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

/** A committed EAM log of 3 jt (linked to the Draft journal when `posted`); `cleanup` deletes all of it. */
async function seedLog(opts: { posted?: boolean; invoiced?: boolean } = {}) {
  const t = tag();
  const fy = await createFiscalYear(prisma as unknown as Tx, { year: YEAR });
  const cleanup = async () => {
    await prisma.gaVehicleServiceLog.deleteMany({ where: { asset: { code: `IT${YEAR}-GA-${t}` } } });
    await prisma.purchaseInvoice.deleteMany({ where: { invoiceNumber: `IT${YEAR}-PI-${t}` } });
    await prisma.party.deleteMany({ where: { name: `IT${YEAR}-Bengkel-${t}` } });
    await prisma.gaVehicleData.deleteMany({ where: { asset: { code: `IT${YEAR}-GA-${t}` } } });
    await prisma.gaAsset.deleteMany({ where: { code: `IT${YEAR}-GA-${t}` } });
    await prisma.gaBranch.deleteMany({ where: { code: `IT${YEAR}-GAB-${t}` } });
    await prisma.gaAssetCategory.deleteMany({ where: { code: `IT${YEAR}-GAC-${t}` } });
    await prisma.journalEntry.deleteMany({ where: { entryNumber: `IT${YEAR}-JV-${t}` } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
  };
  try {
    const category = await prisma.gaAssetCategory.create({ data: { code: `IT${YEAR}-GAC-${t}`, name: 'Kendaraan uji' } });
    const branch = await prisma.gaBranch.create({ data: { code: `IT${YEAR}-GAB-${t}`, name: 'Cabang uji' } });
    const asset = await prisma.gaAsset.create({ data: { code: `IT${YEAR}-GA-${t}`, name: 'Mobil uji', categoryId: category.id, branchId: branch.id } });
    const journal = await prisma.journalEntry.create({
      data: { entryNumber: `IT${YEAR}-JV-${t}`, date: new Date(`${YEAR}-03-10`), fiscalYearId: fy.id, createdBy: userId, narration: 'IT race' },
    });
    // The billed state only (no lines, Draft journal): the cancel reads status and outstanding.
    const invoice = opts.invoiced
      ? await prisma.purchaseInvoice.create({
        data: {
          invoiceNumber: `IT${YEAR}-PI-${t}`, date: new Date(`${YEAR}-03-10`), fiscalYearId: fy.id, createdBy: userId,
          partyId: (await prisma.party.create({ data: { name: `IT${YEAR}-Bengkel-${t}`, partyType: 'Supplier' } })).id,
          status: 'Submitted', grandTotal: BIAYA, outstanding: BIAYA,
        },
      })
      : null;
    const log = await prisma.gaVehicleServiceLog.create({
      data: {
        assetId: asset.id, tanggal: new Date(`${YEAR}-03-10`), jenisService: 'OLI', deskripsi: 'Ganti oli', biaya: BIAYA, source: 'EAM',
        journalEntryId: opts.posted || invoice ? journal.id : null,
        purchaseInvoiceId: invoice?.id ?? null,
      },
    });
    return { assetId: asset.id, logId: log.id, journalId: journal.id, invoiceId: invoice?.id ?? null, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

/**
 * Holds the log lock in its own transaction after writing `journalEntryId` (a direct post or cancel);
 * `release` commits it.
 */
async function holdLog(logId: string, journalEntryId: string | null) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => { locked = r; });
  const done = prisma.$transaction(async (t) => {
    await lockServiceLog(t, logId);
    await t.gaVehicleServiceLog.update({ where: { id: logId }, data: { journalEntryId } });
    locked();
    await held;
  }, { timeout: 20000 });
  await isLocked;
  return { release, done };
}

d('GA vehicle service log writers racing each other (E7-R6)', () => {
  it('the EAM invoice path started during a direct post waits and refuses the posted log', async () => {
    const f = await seedLog();
    try {
      const holder = await holdLog(f.logId, f.journalId);
      // No supplier: a writer that read the log before the post would stop at the supplier check instead.
      const pay = prisma.$transaction((t) => payServiceLogViaInvoiceInTx(t, {
        kind: 'SERVICE_LOG', id: f.logId, method: 'PURCHASE_INVOICE', userId,
      } as Parameters<typeof payServiceLogViaInvoiceInTx>[1]), { timeout: 20000 });
      expect(await stillPending(pay)).toBe(true);
      holder.release();
      await holder.done;
      await expect(pay).rejects.toThrow(/sudah terjurnal/);
      const log = await prisma.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: f.logId } });
      expect([log.journalEntryId, log.purchaseInvoiceId]).toEqual([f.journalId, null]);
    } finally {
      await f.cleanup();
    }
  });

  it('the EAM cancel started during a direct cancel waits and leaves the journal alone', async () => {
    const f = await seedLog({ posted: true });
    try {
      const holder = await holdLog(f.logId, null);
      const cancel = prisma.$transaction((t) => cancelServiceLogInvoiceInTx(t, f.logId, { canCancelInvoice: true }), { timeout: 20000 });
      expect(await stillPending(cancel)).toBe(true);
      holder.release();
      await holder.done;
      await expect(cancel).rejects.toThrow(/belum memiliki jurnal/);
      const je = await prisma.journalEntry.findUniqueOrThrow({ where: { id: f.journalId } });
      expect([je.status, je.cancelledAt]).toEqual(['Draft', null]);
    } finally {
      await f.cleanup();
    }
  });

  it('an edit of biaya started during a direct post waits and is refused', async () => {
    const f = await seedLog();
    try {
      const holder = await holdLog(f.logId, f.journalId);
      const patch = callRoute(vehicleRouter, 'patch', '/assets/:id/services/:sid', {
        userId, params: { id: f.assetId, sid: f.logId }, body: { biaya: 5_000_000 },
      });
      expect(await stillPending(patch)).toBe(true);
      holder.release();
      await holder.done;
      const res = await patch;
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/sudah diposting ke jurnal/);
      const log = await prisma.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: f.logId } });
      expect(Number(log.biaya)).toBe(BIAYA);
    } finally {
      await f.cleanup();
    }
  });

  it('a delete of the log started during a direct post waits and is refused', async () => {
    const f = await seedLog();
    try {
      const holder = await holdLog(f.logId, f.journalId);
      const del = callRoute(vehicleRouter, 'delete', '/assets/:id/services/:sid', {
        userId, params: { id: f.assetId, sid: f.logId },
      });
      expect(await stillPending(del)).toBe(true);
      holder.release();
      await holder.done;
      const res = await del;
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/sudah diposting ke jurnal/);
      expect(await prisma.gaVehicleServiceLog.count({ where: { id: f.logId } })).toBe(1);
    } finally {
      await f.cleanup();
    }
  });

  it('the EAM cancel started while a payment holds the invoice waits and refuses the paid invoice', async () => {
    const f = await seedLog({ invoiced: true });
    try {
      // Stands in for a payment submit: it locks the Supplier's open invoices and settles this one.
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => { locked = r; });
      const payment = prisma.$transaction(async (t) => {
        await t.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${f.invoiceId} FOR UPDATE`;
        await t.purchaseInvoice.update({ where: { id: f.invoiceId! }, data: { status: 'Paid', outstanding: 0 } });
        locked();
        await held;
      }, { timeout: 20000 });
      await isLocked;
      const cancel = prisma.$transaction((t) => cancelServiceLogInvoiceInTx(t, f.logId, { canCancelInvoice: true }), { timeout: 20000 });
      expect(await stillPending(cancel)).toBe(true);
      release();
      await payment;
      await expect(cancel).rejects.toThrow(/sudah dibayar sebagian\/lunas/);
      const inv = await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: f.invoiceId! } });
      expect([inv.status, Number(inv.outstanding)]).toEqual(['Paid', 0]);
      const log = await prisma.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: f.logId } });
      expect([log.journalEntryId, log.purchaseInvoiceId]).toEqual([f.journalId, f.invoiceId]);
      const je = await prisma.journalEntry.findUniqueOrThrow({ where: { id: f.journalId } });
      expect(je.cancelledAt).toBeNull();
    } finally {
      await f.cleanup();
    }
  });
});
