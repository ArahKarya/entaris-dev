/**
 * Events for the AIRA engine about its requests (plan step 13, PR-13.J1, fixture year 2625), over HTTP
 * to /mcp and /api, sent to a fake engine on a local port. The clock is a fixture. The two parallel
 * senders use committed rows on separate connections; every other test runs in one transaction that is
 * rolled back.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { markNeedsCheck, sweepStaleExecuting } from '../../mcp/needsCheck';
import { expireWaitingRequests } from '../../mcp/requestExpiry';
import { movingRequest, purgeOldEvents } from '../../services/aira/eventOutbox';
import { sendWaitingEvents } from '../../services/aira/eventSender';
import { handleApprovalCallback } from '../../services/telegramService';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPurchaseFlowWorld, invoicePayload, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2625;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SECRET = 'it-13j1-rahasia-uji-0123456789abcdef';
const START = new Date(`${Y}-03-10T09:00:00+07:00`);
const day = (md: string) => `${Y}-${md}`;
const at = (ms: number) => vi.setSystemTime(START.getTime() + ms);
const mcp = new McpHarness();

/** The check a receiver makes, written from the guide and not from the sender's code. */
function valid(headers: http.IncomingHttpHeaders, body: string, nowMs: number): boolean {
  const time = String(headers['x-entaris-event-time'] ?? '');
  if (!/^\d+$/.test(time) || Math.abs(nowMs / 1000 - Number(time)) > 300) return false;
  const key = createHmac('sha256', SECRET).update('aira-events-v1').digest();
  return createHmac('sha256', key).update(`${time}.${body}`).digest('hex') === headers['x-entaris-event-signature'];
}

interface Received { path?: string; headers: http.IncomingHttpHeaders; body: string; event: { v: number; id: string; jenis: string; requestId: string; waktu: string } }
const engine = {
  got: [] as Received[],
  answer: (_req: http.IncomingMessage, res: http.ServerResponse): void => { res.end('ok'); },
  url: '',
  server: http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      engine.got.push({ path: req.url, headers: req.headers, body, event: JSON.parse(body || '{}') });
      engine.answer(req, res);
    });
  }),
};
const accepts = engine.answer;
const answers = (status: number, headers: http.OutgoingHttpHeaders = {}, body = '') => { engine.answer = (_req, res) => { res.writeHead(status, headers).end(body); }; };

beforeAll(async () => {
  if (!hasDb) return;
  await mcp.start();
  await new Promise<void>((r) => { engine.server.listen(0, '127.0.0.1', r); });
  engine.url = `http://127.0.0.1:${(engine.server.address() as AddressInfo).port}/kejadian`;
});
afterAll(async () => {
  if (!hasDb) return;
  await mcp.stop();
  engine.server.closeAllConnections();
  await new Promise((r) => { engine.server.close(r); });
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  vi.stubEnv('AIRA_EVENTS_URL', engine.url);
  vi.stubEnv('AIRA_ENGINE_TURN_SECRET', SECRET);
  engine.got = [];
  engine.answer = accepts;
  mcp.fault = null;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

type Args = Record<string, unknown>;
interface World { tx: Tx; w: PurchaseFlowWorld; person: Person; token: McpToken; approver: Person }
const world = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await tx.airaEventOutbox.deleteMany();
  await setCutoverDay(tx, day('01-01'));
  const w = await createPurchaseFlowWorld(tx, Y);
  const person = await airaAccountant(tx, 'standard');
  await fn({ tx, w, person, token: await mcpToken(person), approver: await airaAdmin(tx, 'read') });
});

let phone = 0;
/** A request that waits: a change of the Supplier's phone number. */
const ask = async (c: World, extra: Args = {}): Promise<string> => (await mcp.call(c.token, 'party_update', { id: c.w.supplierA.id, phone: `0${++phone}`, ...extra })).body.approvalId;
const decide = async (c: World, id: string, action: string, body: Args = {}) => (await mcp.api(c.approver, 'POST', `/approvals/requests/${id}/${action}`, body)).body;
const outbox = (tx: Tx) => tx.airaEventOutbox.findMany({ orderBy: { seq: 'asc' } });
const kinds = async (c: World, id: string) => (await outbox(c.tx)).filter((e) => e.requestId === id).map((e) => e.eventType.replace('permintaan.', ''));

