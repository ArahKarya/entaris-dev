/**
 * Monitoring and retention of the AIRA layer (plan step 13 PR-13.O2, fixture year 2614), over HTTP to
 * /mcp and through the real /api chain. The clock is a fixture; every test runs in one transaction that
 * is rolled back.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
/** Names of skipped tools; `empty` = the registry file could not be read. */
const registry = vi.hoisted(() => ({ skipped: null as string[] | null, empty: false }));
vi.mock('../../ai/registry', async (original) => {
  const real = await original<typeof import('../../ai/registry')>();
  return {
    ...real,
    listTools: () => (registry.empty ? [] : real.listTools()),
    loadRegistry: () => (registry.skipped ? { ...real.loadRegistry(), result: { ...real.loadRegistry().result, skipped: registry.skipped } } : real.loadRegistry()),
  };
});
/** Messages to linked personal Telegram accounts; none leaves the test. */
const telegram = vi.hoisted(() => ({ sent: [] as { title: string; message: string }[] }));
vi.mock('../../services/telegramService', async (original) => ({
  ...(await original<typeof import('../../services/telegramService')>()),
  isPersonalTelegramOn: async () => true,
  pushTelegram: async () => undefined,
  pushTelegramToUser: async (m: { title: string; message: string }) => { telegram.sent.push(m); },
}));

import { translateMessage } from '../../i18n/translateMessage';
import { hashArgs } from '../../mcp/callLog';
import { purgeCallHistory } from '../../mcp/callRetention';
import { forgetReadiness } from '../../mcp/readiness';
import { controlToolsOf } from '../../mcp/toolPolicy';
import { DECISION_TEXT } from '../../services/airaDailySummary';
import { AIRA_MONITOR_TYPE, runAiraMonitor } from '../../services/airaMonitor';
import { createPaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2614;
const DAY_MS = 24 * 60 * 60 * 1000;
const mcp = new McpHarness();
/** WIB clock of March 2614: `10 09:00`. */
const wib = (dayAndTime: string) => new Date(`${Y}-03-${dayAndTime.replace(' ', 'T')}+07:00`);

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(wib('10 09:00'));
  Object.assign(registry, { skipped: null, empty: false });
  mcp.fault = null;
  telegram.sent = [];
  forgetReadiness();
});
afterEach(() => { vi.useRealTimers(); });

interface World { tx: Tx; admin: Person; token: McpToken }
/** A super-admin on level Langsung; no calls, alerts, waiting requests or expiring tokens of the database. */
const world = (fn: (s: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await tx.mcpCallLog.deleteMany();
  await tx.mcpToken.updateMany({ data: { expiresAt: null } });
  await tx.notification.deleteMany({ where: { type: AIRA_MONITOR_TYPE } });
  await tx.approvalRequest.updateMany({ where: { status: { in: ['Pending', 'NeedsCheck'] } }, data: { status: 'Rejected' } });
  const admin = await airaAdmin(tx, 'direct');
  await fn({ tx, admin, token: await mcpToken(admin) });
});

const party = (label: string) => ({ name: `IT-13O2 ${label} ${Math.random().toString(36).slice(2, 8)}`, partyType: 'Customer' });
/** Indonesian words of the alert texts; none may be left in the English one. */
const LEFT_IN_INDONESIAN = /berlaku sampai|hampir habis|lainnya|\bdan\b|Sesudah|Tool ini/;
const alertsOf = (tx: Tx, p: Person) => tx.notification.findMany({ where: { userId: p.userId, type: AIRA_MONITOR_TYPE }, orderBy: { createdAt: 'asc' } });
const row = (token: McpToken, p: Person, createdAt: Date, over: Record<string, unknown> = {}) => ({
  tokenId: token.id, actorUserId: p.userId, tool: 'je_create', risk: 'critical', argsHash: hashArgs({ createdAt }), decision: 'allowed', httpStatus: 201,
  docNumber: 'JV-IT', amount: 1_000, createdAt, ...over,
});
const health = async () => { const res = await fetch(`${mcp.base}/mcp/health`); return { status: res.status, body: await res.json() }; };

