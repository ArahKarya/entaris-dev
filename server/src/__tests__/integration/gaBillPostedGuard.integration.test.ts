/**
 * Integration test: editing or deleting a GA record whose bill is posted (services/gaBillGuard.ts).
 * - a posted vehicle tax cannot be deleted, nor its type, year, amount, paid date or status changed;
 *   notes and due date stay editable, and an unposted tax can still be edited and deleted;
 * - a posted material request keeps its unit prices and cannot be cancelled;
 * - an asset with a posted tax or service log cannot be deleted (the delete cascades to both) and
 *   keeps its photo file;
 * - a service log keeps its cost, date and description once a journal or only an invoice is linked
 *   (an old log lost its journal link), and is not deleted;
 * - a tax that is PAID without a link was recorded by hand in finance: kept the same way, never posted;
 * - of two decisions on one tax request only the first applies, so one tax bill is created;
 * - an insurance, incident or tire edit without a status keeps the status;
 * - every one of these started while a pay holds the bill waits, then sees the posted bill.
 * The handlers run on a real client, each `$transaction` on its own connection, so the rows are
 * committed in fixture year 2544 and deleted after. "Posted" is a Draft journal without lines on the
 * bill, so no balance moves.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type RouteResult, type Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { AMOUNT, createBill, hold, linkBill, stillPending, tag, type Kind } from '../helpers/gaBillFixture';

const state = vi.hoisted(() => {
  // assets.ts reads UPLOADS_DIR when it loads.
  const uploads = `${process.env.TMPDIR ?? '/tmp'}/it-ga-bill-guard-${process.pid}`;
  process.env.UPLOADS_DIR = uploads;
  return { client: null as PrismaClient | null, uploads };
});
vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const client = state.client;
      if (!client) throw new Error('gaBillPostedGuard test: no client');
      const value = (client as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
    },
  }),
}));

import assetsRouter from '../../routes/ga/assets';
import materialRequestRouter from '../../routes/ga/materialRequest';
import vehicleRouter from '../../routes/ga/vehicle';
import { payVehicleTaxInTx } from '../../services/gaFinance';
import { approveTaxRequestInTx } from '../../services/gaVehicleTaxRequest';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2544;
const POSTED = 'GA_BILL_POSTED';
const PAID_MANUALLY = 'GA_TAX_PAID_MANUALLY';
const CANCEL_ACTION = /Pengajuan Pembayaran → Tagihan EAM/;

let prisma: PrismaClient;
let db: Tx;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
  db = prisma as unknown as Tx;
  state.client = prisma;
});
afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
  if (state.uploads.startsWith(process.env.TMPDIR ?? os.tmpdir())) await fs.rm(state.uploads, { recursive: true, force: true });
});

interface Fixture { id: string; t: string; assetId: string; userId: string; journalId: string; journalNumber: string }

/** Runs `fn` on a committed unposted bill and a journal to post it with, then deletes everything. */
async function withBill(kind: Kind, fn: (f: Fixture) => Promise<void>) {
  const t = tag();
  const journalNumber = `IT${YEAR}-JV-${t}`;
  const asset = { code: `IT${YEAR}-A-${t}` };
  const admin = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
  const fy = await createFiscalYear(db, { year: YEAR });
  try {
    const id = await createBill(db, kind, YEAR, admin.id, t);
    const { id: assetId } = await prisma.gaAsset.findUniqueOrThrow({ where: asset });
    const journal = await prisma.journalEntry.create({
      data: { entryNumber: journalNumber, date: new Date(`${YEAR}-03-10`), fiscalYearId: fy.id, createdBy: admin.id, narration: 'IT guard' },
    });
    await fn({ id, t, assetId, userId: admin.id, journalId: journal.id, journalNumber });
  } finally {
    const mrCode = `IT${YEAR}-MR-${t}`;
    await prisma.gaVehicleTax.deleteMany({ where: { asset } });
    await prisma.gaVehicleServiceLog.deleteMany({ where: { asset } });
    await prisma.purchaseInvoice.deleteMany({ where: { invoiceNumber: `IT${YEAR}-PI-${t}` } });
    await prisma.party.deleteMany({ where: { name: `IT${YEAR}-Bengkel-${t}` } });
    await prisma.gaMaterialRequest.deleteMany({ where: { code: mrCode } });
    await prisma.gaInventoryMovement.deleteMany({ where: { referenceNo: `MR_${mrCode}` } });
    await prisma.gaStockByLocation.deleteMany({ where: { item: { sku: `IT${YEAR}-S-${t}` } } });
    await prisma.gaInventoryItem.deleteMany({ where: { sku: `IT${YEAR}-S-${t}` } });
    await prisma.gaInventoryCategory.deleteMany({ where: { code: `IT${YEAR}-IC-${t}` } });
    await prisma.gaLocation.deleteMany({ where: { code: `IT${YEAR}-L-${t}` } });
    await prisma.gaAsset.deleteMany({ where: asset });
    await prisma.gaBranch.deleteMany({ where: { code: `IT${YEAR}-B-${t}` } });
    await prisma.gaAssetCategory.deleteMany({ where: { code: `IT${YEAR}-C-${t}` } });
    await prisma.journalEntry.deleteMany({ where: { entryNumber: journalNumber } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
  }
}

/** Posts the bill the way gaFinance leaves it. */
async function post(tx: Tx, kind: Kind, f: Fixture) {
  await linkBill(tx, kind, f.id, f.journalId);
  const paid = { status: 'PAID', paidAt: new Date(`${YEAR}-03-10`), paidAmount: AMOUNT } as const;
  if (kind === 'VEHICLE_TAX') await tx.gaVehicleTax.update({ where: { id: f.id }, data: paid });
  else await tx.gaMaterialRequest.update({ where: { id: f.id }, data: paid });
}

/** Takes the posting off a tax the way its cancel leaves it. */
const unpostTax = (f: Fixture) =>
  prisma.gaVehicleTax.update({ where: { id: f.id }, data: { status: 'IN_PROCESS', paidAt: null, paidAmount: null, journalEntryId: null } });

const user = (f: Fixture) => ({ userId: f.userId });
const deleteTax = (f: Fixture) =>
  callRoute(vehicleRouter, 'delete', '/assets/:id/taxes/:tid', { ...user(f), params: { id: f.assetId, tid: f.id } });
const patchTax = (f: Fixture, body: Record<string, unknown>) =>
  callRoute(vehicleRouter, 'patch', '/assets/:id/taxes/:tid', { ...user(f), params: { id: f.assetId, tid: f.id }, body });
const cancelMr = (f: Fixture) =>
  callRoute(materialRequestRouter, 'patch', '/:id/cancel', { ...user(f), params: { id: f.id } });
const deleteAsset = (f: Fixture) =>
  callRoute(assetsRouter, 'post', '/bulk/delete', { ...user(f), body: { ids: [f.assetId] } });
const mrItem = (f: Fixture) => prisma.gaMaterialRequestItem.findFirstOrThrow({ where: { materialRequestId: f.id } });
const procure = async (f: Fixture, body: Record<string, unknown>) =>
  callRoute(materialRequestRouter, 'patch', '/:id/items/:itemId/procurement', {
    ...user(f), params: { id: f.id, itemId: (await mrItem(f)).id }, body,
  });

function expectPosted(res: RouteResult, f: Fixture) {
  expect([res.status, res.body?.code], JSON.stringify(res.body)).toEqual([409, POSTED]);
  expect(res.body.error).toMatch(CANCEL_ACTION);
  expect(res.body.error).toContain(f.journalNumber);
}

/** Starts `write` while a pay holds the bill, and returns its answer once the pay commits. */
async function duringPay(kind: Kind, f: Fixture, write: () => Promise<RouteResult>): Promise<RouteResult> {
  const holder = await hold(prisma, (t) => post(t, kind, f));
  const running = write();
  running.catch(() => undefined);
  const waited = await stillPending(running);
  holder.release();
  await holder.done;
  const res = await running;
  expect(waited).toBe(true);
  return res;
}

d('vehicle tax with a posted bill', () => {
  it('is not deleted until its bill is cancelled', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      await post(db, 'VEHICLE_TAX', f);
      expectPosted(await deleteTax(f), f);
      expect(await prisma.gaVehicleTax.count({ where: { id: f.id } })).toBe(1);

      await unpostTax(f);
      expect((await deleteTax(f)).status).toBe(204);
      expect(await prisma.gaVehicleTax.count({ where: { id: f.id } })).toBe(0);
      expect((await deleteTax(f)).status).toBe(400);
    });
  }, 60_000);

  it.each([
    ['amount', { amount: AMOUNT + 1 }],
    ['cleared amount', { amount: null }],
    ['paid date', { paidAt: `${YEAR}-04-01` }],
    ['type', { type: 'KIR' }],
    ['year', { periodYear: 2099 }],
    ['status', { status: 'ACTIVE' }],
  ])('refuses a changed %s', async (_label, body) => {
    await withBill('VEHICLE_TAX', async (f) => {
      await post(db, 'VEHICLE_TAX', f);
      const before = await prisma.gaVehicleTax.findUniqueOrThrow({ where: { id: f.id } });
      expectPosted(await patchTax(f, body), f);
      expect(await prisma.gaVehicleTax.findUniqueOrThrow({ where: { id: f.id } })).toEqual(before);
    });
  }, 60_000);

  it('saves the edit form when only notes and due date changed', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      await post(db, 'VEHICLE_TAX', f);
      await prisma.gaVehicleTax.update({ where: { id: f.id }, data: { periodYear: 2099 } });
      const res = await patchTax(f, {
        type: 'PAJAK_KENDARAAN', periodYear: 2099, amount: AMOUNT, paidAt: `${YEAR}-03-10`, status: 'PAID',
        dueDate: `${YEAR}-05-01`, notes: 'Bukti di map 3',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const tax = await prisma.gaVehicleTax.findUniqueOrThrow({ where: { id: f.id } });
      expect([tax.status, Number(tax.amount), tax.notes, tax.dueDate.toISOString().slice(0, 10), tax.journalEntryId])
        .toEqual(['PAID', AMOUNT, 'Bukti di map 3', `${YEAR}-05-01`, f.journalId]);
    });
  }, 60_000);

  it('an unposted tax keeps its status when the edit does not send one, and cannot be set to PAID', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      await prisma.gaVehicleTax.update({ where: { id: f.id }, data: { status: 'EXPIRED' } });
      expect((await patchTax(f, { amount: AMOUNT + 1 })).status).toBe(200);
      const tax = await prisma.gaVehicleTax.findUniqueOrThrow({ where: { id: f.id } });
      expect([tax.status, Number(tax.amount)]).toEqual(['EXPIRED', AMOUNT + 1]);
      expect((await patchTax(f, { status: 'PAID' })).status).toBe(400);
      expect((await patchTax(f, { status: 'ACTIVE' })).body.status).toBe('ACTIVE');
    });
  }, 60_000);

  it('a delete or an amount edit started during a pay waits and is refused', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      expectPosted(await duringPay('VEHICLE_TAX', f, () => deleteTax(f)), f);
    });
    await withBill('VEHICLE_TAX', async (f) => {
      expectPosted(await duringPay('VEHICLE_TAX', f, () => patchTax(f, { amount: 1 })), f);
      expect(Number((await prisma.gaVehicleTax.findUniqueOrThrow({ where: { id: f.id } })).amount)).toBe(AMOUNT);
    });
  }, 60_000);
});