d('Which changes of a request make an event', () => {
  it('a decision on the screen, by Telegram and after Perlu Cek: exactly one each', world(async (c) => {
    const [approved, rejected, revised] = [await ask(c), await ask(c), await ask(c)];
    expect(await outbox(c.tx)).toEqual([]);
    expect(await decide(c, approved, 'approve')).toMatchObject({ ok: true });
    expect(await decide(c, rejected, 'reject', { notes: 'Salah' })).toMatchObject({ ok: true });
    expect(await decide(c, revised, 'request-revision', { notes: 'Perbaiki' })).toMatchObject({ ok: true });
    expect([await kinds(c, approved), await kinds(c, rejected), await kinds(c, revised)]).toEqual([['disetujui'], ['ditolak'], ['ditolak']]);
    // A second press changes nothing.
    expect(await decide(c, approved, 'approve')).toMatchObject({ code: 'STALE_STATUS' });
    expect(await kinds(c, approved)).toEqual(['disetujui']);

    const byTelegram = await ask(c);
    await c.tx.user.update({ where: { id: c.approver.userId }, data: { telegramChatId: '26250001' } });
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => (String(url).startsWith('https://') ? Promise.resolve(new Response('{}')) : realFetch(url, init)));
    try {
      await handleApprovalCallback('it-token', { id: 'cb', data: `apv:approve:${byTelegram}`, from: { id: 26250001 }, message: { chat: { id: 1 }, message_id: 2, text: 'x' } });
    } finally {
      vi.unstubAllGlobals();
    }
    expect((await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: byTelegram } })).status).toBe('Approved');
    expect(await kinds(c, byTelegram)).toEqual(['disetujui']);

    for (const [outcome, event] of [['sudah_tercatat', 'disetujui'], ['belum_tercatat', 'gagal']]) {
      const unsure = await ask(c);
      mcp.fault = { kind: 'error', path: '/parties' };
      expect(await decide(c, unsure, 'approve')).toMatchObject({ code: 'AIRA_NEEDS_CHECK' });
      expect(await kinds(c, unsure)).toEqual(['perlu_cek']);
      expect((await mcp.api(c.approver, 'POST', `/approvals/requests/${unsure}/resolve-check`, { outcome })).status).toBe(200);
      expect(await kinds(c, unsure)).toEqual(['perlu_cek', event]);
    }
  }), 120_000);

  it('a refused run, a restart while it ran, a replacement and the end of the wait; not a request taken back', world(async (c) => {
    const refused = await ask(c);
    await c.tx.user.update({ where: { id: c.person.userId }, data: { airaEnabled: false } });
    expect(await decide(c, refused, 'approve')).toMatchObject({ error: expect.stringContaining('Akses AIRA') });
    await c.tx.user.update({ where: { id: c.person.userId }, data: { airaEnabled: true } });
    expect(await kinds(c, refused)).toEqual(['gagal']);

    const running = await ask(c);
    await c.tx.approvalRequest.update({ where: { id: running }, data: { status: 'Executing' } });
    await sweepStaleExecuting(new Date());
    expect(await kinds(c, running)).toEqual(['perlu_cek']);
    // Not Executing any more: nothing moves, so nothing is told.
    await markNeedsCheck(await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: running } }), 'terputus');
    expect(await kinds(c, running)).toEqual(['perlu_cek']);

    const [old, takenBack] = [await ask(c), await ask(c)];
    const next = await ask(c, { menggantikan: old });
    expect((await mcp.call(c.token, 'appr_withdraw', { id: takenBack })).body).toMatchObject({ ok: true });
    expect([await kinds(c, old), await kinds(c, next), await kinds(c, takenBack)]).toEqual([['diganti'], [], []]);

    at(8 * DAY);
    await expireWaitingRequests(new Date());
    expect([await kinds(c, next), await kinds(c, old)]).toEqual([['kedaluwarsa'], ['diganti']]);
  }), 120_000);

  it('the own press of its person (13.C2a): exactly one', world(async (c) => {
    const direct = await airaAccountant(c.tx, 'direct');
    await c.tx.airaSwitch.create({ data: { key: 'konfirmasi_sendiri', kind: 'pengaman', enabled: true } });
    const { body } = await mcp.call(await mcpToken(direct), 'party_update', { id: c.w.supplierA.id, phone: `0${++phone}` });
    expect(body).toMatchObject({ status: 'pending_approval', konfirmasi_sendiri: true });
    const press = () => mcp.api(direct, 'POST', `/approvals/requests/${body.approvalId}/confirm`, { confirm_mode: 'self' });
    expect((await press()).body).toMatchObject({ ok: true });
    await press();
    expect(await kinds(c, body.approvalId)).toEqual(['disetujui']);
  }), 60_000);

  it('approval of a document: one event when it is posted, none when the posting is rolled back; none for a request from the screen', world(async (c) => {
    const { tx, w } = c;
    const stt = await receiveGoods(tx, w, { day: day('02-01'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
    const bill = (qty: number) => invoicePayload(w, { day: day('02-02'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty, rate: 5_000, billingMode: 'partial' }] });
    const id = (await mcp.call(c.token, 'pi_create', bill(10))).body.approvalId as string;
    const { payload } = await tx.approvalRequest.findUniqueOrThrow({ where: { id } });
    await tx.approvalRequest.update({ where: { id }, data: { payload: { ...(payload as object), partyId: '00000000-0000-4000-8000-000000000000' } } });
    expect(await decide(c, id, 'approve')).toMatchObject({ error: expect.any(String) });
    expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('Pending');
    expect(await outbox(tx)).toEqual([]);
    await tx.approvalRequest.update({ where: { id }, data: { payload: payload as object } });
    expect(await decide(c, id, 'approve')).toMatchObject({ ok: true });
    expect(await kinds(c, id)).toEqual(['disetujui']);

    const onScreen = await mcp.api(c.person, 'POST', '/purchase/invoices', bill(20));
    expect(onScreen.status).toBe(202);
    const screenRequest = await tx.approvalRequest.findFirstOrThrow({ where: { requestedBy: c.person.userId, via: null } });
    expect(await decide(c, screenRequest.id, 'approve')).toMatchObject({ ok: true });
    expect(await outbox(tx)).toHaveLength(1);
    await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties: [w.supplierA.id] });
  }), 120_000);

  it('only for tokens the engine calls with', world(async (c) => {
    // `oauth` comes with another PR; the rule must hold for it already.
    await c.tx.$executeRawUnsafe('ALTER TABLE mcp_tokens DROP CONSTRAINT mcp_tokens_token_kind_check');
    const told: Record<string, number> = {};
    for (const kind of [null, 'banyak_orang', 'jadwal', 'satu_orang', 'oauth', 'jenis_baru']) {
      await c.tx.mcpToken.update({ where: { id: c.token.id }, data: { tokenKind: null } });
      const id = await ask(c);
      await c.tx.mcpToken.update({ where: { id: c.token.id }, data: { tokenKind: kind } });
      await decide(c, id, 'reject', { notes: 'Uji' });
      told[String(kind)] = (await kinds(c, id)).length;
    }
    expect(told).toEqual({ null: 1, banyak_orang: 1, jadwal: 1, satu_orang: 0, oauth: 0, jenis_baru: 0 });
  }), 90_000);

  it.each([
    ['no address', { AIRA_EVENTS_URL: '' }, 'mati'],
    ['no secret', { AIRA_ENGINE_TURN_SECRET: '' }, 'tanpa_rahasia'],
    ['an address with a password', { AIRA_EVENTS_URL: 'http://a:b@127.0.0.1/x' }, 'alamat_salah'],
  ])('%s: nothing is written or sent, and the status card says so', (_l, env, eventState) => world(async (c) => {
    const waiting = await ask(c);
    await decide(c, await ask(c), 'approve');
    const [before] = await outbox(c.tx);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    await decide(c, waiting, 'reject', { notes: 'Uji' });
    expect(await outbox(c.tx)).toEqual([before]);
    expect(await sendWaitingEvents()).toBe(0);
    expect(engine.got).toEqual([]);
    expect((await mcp.api(c.approver, 'GET', '/ai/mcp/monitor')).body.events).toEqual({ state: eventState, waiting: 1, failed: 0 });
  })(), 60_000);
});

