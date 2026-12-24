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

import { hashArgs } from '../../mcp/callLog';
import { purgeCallHistory } from '../../mcp/callRetention';
import { forgetReadiness } from '../../mcp/readiness';
import { controlToolsOf } from '../../mcp/toolPolicy';
import { DECISION_TEXT } from '../../services/airaDailySummary';
import { AIRA_MONITOR_TYPE, runAiraMonitor } from '../../services/airaMonitor';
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
    expect(await purgeCallHistory(new Date())).toEqual({ emptied: 2, deleted: 0 });
    const again = (await mcp.call(token, 'party_create', create)).body;
    expect(again).toMatchObject({ ok: true, status: 201, replayed: true, data: { id: first.data.id }, keterangan: expect.stringContaining(`dijalankan pada ${Y}-03-10 dan tidak dijalankan lagi`) });
    expect(await tx.party.count({ where: { name: made.name } })).toBe(1);
    expect((await mcp.call(clerk, 'je_create', entry)).body).toMatchObject({ status: 'pending_approval', approvalId: waiting.approvalId, replayed: true, keterangan: expect.stringContaining('diajukan') });
    expect((await mcp.call(token, 'party_create', { ...party('lain'), idempotencyKey: 'buat-1' })).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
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

  it('a history of two days, or a handful of postings, is no surge', world(async ({ tx, admin, token }) => {
    await tx.mcpCallLog.createMany({ data: [row(token, admin, wib('08 09:00')), ...Array.from({ length: 40 }, () => row(token, admin, wib('10 08:00')))] });
    expect((await mcp.api(admin, 'GET', '/ai/mcp/monitor')).body.surge).toEqual({ today: 40, average: null, high: false });
    await tx.mcpCallLog.deleteMany();
    await tx.mcpCallLog.createMany({ data: [row(token, admin, wib('01 09:00'), { tool: 'party_create' }), ...Array.from({ length: 9 }, () => row(token, admin, wib('10 08:00')))] });
    expect((await mcp.api(admin, 'GET', '/ai/mcp/monitor')).body.surge).toEqual({ today: 9, average: 0, high: false });
  }), 60_000);

  it('the card: oldest waiting request, Perlu Cek, uncertain calls and tokens about to expire', world(async ({ tx, admin, token }) => {
    const clerkToken = await mcpToken(await airaAccountant(tx, 'standard'));
    const ask = async () => (await mcp.call(clerkToken, 'je_create', { date: `${Y}-03-10`, narration: 'IT-13O2', items: [] })).body.approvalId as string;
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
    expect((await alertsOf(tx, admin))[0].message).toContain('Token "IT-13O2 token" berlaku sampai 20 Mar 2614.');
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