d('material request with a posted bill', () => {
  it('keeps its unit price; supplier and PO number stay editable', async () => {
    await withBill('MATERIAL_REQUEST', async (f) => {
      expect((await procure(f, { unitPrice: AMOUNT })).status).toBe(200);
      await post(db, 'MATERIAL_REQUEST', f);
      expectPosted(await procure(f, { unitPrice: AMOUNT + 1 }), f);
      const res = await procure(f, { unitPrice: AMOUNT, vendorName: 'Toko A', poNumber: 'PO-1', procurementStatus: 'ORDERED' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const item = await mrItem(f);
      expect([Number(item.unitPrice), item.vendorName]).toEqual([AMOUNT, 'Toko A']);
    });
  }, 60_000);

  it('is not cancelled, also when the cancel or a price edit started during the pay', async () => {
    await withBill('MATERIAL_REQUEST', async (f) => {
      expectPosted(await duringPay('MATERIAL_REQUEST', f, () => cancelMr(f)), f);
      expectPosted(await cancelMr(f), f);
      expect((await prisma.gaMaterialRequest.findUniqueOrThrow({ where: { id: f.id } })).status).toBe('PAID');
    });
    await withBill('MATERIAL_REQUEST', async (f) => {
      expectPosted(await duringPay('MATERIAL_REQUEST', f, () => procure(f, { unitPrice: 1 })), f);
      expect(Number((await mrItem(f)).unitPrice)).toBe(AMOUNT);
    });
  }, 60_000);

  it('a receipt started during the pay is refused and leaves status and stock alone', async () => {
    await withBill('MATERIAL_REQUEST', async (f) => {
      const category = await prisma.gaInventoryCategory.create({ data: { code: `IT${YEAR}-IC-${f.t}`, name: 'Sparepart uji', type: 'SPAREPART' } });
      const { branchId } = await prisma.gaAsset.findUniqueOrThrow({ where: { id: f.assetId } });
      const location = await prisma.gaLocation.create({ data: { code: `IT${YEAR}-L-${f.t}`, name: 'Gudang uji', branchId } });
      const itemId = (await mrItem(f)).id;
      const sku = `IT${YEAR}-S-${f.t}`;
      const res = await duringPay('MATERIAL_REQUEST', f, () =>
        callRoute(materialRequestRouter, 'patch', '/:id/items/:itemId/receive', {
          ...user(f), params: { id: f.id, itemId },
          body: { receivedQty: 1, locationId: location.id, newItem: { sku, categoryId: category.id } },
        }));
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.error).toMatch(/sekarang PAID/);
      expect((await prisma.gaMaterialRequest.findUniqueOrThrow({ where: { id: f.id } })).status).toBe('PAID');
      expect(await prisma.gaInventoryItem.count({ where: { sku } })).toBe(0);
    });
  }, 60_000);
});

d('deleting an asset with a posted bill', () => {
  it.each(['tax', 'service log'])('is refused for a posted %s and keeps the photo file', async (record) => {
    await withBill('VEHICLE_TAX', async (f) => {
      if (record === 'tax') await post(db, 'VEHICLE_TAX', f);
      else {
        await prisma.gaVehicleServiceLog.create({
          data: { assetId: f.assetId, tanggal: new Date(`${YEAR}-03-10`), jenisService: 'OLI', deskripsi: 'Oli', biaya: AMOUNT, createdById: f.userId, journalEntryId: f.journalId },
        });
      }
      const filePath = `${f.t}.jpg`;
      await fs.mkdir(state.uploads, { recursive: true });
      await fs.writeFile(path.join(state.uploads, filePath), 'x');
      await prisma.gaAssetPhoto.create({ data: { assetId: f.assetId, filePath } });

      const res = await deleteAsset(f);
      expect([res.status, res.body.code], JSON.stringify(res.body)).toEqual([409, POSTED]);
      expect(res.body.error).toMatch(CANCEL_ACTION);
      expect(res.body.error).toContain(`IT${YEAR}-A-${f.t}`);
      expect(await prisma.gaVehicleTax.count({ where: { id: f.id } })).toBe(1);
      await expect(fs.access(path.join(state.uploads, filePath))).resolves.toBeUndefined();

      await unpostTax(f);
      await prisma.gaVehicleServiceLog.updateMany({ where: { assetId: f.assetId }, data: { journalEntryId: null } });
      expect((await deleteAsset(f)).body).toEqual({ deleted: 1 });
      expect(await prisma.gaAsset.count({ where: { id: f.assetId } })).toBe(0);
      await expect(fs.access(path.join(state.uploads, filePath))).rejects.toThrow();
    });
  }, 60_000);

  it('waits for a pay in progress and is refused', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      const res = await duringPay('VEHICLE_TAX', f, () => deleteAsset(f));
      expect([res.status, res.body.code]).toEqual([409, POSTED]);
      expect(await prisma.gaVehicleTax.count({ where: { id: f.id } })).toBe(1);
    });
  }, 60_000);
});

