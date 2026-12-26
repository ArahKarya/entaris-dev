/**
 * Integration test: decisions on one vehicle service request (services/gaVehicleServiceRequest.ts).
 * - two approvals at the same time create one work order;
 * - an approval, reject or cancel started during another decision waits and is refused;
 * - each decision applies once, cancel only for the requester, and an unknown request answers 404.
 * The handlers run on a real client, each `$transaction` on its own connection, so the rows are
 * committed and deleted after.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type Tx } from '../helpers/routeHarness';
import { createBill, hold, stillPending, tag } from '../helpers/gaBillFixture';

const state = vi.hoisted(() => ({ client: null as PrismaClient | null }));
vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const client = state.client;
      if (!client) throw new Error('gaVehicleServiceRequest test: no client');
      const value = (client as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
    },
  }),
}));

import vehicleRouter from '../../routes/ga/vehicle';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2545;
type Decision = 'approve' | 'reject' | 'cancel';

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

interface Fixture { assetId: string; userId: string }

/** Runs `fn` on a committed vehicle, then deletes it with its requests and work orders. */
async function withVehicle(fn: (f: Fixture) => Promise<void>) {
  const t = tag();
  const asset = { code: `IT${YEAR}-A-${t}` };
  const admin = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
  try {
    await createBill(prisma as unknown as Tx, 'VEHICLE_TAX', YEAR, admin.id, t);
    await fn({ assetId: (await prisma.gaAsset.findUniqueOrThrow({ where: asset })).id, userId: admin.id });
  } finally {
    await prisma.gaVehicleServiceRequest.deleteMany({ where: { asset } });
    await prisma.gaWorkOrder.deleteMany({ where: { asset } });
    await prisma.gaVehicleTax.deleteMany({ where: { asset } });
    await prisma.gaAsset.deleteMany({ where: asset });
    await prisma.gaBranch.deleteMany({ where: { code: `IT${YEAR}-B-${t}` } });
    await prisma.gaAssetCategory.deleteMany({ where: { code: `IT${YEAR}-C-${t}` } });
  }
}

const submit = (f: Fixture) => prisma.gaVehicleServiceRequest.create({
  data: { assetId: f.assetId, requestedById: f.userId, jenisService: 'OLI', deskripsi: 'Ganti oli', odometer: 12_000, urgensi: 'HIGH' },
});
const decide = (f: Fixture, id: string, decision: Decision) =>
  callRoute(vehicleRouter, 'patch', `/service-requests/:id/${decision}`, { userId: f.userId, params: { id }, body: { reason: 'Salah kendaraan' } });

d('decisions on one vehicle service request', () => {
  it('two approvals at the same time create one work order', async () => {
    await withVehicle(async (f) => {
      const { id } = await submit(f);
      const answers = await Promise.all([decide(f, id, 'approve'), decide(f, id, 'approve')]);
      expect(answers.map((a) => a.status).sort()).toEqual([200, 400]);
      expect(answers.find((a) => a.status === 400)!.body.error).toBe('Tidak bisa menyetujui dari status APPROVED.');

      const orders = await prisma.gaWorkOrder.findMany({ where: { assetId: f.assetId } });
      const request = await prisma.gaVehicleServiceRequest.findUniqueOrThrow({ where: { id } });
      expect([orders.map((o) => o.id), request.status]).toEqual([[request.workOrderId], 'APPROVED']);
      expect(answers.find((a) => a.status === 200)!.body).toEqual({ id, status: 'APPROVED', workOrderId: orders[0].id, workOrderCode: orders[0].code });
      expect(orders[0]).toMatchObject({ type: 'PREVENTIVE', status: 'OPEN', priority: 'HIGH', reportedById: f.userId });
      expect(orders[0].title).toMatch(/^Ganti Oli - /);
    });
  }, 60_000);

  it.each(['approve', 'reject', 'cancel'] as const)('%s started during an approval waits and is refused', async (decision) => {
    await withVehicle(async (f) => {
      const { id } = await submit(f);
      const holder = await hold(prisma, (t) => t.gaVehicleServiceRequest.update({ where: { id }, data: { status: 'APPROVED' } }));
      const running = decide(f, id, decision);
      running.catch(() => undefined);
      const waited = await stillPending(running);
      holder.release();
      await holder.done;
      const res = await running;
      expect([res.status, res.body.error]).toEqual([400, `Tidak bisa ${{ approve: 'menyetujui', reject: 'menolak', cancel: 'membatalkan' }[decision]} dari status APPROVED.`]);
      expect(waited).toBe(true);
      expect((await prisma.gaVehicleServiceRequest.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED');
      expect(await prisma.gaWorkOrder.count({ where: { assetId: f.assetId } })).toBe(0);
    });
  }, 60_000);

  it('reject and cancel apply once, cancel only for the requester, and an unknown request answers 404', async () => {
    await withVehicle(async (f) => {
      const rejected = await submit(f);
      expect((await decide(f, rejected.id, 'reject')).body).toEqual({ id: rejected.id, status: 'REJECTED' });
      expect((await decide(f, rejected.id, 'approve')).status).toBe(400);
      expect(await prisma.gaVehicleServiceRequest.findUniqueOrThrow({ where: { id: rejected.id } })).toMatchObject({ approvedById: f.userId, rejectedReason: 'Salah kendaraan' });
      const cancelled = await submit(f);
      const other = await decide({ ...f, userId: 'someone-else' }, cancelled.id, 'cancel');
      expect([other.status, other.body.error]).toEqual([403, 'Hanya pengaju yang bisa membatalkan.']);
      expect((await decide(f, cancelled.id, 'cancel')).body).toEqual({ id: cancelled.id, status: 'CANCELLED' });
      for (const decision of ['approve', 'reject', 'cancel'] as const) {
        const missing = await decide(f, 'missing', decision);
        expect([missing.status, missing.body.error]).toEqual([404, 'Pengajuan tidak ditemukan.']);
      }
      expect(await prisma.gaWorkOrder.count({ where: { assetId: f.assetId } })).toBe(0);
    });
  }, 60_000);
});
