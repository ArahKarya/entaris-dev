/**
 * Guard options `grup_ringkas` and `satu_panggilan` (plan step 13 §2.4 and §2.11, PR-13.T2, fixture
 * year 2634; nothing is posted), over HTTP to /mcp and through the real /api chain. The first block is
 * a group chat and a request with several calls while both are off, as before they existed (P5, P6).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null, blockOnce: false }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { effectiveTools } from '../../ai/registry';
import { ARG_ACTOR_KEY, ARG_ACTOR_SIG_KEY } from '../../mcp/router';
import { decideCall } from '../../mcp/toolAccess';
import { signActor, type ActorClaims } from '../helpers/actorSigner';
import { PARITY_TOOLS } from '../helpers/airaParityMatrix';
import { seedStock } from '../helpers/inventoryFixture';
import { McpHarness, airaAdmin, answerOf, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createSalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2634;
const DAY = new Date(`${Y}-05-10T00:00:00.000Z`);
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });
afterEach(() => { state.block = null; state.blockOnce = false; });

const META = ['cari_tool', 'dokumen_tool', 'whoami', 'pratinjau_tool'];
const GROUP_TOOLS = ['inv_items_list', 'so_list', 'so_get', 'po_list', 'po_get', 'do_list', 'do_get'];
/** Every price, cost and total of the fixture, and what its parties are called: none may reach a group chat. */
const MONEY = { rate: 7_771, amount: 23_313, potongan: 3_137, grandTotal: 20_176, cost: 6_661, stockValue: 66_610, deposit: 13_579, unitCost: 5_557, estimate: 4_447, estimated: 17_788, party: 'IT-SF' };

interface World { tx: Tx; admin: Person; token: McpToken; item: { id: string; code: string; name: string }; ids: { so: string; po: string; do: string } }

/** An Admin on level Langsung, and a stock item with one Sales Order, Purchase Order and delivery note. */
const withDocs = (fn: (w: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createSalesFlowWorld(tx, Y);
  const admin = await airaAdmin(tx, 'direct');
  const { movementId } = await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 10, avg: MONEY.unitCost, date: DAY, fiscalYearId: w.fyId, userId: w.userId });
  const item = await tx.inventoryItem.update({ where: { id: w.item.id }, data: { averageCost: MONEY.cost, stockValue: MONEY.stockValue, currentStock: 10, minimumStock: 4 } });
  const own = { date: DAY, fiscalYearId: w.fyId, createdBy: w.userId };
  const line = { inventoryItemId: item.id, itemName: item.name, unit: 'kg' };
  const code = item.code;
  const so = await tx.salesOrder.create({ data: {
    ...own, soNumber: `SO-${code}`, partyId: w.customer.id, status: 'Submitted', customerRefNo: 'REF-RAHASIA', notes: 'catatan SO', subtotal: MONEY.amount, potongan: MONEY.potongan, grandTotal: MONEY.grandTotal,
    items: { create: { ...line, quantity: 3, deliveredQty: 1, rate: MONEY.rate, amount: MONEY.amount, description: 'keterangan baris' } },
  } });
  await tx.payment.create({ data: {
    ...own, paymentNumber: `PAY-${code}`, partyId: w.customer.id, paymentType: 'CustomerDeposit', amount: MONEY.deposit, accountId: w.accounts.inventory.id, salesOrderId: so.id,
  } });
  const po = await tx.purchaseOrder.create({ data: {
    ...own, poNumber: `PO-${code}`, partyId: w.supplier.id, status: 'Submitted', notes: 'catatan PO', totalEstimated: MONEY.estimated, subtotal: MONEY.estimated, grandTotal: MONEY.estimated,
    items: { create: { ...line, quantity: 4, qtyReceived: 1, estimatedRate: MONEY.estimate, estimatedAmount: MONEY.estimated } },
  } });
  const note = await tx.deliveryOrder.create({ data: {
    ...own, doNumber: `DO-${code}`, partyId: w.customer.id, status: 'Submitted', salesOrderId: so.id, driverName: 'Sopir Uji', notes: 'catatan DO',
    items: { create: { ...line, quantity: 1, warehouseId: w.warehouseA.id, stockMovementId: movementId } },
  } });
  await fn({ tx, admin, token: await mcpToken(admin), item: { id: item.id, code, name: item.name }, ids: { so: so.id, po: po.id, do: note.id } });
});