type LogLink = 'journal' | 'invoice only';

/** A service log of AMOUNT on the fixture asset, posted with a journal or with only an invoice link. */
async function postedLog(f: Fixture, link: LogLink) {
  const date = new Date(`${YEAR}-03-10`);
  const invoiceNumber = `IT${YEAR}-PI-${f.t}`;
  let purchaseInvoiceId: string | null = null;
  if (link === 'invoice only') {
    const party = await prisma.party.create({ data: { name: `IT${YEAR}-Bengkel-${f.t}`, partyType: 'Supplier' } });
    const { fiscalYearId } = await prisma.journalEntry.findUniqueOrThrow({ where: { id: f.journalId } });
    purchaseInvoiceId = (await prisma.purchaseInvoice.create({
      data: { invoiceNumber, date, fiscalYearId, createdBy: f.userId, partyId: party.id, status: 'Submitted', grandTotal: AMOUNT, outstanding: AMOUNT },
    })).id;
  }
  const log = await prisma.gaVehicleServiceLog.create({
    data: {
      assetId: f.assetId, tanggal: date, jenisService: 'OLI', deskripsi: 'Ganti oli', biaya: AMOUNT, createdById: f.userId,
      journalEntryId: link === 'journal' ? f.journalId : null, purchaseInvoiceId,
    },
  });
  return { id: log.id, number: link === 'journal' ? f.journalNumber : invoiceNumber };
}

