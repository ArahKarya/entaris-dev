/**
 * The tool list and the connection test of Settings > AIRA (MCP) (plan step 13, PR-13.O3), over HTTP:
 * what the screen says is what a real call to /mcp gets. Nothing here posts, so there is no fixture year.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { listTools } from '../../ai/registry';
import { McpHarness, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const DAY_MS = 24 * 60 * 60 * 1000;
const mcp = new McpHarness();
/** A local stand-in for the engine: it only lists its models. */
const engine = http.createServer((_req, res) => res.end('{}'));
let engineUrl = '';

beforeAll(async () => {
  if (!hasDb) return;
  await mcp.start();
  await new Promise<void>((r) => engine.listen(0, '127.0.0.1', r));
  engineUrl = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  engine.close();
  if (hasDb) await mcp.stop();
});
beforeEach(() => {
  state.block = null;
  for (const name of ['AIRA_ENGINE_URL', 'AIRA_ENGINE_KEY', 'PUBLIC_BASE_URL', 'APP_BASE_URL']) vi.stubEnv(name, '');
});

const run = (fn: (tx: Tx) => Promise<void>) => () => inRollback(state, fn);
async function agentUser(tx: Tx, caps: string[], perms: Record<string, 'view' | 'edit'>, airaTier = 'direct'): Promise<Person> {
  const person = await createCapUser(tx, caps, { perms });
  await tx.user.update({ where: { id: person.userId }, data: { airaEnabled: true, airaTier } });
  return person;
}
const signed = (person: Person, gf = false) => ({ uid: person.userId, ch: 'whatsapp' as const, gf });
async function issue(by: Person, body: Record<string, unknown>): Promise<McpToken> {
  const res = await mcp.api(by, 'POST', '/ai/mcp/tokens', { name: 'IT-13O3', ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

d('The connection test', () => {
  const check = (by: Person, token: McpToken, person: { userId: string }) => mcp.api(by, 'POST', `/ai/mcp/tokens/${token.id}/check`, { userId: person.userId });
  const footprint = async (tx: Tx) => [await tx.mcpCallLog.count(), await tx.mcpNonce.count(), await tx.mcpToken.findMany({ select: { id: true, lastUsedAt: true, lastUsedIp: true }, orderBy: { id: 'asc' } })];
  /** Tests first, then calls: the same answer, and the test leaves no trace. */
  async function sameAsCall(tx: Tx, by: Person, token: McpToken, person: Person, expected: { status: number; code: string } | null) {
    const before = await footprint(tx);
    const { status, body } = await check(by, token, person);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(await footprint(tx)).toEqual(before);
    const real = await mcp.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }, signed(person));
    expect(body.refusal).toEqual(expected);
    expect(real.body.error ? { status: real.status, code: real.body.error.data.code } : null).toEqual(expected);
    if (!expected) {
      const me = real.body.result.structuredContent;
      expect(body.level.effective).toBe(me.aira.level_efektif);
      expect(body.tools.total).toBe(me.total_tool);
      expect(body.tools.read + body.tools.direct + body.tools.approval).toBe(body.tools.total);
    }
    return body;
  }

  it('gives the answer of a real call in every state, and writes nothing', run(async (tx) => {
    const [admin, boss] = [await airaAdmin(tx, 'direct'), await agentUser(tx, ['rbac.manage'], { settings: 'edit', journal: 'edit' })];
    const clerk = await agentUser(tx, [], { journal: 'edit' });
    const refused = (code: string, status = 403) => ({ status, code });
    const token = await issue(boss, { allowedUserIds: [clerk.userId] });

    const served = await sameAsCall(tx, admin, token, clerk, null);
    expect(served).toMatchObject({ mustSign: true, secretReadable: true, serviceEnabled: true, level: { own: 'direct', token: null, effective: 'direct' }, token: { status: 'active', daysLeft: 180 } });
    expect(served.tools).toMatchObject({ approval: 0 });
    expect(served.tools.direct).toBeGreaterThan(0);
    // The level of the token counts, and a guard option takes its tools out of the count.
    expect((await mcp.api(admin, 'PATCH', `/ai/mcp/tokens/${token.id}`, { maxTier: 'standard' })).status).toBe(200);
    expect(await sameAsCall(tx, admin, token, clerk, null)).toMatchObject({ level: { own: 'direct', token: 'standard', effective: 'standard' } });
    const everybody = await issue(admin, { allUsers: true, allowPrivileged: true });
    const all = await sameAsCall(tx, admin, everybody, admin, null);
    expect((await mcp.api(admin, 'PUT', '/ai/mcp/switches/putusan_oleh_orang', { enabled: true, reason: 'IT-13O3 uji sambungan' })).status).toBe(200);
    expect((await sameAsCall(tx, admin, everybody, admin, null)).tools.total).toBe(all.tools.total - 14);

    await sameAsCall(tx, admin, token, admin, refused('actor_not_allowed'));
    await sameAsCall(tx, admin, await issue(boss, { allUsers: true }), boss, refused('actor_privileged'));
    await sameAsCall(tx, admin, token, { userId: 'it-13o3-tidak-ada', role: '' }, refused('actor_unknown'));
    const change = (data: Parameters<Tx['user']['update']>[0]['data']) => tx.user.update({ where: { id: clerk.userId }, data });
    await change({ airaEnabled: false });
    await sameAsCall(tx, admin, token, clerk, refused('actor_not_registered'));
    await change({ isActive: false });
    await sameAsCall(tx, admin, token, clerk, refused('actor_inactive'));
    await change({ airaEnabled: true, isActive: true, role: admin.role });
    await sameAsCall(tx, admin, await issue(boss, { allowedUserIds: [boss.userId] }), boss, null);
    await tx.mcpToken.update({ where: { id: token.id }, data: { confirmedUserIds: [] } });
    await sameAsCall(tx, admin, token, clerk, refused('actor_not_confirmed'));

    // The gates before the person: kill switch, then the token itself, which answers first.
    await tx.aiSetting.updateMany({ data: { agenticEnabled: false } });
    expect(await sameAsCall(tx, admin, everybody, admin, refused('agentic_disabled', 503))).toMatchObject({ serviceEnabled: false, person: { refusal: null } });
    await tx.mcpToken.update({ where: { id: token.id }, data: { expiresAt: new Date(Date.now() - DAY_MS) } });
    expect(await sameAsCall(tx, admin, token, clerk, refused('token_expired', 401))).toMatchObject({ token: { status: 'expired', daysLeft: -1 }, person: { refusal: { code: 'actor_not_confirmed' } } });
    await tx.mcpToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } });
    await sameAsCall(tx, admin, token, clerk, refused('token_revoked', 401));
  }), 120_000);

  it('says when no signature is needed, when the secret cannot be read, and what the server settings lack', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const old = await mcpToken(admin);
    expect((await check(admin, old, admin)).body).toMatchObject({ mustSign: false, refusal: null, token: { expiresAt: null, daysLeft: null }, linkBase: null, engine: { configured: false, online: false } });
    const token = await issue(admin, { allowedUserIds: [admin.userId] });
    await tx.mcpToken.updateMany({ where: { id: { in: [old.id, token.id] } }, data: { signingSecretEnc: 'v1:bukan:rahasia:lagi' } });
    await sameAsCall(tx, admin, token, admin, { status: 500, code: 'internal_error' });
    expect((await check(admin, old, admin)).body).toMatchObject({ secretReadable: false, refusal: null });
    expect((await mcp.call(old, 'whoami')).body.actor.id).toBe(admin.userId);

    vi.stubEnv('PUBLIC_BASE_URL', 'https://erp.contoh.id/');
    vi.stubEnv('AIRA_ENGINE_URL', engineUrl);
    vi.stubEnv('AIRA_ENGINE_KEY', 'kunci-uji');
    const { body } = await check(admin, old, admin);
    expect(body).toMatchObject({ linkBase: 'https://erp.contoh.id', engine: { configured: true, online: true } });
    expect(JSON.stringify(body)).not.toContain('kunci-uji');
  }), 120_000);

  it('says that write calls do not run while the guard options cannot be read', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await issue(admin, { allUsers: true, allowPrivileged: true });
    expect((await mcp.api(admin, 'PUT', '/ai/mcp/switches/putusan_oleh_orang', { enabled: true, reason: 'IT-13O3 tidak terbaca' })).status).toBe(200);
    expect((await sameAsCall(tx, admin, token, admin, null)).guardsReadable).toBe(true);

    state.block = 'airaSwitch';
    const body = await sameAsCall(tx, admin, token, admin, null);
    expect(body.guardsReadable).toBe(false);
    // What it stands for: a read is served, a write and a decision are answered "try again".
    expect((await mcp.call(token, 'je_list', {}, signed(admin))).body).toMatchObject({ ok: true, status: 200 });
    const writes = [['coa_create', { name: 'IT-13O3 akun', accountNumber: '5.9.13031', accountType: 'EXPENSE', rootType: 'EXPENSE' }], ['appr_approve', { id: 'it-13o3-tidak-ada' }]] as const;
    for (const [name, args] of writes) {
      expect((await mcp.call(token, name, args, signed(admin))).body, name).toMatchObject({ ok: false, error: expect.stringContaining('Coba lagi') });
    }
    state.block = null;
    expect((await check(admin, token, admin)).body.guardsReadable).toBe(true);
  }), 120_000);

  it('only for someone who manages roles and may change settings', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    for (const [caps, right] of [[[], 'edit'], [['rbac.manage'], 'view']] as const) {
      const person = await agentUser(tx, [...caps], { settings: right });
      expect((await check(person, token, admin)).status).toBe(403);
      expect((await mcp.api(person, 'PATCH', '/ai/config/tools/coa_create', { enabled: false })).status).toBe(403);
    }
    expect((await check(admin, { ...token, id: 'tidak-ada' }, admin)).status).toBe(404);
    expect((await mcp.api(admin, 'POST', `/ai/mcp/tokens/${token.id}/check`, {})).status).toBe(400);
  }), 120_000);
});