const inGroup = ({ admin }: World) => ({ uid: admin.userId, ch: 'telegram' as const, gf: true });
const argsOf = ({ item, ids }: World): Record<string, Record<string, unknown>> => ({
  inv_items_list: { search: item.code }, so_list: { search: `SO-${item.code}` }, so_get: { id: ids.so },
  po_list: { search: `PO-${item.code}` }, po_get: { id: ids.po }, do_list: { search: `DO-${item.code}` }, do_get: { id: ids.do },
});
async function turn(admin: Person, key: string, enabled: boolean) {
  const { status, body } = await mcp.api(admin, 'PUT', `/ai/mcp/switches/${key}`, { enabled, reason: 'Uji pilihan pengaman' });
  expect(status, JSON.stringify(body)).toBe(200);
}
const batch = (...calls: [name: string, args: Record<string, unknown>][]) =>
  calls.map(([name, args], i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name, arguments: args } }));
/** A call that carries its own signed identity, for a client whose headers are static. */
const signedCall = ({ admin, token }: World, gf: boolean, name: string, args: Record<string, unknown> = {}): [string, Record<string, unknown>] => {
  const h = signActor(token.signingSecret, { uid: admin.userId, ch: 'telegram', gf });
  return [name, { ...args, [ARG_ACTOR_KEY]: h['X-Entaris-Actor'], [ARG_ACTOR_SIG_KEY]: h['X-Entaris-Actor-Sig'] }];
};
const leaks = (text: string) => Object.entries(MONEY).filter(([, value]) => text.includes(String(value))).map(([key]) => key);

d('Group chat and several calls in one request while the options are off (P5, P6)', () => {
  it('a group reads everything with prices, writes a draft and queues the rest; several calls run', withDocs(async (w) => {
    const { tx, token } = w;
    const group = inGroup(w);
    const args = argsOf(w);
    const so = (await mcp.call(token, 'so_get', args.so_get, group)).body;
    expect(so).toMatchObject({ ok: true, status: 200, data: { grandTotal: String(MONEY.grandTotal), customer: { id: expect.any(String) }, depositSummary: { received: MONEY.deposit }, items: [{ rate: String(MONEY.rate) }] } });
    expect((await mcp.call(token, 'inv_items_list', args.inv_items_list, group)).body.data.data).toMatchObject([{ averageCost: String(MONEY.cost), stockValue: String(MONEY.stockValue) }]);
    expect((await mcp.call(token, 'so_list', { ...args.so_list, sort: '-grandTotal' }, group)).body).toMatchObject({ ok: true, status: 200 });
    expect((await mcp.call(token, 'je_list', {}, group)).body).toMatchObject({ ok: true, status: 200 });
    expect((await mcp.call(token, 'party_create', { name: 'IT-13T2 grup', partyType: 'Customer' }, group)).body).toMatchObject({ ok: true, status: 'pending_approval' });
    expect((await mcp.call(token, 'appr_request_create', { documentType: 'PurchaseOrder', documentNumber: 'IT-13T2', amount: 1 }, group)).body).toMatchObject({ ok: true, status: 200 });

    const { status, body } = await mcp.rpc(token, batch(['party_create', { name: 'IT-13T2 satu', partyType: 'Customer' }], ['party_create', { name: 'IT-13T2 dua', partyType: 'Customer' }], ['whoami', {}]));
    expect(status).toBe(200);
    expect(body.map((r: { result: unknown }) => answerOf(r.result).isError)).toEqual([false, false, false]);
    expect(await tx.party.count({ where: { name: { in: ['IT-13T2 satu', 'IT-13T2 dua'] } } })).toBe(2);

    // A private and a group call of one person in one request: both run under the first identity.
    const mixed = await mcp.rpc(token, batch(signedCall(w, false, 'whoami'), signedCall(w, true, 'so_get', args.so_get)));
    expect(answerOf(mixed.body[1].result).body).toMatchObject({ ok: true, data: { grandTotal: String(MONEY.grandTotal) } });
  }), 90_000);
});