const callLog = (f: Fixture, method: 'patch' | 'delete', sid: string, body?: Record<string, unknown>) =>
  callRoute(vehicleRouter, method, '/assets/:id/services/:sid', { ...user(f), params: { id: f.assetId, sid }, body });

d.each<LogLink>(['journal', 'invoice only'])('service log posted with %s', (link) => {
  it('is not deleted and keeps its cost, date and description', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      const { id, number } = await postedLog(f, link);
      const before = await prisma.gaVehicleServiceLog.findUniqueOrThrow({ where: { id } });
      const refused = [
        await callLog(f, 'delete', id),
        await callLog(f, 'patch', id, { biaya: AMOUNT + 1 }),
        await callLog(f, 'patch', id, { biaya: null }),
        await callLog(f, 'patch', id, { tanggal: `${YEAR}-04-01` }),
        await callLog(f, 'patch', id, { deskripsi: 'Tune up' }),
      ];
      for (const res of refused) {
        expect([res.status, res.body?.code], JSON.stringify(res.body)).toEqual([409, POSTED]);
        expect(res.body.error).toMatch(CANCEL_ACTION);
        expect(res.body.error).toContain(number);
      }
      expect(await prisma.gaVehicleServiceLog.findUniqueOrThrow({ where: { id } })).toEqual(before);
    });
  }, 60_000);

  it('saves another workshop when the posted values are resent unchanged', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      const { id } = await postedLog(f, link);
      const res = await callLog(f, 'patch', id, { biaya: AMOUNT, tanggal: `${YEAR}-03-10`, deskripsi: 'Ganti oli', bengkel: 'Bengkel B', odometer: 100 });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const log = await prisma.gaVehicleServiceLog.findUniqueOrThrow({ where: { id } });
      expect([log.bengkel, log.odometer, Number(log.biaya)]).toEqual(['Bengkel B', 100, AMOUNT]);
    });
  }, 60_000);
});

