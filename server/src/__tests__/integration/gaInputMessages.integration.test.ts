/**
 * Integration test: refused GA input names what is wrong (14.65) and a transfer needs two different
 * locations (14.110), through the real routes. Every fixture lives in a rollback transaction.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import assetsRouter from '../../routes/ga/assets';
import inventoryRouter from '../../routes/ga/inventory';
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

async function world() {
  const tx = state.tx!;
  const t = tag();
  const category = await tx.gaAssetCategory.create({ data: { code: `IM-C-${t}`, name: 'Mobil uji' } });
  const branch = await tx.gaBranch.create({ data: { code: `IM-B-${t}`, name: 'Cabang uji' } });
  const [a, b] = await Promise.all(['Rak A', 'Rak B'].map((name, i) =>
    tx.gaLocation.create({ data: { code: `IM-L${i}-${t}`, name, branchId: branch.id } })));
  const itemCategory = await tx.gaInventoryCategory.create({ data: { code: `IM-K-${t}`, name: 'Sparepart', type: 'SPAREPART' } });
  const item = await tx.gaInventoryItem.create({ data: { sku: `IM-S-${t}`, name: 'Oli Mesin', uom: 'Liter', categoryId: itemCategory.id } });
  await tx.gaStockByLocation.create({ data: { itemId: item.id, locationId: a.id, quantity: '7.5' } });
  const user = await createCapUser(tx, [], { perms: { ga_inventory: 'edit', ga_assets: 'edit', ga_vehicles: 'edit' } });
  return { tx, t, category, branch, a, b, item, itemCategory, user };
}
type World = Awaited<ReturnType<typeof world>>;

async function inWorld(fn: (w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await fn(await world());
      throw new RollbackSentinel();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
  }
}
const move = (w: World, body: Record<string, unknown>) =>
  callRoute(inventoryRouter, 'post', '/movements', { ...w.user, body: { itemId: w.item.id, ...body } });

d('refused GA input', () => {
  it('stock that is short: 400 with the item, the location, what is left and what was asked', async () => {
    await inWorld(async (w) => {
      const res = await move(w, { type: 'OUT', quantity: 12, fromLocationId: w.a.id });
      expect(res.status).toBe(400);
      const { error } = res.body as { error: string };
      expect(error).toBe('Stok Oli Mesin di Rak A tinggal 7,5 Liter, tidak cukup untuk mengeluarkan 12 Liter.');
      expect(translateMessage(error, 'en')).toBe('Only 7,5 Liter of Oli Mesin left at Rak A, not enough to take out 12 Liter.');
      const none = await move(w, { type: 'TRANSFER', quantity: 1, fromLocationId: w.b.id, toLocationId: w.a.id });
      expect((none.body as { error: string }).error).toContain('Rak B tinggal 0 Liter');
      expect((await w.tx.gaStockByLocation.findFirstOrThrow({ where: { itemId: w.item.id } })).quantity.toNumber()).toBe(7.5);
    });
  });

  it('a transfer to the same location is refused, another one still moves the stock', async () => {
    await inWorld(async (w) => {
      const same = await move(w, { type: 'TRANSFER', quantity: 1, fromLocationId: w.a.id, toLocationId: w.a.id });
      expect(same.status).toBe(400);
      expect((same.body as { error: string }).error).toContain('Lokasi asal dan tujuan transfer sama');
      expect(await w.tx.gaInventoryMovement.count({ where: { itemId: w.item.id } })).toBe(0);
      expect((await move(w, { type: 'TRANSFER', quantity: 1, fromLocationId: w.a.id, toLocationId: w.b.id })).status).toBe(201);
    });
  });

  it('a duplicate names its field', async () => {
    await inWorld(async (w) => {
      const res = await callRoute(inventoryRouter, 'post', '/items', {
        ...w.user, body: { sku: w.item.sku, name: 'Oli lain', uom: 'Liter', categoryId: w.itemCategory.id },
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: 'SKU ini sudah dipakai. Isi yang lain.' });
    });
    await inWorld(async (w) => {
      const body = { code: `IM-A-${w.t}`, name: 'Mobil', categoryId: w.category.id, branchId: w.branch.id };
      expect((await callRoute(assetsRouter, 'post', '/', { ...w.user, body })).status).toBe(201);
      const res = await callRoute(assetsRouter, 'post', '/', { ...w.user, body });
      expect(res.body).toMatchObject({ error: 'Kode ini sudah dipakai. Isi yang lain.' });
    });
  });

  it('a year out of range names the field, an unknown category is a 400', async () => {
    await inWorld(async (w) => {
      const asset = await w.tx.gaAsset.create({ data: { code: `IM-V-${w.t}`, name: 'Pick up', categoryId: w.category.id, branchId: w.branch.id } });
      const res = await callRoute(vehicleRouter, 'put', '/assets/:id', { ...w.user, params: { id: asset.id }, body: { tahunProduksi: 3000 } });
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toBe('Kolom Tahun produksi maksimal 2100.');
      const auto = await callRoute(assetsRouter, 'post', '/', { ...w.user, body: { name: 'Mobil', categoryId: 'tidak-ada', branchId: w.branch.id } });
      expect(auto.status).toBe(400);
      expect((auto.body as { error: string }).error).toContain('Kategori');
    });
  });
});