d('grup_ringkas: a group chat gets stock and the status of documents', () => {
  it('the seven tools answer with number, date, status, item and quantity, and nothing else', withDocs(async (w) => {
    const { admin, token, item, ids } = w;
    await turn(admin, 'grup_ringkas', true);
    const group = inGroup(w);
    const args = argsOf(w);
    const iso = DAY.toISOString();
    const line = { itemName: item.name, unit: 'kg', inventoryItem: { code: item.code } };
    const so = { id: ids.so, soNumber: `SO-${item.code}`, date: iso, expectedDelivery: null, status: 'Submitted' };
    const po = { id: ids.po, poNumber: `PO-${item.code}`, date: iso, expectedDeliveryDate: null, status: 'Submitted', approvalStatus: null, receiptStatus: expect.any(String), displayStatus: expect.any(String), isOverdue: expect.any(Boolean) };
    const note = { id: ids.do, doNumber: `DO-${item.code}`, date: iso, status: 'Submitted', salesOrder: { id: ids.so, soNumber: `SO-${item.code}` } };
    const page = (row: unknown) => ({ data: [row], total: 1, page: 1, limit: expect.any(Number) });
    const want: Record<string, unknown> = {
      inv_items_list: page({ id: item.id, code: item.code, name: item.name, unit: 'kg', currentStock: '10', minimumStock: '4', isActive: true }),
      so_list: page(so),
      so_get: { ...so, items: [{ ...line, quantity: '3', deliveredQty: '1' }], deliveryOrders: [{ id: ids.do, doNumber: `DO-${item.code}`, date: iso, status: 'Submitted', items: [{ itemName: item.name, quantity: '1', unit: 'kg' }] }] },
      po_list: page(po),
      po_get: { ...po, items: [{ ...line, quantity: '4', qtyReceived: '1' }], goodsReceipts: [] },
      do_list: page(note),
      do_get: { ...note, items: [{ ...line, quantity: '1' }] },
    };
    for (const name of GROUP_TOOLS) {
      for (const [tool, sent] of [[name, args[name]], ['panggil_tool', { tool: name, args: args[name] }]] as const) {
        const { body, text } = await mcp.call(token, tool, sent, group);
        expect(body, `${tool} ${name}`).toMatchObject({ ok: true, status: 200, ringkasan_grup: expect.stringContaining('chat pribadi') });
        expect(body.data, `${tool} ${name}`).toEqual(want[name]);
        expect(leaks(text), `${tool} ${name}`).toEqual([]);
      }
    }
    // An order by price would still tell which one costs more, and an error carries its message only.
    for (const [name, sort] of [['inv_items_list', '-stockValue'], ['so_list', '-grandTotal'], ['po_list', 'totalEstimated']]) {
      expect((await mcp.call(token, name, { ...args[name], sort }, group)).body, name).toMatchObject({ ok: false, error: expect.stringContaining('sort') });
    }
    expect((await mcp.call(token, 'so_list', { ...args.so_list, sort: '-date' }, group)).body.data).toEqual(want.so_list);
    const missing = (await mcp.call(token, 'po_get', { id: '00000000-0000-4000-8000-000000000000' }, group)).body;
    expect(missing).toMatchObject({ ok: false, status: 404, error: 'PO tidak ditemukan.', details: { error: 'PO tidak ditemukan.' } });
    expect((await mcp.call(token, 'pratinjau_tool', { tool: 'so_get', args: args.so_get }, group)).body).toMatchObject({ ok: true, tindakan: 'baca' });
  }), 120_000);

  it('every other tool is refused at any level and setting, also through panggil_tool; a private chat is unaffected', withDocs(async (w) => {
    const { tx, admin, token } = w;
    await turn(admin, 'grup_ringkas', true);
    const group = inGroup(w);
    const args = argsOf(w);
    const refused = { ok: false, code: 'GROUP_LIMITED', error: expect.stringContaining('chat pribadi') };
    const party = { name: 'IT-13T2 grup', partyType: 'Customer' };
    const requests = await tx.approvalRequest.count();
    for (const [name, sent] of [
      ['je_list', {}], ['so_summary', {}], ['inv_items_summary', {}], ['search_global', { q: 'beras' }], ['do_pending', { partyId: admin.userId }],
      ['party_create', party], ['so_create', {}], ['appr_request_create', { documentType: 'PurchaseOrder', documentNumber: 'IT-13T2', amount: 1 }],
      ['panggil_tool', { tool: 'rpt_profit_loss', args: {} }], ['panggil_tool', { tool: 'party_create', args: party }], ['pratinjau_tool', { tool: 'party_create', args: party }],
    ] as const) {
      expect((await mcp.call(token, name, sent, group)).body, name).toMatchObject(refused);
    }
    expect([await tx.approvalRequest.count(), await tx.party.count({ where: { name: party.name } })]).toEqual([requests, 0]);
    expect(await tx.mcpCallLog.findFirstOrThrow({ where: { tool: 'so_create' } })).toMatchObject({ decision: 'denied', error: 'group_limited', httpStatus: 403 });

    const open: string[] = [];
    for (const setting of [null, 'auto', 'must_approve'] as const) {
      const names = Object.values(PARITY_TOOLS).flat();
      const byName = new Map(effectiveTools(new Map(setting ? names.map((n) => [n, { tier: setting }]) : [])).map((t) => [t.name, t]));
      for (const name of names) for (const airaTier of ['read', 'standard', 'direct']) {
        const got = await decideCall({ tool: byName.get(name)!, pinned: setting !== null }, { id: admin.userId, role: admin.role, airaTier, groupFloor: true }, {});
        if (got.decision !== 'deny' && !open.includes(name)) open.push(name);
      }
    }
    expect(open.sort()).toEqual([...GROUP_TOOLS].sort());
    const list = async (as: ActorClaims) => (await mcp.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, as)).body.result.tools.map((t: { name: string }) => t.name);
    expect((await list(group)).sort()).toEqual([...META, ...GROUP_TOOLS].sort());
    const me = (await mcp.call(token, 'whoami', {}, group)).body;
    expect(me).toMatchObject({ total_tool: 7, aira: { arti: expect.stringContaining('stok dan status dokumen') }, identity_prompt: expect.stringContaining('stok dan status dokumen') });

    const alone = { uid: admin.userId, ch: 'telegram' as const };
    const so = (await mcp.call(token, 'so_get', args.so_get, alone)).body;
    expect(so).toMatchObject({ ok: true, data: { grandTotal: String(MONEY.grandTotal), depositSummary: { received: MONEY.deposit } } });
    expect(so).not.toHaveProperty('ringkasan_grup');
    expect((await mcp.call(token, 'party_create', party, alone)).body).toMatchObject({ ok: true, status: 201 });
    expect((await list(alone)).length).toBeGreaterThan(500);

    await turn(admin, 'grup_ringkas', false);
    expect((await mcp.call(token, 'so_get', args.so_get, group)).body.data).toEqual(so.data);
  }), 120_000);

  it('a call from a group never runs as a private one because of what is sent beside it', withDocs(async (w) => {
    const { tx, admin, token } = w;
    await turn(admin, 'grup_ringkas', true);
    const { so_get: args } = argsOf(w);
    const party = { name: 'IT-13T2 campur', partyType: 'Customer' };
    const alone = { uid: admin.userId, ch: 'telegram' as const };
    const nonces = await tx.mcpNonce.count();
    const { [ARG_ACTOR_SIG_KEY]: _sig, ...half } = signedCall(w, true, 'so_get', args)[1];
    const requests: [string, [string, Record<string, unknown>][], ActorClaims?][] = [
      ['private first', [signedCall(w, false, 'whoami'), signedCall(w, true, 'so_get', args)]],
      ['group first', [signedCall(w, true, 'so_get', args), signedCall(w, false, 'party_create', party)]],
      ['private header', [['whoami', {}], signedCall(w, true, 'so_get', args)], alone],
      ['private header, one call', [signedCall(w, true, 'so_get', args)], alone],
      ['group identity without its signature', [['so_get', half]]],
    ];
    for (const [name, calls, header] of requests) {
      const { status, body } = await mcp.rpc(token, batch(...calls), header);
      expect(leaks(JSON.stringify(body)), name).toEqual([]);
      expect(status, name).toBe(400);
      expect(body.error, name).toMatchObject({ message: expect.stringContaining('terpisah'), data: { code: 'group_mixed' } });
    }
    expect([await tx.party.count({ where: { name: party.name } }), await tx.mcpNonce.count()]).toEqual([0, nonces]);
    expect(await tx.mcpCallLog.findMany({ where: { tokenId: token.id } })).toMatchObject(requests.map(() => ({ tool: '(gate)', decision: 'denied', error: 'group_mixed', httpStatus: 400 })));

    // Calls of one kind still travel together, and one without an identity follows the request's.
    const answers = async (...calls: [string, Record<string, unknown>][]) => (await mcp.rpc(token, batch(...calls))).body.map((r: { result: unknown }) => answerOf(r.result).body);
    const short = { ok: true, ringkasan_grup: expect.any(String) };
    const group = await answers(['so_get', args], signedCall(w, true, 'so_get', args), signedCall(w, true, 'party_create', party));
    expect(group).toMatchObject([short, short, { ok: false, code: 'GROUP_LIMITED' }]);
    expect(leaks(JSON.stringify(group))).toEqual([]);
    expect(await answers(signedCall(w, false, 'so_get', args), signedCall(w, false, 'party_create', party)))
      .toMatchObject([{ ok: true, data: { grandTotal: String(MONEY.grandTotal) } }, { ok: true, status: 201 }]);
  }), 90_000);

  it('whoami names the limit also when the token reaches none of the seven tools', withDocs(async (w) => {
    const { tx, admin, token } = w;
    await tx.mcpToken.update({ where: { id: token.id }, data: { allowedToolsets: ['akuntansi'] } });
    const said = async (as: ActorClaims) => {
      const { aira, identity_prompt } = (await mcp.call(token, 'whoami', {}, as)).body;
      return [aira.arti, identity_prompt].map((text: string) => text.includes('hanya stok dan status dokumen'));
    };
    expect(await said(inGroup(w))).toEqual([false, false]);
    await turn(admin, 'grup_ringkas', true);
    expect((await mcp.call(token, 'whoami', {}, inGroup(w))).body).toMatchObject({ total_tool: 0 });
    expect(await said(inGroup(w))).toEqual([true, true]);
    expect(await said({ uid: admin.userId, ch: 'telegram' })).toEqual([false, false]);
  }), 90_000);

  it('options that cannot be read: a read runs, also in a group; a write there answers "try again"', withDocs(async (w) => {
    const { tx, token } = w;
    const { so_get: args } = argsOf(w);
    state.block = 'airaSwitch';
    for (const as of [inGroup(w), undefined]) {
      expect((await mcp.call(token, 'so_get', args, as)).body).toMatchObject({ ok: true, status: 200, data: { grandTotal: String(MONEY.grandTotal) } });
    }
    const requests = await tx.approvalRequest.count();
    expect((await mcp.call(token, 'party_create', { name: 'IT-13T2 grup', partyType: 'Customer' }, inGroup(w))).body).toMatchObject({ ok: false, error: expect.stringContaining('Coba lagi') });
    expect([await tx.approvalRequest.count(), await tx.party.count({ where: { name: 'IT-13T2 grup' } })]).toEqual([requests, 0]);
  }), 90_000);

  it('a preview names no Customer or Supplier; in a private chat it still does', withDocs(async (w) => {
    const { tx, admin, token, ids } = w;
    await turn(admin, 'grup_ringkas', true);
    const { partyId: customer } = await tx.salesOrder.findUniqueOrThrow({ where: { id: ids.so } });
    const { partyId: supplier } = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: ids.po } });
    for (const [tool, partyId] of [['so_list', customer], ['do_list', customer], ['po_list', supplier]] as const) {
      const preview = (as: ActorClaims) => mcp.call(token, 'pratinjau_tool', { tool, args: { partyId } }, as);
      const { body, text } = await preview(inGroup(w));
      expect(body, tool).toMatchObject({ ok: true, tindakan: 'baca', rincian: [{ label: 'partyId', value: partyId }] });
      expect(leaks(text), tool).toEqual([]);
      expect((await preview({ uid: admin.userId, ch: 'telegram' })).body.rincian, tool).toEqual([{ label: 'partyId', value: expect.stringContaining(MONEY.party) }]);
    }
  }), 90_000);
});