d('Sending', () => {
  it('names the request and nothing in it, signed over the exact body and the time of sending', world(async (c) => {
    const id = await ask(c, { name: 'IT-13J1 Rahasia 987654321' });
    await decide(c, id, 'approve');
    expect(await sendWaitingEvents()).toBe(1);
    const [{ headers, body, event }] = engine.got;
    expect(event).toEqual({ v: 1, id: expect.stringMatching(/^[0-9a-f-]{36}$/), jenis: 'permintaan.disetujui', requestId: id, waktu: START.toISOString() });
    expect(body).not.toMatch(/IT-13J1|987654321|party_update|Uji/);
    expect(valid(headers, body, Date.now())).toBe(true);

    const sig = String(headers['x-entaris-event-signature']);
    const flipped = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
    expect(valid({ ...headers, 'x-entaris-event-signature': flipped }, body, Date.now())).toBe(false);
    expect(valid(headers, `${body} `, Date.now())).toBe(false);
    // An old delivery sent again: refused as it is, and with a fresh time put on it.
    const later = Date.now() + 10 * MINUTE;
    expect(valid(headers, body, later)).toBe(false);
    expect(valid({ ...headers, 'x-entaris-event-time': String(later / 1000) }, body, later)).toBe(false);

    expect(await outbox(c.tx)).toMatchObject([{ status: 'terkirim', attempts: 1, sentAt: START, lastError: null }]);
    expect(await sendWaitingEvents()).toBe(0);
    expect(engine.got).toHaveLength(1);
  }), 60_000);

  it('an engine away for an hour gets every event, in order per request and with the same id', world(async (c) => {
    answers(503, {}, 'isi jawaban engine');
    const [first, second] = [await ask(c), await ask(c)];
    mcp.fault = { kind: 'error', path: '/parties' };
    await decide(c, first, 'approve');
    await mcp.api(c.approver, 'POST', `/approvals/requests/${first}/resolve-check`, { outcome: 'sudah_tercatat' });
    await decide(c, second, 'reject', { notes: 'Uji' });
    const tries: number[] = [];
    for (let minute = 0; minute < 60; minute++) {
      at(minute * MINUTE);
      const before = engine.got.length;
      await sendWaitingEvents();
      if (engine.got.length > before) tries.push(minute);
    }
    expect(tries).toEqual([0, 1, 6, 21]);
    expect(engine.got.every((g) => g.event.jenis !== 'permintaan.disetujui')).toBe(true); // still behind perlu_cek
    expect((await outbox(c.tx))[0]).toMatchObject({ status: 'menunggu', attempts: 4, lastError: '503' });

    const failed = engine.got.splice(0);
    engine.answer = accepts;
    at(81 * MINUTE);
    expect(await sendWaitingEvents()).toBe(3);
    expect(engine.got.filter((g) => g.event.requestId === first).map((g) => g.event.jenis)).toEqual(['permintaan.perlu_cek', 'permintaan.disetujui']);
    expect(new Set(failed.map((g) => g.event.id)).size).toBe(2);
    for (const again of engine.got.slice(0, 2)) expect(failed.map((g) => g.body)).toContain(again.body);
    // Sent an hour late, and still accepted: the time is the one of this attempt.
    expect(engine.got.every((g) => valid(g.headers, g.body, Date.now()))).toBe(true);
  }), 120_000);

  it('given up after three days and shown on the card; no redirect followed, no answer kept; old rows deleted', world(async (c) => {
    answers(302, { location: engine.url.replace('kejadian', 'lain') }, 'isi jawaban engine');
    await decide(c, await ask(c), 'reject', { notes: 'Uji' });
    let sends = 0;
    for (let hour = 0; hour <= 73; hour++) {
      at(hour * HOUR);
      sends += 1;
      await sendWaitingEvents();
    }
    expect(engine.got.length).toBeLessThan(sends);
    expect(new Set(engine.got.map((g) => g.path))).toEqual(new Set(['/kejadian']));
    expect(await outbox(c.tx)).toMatchObject([{ status: 'gagal', lastError: '302', sentAt: null }]);
    const tried = engine.got.length;
    at(80 * HOUR);
    engine.answer = accepts;
    expect(await sendWaitingEvents()).toBe(0);
    expect(engine.got).toHaveLength(tried);
    expect((await mcp.api(c.approver, 'GET', '/ai/mcp/monitor')).body.events).toEqual({ state: 'aktif', waiting: 0, failed: 1 });

    expect(await purgeOldEvents(c.tx, new Date(START.getTime() + 30 * DAY))).toBe(0);
    expect(await purgeOldEvents(c.tx, new Date(START.getTime() + 30 * DAY + 1))).toBe(1);
  }), 120_000);

  it('no answer at all is `timeout`', world(async (c) => {
    engine.answer = (req) => { req.socket.destroy(); };
    await decide(c, await ask(c), 'reject', { notes: 'Uji' });
    expect(await sendWaitingEvents()).toBe(0);
    expect(await outbox(c.tx)).toMatchObject([{ status: 'menunggu', attempts: 1, lastError: 'timeout' }]);
  }), 60_000);

  it('a slow engine does not hold up an approval', world(async (c) => {
    const [first, second] = [await ask(c), await ask(c)];
    let release = (): void => undefined;
    engine.answer = (_req, res) => { release = () => { res.end(); }; };
    await decide(c, first, 'reject', { notes: 'Uji' });
    const sending = sendWaitingEvents();
    await vi.waitFor(() => { expect(engine.got).toHaveLength(1); });
    expect(await decide(c, second, 'approve')).toMatchObject({ ok: true });
    expect(await outbox(c.tx)).toMatchObject([{ status: 'menunggu' }, { status: 'menunggu' }]);
    engine.answer = accepts;
    release();
    expect(await sending).toBe(2);
  }), 60_000);

  it('two senders at once never send the same event (separate connections)', async () => {
    const db = state.real!;
    const tag = `it-13j1-${Math.random().toString(36).slice(2)}`;
    const mine = { requestId: { startsWith: tag } };
    // Not due before 2625, so the rows of this database stay out of it, and these out of a running server.
    const others = await db.airaEventOutbox.count({ where: { status: 'menunggu' } });
    expect(others, 'waiting events of someone else in the test database').toBe(0);
    try {
      await db.airaEventOutbox.createMany({
        data: Array.from({ length: 24 }, (_, i) => ({ id: `${tag}-${i}`, eventType: 'permintaan.ditolak', requestId: `${tag}-r${i % 12}`, payload: JSON.stringify({ id: `${tag}-${i}` }), nextAttemptAt: START, createdAt: START })),
      });
      engine.answer = (_req, res) => { setTimeout(() => { res.end(); }, 30); };
      const sent = await Promise.all([1, 2, 3].map(() => sendWaitingEvents()));
      // One that found every row taken ends early; the rest go out with the next run.
      const rest = await sendWaitingEvents();
      expect(sent.reduce((a, b) => a + b, rest)).toBe(24);
      expect(engine.got.map((g) => g.event.id).sort()).toEqual(Array.from({ length: 24 }, (_, i) => `${tag}-${i}`).sort());
      for (let r = 0; r < 12; r++) {
        const order = engine.got.map((g) => g.event.id).filter((id) => [`${tag}-${r}`, `${tag}-${r + 12}`].includes(id));
        expect(order).toEqual([`${tag}-${r}`, `${tag}-${r + 12}`]);
      }
    } finally {
      await db.airaEventOutbox.deleteMany({ where: mine });
    }
  }, 60_000);

  it.each([['off', ''], ['on', 'http://127.0.0.1:9/x']])('a busy database only delays the outcome of a run (events %s)', async (_l, url) => {
    vi.stubEnv('AIRA_EVENTS_URL', url);
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) });
    try {
      let busy = (): void => undefined;
      const started = new Promise<void>((r) => { busy = r; });
      const report = db.$transaction(async (tx) => { busy(); await tx.$queryRaw`SELECT 1 FROM pg_sleep(3)`; }, { timeout: 10_000 });
      await started;
      expect(await movingRequest(db, (tx) => tx.approvalRequest.updateMany({ where: { id: 'it-13j1-tidak-ada' }, data: { status: 'Approved' } }))).toEqual({ count: 0 });
      await report;
    } finally {
      await db.$disconnect();
    }
  }, 30_000);
});