d('The tool list', () => {
  const list = async (by: Person, query = '') => {
    const { status, body } = await mcp.api(by, 'GET', `/ai/config/tools?page=1&limit=100${query}`);
    expect(status, JSON.stringify(body)).toBe(200);
    return body as { data: any[]; total: number; guardsReadable: boolean };
  };
  const row = async (by: Person, name: string) => (await list(by, `&search=${name}`)).data.find((x) => x.name === name);
  const account = () => ({ name: 'IT-13O3 akun', accountNumber: `5.9.${Math.floor(Math.random() * 1e9)}`, accountType: 'EXPENSE', rootType: 'EXPENSE' });

  it('pages and filters every tool of the registry', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const registry = listTools();
    const names: string[] = [];
    for (let page = 1; names.length < registry.length; page += 1) {
      const { body } = await mcp.api(admin, 'GET', `/ai/config/tools?page=${page}&limit=100`);
      expect(body.total).toBe(registry.length);
      expect(body.data.length).toBeGreaterThan(0);
      names.push(...body.data.map((x: { name: string }) => x.name));
    }
    expect(names).toEqual(registry.map((t) => t.name));
    expect((await list(admin, '&toolClass=kendali')).total).toBe(24);
    expect((await list(admin, '&toolset=persetujuan&risk=read')).data.every((x) => x.toolset === 'persetujuan' && x.toolClass === null)).toBe(true);
    for (const status of ['off', 'auto', 'must_approve', 'locked']) expect((await list(admin, `&status=${status}`)).total, status).toBe(0);
    expect((await mcp.api(admin, 'GET', '/ai/config/tools?page=0')).status).toBe(400);
    // Without `page` the answer stays the plain list it was.
    expect((await mcp.api(admin, 'GET', '/ai/config/tools')).body).toHaveLength(registry.length);
  }), 120_000);

  it('the page, which shows which guards are on, is only for someone who manages roles', run(async (tx) => {
    for (const right of ['view', 'edit'] as const) {
      const person = await agentUser(tx, [], { settings: right });
      expect((await mcp.api(person, 'GET', '/ai/mcp/switches')).status, right).toBe(403);
      for (const query of ['page=1', 'page=1&limit=100&toolClass=kendali', 'page=0', 'page=1&page=2', 'page=']) {
        const { status, body } = await mcp.api(person, 'GET', `/ai/config/tools?${query}`);
        expect(status, `${right} ${query}`).toBe(403);
        expect(body).not.toHaveProperty('data');
      }
      // The plain list says nothing about guards and stays open to whoever may view settings.
      const plain = await mcp.api(person, 'GET', '/ai/config/tools');
      expect(plain.status).toBe(200);
      expect(plain.body[0]).not.toHaveProperty('locks');
    }
    const manager = await agentUser(tx, ['rbac.manage'], { settings: 'view' });
    expect((await list(manager)).guardsReadable).toBe(true);
  }), 120_000);

  it('changing one field keeps the other, a tool that is off stays off, and "for everybody" is what a call gets', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const clerk = await agentUser(tx, [], { coa: 'edit' }, 'standard');
    const token = await mcpToken(admin);
    const set = async (body: Record<string, unknown>) => expect((await mcp.api(admin, 'PATCH', '/ai/config/tools/coa_create', body)).status, JSON.stringify(body)).toBe(200);
    const inGroup = async () => (await mcp.call(token, 'coa_create', account(), signed(clerk, true)));
    expect(await row(admin, 'coa_create')).toMatchObject({ enabled: true, setting: null, runsForAll: false, toolClass: 'uang', locks: [] });
    expect((await inGroup()).body).toMatchObject({ ok: true, status: 'pending_approval' });

    await set({ enabled: false });
    await set({ tier: 'auto' });
    expect(await row(admin, 'coa_create')).toMatchObject({ enabled: false, setting: 'auto', runsForAll: false });
    expect((await inGroup()).text).toContain('tidak tersedia');
    expect((await list(admin, '&status=off')).data.map((x) => x.name)).toEqual(['coa_create']);

    await set({ enabled: true });
    expect(await row(admin, 'coa_create')).toMatchObject({ enabled: true, setting: 'auto', runsForAll: true });
    expect((await list(admin, '&status=auto')).data.map((x) => x.name)).toEqual(['coa_create']);
    expect((await inGroup()).body).toMatchObject({ ok: true, status: 201 });

    // A guard that ignores the setting is named on the row, and the call waits again.
    for (const key of ['kunci_auto', 'kendali_oleh_orang']) expect((await mcp.api(admin, 'PUT', `/ai/mcp/switches/${key}`, { enabled: true, reason: 'IT-13O3 daftar tool' })).status).toBe(200);
    expect(await row(admin, 'coa_create')).toMatchObject({
      setting: 'auto', runsForAll: false, locks: [{ option: 'kendali_oleh_orang', scope: 'argument', arg: 'mapAsCash' }, { option: 'kunci_auto', scope: 'auto' }],
    });
    expect(await row(admin, 'fy_close')).toMatchObject({ locks: [{ option: 'kendali_oleh_orang', scope: 'tool' }, { option: 'kunci_auto', scope: 'auto' }] });
    expect(await row(admin, 'coa_list')).toMatchObject({ toolClass: null, locks: [] });
    expect((await inGroup()).body).toMatchObject({ ok: true, status: 'pending_approval' });

    await set({ tier: 'must_approve' });
    expect(await row(admin, 'coa_create')).toMatchObject({ enabled: true, setting: 'must_approve' });
    await set({ tier: null });
    expect(await row(admin, 'coa_create')).toMatchObject({ enabled: true, setting: null });
  }), 120_000);
});
