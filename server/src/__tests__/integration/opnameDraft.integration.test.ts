/**
 * Stock count drafts (plan step 13 PR-13.B3a, fixture year 2626): a draft moves nothing and blocks no
 * other count, a change on an old version is refused, stock that moved since the count is marked, and a
 * discarded draft comes back whole.
 *
 * Rollback transactions for all but the races, which commit their own rows on separate connections
 * and delete them.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import itemsRouter from '../../routes/inventory/items';
import stockOpnameRouter from '../../routes/stockOpname';
import draftsRouter from '../../routes/stockOpnameDrafts';
import warehousesRouter from '../../routes/warehouses';
import {
  OPNAME_DRAFT_CHANGED, OPNAME_DRAFT_EXISTS, OPNAME_DRAFT_NOT_EDITABLE,
} from '../../services/inventory/opnameDraft';
import { systemAccounts } from '../../services/systemAccounts';
import { airaAccountant, airaAdmin, inRollback, McpHarness, mcpToken } from '../helpers/mcpHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { assertReportsAgree } from '../helpers/reportFixture';
import { createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2626;
const TIMEOUT = 180_000;
const day = (md: string) => `${Y}-${md}`;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

interface World extends SalesFlowWorld { others: { id: string; name: string }[] }

/** Two warehouses, 1.000 of the item in A and 200 in B, and three items without stock. */
const inWorld = (fn: (tx: Tx, w: World) => Promise<void>) => inRollback(state, async (tx) => {
  const base = await createSalesFlowWorld(tx, Y);
  const variance = await tx.account.create({ data: { name: 'IT-13B3a Selisih', accountNumber: `IT-13B3A-${tag()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
  await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY_VARIANCE' } });
  await tx.systemAccountMapping.create({ data: { role: 'INVENTORY_VARIANCE', accountId: variance.id } });
  systemAccounts.invalidateCache();
  const others = [];
  for (const code of ['X1', 'X2', 'X3']) {
    others.push(await tx.inventoryItem.create({ data: { code: `${code}-${tag()}`, name: `Barang ${code}`, unit: 'kg', accountId: base.accounts.inventory.id } }));
  }
  await receiveStock(tx, base, { warehouseId: base.warehouseA.id, qty: 1_000, avg: 6_000, day: day('03-02') });
  await receiveStock(tx, base, { warehouseId: base.warehouseB.id, qty: 200, avg: 6_000, day: day('03-02') });
  await fn(tx, { ...base, others });
  await assertLedgerInvariant(tx, [base.item.id], { warehouses: true });
  await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
});

interface Line { itemId: string; actualStock: unknown; expectedSystemStock: unknown; notes?: string | null }
const line = (itemId: string, actualStock: unknown, expectedSystemStock: unknown = 0, notes?: string): Line => ({ itemId, actualStock, expectedSystemStock, ...(notes && { notes }) });
type Who = { userId: string; role?: string };
const save = (w: Who, warehouseId: string, items: Line[], on = day('03-31')) => callRoute(draftsRouter, 'post', '/', { ...pick(w), body: { date: on, warehouseId, items } });
const edit = (w: Who, id: string, body: unknown) => callRoute(draftsRouter, 'patch', '/:id', { ...pick(w), params: { id }, body });
const discard = (w: Who, id: string) => callRoute(draftsRouter, 'delete', '/:id', { ...pick(w), params: { id } });
const read = (id: string, query: Record<string, string> = {}) => callRoute(draftsRouter, 'get', '/:id', { params: { id }, query });
const list = (query: Record<string, string> = {}) => callRoute(draftsRouter, 'get', '/', { query });
const count = (w: Who, warehouseId: string, items: Line[]) => callRoute(stockOpnameRouter, 'post', '/', { ...pick(w), body: { date: day('03-31'), warehouseId, items } });
const pick = ({ userId, role }: Who) => ({ userId, role });
const refusal = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const quantities = (body: { items: { itemId: string; actualStock: number; expectedSystemStock: number; notes: string | null }[] }) =>
  new Map(body.items.map((i) => [i.itemId, [i.actualStock, i.expectedSystemStock, i.notes]]));

d('a count draft', () => {
  it('writes no stock, journal or SO number, and blocks no direct count', async () => {
    await inWorld(async (tx, w) => {
      const effects = async () => JSON.stringify([
        await tx.stockMovement.count(), await tx.journalEntry.count(), await tx.accountingLedgerEntry.count(), await tx.stockOpname.count(),
        await tx.inventoryStock.findMany({ where: { itemId: w.item.id }, orderBy: { id: 'asc' } }), await tx.inventoryItem.findUnique({ where: { id: w.item.id } }),
      ]);
      const before = await effects();
      const saved = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000, 'rak 2')]);
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      expect(saved.body).toMatchObject({
        draftNumber: `DSO-${Y}03-0001`, status: 'Draft', versi: 1, jumlahBaris: 1, jumlahBerubah: 0, postedOpnameId: null, warehouse: { id: w.warehouseA.id },
        items: [{ itemId: w.item.id, actualStock: 990, expectedSystemStock: 1_000, systemStock: 1_000, berubah: false, notes: 'rak 2' }],
      });
      expect((await edit(w, saved.body.id, { versi: 1, items: [line(w.others[0].id, 3)] })).status).toBe(200);
      expect((await list({ warehouseId: w.warehouseA.id })).body).toMatchObject({ total: 1, page: 1, data: [{ id: saved.body.id, versi: 2, jumlahBaris: 2 }] });
      expect((await discard(w, saved.body.id)).status).toBe(200);
      expect((await edit(w, saved.body.id, { versi: 3, bukaLagi: true })).status).toBe(200);
      expect(await effects()).toBe(before);

      const other = await count(w, w.warehouseB.id, [line(w.item.id, 199, 200)]);
      expect([other.status, other.body.opnameNumber], JSON.stringify(other.body)).toEqual([201, `SO-${Y}03-0001`]);
      const same = await count(w, w.warehouseA.id, [line(w.item.id, 998, 1_000)]);
      expect([same.status, same.body.opnameNumber], JSON.stringify(same.body)).toEqual([201, `SO-${Y}03-0002`]);
    });
  }, TIMEOUT);

  it('marks a line when a backdated movement changed its system stock, and keeps the counted quantity', async () => {
    await inWorld(async (tx, w) => {
      const [first, second] = w.others;
      const { body: draft } = await save(w, w.warehouseA.id, [line(first.id, 4), line(second.id, 5), line(w.item.id, 990, 1_000)]);
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 50, avg: 6_000, day: day('03-15') });
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 70, avg: 6_000, day: day('04-01') });

      const { body } = await read(draft.id);
      expect([body.versi, body.jumlahBaris, body.jumlahBerubah]).toEqual([1, 3, 1]);
      // The changed line comes first; the receipt after the count date does not count.
      expect(body.items[0]).toMatchObject({ itemId: w.item.id, actualStock: 990, expectedSystemStock: 1_000, systemStock: 1_050, berubah: true });
      expect(body.items.slice(1).map((i: { berubah: boolean }) => i.berubah)).toEqual([false, false]);
      const stored = await tx.stockOpnameDraftItem.findFirstOrThrow({ where: { draftId: draft.id, itemId: w.item.id } });
      expect([stored.actualStock.toNumber(), stored.expectedSystemStock.toNumber()]).toEqual([990, 1_000]);

      const pages = [await read(draft.id, { page: '1', limit: '2' }), await read(draft.id, { page: '2', limit: '2' })];
      expect(pages.map((p) => [p.body.page, p.body.total, p.body.jumlahBerubah, p.body.items.length])).toEqual([[1, 3, 1, 2], [2, 3, 1, 1]]);
      expect(pages.flatMap((p) => p.body.items)).toEqual(body.items);

      // Counted again against the new stock, or compared as of another day.
      const again = await edit(w, draft.id, { versi: 1, items: [line(w.item.id, 1_040, 1_050)] });
      expect([again.body.versi, again.body.jumlahBerubah]).toEqual([2, 0]);
      expect((await edit(w, draft.id, { versi: 2, date: day('04-01') })).body).toMatchObject({ jumlahBerubah: 1, items: [{ systemStock: 1_120, berubah: true }, {}, {}] });

      // A posted draft is not compared: its own adjustment is in the stock.
      await tx.stockOpnameDraft.update({ where: { id: draft.id }, data: { status: 'Posted' } });
      expect((await read(draft.id)).body).toMatchObject({ jumlahBerubah: 0, items: [{ systemStock: null }, { systemStock: null }, { systemStock: null }] });
      expect(refusal(await edit(w, draft.id, { versi: 3, notes: 'x' }))).toEqual([409, OPNAME_DRAFT_NOT_EDITABLE]);
      expect(refusal(await edit(w, draft.id, { versi: 3, bukaLagi: true }))).toEqual([409, OPNAME_DRAFT_NOT_EDITABLE]);
      expect(refusal(await discard(w, draft.id))).toEqual([409, OPNAME_DRAFT_NOT_EDITABLE]);
    });
  }, TIMEOUT);

  it('changes only the lines it is sent, and refuses a wrong count without saving anything', async () => {
    await inWorld(async (tx, w) => {
      const [a, b, c] = w.others;
      const { body: draft } = await save(w, w.warehouseA.id, [line(a.id, 1, 0, 'basah'), line(b.id, 2)]);
      const changed = await edit(w, draft.id, { versi: 1, items: [line(a.id, 11), line(c.id, '3.5')], hapusItemIds: [b.id], notes: 'shift pagi' });
      expect(changed.body).toMatchObject({ versi: 2, notes: 'shift pagi', updatedBy: expect.any(String) });
      const expected = new Map([[a.id, [11, 0, 'basah']], [c.id, [3.5, 0, null]]]);
      expect(quantities(changed.body)).toEqual(expected);

      const bad = [
        { versi: 2, items: [line(a.id, null)] }, { versi: 2, items: [line(a.id, '')] }, { versi: 2, items: [line(a.id, -1)] }, { versi: 2, items: [{ itemId: a.id, actualStock: 1 }] },
        { versi: 2, items: [line(a.id, 1), line(a.id, 2)] }, { versi: 2, items: [line('00000000-0000-4000-8000-000000000000', 1)] },
        { versi: 2, date: day('02-31') }, { versi: 2 }, { items: [line(a.id, 1)] },
      ];
      for (const body of bad) expect((await edit(w, draft.id, body)).status, JSON.stringify(body)).toBe(400);
      expect((await save(w, w.warehouseB.id, [])).status).toBe(400);
      expect((await save(w, '00000000-0000-4000-8000-000000000000', [line(a.id, 1)])).status).toBe(400);
      expect((await edit(w, 'tidak-ada', { versi: 1, notes: 'x' })).status).toBe(404);
      expect((await read('tidak-ada')).status).toBe(404);
      expect((await list({ status: 'Selesai' })).status).toBe(400);
      const { body: after } = await read(draft.id);
      expect([after.versi, quantities(after)]).toEqual([2, expected]);

      expect(refusal(await save(w, w.warehouseA.id, [line(a.id, 1)]))).toEqual([409, OPNAME_DRAFT_EXISTS]);
      expect((await save(w, w.warehouseB.id, [line(a.id, 1)])).status).toBe(201);
      expect(await tx.stockOpnameDraft.count({ where: { warehouseId: w.warehouseA.id } })).toBe(1);
    });
  }, TIMEOUT);

  it('keeps an item or warehouse it names from being deleted, with a reason', async () => {
    await inWorld(async (tx, w) => {
      const admin = await airaAdmin(tx, 'direct');
      const empty = await tx.warehouse.create({ data: { code: `W-${tag()}`, name: 'Gudang kosong' } });
      const { body: draft } = await save(w, empty.id, [line(w.others[0].id, 1)]);
      expect((await discard(w, draft.id)).status).toBe(200);
      const item = await callRoute(itemsRouter, 'delete', '/:id', { ...admin, params: { id: w.others[0].id } });
      expect([item.status, item.body.error]).toEqual([400, 'Item masih tercatat di draf opname. Nonaktifkan item jika tidak ingin dipakai lagi.']);
      const warehouse = await callRoute(warehousesRouter, 'delete', '/:id', { ...admin, params: { id: empty.id } });
      expect([warehouse.status, warehouse.body.error]).toEqual([400, expect.stringContaining('riwayat transaksi')]);
      expect((await callRoute(itemsRouter, 'delete', '/:id', { ...admin, params: { id: w.others[1].id } })).status).toBe(200);
    });
  }, TIMEOUT);
});

d('agents over /mcp', () => {
  it.each(['standard', 'direct'] as const)('level %s: two agents share a draft, the older version is refused, and a discarded draft comes back whole', async (level) => {
    await inWorld(async (tx, w) => {
      const [first, second] = [await mcpToken(await airaAccountant(tx, level)), await mcpToken(await airaAccountant(tx, level))];
      const requests = await tx.approvalRequest.count();
      const ran = async (token: typeof first, tool: string, args: Record<string, unknown>) => {
        const answer = await mcp.call(token, tool, args);
        expect(answer.body, answer.text).toMatchObject({ ok: true });
        return answer.body.data;
      };
      const [a, b] = w.others;
      const { id } = await ran(first, 'opn_draft_create', { date: day('03-31'), warehouseId: w.warehouseA.id, items: [line(w.item.id, 990, 1_000, 'rak 2')] });
      expect(await ran(second, 'opn_draft_get', { id })).toMatchObject({ versi: 1, jumlahBaris: 1 });

      expect(await ran(first, 'opn_draft_update', { id, versi: 1, items: [line(a.id, 7)] })).toMatchObject({ versi: 2 });
      const stale = await mcp.call(second, 'opn_draft_update', { id, versi: 1, items: [line(b.id, 8)] });
      expect(stale.body).toMatchObject({ ok: false, status: 409, details: { code: OPNAME_DRAFT_CHANGED } });
      const { versi, items } = await ran(second, 'opn_draft_update', { id, versi: 2, items: [line(b.id, 8)] });
      expect([versi, items.length]).toEqual([3, 3]);

      expect(await ran(second, 'opn_draft_discard', { id })).toMatchObject({ status: 'Discarded', versi: 4 });
      expect(await ran(first, 'opn_draft_list', { warehouseId: w.warehouseA.id })).toMatchObject({ total: 0 });
      expect(await ran(first, 'opn_draft_list', { warehouseId: w.warehouseA.id, status: 'Discarded' })).toMatchObject({ total: 1, data: [{ id, versi: 4, jumlahBaris: 3 }] });
      expect((await mcp.call(first, 'opn_draft_update', { id, versi: 4, items: [line(a.id, 1)] })).body).toMatchObject({ status: 409, details: { code: OPNAME_DRAFT_NOT_EDITABLE } });

      // While another draft of the warehouse is open the old one stays closed.
      const between = await ran(first, 'opn_draft_create', { date: day('03-31'), warehouseId: w.warehouseA.id, items: [line(a.id, 1)] });
      expect((await mcp.call(first, 'opn_draft_update', { id, versi: 4, bukaLagi: true })).body).toMatchObject({ status: 409, details: { code: OPNAME_DRAFT_EXISTS } });
      await ran(first, 'opn_draft_discard', { id: between.id });
      const restored = await ran(first, 'opn_draft_update', { id, versi: 4, bukaLagi: true });
      expect(restored).toMatchObject({ status: 'Draft', versi: 5, jumlahBaris: 3 });
      expect(quantities(restored)).toEqual(new Map([[w.item.id, [990, 1_000, 'rak 2']], [a.id, [7, 0, null]], [b.id, [8, 0, null]]]));

      expect(await tx.approvalRequest.count()).toBe(requests);
      expect(await tx.stockOpname.count({ where: { fiscalYearId: w.fyId } })).toBe(0);
      // The trail names the agent and what each change left (auditSnapshot.test.ts: what it replaced).
      const trail = await tx.auditLog.findMany({ where: { entityId: id, via: 'mcp', action: 'UPDATE' }, orderBy: { createdAt: 'asc' } });
      expect(trail.map((t) => (t.newValues as { versi: number }).versi)).toEqual([2, 3, 5]);
    });
  }, TIMEOUT);

  it('a read-only agent reads drafts and writes none', async () => {
    await inWorld(async (tx, w) => {
      const { body: draft } = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000)]);
      const token = await mcpToken(await airaAccountant(tx, 'read'));
      expect((await mcp.call(token, 'opn_draft_get', { id: draft.id })).body).toMatchObject({ ok: true });
      expect((await mcp.call(token, 'opn_draft_discard', { id: draft.id })).isError).toBe(true);
      expect((await read(draft.id)).body).toMatchObject({ status: 'Draft', versi: 1 });
    });
  }, TIMEOUT);
});

d('races (committed rows, separate connections)', () => {
  async function committed(run: (ctx: { db: PrismaClient; who: Who; warehouseId: string; itemId: string }) => Promise<void>) {
    const db = state.real!;
    const user = await db.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
    const code = `IT-13B3A-${tag()}`;
    const warehouse = await db.warehouse.create({ data: { code, name: code } });
    const item = await db.inventoryItem.create({ data: { code, name: code, unit: 'kg' } });
    try {
      await run({ db, who: { userId: user.id }, warehouseId: warehouse.id, itemId: item.id });
    } finally {
      await db.stockOpnameDraft.deleteMany({ where: { warehouseId: warehouse.id } });
      await db.inventoryItem.delete({ where: { id: item.id } });
      await db.warehouse.delete({ where: { id: warehouse.id } });
    }
  }

  /** Runs both while `table`'s row is held, so they really compete for it. */
  async function together<T>(db: PrismaClient, table: 'warehouses' | 'stock_opname_drafts', id: string, start: () => Promise<T>[]): Promise<T[]> {
    let results: Promise<T[]> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, id);
      results = Promise.all(start());
      await vi.waitFor(async () => {
        const [{ n }] = await db.$queryRaw<[{ n: number }]>`
          SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${`%${table}%`}`;
        expect(n).toBeGreaterThanOrEqual(2);
      }, { timeout: 15_000, interval: 50 });
    }, { timeout: 30_000 });
    return results!;
  }

  it('two drafts opened at once for one warehouse: one is saved, the other refused', async () => {
    await committed(async ({ db, who, warehouseId, itemId }) => {
      const answers = await together(db, 'warehouses', warehouseId, () => [1, 2].map((n) => save(who, warehouseId, [line(itemId, n)])));
      expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
      expect(answers.find((a) => a.status === 409)!.body.code).toBe(OPNAME_DRAFT_EXISTS);
      expect(await db.stockOpnameDraft.count({ where: { warehouseId } })).toBe(1);
      // The index holds even for a writer that takes no lock.
      const extra = { draftNumber: `IT-${tag()}`, date: new Date(day('03-31')), warehouseId, createdById: who.userId };
      await expect(db.stockOpnameDraft.create({ data: extra })).rejects.toMatchObject({ code: 'P2002' });
      await db.stockOpnameDraft.create({ data: { ...extra, status: 'Discarded' } });
    });
  }, TIMEOUT);

  it('two changes at once on one version: one is saved whole, the other refused', async () => {
    await committed(async ({ db, who, warehouseId, itemId }) => {
      const { body: draft } = await save(who, warehouseId, [line(itemId, 1)]);
      const answers = await together(db, 'stock_opname_drafts', draft.id, () => [10, 20].map((n) => edit(who, draft.id, { versi: 1, items: [line(itemId, n)] })));
      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      expect(answers.find((a) => a.status === 409)!.body.code).toBe(OPNAME_DRAFT_CHANGED);
      const winner = answers.findIndex((a) => a.status === 200);
      const { body } = await read(draft.id);
      expect([body.versi, body.items.map((i: { actualStock: number }) => i.actualStock)]).toEqual([2, [[10, 20][winner]]]);
    });
  }, TIMEOUT);
});