d('unposted service log', () => {
  it('is edited and deleted', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      const { id } = await postedLog(f, 'journal');
      await prisma.gaVehicleServiceLog.update({ where: { id }, data: { journalEntryId: null } });
      const res = await callLog(f, 'patch', id, { biaya: 5, tanggal: `${YEAR}-04-01`, deskripsi: 'Tune up' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const log = await prisma.gaVehicleServiceLog.findUniqueOrThrow({ where: { id } });
      expect([Number(log.biaya), log.tanggal.toISOString().slice(0, 10), log.deskripsi]).toEqual([5, `${YEAR}-04-01`, 'Tune up']);
      expect((await callLog(f, 'delete', id)).status).toBe(200);
      expect(await prisma.gaVehicleServiceLog.count({ where: { id } })).toBe(0);
    });
  }, 60_000);
});

d('vehicle tax paid and recorded by hand in finance', () => {
  it('keeps its values, and is not deleted, posted or removed with its asset', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      await prisma.gaVehicleTax.update({ where: { id: f.id }, data: { status: 'PAID', paidAt: new Date(`${YEAR}-03-10`) } });
      const before = await prisma.gaVehicleTax.findUniqueOrThrow({ where: { id: f.id } });
      const refused = [
        await patchTax(f, { status: 'IN_PROCESS' }),
        await patchTax(f, { status: 'ACTIVE' }),
        await patchTax(f, { amount: 1 }),
        await deleteTax(f),
        await deleteAsset(f),
      ];
      for (const res of refused) {
        expect([res.status, res.body?.code], JSON.stringify(res.body)).toEqual([409, PAID_MANUALLY]);
        expect(res.body.error).toMatch(/dicatat manual di keuangan/);
      }
      await expect(prisma.$transaction((t) => payVehicleTaxInTx(t, { kind: 'VEHICLE_TAX', id: f.id, method: 'JOURNAL', userId: f.userId })))
        .rejects.toMatchObject({ code: PAID_MANUALLY });
      expect(await prisma.gaVehicleTax.findUniqueOrThrow({ where: { id: f.id } })).toEqual(before);

      const res = await patchTax(f, { status: 'PAID', amount: AMOUNT, notes: 'Bukti di map 3' });
      expect([res.status, res.body.notes, res.body.status], JSON.stringify(res.body)).toEqual([200, 'Bukti di map 3', 'PAID']);
    });
  }, 60_000);
});

