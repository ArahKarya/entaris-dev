/**
 * Posting a stock count draft (plan step 13 PR-13.B3b, fixture year 2627): only the version that was
 * read is posted, with the same figures as POST /stock-opname; a line whose stock moved since it was
 * counted stops the posting and is counted against the new stock after it is confirmed. Over /mcp a
 * level Standar agent waits for approval of that version, and level Langsung posts at once.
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

import stockOpnameRouter from '../../routes/stockOpname';
import draftsRouter from '../../routes/stockOpnameDrafts';
import { OPNAME_DRAFT_CHANGED, OPNAME_DRAFT_NOT_EDITABLE } from '../../services/inventory/opnameDraft';
import { decideApproval } from '../../services/approvalDecision';
import { queueOpnameDraftInTx } from '../../services/inventory/opnameApproval';
import { OPNAME_DRAFT_RECHECK_REQUIRED, recheckOpnameDraft } from '../../services/inventory/opnameDraftPost';
import { OPNAME_LATER_COUNT_EXISTS } from '../../services/inventory/opnameSubmit';
import { STALE_STATUS } from '../../utils/cancelClaim';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { airaAccountant, airaAdmin, inRollback, McpHarness, mcpToken, type McpToken } from '../helpers/mcpHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertReportsAgree } from '../helpers/reportFixture';
import { createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { ensureAdminRole } from '../helpers/adminRole';
import { COUNT_REASON } from '../helpers/shrinkageFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2627;
const TIMEOUT = 180_000;
const day = (md: string) => `${Y}-${md}`;
const COUNT_DAY = day('03-31');
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

type Args = Record<string, unknown>;
type Who = { userId: string; role?: string };
interface World extends SalesFlowWorld { tx: Tx; varianceId: string; others: { id: string; name: string }[] }
interface DraftLine { itemId: string; itemName: string; actualStock: string; expectedSystemStock: string; systemStock: string }

/** 1.000 of the item in warehouse A at 6.000, and three items without stock; ends with the ledger and the reports in agreement. */
const inWorld = (fn: (w: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await ensureAdminRole(tx);
  const base = await createSalesFlowWorld(tx, Y);
  const variance = await tx.account.create({ data: { name: 'IT-13B3b Selisih', accountNumber: `IT-13B3B-${tag()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
  await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY_VARIANCE' } });
  await tx.systemAccountMapping.create({ data: { role: 'INVENTORY_VARIANCE', accountId: variance.id } });
  await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY_LOSS' } });
  await tx.systemAccountMapping.create({ data: { role: 'INVENTORY_LOSS', accountId: variance.id } });
  systemAccounts.invalidateCache();
  const others = [];
  for (const code of ['X1', 'X2', 'X3']) {
    others.push(await tx.inventoryItem.create({ data: { code: `${code}-${tag()}`, name: `Barang ${code}`, unit: 'kg', accountId: base.accounts.inventory.id } }));
  }
  const w = { ...base, tx, varianceId: variance.id, others };
  await receive(w, 1_000, 6_000, day('03-02'));
  await fn(w);
  await assertLedgerInvariant(tx, [base.item.id], { warehouses: true });
  await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
});
const receive = (w: World, qty: number, avg: number, on: string) => receiveStock(w.tx, w, { warehouseId: w.warehouseA.id, qty, avg, day: on });

const line = (itemId: string, actualStock: number, expectedSystemStock = 0, notes?: string) => ({ itemId, actualStock, expectedSystemStock, reason: COUNT_REASON, ...(notes && { notes }) });
const call = (w: Who, method: 'post' | 'patch' | 'get' | 'delete', path: string, opts: Args = {}) => callRoute(draftsRouter, method, path, { userId: w.userId, role: w.role, ...opts });
const save = async (w: Who, warehouseId: string, items: unknown[]) => {
  const { status, body } = await call(w, 'post', '/', { body: { date: COUNT_DAY, warehouseId, items, notes: 'hitungan Maret' } });
  expect(status, JSON.stringify(body)).toBe(201);
  return body;
};
const edit = (w: Who, id: string, body: Args) => call(w, 'patch', '/:id', { params: { id }, body });
const post = (w: Who, id: string, versi: unknown) => call(w, 'post', '/:id/post', { params: { id }, body: { versi } });
const recheck = (w: Who, id: string, versi: number, items: Args[]) => call(w, 'post', '/:id/recheck', { params: { id }, body: { versi, items } });
const read = async (w: Who, id: string) => (await call(w, 'get', '/:id', { params: { id } })).body;
const refusal = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

/** Everything a posting could touch in the world's year. */
const effects = async ({ tx, fyId, item }: World) => JSON.stringify([
  await tx.stockMovement.count({ where: { fiscalYearId: fyId } }), await tx.journalEntry.count({ where: { fiscalYearId: fyId } }),
  await tx.accountingLedgerEntry.count({ where: { fiscalYearId: fyId } }), await tx.stockOpname.count({ where: { fiscalYearId: fyId } }),
  await tx.inventoryItem.findUniqueOrThrow({ where: { id: item.id }, select: { currentStock: true, averageCost: true, stockValue: true } }),
]);
/** What one count posted, without ids and numbers. */
async function posted({ tx }: World, opnameId: string) {
  const opname = await tx.stockOpname.findUniqueOrThrow({ where: { id: opnameId }, include: { items: { orderBy: { itemId: 'asc' } } } });
  const movements = await tx.stockMovement.findMany({ where: { referenceId: opnameId }, orderBy: { itemId: 'asc' } });
  const journal = await tx.journalEntry.findFirst({ where: { entryNumber: `JV-${opname.opnameNumber}` }, include: { items: { orderBy: [{ accountId: 'asc' }, { debit: 'asc' }, { credit: 'asc' }] } } });
  const items = await tx.inventoryItem.findMany({ where: { id: { in: opname.items.map((i) => i.itemId) } }, orderBy: { id: 'asc' } });
  return JSON.parse(JSON.stringify({
    opname: [opname.date, opname.warehouseId, opname.status, opname.notes, opname.createdById],
    lines: opname.items.map((i) => [i.itemId, i.systemStock, i.actualStock, i.difference, i.unitCost, i.totalValue, i.notes]),
    movements: movements.map((m) => [m.itemId, m.warehouseId, m.date, m.movementType, m.quantity, m.unitCost, m.totalValue]),
    journal: [journal?.date, journal?.items.map((i) => [i.accountId, i.debit, i.credit])],
    items: items.map((i) => [i.id, i.currentStock, i.averageCost, i.stockValue]),
  }));
}

d('posting a count draft', () => {
  it('gives the same figures as POST /stock-opname, once, and closes the draft', inWorld(async (w) => {
    const [a, b] = w.others;
    await seedStock(w.tx, { itemId: a.id, warehouseId: w.warehouseA.id, qty: 30, avg: 3_333.33, fiscalYearId: w.fyId, userId: w.userId, date: new Date(day('03-02')) });
    // A shortage, a surplus at an average with cents, and a line without a difference.
    const items = [line(w.item.id, 989.5, 1_000, 'rak 2'), line(a.id, 37.125, 30), line(b.id, 0)];
    await w.tx.$executeRawUnsafe('SAVEPOINT direct_count');
    const direct = await callRoute(stockOpnameRouter, 'post', '/', { userId: w.userId, body: { date: COUNT_DAY, warehouseId: w.warehouseA.id, items, notes: 'hitungan Maret' } });
    expect(direct.status, JSON.stringify(direct.body)).toBe(201);
    const expected = await posted(w, direct.body.id);
    expect([expected.movements.length, expected.journal[1].length]).toEqual([2, 4]);
    await w.tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT direct_count');

    const draft = await save(w, w.warehouseA.id, items);
    const { status, body } = await post(w, draft.id, 1);
    expect(status, JSON.stringify(body)).toBe(201);
    expect(body).toMatchObject({ opnameNumber: direct.body.opnameNumber, status: 'Submitted', draft: { id: draft.id, draftNumber: draft.draftNumber, status: 'Posted', versi: 2 } });
    expect(Object.keys(body).sort()).toEqual([...Object.keys(direct.body), 'draft'].sort());
    expect(await posted(w, body.id)).toEqual(expected);
    expect(await read(w, draft.id)).toMatchObject({ status: 'Posted', versi: 2, postedOpnameId: body.id, lastError: null, jumlahBerubah: 0 });

    const after = await effects(w);
    for (const versi of [1, 2]) {
      const again = await post(w, draft.id, versi);
      expect(refusal(again)).toEqual([409, OPNAME_DRAFT_NOT_EDITABLE]);
      expect(again.body).toMatchObject({ postedOpnameId: body.id, opnameNumber: body.opnameNumber, error: expect.stringContaining(body.opnameNumber) });
    }
    expect(await effects(w)).toBe(after);
    // The warehouse is free for the next count.
    await save(w, w.warehouseA.id, [line(b.id, 1)]);
  }), TIMEOUT);

  it('200 lines of which 3 moved: exactly those are named, the draft stays open, and the difference is against the new stock', inWorld(async (w) => {
    const items = Array.from({ length: 199 }, (_, i) => ({ id: crypto.randomUUID(), code: `IT-13B3B-${tag()}-${i}`, name: `Barang hitung ${i}`, unit: 'kg', accountId: w.accounts.inventory.id }));
    await w.tx.inventoryItem.createMany({ data: items });
    const [second, third] = items;
    const draft = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000), ...items.map((i) => line(i.id, 0))]);
    await receive(w, 50, 6_000, day('03-15'));
    const fill = (itemId: string, qty: number) => seedStock(w.tx, { itemId, warehouseId: w.warehouseA.id, qty, avg: 2_000, fiscalYearId: w.fyId, userId: w.userId, date: new Date(day('03-20')) });
    await fill(second.id, 5);
    await fill(third.id, 8);

    const before = await effects(w);
    const stopped = await post(w, draft.id, 1);
    expect(refusal(stopped)).toEqual([409, OPNAME_DRAFT_RECHECK_REQUIRED]);
    const moved = new Map((stopped.body.items as DraftLine[]).map((i) => [i.itemId, [i.actualStock, i.expectedSystemStock, i.systemStock]]));
    expect([stopped.body.jumlahBerubah, moved]).toEqual([3, new Map([[w.item.id, ['990', '1000', '1050']], [second.id, ['0', '0', '5']], [third.id, ['0', '0', '8']]])]);
    expect(stopped.body.error).toContain(`${w.item.name}: 1000 menjadi 1050`);
    expect(await effects(w)).toBe(before);
    const open = await read(w, draft.id);
    expect(open).toMatchObject({ status: 'Draft', versi: 1, jumlahBaris: 200, jumlahBerubah: 3, lastError: stopped.body.error, postedOpnameId: null });
    expect(new Set(open.items.filter((i: { berubah: boolean }) => i.berubah).map((i: { itemId: string }) => i.itemId))).toEqual(new Set(moved.keys()));

    // Two counts still hold, the third is counted again. Both raise the version.
    const now = new Date(`${day('04-01')}T03:00:00Z`);
    const kept = await recheckOpnameDraft(w.tx, draft.id, { versi: 1, items: [{ itemId: w.item.id, systemStock: 1_050 }, { itemId: second.id, systemStock: 5 }] }, w.userId, now);
    expect(kept).toMatchObject({ versi: 2, lastError: null, jumlahBaris: 200 });
    expect(kept.items.map((i) => [i.actualStock, i.expectedSystemStock, i.berubah, i.recheckedAt])).toEqual(expect.arrayContaining([[990, 1_050, false, now], [0, 5, false, now]]));
    const one = await post(w, draft.id, 2);
    expect([refusal(one), one.body.items.map((i: DraftLine) => i.itemId)]).toEqual([[409, OPNAME_DRAFT_RECHECK_REQUIRED], [third.id]]);
    expect((await edit(w, draft.id, { versi: 2, items: [line(third.id, 7, 8)] })).body).toMatchObject({ versi: 3, lastError: null });

    const done = await post(w, draft.id, 3);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    const { lines } = await posted(w, done.body.id);
    expect(lines).toHaveLength(200);
    expect(new Map(lines.filter((l: string[]) => Number(l[3]) !== 0).map(([id, system, actual, difference]: string[]) => [id, [system, actual, difference].map(Number)])))
      .toEqual(new Map([[w.item.id, [1_050, 990, -60]], [second.id, [5, 0, -5]], [third.id, [8, 7, -1]]]));
    await assertLedgerInvariant(w.tx, [second.id, third.id], { warehouses: true });
  }), TIMEOUT);

  it('a count is confirmed only against the stock that was shown, and only for lines of this version', inWorld(async (w) => {
    const [a, b] = w.others;
    const draft = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000, 'rak 2'), line(a.id, 0)]);
    await receive(w, 50, 6_000, day('03-15'));
    await receive(w, 10, 6_000, day('03-16'));
    const stale = await recheck(w, draft.id, 1, [{ itemId: w.item.id, systemStock: 1_050 }]);
    expect(refusal(stale)).toEqual([409, OPNAME_DRAFT_RECHECK_REQUIRED]);
    expect(stale.body.items).toEqual([{ itemId: w.item.id, itemName: w.item.name, actualStock: '990', expectedSystemStock: '1050', systemStock: '1060' }]);
    for (const items of [[], [{ itemId: w.item.id }], [{ itemId: w.item.id, systemStock: '' }], [{ itemId: b.id, systemStock: 0 }], [1, 2].map(() => ({ itemId: a.id, systemStock: 0 }))]) {
      expect((await recheck(w, draft.id, 1, items)).status, JSON.stringify(items)).toBe(400);
    }
    expect(await read(w, draft.id)).toMatchObject({ versi: 1, jumlahBerubah: 1 });

    // A line that did not move keeps its author and is not marked as confirmed.
    expect((await recheck(w, draft.id, 1, [{ itemId: w.item.id, systemStock: 1_060 }, { itemId: a.id, systemStock: 0 }])).status).toBe(200);
    const { items, riwayat, jumlahBerubah } = await read(w, draft.id);
    const lineOf = (id: string) => items.find((i: { itemId: string }) => i.itemId === id);
    expect([jumlahBerubah, riwayat]).toMatchObject([0, [{ versi: 1, barisDitambah: 0, barisBerubah: 1, barisDihapus: 0 }]]);
    expect(lineOf(w.item.id)).toMatchObject({ actualStock: 990, expectedSystemStock: 1_060, notes: 'rak 2', recheckedAt: expect.any(Date) });
    expect(lineOf(a.id).recheckedAt).toBeNull();
    // Counted again, or brought back: no longer confirmed.
    expect((await edit(w, draft.id, { versi: 2, items: [line(w.item.id, 995, 1_060)] })).body.items[0].recheckedAt).toBeNull();
    expect((await edit(w, draft.id, { versi: 3, kembalikanVersi: 1 })).status).toBe(200);
    expect(await read(w, draft.id)).toMatchObject({ jumlahBerubah: 1, items: [{ itemId: w.item.id, actualStock: 990, expectedSystemStock: 1_000, recheckedAt: null }, {}] });
  }), TIMEOUT);

  it('only another reason or note is no new count: who counted the line and its confirmation stay', inWorld(async (w) => {
    const draft = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000)]);
    await receive(w, 50, 6_000, day('03-15'));
    expect((await recheck(w, draft.id, 1, [{ itemId: w.item.id, systemStock: 1_050 }])).status).toBe(200);
    const [counted] = (await read(w, draft.id)).items;
    expect(counted.recheckedAt).toEqual(expect.any(Date));

    const other = await airaAdmin(w.tx, 'direct');
    const reasoned = await edit(other, draft.id, { versi: 2, items: [{ itemId: w.item.id, actualStock: 990, expectedSystemStock: 1_050, reason: 'Karung rusak karena bocor atap' }] });
    expect(reasoned.body.items[0]).toMatchObject({ reason: 'Karung rusak karena bocor atap', recheckedAt: counted.recheckedAt, diubahOleh: counted.diubahOleh });
    const again = (await edit(other, draft.id, { versi: 3, items: [line(w.item.id, 980, 1_050)] })).body.items[0];
    expect(again.recheckedAt).toBeNull();
    expect(again.diubahOleh).not.toBe(counted.diubahOleh);
  }), TIMEOUT);

  it('refuses an empty or discarded draft, a missing version, a closed period and a later count, and changes nothing', inWorld(async (w) => {
    const [a] = w.others;
    const draft = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000)]);
    const before = await effects(w);
    for (const versi of [undefined, null, 0, 'x']) expect((await post(w, draft.id, versi)).status).toBe(400);
    expect((await post(w, 'tidak-ada', 1)).status).toBe(404);
    expect(refusal(await post(w, draft.id, 9))).toEqual([409, OPNAME_DRAFT_CHANGED]);

    await w.tx.periodLock.deleteMany();
    await w.tx.periodLock.create({ data: { lockDate: new Date(COUNT_DAY) } });
    const locked = await post(w, draft.id, 1);
    expect(refusal(locked)).toEqual([400, 'PERIOD_LOCKED']);
    expect(await read(w, draft.id)).toMatchObject({ status: 'Draft', versi: 1, lastError: locked.body.error });
    await w.tx.periodLock.deleteMany();
    expect(await effects(w)).toBe(before);

    const later = await callRoute(stockOpnameRouter, 'post', '/', { userId: w.userId, body: { date: day('04-05'), warehouseId: w.warehouseA.id, items: [line(w.item.id, 1_000, 1_000)] } });
    expect(later.status, JSON.stringify(later.body)).toBe(201);
    expect(refusal(await post(w, draft.id, 1))).toEqual([409, OPNAME_LATER_COUNT_EXISTS]);

    expect((await edit(w, draft.id, { versi: 1, hapusItemIds: [w.item.id] })).body).toMatchObject({ versi: 2, jumlahBaris: 0, lastError: null });
    expect((await post(w, draft.id, 2)).body.error).toContain('belum punya baris');
    expect((await edit(w, draft.id, { versi: 2, items: [line(a.id, 1)] })).status).toBe(200);
    expect((await call(w, 'delete', '/:id', { params: { id: draft.id }, query: { versi: '3' } })).status).toBe(200);
    expect(refusal(await post(w, draft.id, 4))).toEqual([409, OPNAME_DRAFT_NOT_EDITABLE]);
    expect(refusal(await recheck(w, draft.id, 4, [{ itemId: a.id, systemStock: 0 }]))).toEqual([409, OPNAME_DRAFT_NOT_EDITABLE]);
  }), TIMEOUT);
});

d('agents over /mcp', () => {
  const requests = (w: World, person: Who) => w.tx.approvalRequest.findMany({ where: { requestedBy: person.userId }, orderBy: { createdAt: 'asc' } });
  const create = async (w: World, token: McpToken, items: unknown[]) => {
    const { body, text } = await mcp.call(token, 'opn_draft_create', { date: COUNT_DAY, warehouseId: w.warehouseA.id, items });
    expect(body, text).toMatchObject({ ok: true, langkah_berikutnya: [{ tool: 'opn_draft_get' }, { tool: 'opn_draft_post', args: { id: body.data.id, versi: 1 } }] });
    return body.data.id as string;
  };

  it('level Langsung posts at once; an old version is refused with what changed since', inWorld(async (w) => {
    const [a, b, c] = w.others;
    const people = [await airaAdmin(w.tx, 'direct'), await airaAccountant(w.tx, 'standard')];
    const { fullName: budi } = await w.tx.user.update({ where: { id: people[1].userId }, data: { fullName: 'Budi Uji' } });
    const [token, other] = [await mcpToken(people[0]), await mcpToken(people[1])];
    const id = await create(w, token, [line(w.item.id, 990, 1_000), line(a.id, 2), line(c.id, 0)]);
    const change = await mcp.call(other, 'opn_draft_update', { id, versi: 1, items: [line(w.item.id, 995, 1_000), line(b.id, 4)], hapusItemIds: [a.id] });
    expect(change.body, change.text).toMatchObject({ ok: true });

    const before = await effects(w);
    const stale = await mcp.call(token, 'opn_draft_post', { id, versi: 1 });
    expect(stale.body).toMatchObject({ ok: false, status: 409, details: { code: OPNAME_DRAFT_CHANGED, versi: 2, jumlahPerubahan: 3, tanggalSebelumnya: null } });
    const now = (actualStock: string, expectedSystemStock = '0') => ({ actualStock, expectedSystemStock });
    expect(new Map(stale.body.details.perubahan.map((p: Args) => [p.itemId, [p.sebelum, p.sekarang, p.diubahOleh]]))).toEqual(new Map([
      [w.item.id, [now('990', '1000'), now('995', '1000'), budi]], [a.id, [now('2'), null, null]], [b.id, [null, now('4'), budi]],
    ]));
    for (const part of [`${w.item.name}: 990 menjadi 995`, `${a.name}: dihapus`, `${b.name}: ditambah 4`]) expect(stale.text).toContain(part);
    expect(await effects(w)).toBe(before);

    const done = await mcp.call(token, 'opn_draft_post', { id, versi: 2, idempotencyKey: 'opname-1' });
    expect(done.body, done.text).toMatchObject({ ok: true, status: 201, data: { status: 'Submitted', draft: { status: 'Posted' } } });
    // The same key again, and a call without one: nothing is posted twice.
    expect((await mcp.call(token, 'opn_draft_post', { id, versi: 2, idempotencyKey: 'opname-1' })).body).toMatchObject({ ok: true, replayed: true, data: { id: done.body.data.id } });
    expect((await mcp.call(token, 'opn_draft_post', { id, versi: 2 })).body).toMatchObject({ ok: false, details: { code: OPNAME_DRAFT_NOT_EDITABLE, postedOpnameId: done.body.data.id } });
    expect(await w.tx.stockOpname.count({ where: { fiscalYearId: w.fyId } })).toBe(1);
    expect((await posted(w, done.body.data.id)).opname.at(-1)).toBe(people[0].userId);
    expect(await requests(w, people[0])).toEqual([]);
  }), TIMEOUT);

  it('level Langsung: a changed line stops it, and the agent goes on by itself', inWorld(async (w) => {
    const person = await airaAdmin(w.tx, 'direct');
    const token = await mcpToken(person);
    const id = await create(w, token, [line(w.item.id, 990, 1_000)]);
    await receive(w, 50, 6_000, day('03-15'));
    const stopped = await mcp.call(token, 'opn_draft_post', { id, versi: 1 });
    expect(stopped.body).toMatchObject({ ok: false, status: 409, details: { code: OPNAME_DRAFT_RECHECK_REQUIRED, jumlahBerubah: 1, items: [{ itemId: w.item.id, systemStock: '1050' }] } });
    const kept = await mcp.call(token, 'opn_draft_recheck', { id, versi: 1, items: [{ itemId: w.item.id, systemStock: 1_050 }] });
    expect(kept.body, kept.text).toMatchObject({ ok: true, data: { versi: 2, items: [{ berubah: false }] }, langkah_berikutnya: [{}, { tool: 'opn_draft_post', args: { id, versi: 2 } }] });
    const done = await mcp.call(token, 'opn_draft_post', { id, versi: 2 });
    expect(done.body, done.text).toMatchObject({ ok: true, status: 201 });
    expect(Number((await posted(w, done.body.data.id)).lines[0][3])).toBe(-60);
    expect(await requests(w, person)).toEqual([]);
  }), TIMEOUT);

  it('level Standar waits with the value that is posted; a version that changed meanwhile is not carried out and is replaced', inWorld(async (w) => {
    const [a] = w.others;
    const person = await airaAdmin(w.tx, 'standard');
    const [token, approver] = [await mcpToken(person), await airaAdmin(w.tx, 'read')];
    const approve = (requestId: string) => mcp.api(approver, 'POST', `/approvals/requests/${requestId}/approve`, {});
    const id = await create(w, token, [line(w.item.id, 1_000, 1_000), line(a.id, 0)]);
    for (const [versi, actual] of [[1, 980], [2, 990]]) {
      expect((await mcp.call(token, 'opn_draft_update', { id, versi, items: [line(w.item.id, actual, 1_000)] })).body).toMatchObject({ ok: true });
    }
    const before = await effects(w);
    const asked = await mcp.call(token, 'opn_draft_post', { id, versi: 3 });
    expect(asked.body, asked.text).toMatchObject({ ok: true, status: 'pending_approval' });
    const [request] = await requests(w, person);
    const { draftNumber } = await w.tx.stockOpnameDraft.findUniqueOrThrow({ where: { id } });
    expect(request).toMatchObject({ id: asked.body.approvalId, amountState: 'rupiah', notes: expect.stringContaining(`${draftNumber} versi 3`) });
    expect(Number(request.amount)).toBe(60_000);
    const { summary } = request.payload as any;
    expect(summary).toMatchObject({
      tanggal: COUNT_DAY, total: '60000.00', rujukan: [{ jenis: 'Draft opname', nomor: `${draftNumber}, versi 3, 2 baris` }],
      baris: [{ nama: w.item.name, arah: 'keluar', qty: '10', jumlah: '60000.00' }], peringatan: [{ code: 'nilai_perkiraan' }], teksAgen: [],
    });
    expect(summary).not.toHaveProperty('kolom');
    expect(await effects(w)).toBe(before);

    // Someone else changes the draft, without a button.
    const colleague = await mcpToken(await airaAccountant(w.tx, 'standard'));
    expect((await mcp.call(colleague, 'opn_draft_update', { id, versi: 3, items: [line(w.item.id, 100, 1_000)] })).body).toMatchObject({ ok: true, data: { versi: 4 } });
    expect((await approve(request.id)).body).toMatchObject({ code: OPNAME_DRAFT_CHANGED, error: expect.stringContaining('990 menjadi 100') });
    expect(await w.tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({ status: 'Pending', payload: { lastError: expect.stringContaining('versi 4') } });
    expect(await effects(w)).toBe(before);

    expect((await mcp.call(token, 'opn_draft_update', { id, versi: 4, kembalikanVersi: 3 })).body).toMatchObject({ ok: true, data: { versi: 5 } });
    // The count of version 3 is back without a reason: that of version 4 was given for another count.
    expect((await mcp.call(token, 'opn_draft_update', { id, versi: 5, items: [line(w.item.id, 990, 1_000)] })).body).toMatchObject({ ok: true, data: { versi: 6 } });
    const again = await mcp.call(token, 'opn_draft_post', { id, versi: 6, menggantikan: request.id });
    expect(again.body, again.text).toMatchObject({ ok: true, status: 'pending_approval', menggantikan: request.id });
    expect(await w.tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({ status: 'Withdrawn' });
    expect((await approve(again.body.approvalId)).body).toMatchObject({ ok: true, status: 'Approved' });
    const draft = await w.tx.stockOpnameDraft.findUniqueOrThrow({ where: { id } });
    expect(draft).toMatchObject({ status: 'Posted', version: 7 });
    const result = await posted(w, draft.postedOpnameId!);
    expect([result.opname.at(-1), result.journal[1].reduce((sum: number, i: string[]) => sum + Number(i[1]), 0)]).toEqual([person.userId, 60_000]);
  }), TIMEOUT);

  it('level Standar: the approver is told of lines other people counted, and of a request that cannot be posted; asked again after the price moved, it is a new request', inWorld(async (w) => {
    const person = await airaAccountant(w.tx, 'standard');
    const [token, colleague] = [await mcpToken(person), await mcpToken(await airaAccountant(w.tx, 'standard'))];
    const id = await create(w, token, [line(w.item.id, 990, 1_000)]);
    expect((await mcp.call(colleague, 'opn_draft_update', { id, versi: 1, items: [line(w.others[0].id, 0)] })).body).toMatchObject({ ok: true });
    const ask = async (versi: number) => (await mcp.call(token, 'opn_draft_post', { id, versi })).body;
    const warnings = async (requestId: string) => ((await w.tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).payload as any).summary.peringatan.map((p: { code: string }) => p.code);
    const first = await ask(2);
    expect(await warnings(first.approvalId)).toEqual(['nilai_perkiraan', 'baris_orang_lain']);
    expect(await ask(2)).toMatchObject({ approvalId: first.approvalId, sudah_diajukan: true });

    // Received after the count day at another price: the stock of that day is the same, the value is not.
    await receive(w, 1_000, 9_000, day('04-02'));
    const second = await ask(2);
    expect(second).not.toHaveProperty('sudah_diajukan');
    expect(second.approvalId).not.toBe(first.approvalId);
    const approver = await airaAdmin(w.tx, 'read');
    expect(await mcp.api(approver, 'POST', `/approvals/requests/${first.approvalId}/approve`, {})).toMatchObject({ status: 409, body: { code: 'REQUEST_CONTENT_CHANGED' } });

    expect(await warnings((await ask(1)).approvalId)).toEqual(['nilai_tidak_diketahui', 'tidak_lolos']);
    expect((await read(w, id)).status).toBe('Draft');
  }), TIMEOUT);

  it('level Standar: confirming a count of someone else leaves it theirs, and the approver is told of both', inWorld(async (w) => {
    const [person, budi] = [await airaAccountant(w.tx, 'standard'), await airaAccountant(w.tx, 'standard')];
    const names = new Map([[person, 'Ani Uji'], [budi, 'Budi Uji']]);
    for (const [{ userId }, fullName] of names) await w.tx.user.update({ where: { id: userId }, data: { fullName } });
    const token = await mcpToken(person);
    const id = await create(w, await mcpToken(budi), [line(w.item.id, 990, 1_000)]);
    await receive(w, 50, 6_000, day('03-15'));
    const kept = await mcp.call(token, 'opn_draft_recheck', { id, versi: 1, items: [{ itemId: w.item.id, systemStock: 1_050 }] });
    expect(kept.body, kept.text).toMatchObject({ ok: true, data: { versi: 2, updatedBy: 'Ani Uji', items: [{ actualStock: 990, diubahOleh: 'Budi Uji', recheckedAt: expect.any(String) }] } });
    expect(await read(w, id)).toMatchObject({ items: [{ diubahOleh: 'Budi Uji' }], riwayat: [{ versi: 1, barisBerubah: 1, oleh: 'Ani Uji' }] });
    expect((await mcp.call(token, 'opn_draft_post', { id, versi: 2 })).body).toMatchObject({ status: 'pending_approval' });
    const [request] = await requests(w, person);
    expect((request.payload as any).summary.peringatan.map((p: { code: string }) => p.code)).toEqual(['nilai_perkiraan', 'baris_orang_lain', 'hitungan_dipastikan']);
    // The changes since an old version name who made them, here the confirmation.
    expect((await post(w, id, 1)).body.perubahan).toMatchObject([{ itemId: w.item.id, diubahOleh: 'Ani Uji' }]);

    // Counted again by the requester: their own line, and no longer only confirmed.
    expect((await mcp.call(token, 'opn_draft_update', { id, versi: 2, items: [line(w.item.id, 1_040, 1_050)] })).body).toMatchObject({ ok: true, data: { items: [{ diubahOleh: 'Ani Uji' }] } });
    const again = (await mcp.call(token, 'opn_draft_post', { id, versi: 3 })).body;
    const own = await w.tx.approvalRequest.findUniqueOrThrow({ where: { id: again.approvalId } });
    expect((own.payload as any).summary.peringatan.map((p: { code: string }) => p.code)).toEqual(['nilai_perkiraan']);
  }), TIMEOUT);

  it('level Standar: an outdated request hides neither an approved twin nor one that is valid again', inWorld(async (w) => {
    const token = await mcpToken(await airaAccountant(w.tx, 'standard'));
    const ask = async () => {
      const { body, text } = await mcp.call(token, 'inv_mov_create', { itemId: w.item.id, warehouseId: w.warehouseA.id, movementType: 'AdjustmentOut', quantity: 10, date: day('04-10') });
      expect(body, text).toMatchObject({ ok: true, status: 'pending_approval' });
      return body;
    };
    const price = (averageCost: number) => w.tx.inventoryItem.update({ where: { id: w.item.id }, data: { averageCost, stockValue: averageCost * 1_000 } });
    const a = await ask();
    await price(7_500);
    const b = await ask();
    expect(b.approvalId).not.toBe(a.approvalId);
    await price(6_000);
    expect(await ask()).toMatchObject({ approvalId: a.approvalId, sudah_diajukan: true });

    await receive(w, 1_000, 9_000, day('04-02'));
    expect(await ask()).toMatchObject({ approvalId: b.approvalId, sudah_diajukan: true });
    const approved = await mcp.api(await airaAdmin(w.tx, 'read'), 'POST', `/approvals/requests/${b.approvalId}/approve`, {});
    expect(approved.body).toMatchObject({ ok: true, status: 'Approved' });
    const c = await ask();
    expect(c).toMatchObject({ peringatan: expect.stringContaining('sudah disetujui') });
    expect([a.approvalId, b.approvalId]).not.toContain(c.approvalId);
  }), TIMEOUT);

  it('a read-only agent neither posts nor confirms', inWorld(async (w) => {
    const draft = await save(w, w.warehouseA.id, [line(w.item.id, 990, 1_000)]);
    const token = await mcpToken(await airaAccountant(w.tx, 'read'));
    for (const [tool, args] of [['opn_draft_post', {}], ['opn_draft_recheck', { items: [{ itemId: w.item.id, systemStock: 1_000 }] }]] as const) {
      expect((await mcp.call(token, tool, { id: draft.id, versi: 1, ...args })).isError, tool).toBe(true);
    }
    expect(await read(w, draft.id)).toMatchObject({ status: 'Draft', versi: 1 });
  }), TIMEOUT);
});

d('races (committed rows, separate connections)', () => {
  /** A draft with one line that matches the stock, so the posting needs no account of the database. */
  async function committed(run: (ctx: { db: PrismaClient; who: Who; draftId: string; itemId: string; warehouseId: string }) => Promise<void>) {
    const db = state.real!;
    const user = await db.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
    const code = `IT-13B3B-${tag()}`;
    const year = await createFiscalYear(db as unknown as Tx, { year: Y });
    const warehouse = await db.warehouse.create({ data: { code, name: code } });
    const item = await db.inventoryItem.create({ data: { code, name: code, unit: 'kg' } });
    const role = await db.role.create({ data: { key: `it-${code}`, name: code, isSuperAdmin: true } });
    invalidatePermissionCache();
    const who = { userId: user.id, role: role.key };
    try {
      const draft = await save(who, warehouse.id, [line(item.id, 0)]);
      await run({ db, who, draftId: draft.id, itemId: item.id, warehouseId: warehouse.id });
    } finally {
      await db.approvalRequest.deleteMany({ where: { documentType: 'StockOpname', payload: { path: ['warehouseId'], equals: warehouse.id } } });
      await db.stockOpname.deleteMany({ where: { fiscalYearId: year.id } });
      await db.stockOpnameDraft.deleteMany({ where: { warehouseId: warehouse.id } });
      await db.inventoryItem.delete({ where: { id: item.id } });
      await db.warehouse.delete({ where: { id: warehouse.id } });
      await db.fiscalYear.delete({ where: { id: year.id } });
      await db.role.delete({ where: { id: role.id } });
      invalidatePermissionCache();
    }
  }

  /** Runs both while the draft's row is held, so they really compete for it. */
  async function together<T>(db: PrismaClient, draftId: string, start: () => Promise<T>[]): Promise<T[]> {
    let results: Promise<T[]> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM stock_opname_drafts WHERE id = ${draftId} FOR UPDATE`;
      results = Promise.all(start());
      await vi.waitFor(async () => {
        const [{ n }] = await db.$queryRaw<[{ n: number }]>`
          SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%stock_opname_drafts%'`;
        expect(n).toBeGreaterThanOrEqual(2);
      }, { timeout: 15_000, interval: 50 });
    }, { timeout: 30_000 });
    return results!;
  }

  it('posted twice at once: one stock count, the other is told its number', () => committed(async ({ db, who, draftId, warehouseId }) => {
    const answers = await together(db, draftId, () => [1, 2].map(() => post(who, draftId, 1)));
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    const [won, lost] = [answers.find((a) => a.status === 201)!, answers.find((a) => a.status === 409)!];
    expect(lost.body).toMatchObject({ code: OPNAME_DRAFT_NOT_EDITABLE, postedOpnameId: won.body.id });
    expect(await db.stockOpname.count({ where: { warehouseId } })).toBe(1);
    expect(await db.stockOpnameDraft.findUniqueOrThrow({ where: { id: draftId } })).toMatchObject({ status: 'Posted', version: 2, postedOpnameId: won.body.id });
  }), TIMEOUT);

  it('posted while someone changes it: one of the two takes effect, never a mix', () => committed(async ({ db, who, draftId, itemId, warehouseId }) => {
    const [posting, change] = await together(db, draftId, () => [post(who, draftId, 1), edit(who, draftId, { versi: 1, items: [line(itemId, 0, 0, 'dihitung ulang')] })]);
    expect([posting.status, change.status].sort()).toEqual(posting.status === 201 ? [201, 409] : [200, 409]);
    const draft = await db.stockOpnameDraft.findUniqueOrThrow({ where: { id: draftId } });
    const counts = await db.stockOpname.findMany({ where: { warehouseId }, include: { items: true } });
    if (posting.status === 201) expect([draft.status, counts.map((c) => c.items.map((i) => i.notes)), change.body.code]).toEqual(['Posted', [[null]], OPNAME_DRAFT_NOT_EDITABLE]);
    else expect([draft.status, counts, posting.body.code]).toEqual(['Draft', [], OPNAME_DRAFT_CHANGED]);
  }), TIMEOUT);

  const queue = (db: PrismaClient, { userId }: Who, draftId: string, versi: number) => db.$transaction((tx) => queueOpnameDraftInTx(tx, draftId, versi, { userId, role: 'Accountant' }));
  /** Sessions of this database that wait for a row or transaction lock. */
  const waiting = async (db: PrismaClient, n: number) => vi.waitFor(async () => {
    const [found] = await db.$queryRaw<[{ n: number }]>`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    expect(found.n).toBe(n);
  }, { timeout: 15_000, interval: 50 });

  it('posted while its waiting request is approved: the one that comes first takes effect, without a deadlock', () => committed(async ({ db, who, draftId, itemId, warehouseId }) => {
    const request = await queue(db, who, draftId, 1);
    const approver = await db.user.create({ data: { username: `it-13b3b-${tag()}`, fullName: 'Atasan Uji', email: `${tag()}@example.test`, passwordHash: 'x', role: who.role!, isActive: true } });
    let results: Promise<[Awaited<ReturnType<typeof post>>, Awaited<ReturnType<typeof decideApproval>>]> | undefined;
    await db.$transaction(async (tx) => {
      // The posting stops at the item, with the draft in hand, until the approval has started.
      await tx.$queryRaw`SELECT id FROM inventory_items WHERE id = ${itemId} FOR UPDATE`;
      const posting = post(who, draftId, 1);
      await waiting(db, 1);
      const approval = decideApproval({ requestId: request.id, action: 'approve', actorUserId: approver.id });
      results = Promise.all([posting, approval]);
      await waiting(db, 2);
    }, { timeout: 40_000 });
    const [posting, approval] = await results!;
    await db.user.delete({ where: { id: approver.id } });
    expect(posting.status, JSON.stringify(posting.body)).toBe(201);
    expect(approval).toMatchObject({ ok: false, code: STALE_STATUS });
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('Withdrawn');
    expect(await db.stockOpname.count({ where: { warehouseId } })).toBe(1);
  }), TIMEOUT);

  it('a discard or a newer version waits for a request being decided before it takes the draft', () => committed(async ({ db, who, draftId }) => {
    const request = await queue(db, who, draftId, 1);
    const whileDecided = async <T>(start: () => Promise<T>): Promise<T> => {
      let result: Promise<T> | undefined;
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM approval_requests WHERE id = ${request.id} FOR UPDATE`;
        result = start();
        await waiting(db, 1);
        await tx.$queryRaw`SELECT id FROM stock_opname_drafts WHERE id = ${draftId} FOR UPDATE NOWAIT`;
      }, { timeout: 30_000 });
      return result!;
    };
    expect((await whileDecided(() => call(who, 'delete', '/:id', { params: { id: draftId }, query: { versi: '9' } }))).status).toBe(409);
    expect((await edit(who, draftId, { versi: 1, notes: 'hitungan kedua' })).status).toBe(200);
    await whileDecided(() => queue(db, who, draftId, 2));
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('Withdrawn');
  }), TIMEOUT);
});