d('Monitoring of the AIRA layer', () => {
  it('the call history says where a call came from and how many rows a read tool handed over', world(async ({ tx, admin, token }) => {
    const made = party('riwayat');
    await mcp.call(token, 'party_create', made);
    const found = await mcp.call(token, 'party_search', { search: made.name });
    expect(found.isError, found.text).toBe(false);
    const [read, write] = await tx.mcpCallLog.findMany({ orderBy: { tool: 'desc' } });
    expect(read).toMatchObject({ tool: 'party_search', clientIp: expect.stringContaining('127.0.0.1'), rowCount: 1 });
    expect(write).toMatchObject({ tool: 'party_create', clientIp: expect.stringContaining('127.0.0.1'), rowCount: null });

    const { body } = await mcp.api(admin, 'GET', '/ai/mcp/calls?tool=party_search');
    expect(body.data[0]).toMatchObject({ clientIp: read.clientIp, rowCount: 1 });
    const csv = ((await mcp.api(admin, 'GET', '/ai/mcp/calls?tool=party_search&format=csv')).body as string).trimEnd().split('\r\n');
    expect(csv[0]).toMatch(/,Galat,Alamat IP,Jumlah baris$/);
    expect(csv[1]).toMatch(/127\.0\.0\.1,1$/);

    await tx.aiSetting.updateMany({ data: { agenticEnabled: false } });
    expect((await mcp.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(503);
    expect(await tx.mcpCallLog.findFirst({ where: { tool: '(gate)' } })).toMatchObject({ clientIp: read.clientIp });
  }), 60_000);

  it('an answer is emptied after 7 days, and its key still never runs the call again', world(async ({ tx, token }) => {
    const clerk = await mcpToken(await airaAccountant(tx, 'standard'));
    const made = party('kunci');
    const create = { ...made, idempotencyKey: 'buat-1' };
    const entry = { date: `${Y}-03-10`, narration: 'IT-13O2', items: [], idempotencyKey: 'jurnal-1' };
    const first = (await mcp.call(token, 'party_create', create)).body;
    const waiting = (await mcp.call(clerk, 'je_create', entry)).body;
    expect([first.ok, waiting.status]).toEqual([true, 'pending_approval']);

    vi.setSystemTime(Date.now() + 6 * DAY_MS);
    expect(await purgeCallHistory(new Date())).toEqual({ emptied: 0, deleted: 0 });
    expect((await mcp.call(token, 'party_create', create)).body).toEqual({ ...first, replayed: true });

    vi.setSystemTime(Date.now() + 2 * DAY_MS);
    expect(await tx.mcpCallLog.findFirst({ where: { tool: 'je_create' } })).toMatchObject({ card: { kind: 'approval' } });
    expect(await purgeCallHistory(new Date())).toEqual({ emptied: 2, deleted: 0 });
    // The card repeats parts of the answer, so it goes with it.
    expect((await tx.mcpCallLog.findMany()).filter((r) => r.resultJson ?? r.card)).toEqual([]);
    const again = (await mcp.call(token, 'party_create', create)).body;
    expect(again).toMatchObject({ ok: true, status: 201, replayed: true, data: { id: first.data.id }, keterangan: expect.stringContaining(`dijalankan pada ${Y}-03-10 dan tidak dijalankan lagi`) });
    expect(await tx.party.count({ where: { name: made.name } })).toBe(1);
    expect((await mcp.call(clerk, 'je_create', entry)).body).toMatchObject({ status: 'pending_approval', approvalId: waiting.approvalId, replayed: true, keterangan: expect.stringContaining('diajukan') });
    expect((await mcp.call(token, 'party_create', { ...party('lain'), idempotencyKey: 'buat-1' })).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  }), 60_000);

  it('a repeat that replaced a request is still a repeat once its answer is emptied', world(async ({ tx, admin, token }) => {
    const { id } = await tx.approvalRequest.create({ data: { documentType: 'ai_tool:party_create', requestedBy: admin.userId, payload: { tool: 'party_create', args: {} } } });
    const create = { ...party('baru'), idempotencyKey: 'ganti-1', menggantikan: id };
    const first = (await mcp.call(token, 'party_create', create)).body;
    expect(first).toMatchObject({ ok: true, status: 201, menggantikan: id });
    vi.setSystemTime(Date.now() + 8 * DAY_MS);
    expect((await purgeCallHistory(new Date())).emptied).toBe(1);
    expect(await purgeCallHistory(new Date())).toEqual({ emptied: 0, deleted: 0 });
    expect((await tx.mcpCallLog.findFirstOrThrow({ where: { idempotencyKey: { endsWith: 'ganti-1' } } })).resultJson).toEqual({ menggantikan: id });
    expect((await mcp.call(token, 'party_create', create)).body).toMatchObject({
      ok: true, status: 201, replayed: true, menggantikan: id, data: { id: first.data.id }, keterangan: expect.stringContaining('tidak dijalankan lagi'),
    });
    expect(await tx.party.count({ where: { name: create.name } })).toBe(1);
  }), 60_000);

  it('a request whose time to press has passed waits for nobody: not on the card, not when its token is revoked', world(async ({ tx, admin, token }) => {
    const press = (expiresAt: Date) => tx.approvalRequest.create({ data: {
      documentType: 'ai_tool:pay_record', requestedBy: admin.userId, via: 'mcp', mcpTokenId: token.id, confirmMode: 'self', payload: { tool: 'pay_record', args: {} }, createdAt: wib('01 09:00'), expiresAt,
    } });
    const lapsed = await press(wib('02 09:00'));
    const pending = async () => (await mcp.api(admin, 'GET', '/ai/mcp/monitor')).body.pending;
    const offered = async () => (await mcp.api(admin, 'GET', '/ai/mcp/tokens')).body.find((t: { id: string }) => t.id === token.id).waitingRequests;
    expect([await pending(), await offered()]).toEqual([{ count: 0, oldest: null }, 0]);
    const live = await press(wib('11 09:00'));
    expect([await pending(), await offered()]).toMatchObject([{ count: 1, oldest: { id: live.id } }, 1]);
    const { body } = await mcp.api(admin, 'POST', `/ai/mcp/tokens/${token.id}/revoke`, { rejectRequests: true });
    expect(body.requests.rejected + body.requests.failed.length).toBe(1);
    expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: lapsed.id } })).status).toBe('Pending');
  }), 60_000);

  it('a call that only asked for approval of a document is never repeated as carried out', world(async ({ tx }) => {
    const w = await createPaymentFlowWorld(tx, Y);
    const clerk = await airaAccountant(tx, 'direct');
    const token = await mcpToken(clerk);
    const bill = {
      date: `${Y}-03-10`, partyId: w.supplierA.id, idempotencyKey: 'faktur-1',
      items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13O2 jasa', rate: 1_000, timbanganDiterima: 1 })],
    };
    const first = (await mcp.call(token, 'pi_create', bill)).body;
    expect(first).toMatchObject({ ok: true, status: 202, diteruskan_ke_persetujuan: true });
    // An AIRA request that was approved and whose route then asked for approval of the document.
    const forwarded = await tx.approvalRequest.create({ data: {
      documentType: 'ai_tool:je_create', requestedBy: clerk.userId, status: 'Approved', payload: { tool: 'je_create', args: {}, result: { status: 202, approvalId: first.approvalId } },
    } });
    const entry = { date: `${Y}-03-10`, narration: 'IT-13O2', items: [] };
    await tx.mcpCallLog.create({ data: row(token, clerk, new Date(), {
      decision: 'queued', httpStatus: 202, docNumber: null, amount: null, approvalId: forwarded.id, argsHash: hashArgs(entry), idempotencyKey: `${clerk.userId}:jurnal-2`, resultJson: { status: 'pending_approval' },
    }) });

    vi.setSystemTime(Date.now() + 8 * DAY_MS);
    expect((await purgeCallHistory(new Date())).emptied).toBe(2);
    for (const [tool, args] of [['pi_create', bill], ['je_create', { ...entry, idempotencyKey: 'jurnal-2' }]] as const) {
      const { body } = await mcp.call(token, tool, args);
      expect(body, tool).toMatchObject({ ok: true, status: 202, data: { pendingApproval: true }, diteruskan_ke_persetujuan: true, approvalId: first.approvalId, replayed: true });
      expect(body.keterangan).toContain('belum tercatat sampai permintaan itu disetujui. Periksa dengan appr_requests_list');
      expect(body.keterangan).not.toContain('sudah dijalankan');
    }
    expect(await tx.approvalRequest.count({ where: { requestedBy: clerk.userId, documentType: 'PurchaseInvoice' } })).toBe(1);
  }), 60_000);

  it('a failed call that a person closed as recorded, however late, is repeated as recorded and not with its 500', world(async ({ tx, admin, token }) => {
    const create = { ...party('ditutup'), idempotencyKey: 'tutup-1' };
    mcp.fault = { kind: 'error', path: '/parties' };
    expect((await mcp.call(token, 'party_create', create)).body.needs_check).toBe(true);
    const { id } = await tx.mcpCallLog.findFirstOrThrow({ where: { tool: 'party_create' } });
    vi.setSystemTime(Date.now() + 9 * DAY_MS);
    expect((await mcp.api(admin, 'POST', `/ai/mcp/calls/${id}/resolve`, { outcome: 'sudah_tercatat' })).status).toBe(200);
    await purgeCallHistory(new Date());
    expect(await tx.mcpCallLog.findUnique({ where: { id } })).toMatchObject({ httpStatus: 500, resultJson: null });
    expect((await mcp.call(token, 'party_create', create)).body).toMatchObject({ ok: true, status: 200, replayed: true, keterangan: expect.stringContaining('dinyatakan sudah tercatat') });
    expect(await tx.party.count({ where: { name: create.name } })).toBe(1);
  }), 60_000);

  it('rows go after 12 months, but not a call whose outcome nobody has settled', world(async ({ tx, admin, token }) => {
    const now = new Date();
    const at = (iso: string) => new Date(`${iso}T02:00:00Z`);
    await tx.mcpCallLog.createMany({ data: [
      row(token, admin, at(`${Y - 1}-03-09`)), row(token, admin, at(`${Y - 1}-03-09`), { decision: 'uncertain', httpStatus: null, resultJson: { ok: false } }), row(token, admin, at(`${Y - 1}-03-11`)),
    ] });
    expect(await purgeCallHistory(now)).toEqual({ emptied: 1, deleted: 1 });
    expect((await tx.mcpCallLog.findMany({ orderBy: { createdAt: 'asc' } })).map((r) => r.decision)).toEqual(['uncertain', 'allowed']);
  }), 60_000);

  it('a broken registry: not healthy, one notification to super-admins, and /mcp/health tells no details', world(async ({ tx, admin }) => {
    const service = { service: 'entaris-mcp', transport: 'streamable-http', stateless: true };
    const clerk = await airaAccountant(tx, 'direct');
    expect(await health()).toEqual({ status: 200, body: { status: 'ok', ...service } });
    expect(await runAiraMonitor(new Date())).toBe(0);

    registry.empty = true;
    expect(await health()).toEqual({ status: 503, body: { status: 'unavailable', ...service } });
    expect(await runAiraMonitor(new Date())).toBe(1);
    expect(await runAiraMonitor(new Date(Date.now() + 10 * 60_000))).toBe(0);
    expect(await alertsOf(tx, admin)).toEqual([expect.objectContaining({ title: 'AIRA tidak bisa bekerja', metadata: { key: 'registry:empty', link: '/settings?tab=agentic' } })]);
    expect(await alertsOf(tx, clerk)).toEqual([]);

    // Skipped tools leave the rest working: healthy, told once, named only to admins.
    Object.assign(registry, { empty: false, skipped: ['je_create', 'pay_record'] });
    expect(await health()).toEqual({ status: 200, body: { status: 'ok', ...service } });
    expect([await runAiraMonitor(new Date()), await runAiraMonitor(new Date())]).toEqual([1, 0]);
    expect((await alertsOf(tx, admin)).map((n) => n.message)).toContainEqual(expect.stringContaining('je_create, pay_record'));
    expect((await mcp.api(admin, 'GET', '/ai/mcp/monitor')).body.registry).toEqual({ loaded: expect.any(Number), skipped: ['je_create', 'pay_record'] });

    registry.skipped = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'];
    expect(await runAiraMonitor(new Date())).toBe(1);
    const english = (await alertsOf(tx, admin)).map((n) => translateMessage(n.message, 'en'));
    expect(english).toContainEqual(expect.stringContaining('agents cannot use them: je_create, pay_record. Other tools keep working.'));
    expect(english).toContainEqual(expect.stringContaining('agents cannot use them: a1, a2, a3, a4, a5, and 2 more. Other tools keep working.'));
    expect(english.filter((m) => LEFT_IN_INDONESIAN.test(m))).toEqual([]);
  }), 60_000);

  it('a surge is told once a day and stops nothing: level Langsung goes on without a button', world(async ({ tx, admin, token }) => {
    const past = Array.from({ length: 14 }, (_, i) => new Date(wib('10 09:00').getTime() - (i + 1) * DAY_MS));
    const today = (n: number) => Array.from({ length: n }, () => row(token, admin, wib('10 08:00')));
    await tx.mcpCallLog.createMany({ data: past.flatMap((at) => Array.from({ length: 4 }, () => row(token, admin, at))) });
    // Not direct postings: a read, a request someone approved, a write that posts nothing, a failure.
    await tx.mcpCallLog.createMany({ data: [
      ...today(12), ...Array.from({ length: 5 }, () => row(token, admin, wib('10 08:00'), { decision: 'queued' })),
      ...Array.from({ length: 5 }, () => row(token, admin, wib('10 08:00'), { tool: 'party_create' })), row(token, admin, wib('10 08:00'), { decision: 'error', httpStatus: 400 }),
    ] });
    expect((await mcp.api(admin, 'GET', '/ai/mcp/monitor')).body.surge).toEqual({ today: 12, average: 4, high: false });
    expect(await runAiraMonitor(new Date())).toBe(0);

    await tx.mcpCallLog.createMany({ data: today(1) });
    expect((await mcp.api(admin, 'GET', '/ai/mcp/monitor')).body.surge).toEqual({ today: 13, average: 4, high: true });
    expect([await runAiraMonitor(new Date()), await runAiraMonitor(new Date())]).toEqual([1, 0]);
    const [alert] = await alertsOf(tx, admin);
    expect(alert).toMatchObject({ message: expect.stringContaining('13 kali hari ini; biasanya 4 per hari. Tidak ada yang dihentikan.'), metadata: { link: `/settings?tab=agentic&posted=true&startDate=${Y}-03-10&endDate=${Y}-03-10` } });

    expect((await mcp.call(token, 'party_create', party('sesudah lonjakan'))).body).toMatchObject({ ok: true, status: 201 });
    expect(await tx.approvalRequest.count({ where: { requestedBy: admin.userId } })).toBe(0);
    // An agent cannot put the alert away.
    expect((await mcp.call(token, 'notif_read_all')).isError).toBe(false);
    expect((await mcp.call(token, 'notif_read', { id: alert.id })).body.data.message).toContain('hanya orang di Entaris');
    expect((await alertsOf(tx, admin))[0].isRead).toBe(false);
    await mcp.api(admin, 'PATCH', `/notifications/${alert.id}/read`);
    expect((await alertsOf(tx, admin))[0].isRead).toBe(true);
  }), 60_000);

  it('a surge just before midnight is told after midnight, once', world(async ({ tx, admin, token }) => {
    const past = Array.from({ length: 14 }, (_, i) => new Date(wib('10 09:00').getTime() - (i + 1) * DAY_MS));
    await tx.mcpCallLog.createMany({ data: past.flatMap((at) => Array.from({ length: 4 }, () => row(token, admin, at))) });
    expect(await runAiraMonitor(wib('10 23:50'))).toBe(0);
    await tx.mcpCallLog.createMany({ data: Array.from({ length: 200 }, () => row(token, admin, wib('10 23:55'))) });
    expect([await runAiraMonitor(wib('11 00:00')), await runAiraMonitor(wib('11 00:10'))]).toEqual([1, 0]);
    expect(await alertsOf(tx, admin)).toEqual([expect.objectContaining({
      message: expect.stringContaining('200 kali pada 10 Mar 2614; biasanya 4 per hari.'), metadata: { key: `surge:${Y}-03-10`, link: `/settings?tab=agentic&posted=true&startDate=${Y}-03-10&endDate=${Y}-03-10` },
    })]);
  }), 60_000);

  it('expiring tokens share one alert a day, and Telegram never repeats a name someone typed', world(async ({ tx, admin }) => {
    await tx.user.update({ where: { id: admin.userId }, data: { telegramChatId: 'it-13o2' } });
    const expiring = async (name: string, expiresAt: Date) => {
      const { id } = await mcpToken(admin);
      return tx.mcpToken.update({ where: { id }, data: { name, expiresAt } });
    };
    const lure = 'Masuk lagi: entaris-login.example/a';
    const first = await expiring(lure, wib('11 09:00'));
    for (let i = 0; i < 6; i++) await expiring(`IT-13O2 ${i}`, wib('12 09:00'));
    expect(await runAiraMonitor(wib('10 09:00'))).toBe(1);
    const [alert] = await alertsOf(tx, admin);
    expect(alert).toMatchObject({ title: '7 token AIRA hampir habis', message: expect.stringContaining(`Token ini hampir habis: "${lure}" (11 Mar 2614); "IT-13O2 `) });
    expect(alert.message).toContain('(12 Mar 2614); dan 2 token lainnya. Sesudah itu');
    const english = translateMessage(alert.message, 'en');
    expect(english).toContain(`These tokens are about to expire: "${lure}" (11 Mar 2614); "IT-13O2 `);
    expect(english).toContain('(12 Mar 2614); and 2 more tokens. After that');
    expect(english).not.toMatch(LEFT_IN_INDONESIAN);
    await vi.waitFor(() => expect(telegram.sent).toHaveLength(1));
    expect(telegram.sent[0].message).toContain('7 token AIRA');
    expect(JSON.stringify(telegram.sent)).not.toContain('entaris-login');

    // Another minute of the same day is nothing new; a new token waits for the next day.
    await tx.mcpToken.update({ where: { id: first.id }, data: { expiresAt: wib('11 09:01') } });
    vi.setSystemTime(wib('11 08:00'));
    expect(await runAiraMonitor(new Date())).toBe(0);
    await expiring('IT-13O2 baru', wib('13 09:00'));
    expect(await runAiraMonitor(new Date())).toBe(1);
    await expiring('IT-13O2 susulan', wib('13 09:00'));
    await expiring('IT-13O2 kedua. Susulan', wib('13 09:00'));
    expect(await runAiraMonitor(new Date())).toBe(0);
    vi.setSystemTime(wib('12 08:00'));
    expect([await runAiraMonitor(new Date()), await runAiraMonitor(new Date())]).toEqual([1, 0]);
    expect((await alertsOf(tx, admin)).slice(1).map((n) => n.message)).toEqual([expect.stringContaining('"IT-13O2 baru"'), expect.stringContaining('"IT-13O2 susulan"')]);
    // Two tokens, all named; a full stop in a name does not cut the text.
    const two = translateMessage((await alertsOf(tx, admin))[2].message, 'en');
    expect(two).toContain('"IT-13O2 kedua. Susulan" (13 Mar 2614)');
    expect(two).toContain('(13 Mar 2614). After that');
    expect(two).not.toMatch(LEFT_IN_INDONESIAN);
  }), 60_000);

  it('a history of two days, or a handful of postings, is no surge', world(async ({ tx, admin, token }) => {
    await tx.mcpCallLog.createMany({ data: [row(token, admin, wib('08 09:00')), ...Array.from({ length: 40 }, () => row(token, admin, wib('10 08:00')))] });
    expect((await mcp.api(admin, 'GET', '/ai/mcp/monitor')).body.surge).toEqual({ today: 40, average: null, high: false });
    await tx.mcpCallLog.deleteMany();
    await tx.mcpCallLog.createMany({ data: [row(token, admin, wib('01 09:00'), { tool: 'party_create' }), ...Array.from({ length: 9 }, () => row(token, admin, wib('10 08:00')))] });
    expect((await mcp.api(admin, 'GET', '/ai/mcp/monitor')).body.surge).toEqual({ today: 9, average: 0, high: false });
  }), 60_000);

  it('the card: oldest waiting request, Perlu Cek, uncertain calls and tokens about to expire', world(async ({ tx, admin, token }) => {
    const clerkToken = await mcpToken(await airaAccountant(tx, 'standard'));
    const ask = async () => (await mcp.call(clerkToken, 'je_create', { date: `${Y}-03-10`, narration: 'IT-13O2', items: [], memangKembar: true })).body.approvalId as string;
    const oldest = await ask();
    vi.setSystemTime(wib('10 10:00'));
    await tx.approvalRequest.update({ where: { id: await ask() }, data: { status: 'NeedsCheck' } });
    await ask();
    await tx.mcpCallLog.create({ data: row(token, admin, wib('10 09:30'), { decision: 'uncertain', httpStatus: null }) });
    const soon = await mcpToken(admin);
    await tx.mcpToken.update({ where: { id: soon.id }, data: { name: 'IT-13O2 token', expiresAt: wib('20 09:00') } });
    await tx.mcpToken.update({ where: { id: token.id }, data: { expiresAt: wib('30 09:00') } });

    const { status, body } = await mcp.api(admin, 'GET', '/ai/mcp/monitor');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      pending: { count: 2, oldest: { id: oldest, createdAt: wib('10 09:00').toISOString() } }, needsCheck: 1, uncertain: 1, pdfAvailable: expect.any(Boolean),
      expiringTokens: [{ id: soon.id, name: 'IT-13O2 token', expiresAt: wib('20 09:00').toISOString() }],
    });
    expect([await runAiraMonitor(new Date()), await runAiraMonitor(new Date())]).toEqual([1, 0]);
    const { message } = (await alertsOf(tx, admin))[0];
    expect(message).toContain('Token "IT-13O2 token" berlaku sampai 20 Mar 2614.');
    expect(translateMessage(message, 'en')).toMatch(/^Token "IT-13O2 token" is valid until 20 Mar 2614\. After that all its calls are refused\./);
    expect((await mcp.api(await createCapUser(tx, [], { perms: { settings: 'edit' } }), 'GET', '/ai/mcp/monitor')).status).toBe(403);
  }), 60_000);
});

describe('Lists and migration', () => {
  it('the daily summary has words for every tool that decides on a request', () => {
    expect(Object.keys(DECISION_TEXT).sort()).toEqual([...controlToolsOf('putusan_oleh_orang')].sort());
  });

  it('the folder and its loose pair hold the same block', () => {
    const dir = join(__dirname, '../../../prisma/migrations');
    const block = (file: string) => readFileSync(join(dir, file), 'utf8').match(/DO \$mcp_call_log_monitoring\$[\s\S]*\$mcp_call_log_monitoring\$;/)?.[0];
    const name = '20261206880000_mcp_call_log_monitoring';
    expect(block(`${name}/migration.sql`)).toBeTruthy();
    expect(block(`${name}/migration.sql`)).toBe(block(`${name}_loose.sql`));
  });
});