d('decisions on one vehicle tax request', () => {
  const decide = (f: Fixture, id: string, decision: 'approve' | 'reject' | 'cancel') =>
    callRoute(vehicleRouter, 'patch', `/tax-requests/:id/${decision}`, { ...user(f), params: { id }, body: { reason: 'Salah kendaraan' } });
  const submit = (f: Fixture) => prisma.gaVehicleTaxRequest.create({
    data: { assetId: f.assetId, requestedById: f.userId, type: 'KIR', periodYear: YEAR, estimatedAmount: 500_000, dueDate: new Date(`${YEAR}-06-01`) },
  });

  it.each(['approve', 'reject', 'cancel'] as const)('%s started during an approval waits and is refused', async (decision) => {
    await withBill('VEHICLE_TAX', async (f) => {
      const { id } = await submit(f);
      const holder = await hold(prisma, (t) => approveTaxRequestInTx(t, id, f.userId));
      const running = decide(f, id, decision);
      running.catch(() => undefined);
      const waited = await stillPending(running);
      holder.release();
      await holder.done;
      const res = await running;
      expect([res.status, res.body.error]).toEqual([400, `Tidak bisa ${{ approve: 'menyetujui', reject: 'menolak', cancel: 'membatalkan' }[decision]} dari status APPROVED.`]);
      expect(waited).toBe(true);
      const bills = await prisma.gaVehicleTax.findMany({ where: { assetId: f.assetId, type: 'KIR' } });
      const request = await prisma.gaVehicleTaxRequest.findUniqueOrThrow({ where: { id } });
      expect([bills.map((b) => [b.id, b.status]), request.status]).toEqual([[[request.taxId, 'IN_PROCESS']], 'APPROVED']);
    });
  }, 60_000);

  it('reject and cancel apply once, cancel only for the requester, and an unknown request answers 404', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      const rejected = await submit(f);
      expect((await decide(f, rejected.id, 'reject')).body).toEqual({ id: rejected.id, status: 'REJECTED' });
      expect((await decide(f, rejected.id, 'approve')).status).toBe(400);
      const cancelled = await submit(f);
      expect((await decide({ ...f, userId: 'someone-else' }, cancelled.id, 'cancel')).status).toBe(403);
      expect((await decide(f, cancelled.id, 'cancel')).body).toEqual({ id: cancelled.id, status: 'CANCELLED' });
      for (const decision of ['approve', 'reject', 'cancel'] as const) {
        expect((await decide(f, 'missing', decision)).status).toBe(404);
      }
      expect(await prisma.gaVehicleTax.count({ where: { assetId: f.assetId, type: 'KIR' } })).toBe(0);
    });
  }, 60_000);
});

d('an edit that sends no status', () => {
  it('keeps the status of an insurance, incident and tire', async () => {
    await withBill('VEHICLE_TAX', async (f) => {
      const day = new Date(`${YEAR}-03-10`);
      const insurance = await prisma.gaVehicleInsurance.create({ data: { assetId: f.assetId, type: 'TLO', provider: 'Uji', startDate: day, endDate: day, status: 'CANCELLED' } });
      const incident = await prisma.gaVehicleIncident.create({ data: { assetId: f.assetId, tanggal: day, description: 'Baret', severity: 'RINGAN', status: 'SELESAI' } });
      const tire = await prisma.gaVehicleTire.create({
        data: { assetId: f.assetId, serialNumber: f.t, brand: 'Uji', position: 'CADANGAN', installedAt: day, status: 'ARCHIVED' },
      });
      const patch = async (path: string, params: Record<string, string>, body: Record<string, unknown>) =>
        (await callRoute(vehicleRouter, 'patch', path, { ...user(f), params: { id: f.assetId, ...params }, body })).body.status;
      expect(await patch('/assets/:id/insurances/:iid', { iid: insurance.id }, { notes: 'x' })).toBe('CANCELLED');
      expect(await patch('/assets/:id/incidents/:iid', { iid: incident.id }, { actualCost: 5 })).toBe('SELESAI');
      expect(await patch('/assets/:id/tires/:tid', { tid: tire.id }, { notes: 'x' })).toBe('ARCHIVED');
      expect(await patch('/assets/:id/tires/:tid', { tid: tire.id }, { status: 'SPARE' })).toBe('SPARE');
    });
  }, 60_000);
});