d('options that cannot be read when the request comes in, and can be a moment later', () => {
  const party = (name: string): [string, Record<string, unknown>] => ['party_create', { name: `IT-13T2 ${name}`, partyType: 'Customer' }];

  it.each(['satu_panggilan', 'grup_ringkas'])('%s: reads of that request run, its writes answer "try again"', (key) => withDocs(async (w) => {
    const { tx, admin, token } = w;
    await turn(admin, key, true);
    const calls = key === 'satu_panggilan'
      ? [['whoami', {}] as [string, Record<string, unknown>], party('satu'), party('dua')]
      : [signedCall(w, false, 'whoami'), signedCall(w, true, ...party('satu')), signedCall(w, true, 'panggil_tool', { tool: 'party_create', args: party('dua')[1] })];
    Object.assign(state, { block: 'airaSwitch', blockOnce: true });
    const { status, body } = await mcp.rpc(token, batch(...calls));
    expect([status, state.block]).toEqual([200, null]);
    const retry = { ok: false, error: expect.stringContaining('Coba lagi') };
    expect(body.map((r: { result: unknown }) => answerOf(r.result).body)).toMatchObject([{ total_tool: expect.any(Number) }, retry, retry]);
    expect(await tx.party.count({ where: { name: { startsWith: 'IT-13T2 ' } } })).toBe(0);
    expect(await tx.mcpCallLog.count({ where: { tokenId: token.id, error: 'guards_unreadable' } })).toBe(2);
  })(), 90_000);
});

