/**
 * Integration test: vehicle records through the real routes. The same tax twice needs a confirmation (14.68),
 * a deleted reading leaves the last odometer (14.71), and the asset detail counts what a delete takes along
 * (14.66). Every fixture lives in a rollback transaction.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import assetsRouter from '../../routes/ga/assets';
import vehicleRouter from '../../routes/ga/vehicle';
import { translateMessage } from '../../i18n/translateMessage';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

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

class RollbackSentinel extends Error {}
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

interface World { tx: Tx; id: string; user: { userId: string; role: string } }

async function inWorld(fn: (w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const t = tag();
      const category = await tx.gaAssetCategory.create({ data: { code: `VR-C-${t}`, name: 'Mobil uji' } });
      const branch = await tx.gaBranch.create({ data: { code: `VR-B-${t}`, name: 'Cabang uji' } });
      const asset = await tx.gaAsset.create({ data: { code: `VR-A-${t}`, name: 'Pick up', categoryId: category.id, branchId: branch.id } });
      await fn({ tx, id: asset.id, user: await createCapUser(tx, [], { perms: { ga_vehicles: 'edit', ga_assets: 'edit' } }) });
      throw new RollbackSentinel();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
  }
}

const send = (w: World, method: 'post' | 'patch' | 'delete', path: string, body?: unknown, params: Record<string, string> = {}) =>
  callRoute(vehicleRouter, method, `/assets/:id/${path}`, { ...w.user, params: { id: w.id, ...params }, body });
const TAX = { type: 'KIR', periodYear: 2026, dueDate: '2026-08-10' };
const DUPLICATE = { status: 409, body: { code: 'GA_VEHICLE_TAX_DUPLICATE' } };

d('the same vehicle tax twice', () => {
  it('asks for a confirmation that names the recorded one, then accepts it', async () => {
    await inWorld(async (w) => {
      expect((await send(w, 'post', 'taxes', TAX)).status).toBe(201);
      const again = await send(w, 'post', 'taxes', { ...TAX, dueDate: '2027-02-10' });
      expect(again).toMatchObject(DUPLICATE);
      const { error } = again.body as { error: string };
      expect(error).toContain('KIR tahun 2026 untuk kendaraan ini sudah tercatat dengan jatuh tempo 10/08/2026');
      expect(translateMessage(error, 'en')).toMatch(/^Roadworthiness test \(KIR\) for 2026 .*already recorded, due on 10\/08\/2026/);
      expect(await send(w, 'post', 'tax-requests', TAX)).toMatchObject(DUPLICATE);
      expect((await send(w, 'post', 'taxes', { ...TAX, periodYear: 2027 })).status).toBe(201);
      expect((await send(w, 'post', 'taxes', { ...TAX, type: 'PAJAK_KENDARAAN' })).status).toBe(201);
      expect((await send(w, 'post', 'taxes', { ...TAX, confirmDuplicate: true })).status).toBe(201);
      expect(await w.tx.gaVehicleTax.count({ where: { assetId: w.id } })).toBe(4);
    });
  });

  it.each([['STNK_TAHUNAN', 'Annual STNK'], ['STNK_5_TAHUNAN', '5-year STNK'], ['PAJAK_KENDARAAN', 'Vehicle tax']])('names %s in English', async (type, name) => {
    await inWorld(async (w) => {
      const english = async (path: string) => translateMessage(((await send(w, 'post', path, { ...TAX, type })).body as { error: string }).error, 'en');
      expect((await send(w, 'post', 'tax-requests', { ...TAX, type })).status).toBe(201);
      expect(await english('taxes')).toMatch(new RegExp(`^${name} for 2026 for this vehicle is already requested`));
      expect((await send(w, 'post', 'taxes', { ...TAX, type, confirmDuplicate: true })).status).toBe(201);
      expect(await english('taxes')).toMatch(new RegExp(`^${name} for 2026 for this vehicle is already recorded`));
    });
  });

  it('counts a waiting request, not a cancelled one', async () => {
    await inWorld(async (w) => {
      const first = await send(w, 'post', 'tax-requests', TAX);
      expect(first.status).toBe(201);
      const again = await send(w, 'post', 'tax-requests', TAX);
      expect(again).toMatchObject(DUPLICATE);
      expect((again.body as { error: string }).error).toContain('menunggu persetujuan');
      const id = (first.body as { id: string }).id;
      expect((await callRoute(vehicleRouter, 'patch', '/tax-requests/:id/cancel', { ...w.user, params: { id } })).status).toBe(200);
      expect((await send(w, 'post', 'tax-requests', TAX)).status).toBe(201);
    });
  });

  it('an edit into the same type and year asks too, saving a record unchanged does not', async () => {
    await inWorld(async (w) => {
      await send(w, 'post', 'taxes', TAX);
      const other = (await send(w, 'post', 'taxes', { ...TAX, periodYear: 2027 })).body as { id: string };
      const edit = (body: object) => send(w, 'patch', 'taxes/:tid', body, { tid: other.id });
      expect((await edit({ ...TAX, periodYear: 2027, notes: 'x' })).status).toBe(200);
      expect(await edit({ periodYear: 2026 })).toMatchObject(DUPLICATE);
      expect((await edit({ periodYear: 2026, confirmDuplicate: true })).status).toBe(200);
    });
  });
});

d('the last odometer after a delete', () => {
  const odometer = async (w: World) => (await w.tx.gaVehicleData.findUnique({ where: { assetId: w.id } }))?.odometerTerakhir;
  const fuel = async (w: World, reading: number) =>
    ((await send(w, 'post', 'fuel-logs', { tanggal: '2026-07-01', odometer: reading, liters: 10, totalCost: 100000 })).body as { id: string }).id;
  const removeFuel = (w: World, fid: string) => send(w, 'delete', 'fuel-logs/:fid', undefined, { fid });

  it('goes back to the highest reading that is left and tells both values', async () => {
    await inWorld(async (w) => {
      await send(w, 'post', 'oil-logs', { tanggal: '2026-06-01', odometer: 40000, nextOdometerDue: 45000, brand: 'X', volume: 4 });
      const low = await fuel(w, 41000);
      const wrong = await fuel(w, 410000);
      expect(await odometer(w)).toBe(410000);
      expect(await removeFuel(w, wrong)).toMatchObject({ status: 200, body: { vehicleOdometer: { before: 410000, after: 41000 }, message: expect.stringContaining('Data Kendaraan') } });
      expect(await odometer(w)).toBe(41000);
      const last = (await removeFuel(w, low)).body as { message: string };
      expect(translateMessage(last.message, 'en')).toContain('Vehicle data');
      expect(await odometer(w)).toBe(40000);
    });
  });

  it('keeps a value typed on the vehicle that the log did not set, without a remark', async () => {
    await inWorld(async (w) => {
      await w.tx.gaVehicleData.create({ data: { assetId: w.id, odometerSaatBeli: 5000, odometerTerakhir: 50000 } });
      expect(await removeFuel(w, await fuel(w, 30000))).toEqual({ status: 200, body: { vehicleOdometer: null } });
      expect(await odometer(w)).toBe(50000);
    });
  });

  it('without another log the value stays: a typed odometer may be lost, so neither purchase value nor empty', async () => {
    await inWorld(async (w) => {
      await w.tx.gaVehicleData.create({ data: { assetId: w.id, odometerSaatBeli: 12, odometerTerakhir: 48200 } });
      const { body } = await removeFuel(w, await fuel(w, 482000));
      expect(body).toMatchObject({ vehicleOdometer: { before: 482000, after: 482000 } });
      const { message } = body as { message: string };
      expect(message).toContain('Data Kendaraan');
      expect(translateMessage(message, 'en')).toContain('Vehicle data');
      expect(await odometer(w)).toBe(482000);
    });
  });

  it('never goes below the reading of a mounted tyre', async () => {
    await inWorld(async (w) => {
      await fuel(w, 1000);
      const tire = { assetId: w.id, brand: 'X', installedAt: new Date('2026-05-01') };
      await w.tx.gaVehicleTire.create({ data: { ...tire, serialNumber: 'A', position: 'DEPAN_KIRI', installedOdometer: 47000 } });
      await w.tx.gaVehicleTire.create({ data: { ...tire, serialNumber: 'B', position: 'DEPAN_KANAN', installedOdometer: 49000, status: 'ARCHIVED' } });
      expect((await removeFuel(w, await fuel(w, 482000))).body).toMatchObject({ vehicleOdometer: { before: 482000, after: 47000 } });
      expect(await odometer(w)).toBe(47000);
    });
  });

  it('a corrected or deleted service log and a deleted inspection do the same', async () => {
    await inWorld(async (w) => {
      await fuel(w, 1000);
      const sid = ((await send(w, 'post', 'services', { tanggal: '2026-07-02', odometer: 99999, jenisService: 'OLI', deskripsi: 'Ganti oli' })).body as { id: string }).id;
      expect((await send(w, 'patch', 'services/:sid', { odometer: 9999 }, { sid })).body).toMatchObject({ id: sid, odometer: 9999, vehicleOdometer: { before: 99999, after: 9999 } });
      expect(await odometer(w)).toBe(9999);
      await send(w, 'delete', 'services/:sid', undefined, { sid });
      expect(await odometer(w)).toBe(1000);
      const iid = ((await send(w, 'post', 'inspections', { tanggal: '2026-07-03', odometer: 88888, checklist: { ban_depan_kiri: 'OK' }, overallResult: 'BAIK' })).body as { id: string }).id;
      expect(await odometer(w)).toBe(88888);
      expect((await send(w, 'delete', 'inspections/:iid', undefined, { iid })).body).toMatchObject({ vehicleOdometer: { before: 88888, after: 1000 } });
      expect(await odometer(w)).toBe(1000);
    });
  });
});

d('the vehicle report', () => {
  const lastInspection = async (w: World, checklist: object) => {
    await send(w, 'post', 'inspections', { tanggal: '2026-07-03', checklist, overallResult: 'BAIK' });
    const res = await callRoute(vehicleRouter, 'get', '/assets/:id/report', { ...w.user, params: { id: w.id }, query: {} });
    return (res.body as { condition: { lastInspection: object } }).condition.lastInspection;
  };
  it('tells how many points of the last inspection were checked (14.70)', async () => {
    await inWorld(async (w) => {
      expect(await lastInspection(w, { oli_mesin: 'OK', klakson: 'OK' })).toMatchObject({ overallResult: 'BAIK', checkedPoints: 2, totalPoints: 33 });
    });
  });
  it('gives no total for an old checklist', async () => {
    await inWorld(async (w) => {
      expect(await lastInspection(w, { ban: 'OK', rem: 'OK', wiper: 'OK' })).toMatchObject({ checkedPoints: 3, totalPoints: null });
    });
  });
});

d('GET /ga/assets/:id', () => {
  it('counts the records a delete takes along', async () => {
    await inWorld(async (w) => {
      await send(w, 'post', 'taxes', TAX);
      const res = await callRoute(assetsRouter, 'get', '/:id', { ...w.user, params: { id: w.id } });
      expect(res.body).toMatchObject({ _count: { vehicleTaxes: 1, documents: 0, calibrationLogs: 0, workOrders: 0 } });
    });
  });
});

d('the period of an insurance policy (S14 #28)', () => {
  const POLICY = { type: 'ALL_RISK', provider: 'Asuransi uji', startDate: '2026-01-01', endDate: '2027-01-01' };
  const REFUSED = { status: 400, body: { code: 'DATE_ORDER_INVALID', error: 'Tanggal berakhir asuransi tidak boleh sebelum tanggal mulai.' } };

  it('refuses an end before the start, on adding and on editing one of the two', async () => {
    await inWorld(async (w) => {
      expect(await send(w, 'post', 'insurances', { ...POLICY, endDate: '2025-01-01' })).toMatchObject(REFUSED);
      const added = await send(w, 'post', 'insurances', POLICY);
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      const iid = (added.body as { id: string }).id;
      expect(await send(w, 'patch', 'insurances/:iid', { endDate: '2025-06-01' }, { iid })).toMatchObject(REFUSED);
      expect((await send(w, 'patch', 'insurances/:iid', { endDate: '2026-06-01' }, { iid })).status).toBe(200);
    });
  });

  it('leaves a policy stored the wrong way round editable', async () => {
    await inWorld(async (w) => {
      const old = await w.tx.gaVehicleInsurance.create({
        data: { assetId: w.id, type: 'ALL_RISK', provider: 'Lama', startDate: new Date('2027-01-01'), endDate: new Date('2026-01-01'), createdById: w.user.userId },
      });
      const iid = old.id;
      expect((await send(w, 'patch', 'insurances/:iid', { startDate: '2027-01-01', endDate: '2026-01-01', notes: 'x' }, { iid })).status).toBe(200);
      expect(await send(w, 'patch', 'insurances/:iid', { startDate: '2028-01-01' }, { iid })).toMatchObject(REFUSED);
    });
  });
});
