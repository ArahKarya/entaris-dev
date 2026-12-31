/**
 * Stock count drafts (plan step 13 PR-13.B3a, fixture year 2626): a draft moves nothing and blocks no
 * other count, a change on an old version is refused, stock that moved since the count is marked, and
 * lines that were replaced, removed or discarded come back whole.
 *
 * Rollback transactions for all but the races, which commit their own rows on separate connections
 * and delete them.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import fiscalYearsRouter from '../../routes/fiscalYears';
import itemsRouter from '../../routes/inventory/items';
import stockOpnameRouter from '../../routes/stockOpname';
import draftsRouter from '../../routes/stockOpnameDrafts';
import warehousesRouter from '../../routes/warehouses';
import {
  OPNAME_DRAFT_CHANGED, OPNAME_DRAFT_EXISTS, OPNAME_DRAFT_MAX_HISTORY, OPNAME_DRAFT_NOT_EDITABLE,
} from '../../services/inventory/opnameDraft';
import { systemAccounts } from '../../services/systemAccounts';
import { airaAccountant, airaAdmin, inRollback, McpHarness, mcpToken } from '../helpers/mcpHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { assertReportsAgree } from '../helpers/reportFixture';
import { createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { ensureAdminRole } from '../helpers/adminRole';
import { COUNT_REASON } from '../helpers/shrinkageFixture';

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
  await ensureAdminRole(tx);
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

interface Line { itemId: string; actualStock: unknown; expectedSystemStock: unknown; notes?: string | null; reason?: string }
const line = (itemId: string, actualStock: unknown, expectedSystemStock: unknown = 0, notes?: string): Line => ({ itemId, actualStock, expectedSystemStock, reason: COUNT_REASON, ...(notes && { notes }) });
type Who = { userId: string; role?: string };
const save = (w: Who, warehouseId: string, items: Line[], on = day('03-31')) => callRoute(draftsRouter, 'post', '/', { ...pick(w), body: { date: on, warehouseId, items } });
const edit = (w: Who, id: string, body: unknown) => callRoute(draftsRouter, 'patch', '/:id', { ...pick(w), params: { id }, body });
const discard = (w: Who, id: string, versi: number) => callRoute(draftsRouter, 'delete', '/:id', { ...pick(w), params: { id }, query: { versi: String(versi) } });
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
      expect((await discard(w, saved.body.id, 2)).status).toBe(200);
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
      expect([again.body.versi, again.body.items[0].berubah]).toEqual([2, false]);
      expect((await edit(w, draft.id, { versi: 2, date: day('04-01') })).status).toBe(200);
      expect((await read(draft.id)).body).toMatchObject({ jumlahBerubah: 1, items: [{ systemStock: 1_120, berubah: true }, {}, {}] });

      // A posted draft is not compared: its own adjustment is in the stock.
      await tx.stockOpnameDraft.update({ where: { id: draft.id }, data: { status: 'Posted' } });
      expect((await read(draft.id)).body).toMatchObject({ jumlahBerubah: 0, items: [{ systemStock: null }, { systemStock: null }, { systemStock: null }] });
      expect(refusal(await edit(w, draft.id, { versi: 3, notes: 'x' }))).toEqual([409, OPNAME_DRAFT_NOT_EDITABLE]);
      expect(refusal(await edit(w, draft.id, { versi: 3, bukaLagi: true }))).toEqual([409, OPNAME_DRAFT_NOT_EDITABLE]);
      expect(refusal(await discard(w, draft.id, 3))).toEqual([409, OPNAME_DRAFT_NOT_EDITABLE]);
    });
  }, TIMEOUT);

  it('changes only the lines it is sent, and refuses a wrong count without saving anything', async () => {
    await inWorld(async (tx, w) => {
      const [a, b, c] = w.others;
      const { body: draft } = await save(w, w.warehouseA.id, [line(a.id, 1, 0, 'basah'), line(b.id, 2)]);
      const { body: changed } = await edit(w, draft.id, { versi: 1, items: [line(a.id, 11), line(c.id, '3.5')], hapusItemIds: [b.id], notes: 'shift pagi' });
      expect(changed).toMatchObject({ versi: 2, notes: 'shift pagi', updatedBy: expect.any(String), jumlahBaris: 2 });
      const expected = new Map([[a.id, [11, 0, 'basah']], [c.id, [3.5, 0, null]]]);
      expect(quantities(changed)).toEqual(expected);
      // The answer holds only the lines of the change, so what the audit trail keeps does not grow with the draft.
      expect((await edit(w, draft.id, { versi: 2, notes: 'shift siang' })).body).toMatchObject({ versi: 3, jumlahBaris: 2, items: [] });

      const bad = [
        { versi: 3, items: [line(a.id, null)] }, { versi: 3, items: [line(a.id, '')] }, { versi: 3, items: [line(a.id, -1)] }, { versi: 3, items: [{ itemId: a.id, actualStock: 1 }] },
        { versi: 3, items: [line(a.id, 1), line(a.id, 2)] }, { versi: 3, items: [line('00000000-0000-4000-8000-000000000000', 1)] },
        { versi: 3, date: day('02-31') }, { versi: 3 }, { items: [line(a.id, 1)] },
        { versi: 3, notes: 'x'.repeat(1_001) }, { versi: 3, items: [line(a.id, 1, 0, 'x'.repeat(201))] },
        { versi: 3, items: Array.from({ length: 1_001 }, () => line(randomUUID(), 1)) }, { versi: 3, hapusItemIds: Array.from({ length: 1_001 }, () => randomUUID()) },
        { versi: 3, kembalikanVersi: 3 }, { versi: 3, kembalikanVersi: 0 }, { versi: 3, kembalikanVersi: 1, hapusItemIds: [a.id] }, { versi: 3, kembalikanVersi: 1, items: [line(a.id, 1)] },
      ];
      for (const body of bad) expect((await edit(w, draft.id, body)).status, JSON.stringify(body)).toBe(400);
      expect((await save(w, w.warehouseB.id, [])).status).toBe(400);
      expect((await save(w, '00000000-0000-4000-8000-000000000000', [line(a.id, 1)])).status).toBe(400);
      expect((await edit(w, 'tidak-ada', { versi: 1, notes: 'x' })).status).toBe(404);
      expect((await read('tidak-ada')).status).toBe(404);
      expect((await list({ status: 'Selesai' })).status).toBe(400);
      const { body: after } = await read(draft.id);
      expect([after.versi, quantities(after)]).toEqual([3, expected]);

      expect(refusal(await save(w, w.warehouseA.id, [line(a.id, 1)]))).toEqual([409, OPNAME_DRAFT_EXISTS]);
      expect((await save(w, w.warehouseB.id, [line(a.id, 1)])).status).toBe(201);
      expect(await tx.stockOpnameDraft.count({ where: { warehouseId: w.warehouseA.id } })).toBe(1);
    });
  }, TIMEOUT);

  it('brings back lines that a change removed or overwrote', async () => {
    await inWorld(async (tx, w) => {
      const [a, b, c] = w.others;
      const { body: draft } = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000, 'rak 2'), line(a.id, 7)]);
      const counted = quantities((await edit(w, draft.id, { versi: 1, items: [line(b.id, 8)] })).body);
      const whole = new Map([[w.item.id, [990, 1_000, 'rak 2']], [a.id, [7, 0, null]], ...counted]);

      expect((await edit(w, draft.id, { versi: 2, items: [line(w.item.id, 0, 1_000), line(c.id, 1)] })).body.versi).toBe(3);
      expect((await edit(w, draft.id, { versi: 3, hapusItemIds: [w.item.id, a.id, b.id, c.id, randomUUID()] })).body).toMatchObject({ versi: 4, jumlahBaris: 0 });
      const { body: emptied } = await read(draft.id);
      expect(emptied).toMatchObject({
        jumlahRiwayat: 3, items: [],
        riwayat: [
          { versi: 3, barisDitambah: 0, barisBerubah: 0, barisDihapus: 4, oleh: expect.any(String) },
          { versi: 2, barisDitambah: 1, barisBerubah: 1, barisDihapus: 0 }, { versi: 1, barisDitambah: 1, barisBerubah: 0, barisDihapus: 0 },
        ],
      });

      expect((await edit(w, draft.id, { versi: 4, kembalikanVersi: 2 })).body).toMatchObject({ versi: 5, jumlahBaris: 3 });
      expect(quantities((await read(draft.id)).body)).toEqual(whole);
      // Bringing lines back is a change too: it can be undone, and works on opening a discarded draft.
      expect((await discard(w, draft.id, 5)).status).toBe(200);
      expect((await edit(w, draft.id, { versi: 6, bukaLagi: true, kembalikanVersi: 3 })).body).toMatchObject({ status: 'Draft', versi: 7, jumlahBaris: 4 });
      expect(quantities((await read(draft.id)).body)).toEqual(new Map([...whole, [w.item.id, [0, 1_000, 'rak 2']], [c.id, [1, 0, null]]]));
      expect((await edit(w, draft.id, { versi: 7, kembalikanVersi: 5 })).status).toBe(200);
      expect(quantities((await read(draft.id)).body)).toEqual(whole);
      expect((await edit(w, draft.id, { versi: 8, kembalikanVersi: 1 })).body.jumlahBaris).toBe(2);
      expect(await tx.stockOpnameDraftItem.count({ where: { draftId: draft.id } })).toBe(2);
    });
  }, TIMEOUT);

  it('a line that gets another count back loses the reason of the count it had, one with the same count keeps it', async () => {
    await inWorld(async (tx, w) => {
      const [a] = w.others;
      const because = (reason: string, l: Line): Line => ({ ...l, reason });
      const { body: draft } = await save(w, w.warehouseA.id, [because('Karung rusak karena bocor atap', line(w.item.id, 910, 1_000)), because('Belum dicatat', line(a.id, 7))]);
      const change = { versi: 1, items: [because('Penerimaan belum dicatat', line(w.item.id, 1_080, 1_000)), because('Penerimaan belum dicatat', line(a.id, 7))] };
      expect((await edit(w, draft.id, change)).status).toBe(200);
      expect((await edit(w, draft.id, { versi: 2, kembalikanVersi: 1 })).status).toBe(200);
      const { items } = (await read(draft.id)).body;
      expect(new Map(items.map((i: { itemId: string; actualStock: number; reason: string | null }) => [i.itemId, [i.actualStock, i.reason]])))
        .toEqual(new Map([[w.item.id, [910, null]], [a.id, [7, 'Penerimaan belum dicatat']]]));
    });
  }, TIMEOUT);

  it('stores only lines that really change, and stops at the history limit without losing the count', async () => {
    await inWorld(async (tx, w) => {
      const [a, b] = w.others;
      const { body: draft } = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000, 'rak 2'), line(a.id, 7)]);
      const stored = () => tx.stockOpnameDraftItemHistory.count({ where: { draftId: draft.id } });
      expect((await edit(w, draft.id, { versi: 1, items: [line(w.item.id, '990.0001', 1_000), line(a.id, 7), line(b.id, 8)] })).body).toMatchObject({ versi: 2, jumlahBaris: 3 });
      expect(await stored()).toBe(1);
      expect((await edit(w, draft.id, { versi: 2, items: [line(a.id, 9)] })).status).toBe(200);
      expect((await edit(w, draft.id, { versi: 3, kembalikanVersi: 2 })).status).toBe(200);
      expect((await edit(w, draft.id, { versi: 4, kembalikanVersi: 2 })).status).toBe(200);
      expect(await stored()).toBe(3);
      expect((await read(draft.id)).body).toMatchObject({ versi: 5, jumlahRiwayat: 3, riwayat: [{ versi: 3 }, { versi: 2 }, { versi: 1 }] });

      // Room for one more line; the limit of bringing lines back is twice as high.
      const fill = (from: number, rows: number) => tx.$executeRaw`
        INSERT INTO stock_opname_draft_item_history (id, draft_id, item_id, version)
        SELECT gen_random_uuid()::text, ${draft.id}, ${b.id}, ${from}::int + n FROM generate_series(1, ${rows}::int) n`;
      await fill(1_000, OPNAME_DRAFT_MAX_HISTORY - 4);
      const full = async (body: object) => {
        const refused = await edit(w, draft.id, body);
        expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining('Riwayat draft opname')]);
      };
      await full({ versi: 5, items: [line(a.id, 1), line(b.id, 1)] });
      await full({ versi: 5, hapusItemIds: [a.id, b.id] });
      expect((await edit(w, draft.id, { versi: 5, hapusItemIds: [w.item.id] })).body).toMatchObject({ versi: 6, jumlahBaris: 2 });
      await full({ versi: 6, items: [line(a.id, 1)] });
      expect((await edit(w, draft.id, { versi: 6, kembalikanVersi: 5 })).body).toMatchObject({ versi: 7, jumlahBaris: 3 });
      await fill(100_000, OPNAME_DRAFT_MAX_HISTORY - 1);
      await full({ versi: 7, kembalikanVersi: 6 });
      expect((await edit(w, draft.id, { versi: 7, notes: 'penuh' })).body).toMatchObject({ versi: 8, notes: 'penuh' });
      expect((await discard(w, draft.id, 8)).status).toBe(200);
      expect(quantities((await read(draft.id)).body)).toEqual(new Map([[w.item.id, [990, 1_000, 'rak 2']], [a.id, [7, 0, null]], [b.id, [8, 0, null]]]));
    });
  }, TIMEOUT);

  it('is not discarded on a version the sender did not read', async () => {
    await inWorld(async (tx, w) => {
      const { body: draft } = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000)]);
      expect((await edit(w, draft.id, { versi: 1, items: [line(w.others[0].id, 3)] })).body.versi).toBe(2);
      expect(refusal(await discard(w, draft.id, 1))).toEqual([409, OPNAME_DRAFT_CHANGED]);
      expect((await callRoute(draftsRouter, 'delete', '/:id', { ...pick(w), params: { id: draft.id } })).status).toBe(400);
      expect((await read(draft.id)).body).toMatchObject({ status: 'Draft', versi: 2, jumlahBaris: 2 });

      // Opened again after the discard: a late repeat of it is refused as well.
      expect((await discard(w, draft.id, 2)).status).toBe(200);
      expect((await edit(w, draft.id, { versi: 3, bukaLagi: true })).status).toBe(200);
      expect(refusal(await discard(w, draft.id, 2))).toEqual([409, OPNAME_DRAFT_CHANGED]);
    });
  }, TIMEOUT);

  it('is named by the year-end close checks while it is open', async () => {
    await inWorld(async (tx, w) => {
      const admin = await airaAdmin(tx, 'direct');
      const found = async () => {
        const { body } = await callRoute(fiscalYearsRouter, 'get', '/:id/close-checklist', { ...admin, params: { id: w.fyId } });
        return body.checks.find((c: { id: string }) => c.id === 'drafts-other').items.filter((i: { kind: string }) => i.kind === 'StockOpnameDraft');
      };
      expect(await found()).toEqual([]);
      const { body: draft } = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000)], day('12-31'));
      expect(await found()).toMatchObject([{ label: draft.draftNumber, date: day('12-31') }]);
      expect((await discard(w, draft.id, 1)).status).toBe(200);
      expect(await found()).toEqual([]);
    });
  }, TIMEOUT);

  it('keeps an item or warehouse it names from being deleted, with a reason', async () => {
    await inWorld(async (tx, w) => {
      const admin = await airaAdmin(tx, 'direct');
      const empty = await tx.warehouse.create({ data: { code: `W-${tag()}`, name: 'Gudang kosong' } });
      const { body: draft } = await save(w, empty.id, [line(w.others[0].id, 1)]);
      expect((await discard(w, draft.id, 1)).status).toBe(200);
      const item = await callRoute(itemsRouter, 'delete', '/:id', { ...admin, params: { id: w.others[0].id } });
      expect([item.status, item.body.error]).toEqual([400, 'Item masih tercatat di draft opname. Nonaktifkan item jika tidak ingin dipakai lagi.']);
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
      const { versi, jumlahBaris, items } = await ran(second, 'opn_draft_update', { id, versi: 2, items: [line(b.id, 8)] });
      expect([versi, jumlahBaris, items.length]).toEqual([3, 3, 1]);

      // Lines wiped by an agent, without a button, are still there to bring back.
      expect(await ran(first, 'opn_draft_update', { id, versi: 3, hapusItemIds: [w.item.id, a.id, b.id] })).toMatchObject({ versi: 4, jumlahBaris: 0 });
      expect(await ran(second, 'opn_draft_update', { id, versi: 4, kembalikanVersi: 3 })).toMatchObject({ versi: 5, jumlahBaris: 3 });
      expect((await mcp.call(second, 'opn_draft_discard', { id, versi: 3 })).body).toMatchObject({ ok: false, status: 409, details: { code: OPNAME_DRAFT_CHANGED } });
      expect(await ran(second, 'opn_draft_discard', { id, versi: 5 })).toMatchObject({ status: 'Discarded', versi: 6 });
      expect(await ran(first, 'opn_draft_list', { warehouseId: w.warehouseA.id })).toMatchObject({ total: 0 });
      expect(await ran(first, 'opn_draft_list', { warehouseId: w.warehouseA.id, status: 'Discarded' })).toMatchObject({ total: 1, data: [{ id, versi: 6, jumlahBaris: 3 }] });
      expect((await mcp.call(first, 'opn_draft_update', { id, versi: 6, items: [line(a.id, 1)] })).body).toMatchObject({ status: 409, details: { code: OPNAME_DRAFT_NOT_EDITABLE } });

      // While another draft of the warehouse is open the old one stays closed.
      const between = await ran(first, 'opn_draft_create', { date: day('03-31'), warehouseId: w.warehouseA.id, items: [line(a.id, 1)] });
      expect((await mcp.call(first, 'opn_draft_update', { id, versi: 6, bukaLagi: true })).body).toMatchObject({ status: 409, details: { code: OPNAME_DRAFT_EXISTS } });
      await ran(first, 'opn_draft_discard', { id: between.id, versi: 1 });
      expect(await ran(first, 'opn_draft_update', { id, versi: 6, bukaLagi: true })).toMatchObject({ status: 'Draft', versi: 7, jumlahBaris: 3 });
      expect(quantities(await ran(first, 'opn_draft_get', { id }))).toEqual(new Map([[w.item.id, [990, 1_000, 'rak 2']], [a.id, [7, 0, null]], [b.id, [8, 0, null]]]));

      expect(await tx.approvalRequest.count()).toBe(requests);
      expect(await tx.stockOpname.count({ where: { fiscalYearId: w.fyId } })).toBe(0);
      // The trail names the agent and what each change left (auditSnapshot.test.ts: what it replaced).
      const trail = await tx.auditLog.findMany({ where: { entityId: id, via: 'mcp', action: 'UPDATE' }, orderBy: { createdAt: 'asc' } });
      expect(trail.map((t) => (t.newValues as { versi: number }).versi)).toEqual([2, 3, 4, 5, 7]);
    });
  }, TIMEOUT);

  it('still names who added or changed a line after someone else edited the draft', async () => {
    await inWorld(async (tx, w) => {
      const people = { andi: await airaAccountant(tx, 'direct'), budi: await airaAccountant(tx, 'standard') };
      const { fullName: andi } = await tx.user.update({ where: { id: people.andi.userId }, data: { fullName: 'Andi Uji' } });
      const { fullName: budi } = await tx.user.update({ where: { id: people.budi.userId }, data: { fullName: 'Budi Uji' } });
      const tokens = { andi: await mcpToken(people.andi), budi: await mcpToken(people.budi) };
      const ran = async (who: 'andi' | 'budi', tool: string, args: Record<string, unknown>) => {
        const answer = await mcp.call(tokens[who], tool, args);
        expect(answer.body, answer.text).toMatchObject({ ok: true });
        return answer.body.data;
      };
      const [a, b, c] = w.others;
      const { id } = await ran('andi', 'opn_draft_create', { date: day('03-31'), warehouseId: w.warehouseA.id, items: [line(a.id, 1), line(b.id, 2)] });
      const authors = async () => {
        const { items } = await ran('andi', 'opn_draft_get', { id });
        return new Map(items.map((i: { itemId: string; diubahOleh: string }) => [i.itemId, i.diubahOleh]));
      };
      expect(await authors()).toEqual(new Map([[a.id, andi], [b.id, andi]]));

      // The added line matches the stock of its day, so it is not `berubah`.
      expect((await ran('budi', 'opn_draft_update', { id, versi: 1, items: [line(w.item.id, 0, 1_000), line(b.id, 5)] })).items.map((i: { diubahOleh: string }) => i.diubahOleh)).toEqual([budi, budi]);
      await ran('budi', 'opn_draft_update', { id, versi: 2, date: day('03-30') });
      await ran('budi', 'opn_draft_update', { id, versi: 3, hapusItemIds: [a.id] });
      // Sending Budi's line again as it is does not make it Andi's.
      await ran('andi', 'opn_draft_update', { id, versi: 4, items: [line(c.id, 3), line(w.item.id, 0, 1_000)] });
      expect(await ran('andi', 'opn_draft_get', { id })).toMatchObject({
        updatedBy: andi, jumlahBerubah: 0, jumlahRiwayat: 4,
        riwayat: [
          { versi: 4, barisDitambah: 1, barisBerubah: 0, barisDihapus: 0, tanggalSebelumnya: null, oleh: andi },
          { versi: 3, barisDitambah: 0, barisBerubah: 0, barisDihapus: 1, tanggalSebelumnya: null, oleh: budi },
          { versi: 2, barisDitambah: 0, barisBerubah: 0, barisDihapus: 0, tanggalSebelumnya: `${day('03-31')}T00:00:00.000Z`, oleh: budi },
          { versi: 1, barisDitambah: 1, barisBerubah: 1, barisDihapus: 0, tanggalSebelumnya: null, oleh: budi },
        ],
      });
      expect(await authors()).toEqual(new Map([[w.item.id, budi], [b.id, budi], [c.id, andi]]));
      await ran('andi', 'opn_draft_update', { id, versi: 5, items: [line(w.item.id, 995, 1_000)] });
      expect((await authors()).get(w.item.id)).toBe(andi);
    });
  }, TIMEOUT);

  it('says that lines came in through AIRA, not when an agent only confirmed a count or changed the notes', async () => {
    await inWorld(async (tx, w) => {
      const person = await airaAccountant(tx, 'direct');
      const token = await mcpToken(person);
      const ran = async (tool: string, args: Record<string, unknown>) => {
        const answer = await mcp.call(token, tool, args);
        expect(answer.body, answer.text).toMatchObject({ ok: true });
        return answer.body.data;
      };
      const flags = async (id: string) => [(await read(id)).body.lewatAira, (await list({ warehouseId: w.warehouseA.id })).body.data[0].lewatAira];
      const { body: draft } = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000)]);
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 50, avg: 6_000, day: day('03-15') });
      await ran('opn_draft_recheck', { id: draft.id, versi: 1, items: [{ itemId: w.item.id, systemStock: 1_050 }] });
      await ran('opn_draft_update', { id: draft.id, versi: 2, notes: 'shift pagi' });
      expect(await flags(draft.id)).toEqual([false, false]);
      await ran('opn_draft_update', { id: draft.id, versi: 3, items: [line(w.others[0].id, 4)] });
      expect(await flags(draft.id)).toEqual([true, true]);
    });
  }, TIMEOUT);

  it('a read-only agent reads drafts and writes none', async () => {
    await inWorld(async (tx, w) => {
      const { body: draft } = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000)]);
      const token = await mcpToken(await airaAccountant(tx, 'read'));
      expect((await mcp.call(token, 'opn_draft_get', { id: draft.id })).body).toMatchObject({ ok: true });
      expect((await mcp.call(token, 'opn_draft_discard', { id: draft.id, versi: 1 })).isError).toBe(true);
      expect((await read(draft.id)).body).toMatchObject({ status: 'Draft', versi: 1 });
    });
  }, TIMEOUT);

  it('reads a long draft page by page without losing a line', async () => {
    await inWorld(async (tx, w) => {
      const items = Array.from({ length: 250 }, (_, i) => ({ id: randomUUID(), code: `IT-13B3A-${tag()}-${i}`, name: `Barang uji hitungan panjang ${i}`, unit: 'kg' }));
      await tx.inventoryItem.createMany({ data: items });
      const { body: draft } = await save(w, w.warehouseA.id, items.map((i) => line(i.id, 1, 0, 'n'.repeat(200))));
      const token = await mcpToken(await airaAccountant(tx, 'read'));
      const seen: string[] = [];
      for (const page of [1, 2, 3]) {
        const { body } = await mcp.call(token, 'opn_draft_get', { id: draft.id, page, limit: 500 });
        expect([body.truncated, body.pagination.totalPages, body.data.jumlahBaris]).toEqual([undefined, 3, 250]);
        seen.push(...body.data.items.map((i: { itemId: string }) => i.itemId));
      }
      expect(new Set(seen)).toEqual(new Set(items.map((i) => i.id)));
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