d('satu_panggilan: one tool call per request', () => {
  it('refuses a request with several calls before any runs or a signature is spent; single calls and lists work', withDocs(async (w) => {
    const { tx, admin, token } = w;
    await turn(admin, 'satu_panggilan', true);
    const party = (name: string): [string, Record<string, unknown>] => ['party_create', { name: `IT-13T2 ${name}`, partyType: 'Customer' }];
    const made = () => tx.party.count({ where: { name: { startsWith: 'IT-13T2 ' } } });
    const nonces = await tx.mcpNonce.count();
    for (const calls of [batch(party('satu'), party('dua')), batch(['whoami', {}], ['panggil_tool', { tool: party('tiga')[0], args: party('tiga')[1] }])]) {
      const { status, body } = await mcp.rpc(token, calls, { uid: admin.userId, ch: 'telegram' });
      expect(status).toBe(400);
      expect(body.error).toMatchObject({ message: expect.stringContaining('Satu panggilan tool per kiriman'), data: { code: 'one_call_only' } });
    }
    expect([await made(), await tx.mcpNonce.count()]).toEqual([0, nonces]);
    expect(await tx.mcpCallLog.findMany({ where: { tokenId: token.id } })).toMatchObject([1, 2].map(() => ({ tool: '(gate)', decision: 'denied', error: 'one_call_only', httpStatus: 400 })));

    expect((await mcp.call(token, ...party('sendiri'))).body).toMatchObject({ ok: true, status: 201 });
    const mixed = await mcp.rpc(token, [...batch(party('dan daftar')), { jsonrpc: '2.0', id: 9, method: 'tools/list' }]);
    expect(mixed.body).toHaveLength(2);
    expect(await made()).toBe(2);
    await turn(admin, 'satu_panggilan', false);
    expect((await mcp.rpc(token, batch(party('lagi 1'), party('lagi 2')))).status).toBe(200);
    expect(await made()).toBe(4);
  }), 90_000);
});
