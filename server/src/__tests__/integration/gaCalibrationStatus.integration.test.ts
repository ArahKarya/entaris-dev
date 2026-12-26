/**
 * Integration test: the calibration status of an equipment asset (14.10) comes from its newest
 * calibration by date, through the real routes: an older certificate entered later does not replace
 * it, a failed calibration has no next due date, saving Data Peralatan keeps the certificate's date,
 * and deleting a log goes back to the one before. Every fixture lives in a rollback transaction.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import equipmentRouter from '../../routes/ga/equipment';
import { translateMessage } from '../../i18n/translateMessage';
import { createCapUser } from '../helpers/rbacFixture';
import { businessToday } from '../../utils/businessDate';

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
const LOG = '/assets/:id/calibration-logs';

interface World { tx: Tx; id: string; user: { userId: string; role: string } }

async function inWorld(fn: (w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const t = tag();
      const category = await tx.gaAssetCategory.create({ data: { code: `IT-C-${t}`, name: 'Alat uji' } });
      const branch = await tx.gaBranch.create({ data: { code: `IT-B-${t}`, name: 'Cabang uji' } });
      const asset = await tx.gaAsset.create({ data: { code: `IT-A-${t}`, name: 'Timbangan uji', categoryId: category.id, branchId: branch.id } });
      await fn({ tx, id: asset.id, user: await createCapUser(tx, [], { perms: { ga_equipment: 'edit' } }) });
      throw new RollbackSentinel();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
  }
}

const addLog = async (w: World, tanggal: string, validUntil: string, hasil = 'PASS') => {
  const res = await callRoute(equipmentRouter, 'post', LOG, {
    ...w.user, params: { id: w.id }, body: { tanggal, validUntil, hasil, lembaga: 'Metrologi', noSertifikat: `S-${tanggal}` },
  });
  return res;
};
const save = (w: World, body: Record<string, unknown>) => callRoute(equipmentRouter, 'put', '/assets/:id', { ...w.user, params: { id: w.id }, body });
const removeLog = (w: World, lid: string) => callRoute(equipmentRouter, 'delete', `${LOG}/:lid`, { ...w.user, params: { id: w.id, lid } });

const editLog = (w: World, lid: string, body: Record<string, unknown>) =>
  callRoute(equipmentRouter, 'patch', `${LOG}/:lid`, { ...w.user, params: { id: w.id, lid }, body });

type Row = { lastCalibratedAt: unknown; nextCalibrationDue: unknown; lastCalibrationResult?: unknown } | null;
const day = (v: unknown) => (v ? new Date(v as string).toISOString().slice(0, 10) : null);
const summary = (row: Row) => row && [day(row.lastCalibratedAt), day(row.nextCalibrationDue), row.lastCalibrationResult];
const shown = async (w: World) => summary((await callRoute(equipmentRouter, 'get', '/assets/:id', { ...w.user, params: { id: w.id } })).body);

d('calibration status of an equipment asset', () => {
  it('follows the newest calibration by date, not the last one entered', async () => {
    await inWorld(async (w) => {
      await save(w, { intervalMonths: 12 });
      expect((await addLog(w, '2026-06-01', '2027-06-01')).status).toBe(201);
      expect((await addLog(w, '2025-06-01', '2026-06-01')).status).toBe(201);
      expect(await shown(w)).toEqual(['2026-06-01', '2027-06-01', 'PASS']);
      const stored = await w.tx.gaEquipmentData.findUniqueOrThrow({ where: { assetId: w.id } });
      expect([day(stored.lastCalibratedAt), day(stored.nextCalibrationDue)]).toEqual(['2026-06-01', '2027-06-01']);
    });
  }, 60_000);

  it('follows a corrected log, and keeps the columns that were not sent (14.69)', async () => {
    await inWorld(async (w) => {
      await addLog(w, '2025-06-01', '2026-06-01');
      const lid = ((await addLog(w, '2026-09-01', '2030-09-01')).body as { id: string }).id;
      await w.tx.gaCalibrationLog.update({ where: { id: lid }, data: { mode: 'SHIPPED' } });
      expect((await editLog(w, lid, { validUntil: '2027-09-01', hasil: 'CONDITIONAL' })).status).toBe(200);
      expect(await shown(w)).toEqual(['2026-09-01', '2027-09-01', 'CONDITIONAL']);
      expect(await w.tx.gaCalibrationLog.findUnique({ where: { id: lid } })).toMatchObject({ mode: 'SHIPPED', lembaga: 'Metrologi' });
      // The date was wrong: the older certificate is the newest one now.
      await editLog(w, lid, { tanggal: '2024-09-01' });
      expect(await shown(w)).toEqual(['2025-06-01', '2026-06-01', 'PASS']);
      expect((await editLog(w, 'tidak-ada', { hasil: 'PASS' })).status).toBe(404);
    });
  }, 60_000);

  it('says a failed calibration has failed: no next due date until a new calibration passes', async () => {
    await inWorld(async (w) => {
      await save(w, { intervalMonths: 12 });
      await addLog(w, '2026-06-01', '2027-06-01');
      await addLog(w, '2026-09-01', '2027-09-01', 'FAIL');
      expect(await shown(w)).toEqual(['2026-09-01', null, 'FAIL']);
      await addLog(w, '2026-09-20', '2027-09-20', 'CONDITIONAL');
      expect(await shown(w)).toEqual(['2026-09-20', '2027-09-20', 'CONDITIONAL']);
    });
  }, 60_000);

  it('counts a calibration of equipment without data yet', async () => {
    await inWorld(async (w) => {
      expect(await shown(w)).toBeNull();
      await addLog(w, '2026-06-01', '2027-06-01');
      expect(await shown(w)).toEqual(['2026-06-01', '2027-06-01', 'PASS']);
      // A log entered before this rule left no data row: the page shows its status all the same.
      await w.tx.gaEquipmentData.delete({ where: { assetId: w.id } });
      expect(await shown(w)).toEqual(['2026-06-01', '2027-06-01', 'PASS']);
    });
  }, 60_000);

  it('keeps the certificate when Data Peralatan is saved, and takes a later date typed there', async () => {
    await inWorld(async (w) => {
      await addLog(w, '2026-06-01', '2028-01-15');
      const saved = await save(w, { classLabel: 'III', intervalMonths: 12, lastCalibratedAt: '2026-06-01' });
      expect(summary(saved.body)).toEqual(['2026-06-01', '2028-01-15', 'PASS']);
      expect(summary((await save(w, { intervalMonths: 12, lastCalibratedAt: '2025-01-01' })).body)).toEqual(['2026-06-01', '2028-01-15', 'PASS']);
      expect(summary((await save(w, { intervalMonths: 12, lastCalibratedAt: null })).body)).toEqual(['2026-06-01', '2028-01-15', 'PASS']);
      expect(summary((await save(w, { intervalMonths: 6, lastCalibratedAt: '2026-07-10' })).body)).toEqual(['2026-07-10', '2027-01-10', null]);
      expect(await shown(w)).toEqual(['2026-07-10', '2027-01-10', null]);
    });
  }, 60_000);

  it('goes back to the calibration before a deleted one', async () => {
    await inWorld(async (w) => {
      const first = (await addLog(w, '2025-06-01', '2026-06-01')).body.id;
      const second = (await addLog(w, '2026-06-01', '2027-06-01', 'FAIL')).body.id;
      expect((await removeLog(w, second)).status).toBe(204);
      expect(await shown(w)).toEqual(['2025-06-01', '2026-06-01', 'PASS']);
      expect((await removeLog(w, first)).status).toBe(204);
      expect(await shown(w)).toEqual([null, null, null]);
    });
  }, 60_000);

  it('keeps a date typed by hand when an older log is deleted', async () => {
    await inWorld(async (w) => {
      const { id } = (await addLog(w, '2025-06-01', '2026-06-01')).body;
      await save(w, { intervalMonths: 12, lastCalibratedAt: '2026-07-10' });
      await removeLog(w, id);
      expect(await shown(w)).toEqual(['2026-07-10', '2027-07-10', null]);
    });
  }, 60_000);

  it('refuses a calibration dated after today, and takes one of today', async () => {
    await inWorld(async (w) => {
      const today = businessToday();
      const tomorrow = businessToday(new Date(Date.now() + 86_400_000));
      const answers = [
        [await addLog(w, tomorrow, '2099-01-01'), 'Tanggal kalibrasi tidak boleh setelah hari ini.', 'The calibration date cannot be after today.'],
        [await save(w, { lastCalibratedAt: tomorrow }), 'Tanggal terakhir dikalibrasi tidak boleh setelah hari ini.', 'The last calibration date cannot be after today.'],
      ] as const;
      for (const [res, id, en] of answers) {
        expect([res.status, res.body.error], JSON.stringify(res.body)).toEqual([400, id]);
        expect(translateMessage(id, 'en')).toBe(en);
      }
      expect(await shown(w)).toBeNull();
      expect((await addLog(w, today, '2099-01-01')).status).toBe(201);
      expect(await shown(w)).toEqual([today, '2099-01-01', 'PASS']);
    });
  }, 60_000);

  it('does not let a stored calibration of a later day hide one that failed today', async () => {
    await inWorld(async (w) => {
      const today = businessToday();
      const [later, validUntil] = [new Date('2098-12-20'), new Date('2099-12-20')];
      await w.tx.gaCalibrationLog.create({ data: { assetId: w.id, tanggal: later, validUntil, hasil: 'PASS', lembaga: 'Metrologi', noSertifikat: 'S-later', createdById: w.user.userId } });
      await w.tx.gaEquipmentData.create({ data: { assetId: w.id, lastCalibratedAt: later, nextCalibrationDue: validUntil } });
      expect(await shown(w)).toEqual([null, null, null]);
      await addLog(w, today, '2099-01-01', 'FAIL');
      expect(await shown(w)).toEqual([today, null, 'FAIL']);
    });
  }, 60_000);

  it('refuses dates that are not on the calendar', async () => {
    await inWorld(async (w) => {
      const answers = [
        [await addLog(w, '2026-02-31', '2027-06-01'), 'Tanggal kalibrasi tidak valid (YYYY-MM-DD).', 'The calibration date is not valid (YYYY-MM-DD).'],
        [await addLog(w, '2026-06-01', '31/02/2027'), 'Masa berlaku sertifikat tidak valid (YYYY-MM-DD).', 'The certificate validity date is not valid (YYYY-MM-DD).'],
        [await save(w, { lastCalibratedAt: '2026-02-31' }), 'Tanggal terakhir dikalibrasi tidak valid (YYYY-MM-DD).', 'The last calibration date is not valid (YYYY-MM-DD).'],
      ] as const;
      for (const [res, id, en] of answers) {
        expect([res.status, res.body.error], JSON.stringify(res.body)).toEqual([400, id]);
        expect(translateMessage(id, 'en')).toBe(en);
      }
      expect(await w.tx.gaCalibrationLog.count({ where: { assetId: w.id } })).toBe(0);
    });
  }, 60_000);
});
