/**
 * List view per token, `baca_tool`, the result envelope and what `dokumen_tool` leaves out (plan step 13
 * PR-13.S3a). Over HTTP on /mcp with the real /api chain behind it; nothing here posts. A view only
 * changes what tools/list shows: what a call may do is compared with a token that shows everything.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { listTools } from '../../ai/registry';
import { descriptionFor, inputSchemaFor, toMcpTool } from '../../mcp/schema';
import { allowedToolsFor } from '../../mcp/toolAccess';
import { McpHarness, airaAdmin, answerOf, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

const MIGRATION = join(__dirname, '../../../prisma/migrations/20261206860000_mcp_token_list_view');
const FOLDER_SQL = readFileSync(join(MIGRATION, 'migration.sql'), 'utf8');
const LOOSE_SQL = readFileSync(`${MIGRATION}_loose.sql`, 'utf8');

const run = (fn: (tx: Tx) => Promise<void>) => () => inRollback(state, fn);

const META = ['cari_tool', 'dokumen_tool', 'whoami', 'pratinjau_tool'];
const COMPACT = [...META, 'baca_tool', 'panggil_tool'];
const WRITES = listTools().filter((t) => t.risk !== 'read').map((t) => t.name);

interface ListedTool { name: string; outputSchema?: unknown; annotations: { readOnlyHint: boolean } }
async function listed(token: McpToken, headers: Record<string, string> = {}, query = ''): Promise<ListedTool[]> {
  const res = await fetch(`${mcp.base}/mcp${query}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const body = await res.json() as { result?: { tools: ListedTool[] } };
  expect(body.result, JSON.stringify(body)).toBeDefined();
  return body.result!.tools;
}
const namesOf = (tools: ListedTool[]) => tools.map((t) => t.name);

const patch = (by: Person, id: string, body: Record<string, unknown>) => mcp.api(by, 'PATCH', `/ai/mcp/tokens/${id}`, body);
async function withView(by: Person, body: Record<string, unknown>): Promise<McpToken> {
  const token = await mcpToken(by);
  const res = await patch(by, token.id, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return token;
}
const party = (name: string) => ({ name: `IT-13S3a ${name}`, partyType: 'Customer' });

d('baca_tool', () => {
  it('refuses every write and critical tool, also one set to auto and on level Langsung, and runs reads', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    await tx.aiToolConfig.create({ data: { toolName: 'party_create', enabled: true, tier: 'auto' } });
    const { length } = mcp.seen;
    const passed: string[] = [];
    for (const tool of WRITES) {
      const { isError, body } = await mcp.call(token, 'baca_tool', { tool, args: party('ditolak') });
      if (!isError || body.ok !== false || body.code !== 'READ_TOOL_ONLY') passed.push(tool);
    }
    expect(WRITES.length).toBeGreaterThan(280);
    expect(passed).toEqual([]);
    expect(mcp.seen).toHaveLength(length);
    expect(await tx.mcpCallLog.findFirst({ where: { tokenId: token.id, tool: 'party_create' } })).toMatchObject({ risk: 'write', decision: 'denied', error: 'read_tool_only' });

    for (const tool of [...COMPACT, 'tidak_ada', '']) {
      expect((await mcp.call(token, 'baca_tool', { tool })).body, tool).toMatchObject({ ok: false, error: expect.any(String) });
    }

    const args = { search: 'IT-13S3a', limit: 5 };
    expect((await mcp.call(token, 'panggil_tool', { tool: 'party_create', args: party('langsung') })).body).toMatchObject({ ok: true, status: 201 });
    const read = await mcp.call(token, 'baca_tool', { tool: 'party_search', args });
    expect(read.body).toMatchObject({ ok: true, status: 200 });
    expect(read.text).toContain('IT-13S3a langsung');
    expect(read.body).toEqual((await mcp.call(token, 'party_search', args)).body);
  }), 160_000);
});

d('List view of a token', () => {
  it('a token from before the views lists what it did, byte for byte except outputSchema', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    const tools = await listed(token);
    // The definition of a tool as it was before this PR, written out here on purpose.
    const domain = (await allowedToolsFor({ role: admin.role, airaTier: 'direct', groupFloor: false })).map(({ tool, decision }) => ({
      name: tool.name, description: descriptionFor(tool, decision), inputSchema: { ...inputSchemaFor(tool) }, annotations: toMcpTool(tool, decision).annotations,
    }));
    expect(namesOf(tools).slice(0, META.length)).toEqual(META);
    const without = tools.map(({ outputSchema: _envelope, ...tool }) => tool);
    expect(JSON.stringify(without.slice(META.length))).toBe(JSON.stringify(domain));
    expect(tools.filter((t) => !t.outputSchema).map((t) => t.name)).toEqual([]);
  }), 120_000);

  it('the migration: an existing token gets penuh, twice is the same, and the loose file repeats it', run(async (tx) => {
    const block = (sql: string) => sql.slice(sql.indexOf('DO $mcp_token_list_view$'));
    expect(block(FOLDER_SQL)).toMatch(/^DO \$mcp_token_list_view\$[\s\S]+\$mcp_token_list_view\$;\s*$/);
    expect(block(LOOSE_SQL)).toBe(block(FOLDER_SQL));

    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const before = namesOf(await listed(token));
    for (const column of ['list_view', 'list_toolsets']) await tx.$executeRawUnsafe(`ALTER TABLE mcp_tokens DROP COLUMN ${column}`);
    for (const sql of [FOLDER_SQL, FOLDER_SQL, LOOSE_SQL]) await tx.$executeRawUnsafe(sql);
    expect(await tx.mcpToken.findUniqueOrThrow({ where: { id: token.id } })).toMatchObject({ listView: 'penuh', listToolsets: [] });
    expect(namesOf(await listed(token))).toEqual(before);
    await tx.$executeRawUnsafe('SAVEPOINT rule');
    await expect(tx.$executeRawUnsafe(`UPDATE mcp_tokens SET list_view = 'lain' WHERE id = '${token.id}'`)).rejects.toThrow(/mcp_tokens_list_view_check/);
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT rule');
  }), 120_000);

  it('ringkas and toolset change the list only; the compact header and ?mode=compact still win', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const full = await mcpToken(admin);
    const compact = await withView(admin, { listView: 'ringkas' });
    const sales = await withView(admin, { listView: 'toolset', listToolsets: ['penjualan', 'dashboard'] });

    expect(namesOf(await listed(compact))).toEqual(COMPACT);
    const shown = listTools().filter((t) => t.toolset === 'penjualan' || t.toolset === 'dashboard').map((t) => t.name);
    expect(namesOf(await listed(sales))).toEqual([...COMPACT, ...shown]);
    for (const token of [full, compact, sales]) {
      expect(namesOf(await listed(token, { 'x-entaris-tools': 'compact' }))).toEqual(COMPACT);
      expect(namesOf(await listed(token, {}, '?mode=compact'))).toEqual(COMPACT);
    }
    const kb = async (token: McpToken) => JSON.stringify(await listed(token)).length / 1024;
    const sizes = [await kb(compact), await kb(sales), await kb(full)];
    expect(sizes[0]).toBeLessThan(10);
    expect(sizes[1]).toBeLessThan(sizes[2] / 3);
    const hints = new Map((await listed(compact)).map((t) => [t.name, t.annotations.readOnlyHint]));
    expect([hints.get('baca_tool'), hints.get('panggil_tool')]).toEqual([true, false]);

    // A tool outside the view runs as with the full list, by its own name and through panggil_tool.
    for (const [i, token] of [full, compact, sales].entries()) {
      expect((await mcp.call(token, 'party_create', party(`luar ${i}`))).body).toMatchObject({ ok: true, status: 201 });
      expect((await mcp.call(token, 'panggil_tool', { tool: 'party_create', args: party(`lewat ${i}`) })).body).toMatchObject({ ok: true, status: 201 });
    }
  }), 120_000);

  it('a tool outside the view is refused for the same reason as with the full list', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const clerk = await createCapUser(tx, [], { perms: { sales_order: 'view' } });
    await tx.user.update({ where: { id: clerk.userId }, data: { airaEnabled: true, airaTier: 'read' } });
    const [full, view] = [await mcpToken(clerk), await mcpToken(clerk)];
    expect((await patch(admin, view.id, { listView: 'toolset', listToolsets: ['penjualan'] })).status).toBe(200);
    for (const name of ['je_create', 'coa_list', 'party_create', 'tidak_ada']) {
      const [a, b] = [await mcp.call(full, name), await mcp.call(view, name)];
      expect(a.isError, name).toBe(true);
      expect(b, name).toEqual(a);
    }
    // The view never lists what the person may not use.
    const rights = new Set(namesOf(await listed(full)));
    const extra = namesOf(await listed(view)).filter((n) => !COMPACT.includes(n));
    expect(extra.length).toBeGreaterThan(0);
    expect(extra.filter((n) => !rights.has(n))).toEqual([]);
    expect(extra).not.toContain('so_create');

    // Toolsets of the token itself still limit: the view cannot show past them.
    const limited = await withView(admin, { allowedToolsets: ['laporan'], listView: 'toolset', listToolsets: ['penjualan', 'laporan'] });
    const toolsets = new Set(namesOf(await listed(limited)).filter((n) => !COMPACT.includes(n)).map((n) => listTools().find((t) => t.name === n)?.toolset));
    expect([...toolsets]).toEqual(['laporan']);
    expect((await mcp.call(limited, 'so_list')).body.error).toContain('hanya boleh memakai toolset laporan');
  }), 120_000);

  it('is set in the token routes, without touching the limits of the token', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    const row = async () => ((await mcp.api(admin, 'GET', '/ai/mcp/tokens')).body as any[]).find((t) => t.id === token.id);
    const before = await row();
    expect(before).toMatchObject({ listView: 'penuh', listToolsets: [], unlimited: true });

    for (const body of [{ listView: 'toolset' }, { listView: 'toolset', listToolsets: [] }, { listView: 'lain' }, { listView: 'toolset', listToolsets: ['lain'] }]) {
      expect((await patch(admin, token.id, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await row()).toEqual(before);
    expect((await patch(admin, token.id, { listView: 'toolset', listToolsets: ['laporan', 'laporan'] })).body).toMatchObject({ listView: 'toolset', listToolsets: ['laporan'], unlimited: true });
    expect((await patch(admin, token.id, { listToolsets: [] })).status).toBe(400);
    expect((await patch(admin, token.id, { name: 'IT-13S3a baru' })).body).toMatchObject({ listView: 'toolset', listToolsets: ['laporan'] });
    // Another view forgets the toolsets of the last one.
    expect((await patch(admin, token.id, { listView: 'penuh' })).status).toBe(200);
    expect(await row()).toEqual({ ...before, name: 'IT-13S3a baru' });

    const made = await mcp.api(admin, 'POST', '/ai/mcp/tokens', { name: 'IT-13S3a', allowedUserIds: [admin.userId], listView: 'ringkas' });
    expect(made.body).toMatchObject({ listView: 'ringkas', listToolsets: [] });
    expect((await mcp.api(admin, 'POST', '/ai/mcp/tokens', { name: 'IT-13S3a', allowedUserIds: [admin.userId] })).body).toMatchObject({ listView: 'penuh' });
  }), 120_000);
});

d('The official MCP client checks results against outputSchema', () => {
  it('accepts a full, a cut, a queued, a refused and a failed result', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    await tx.user.update({ where: { id: admin.userId }, data: { airaTier: 'standard' } });
    const token = await mcpToken(admin);
    await tx.party.createMany({ data: Array.from({ length: 210 }, (_v, i) => ({ name: `IT-13S3a daftar ${i}`, partyType: 'Customer' as const, address: 'x'.repeat(600) })) });

    const client = new Client({ name: 'it-13s3a', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${mcp.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token.token}` } } }));
    try {
      const { tools } = await client.listTools(); // builds the validators the calls below are checked with
      expect(tools.length).toBeGreaterThan(500);
      const call = async (name: string, args: Record<string, unknown> = {}) => answerOf(await client.callTool({ name, arguments: args }));

      expect((await call('party_search', { search: 'IT-13S3a daftar 1', limit: 3 })).body).toMatchObject({ ok: true, status: 200, pagination: expect.any(Object) });
      expect((await call('party_search', { type: 'Customer', limit: 200 })).body).toMatchObject({ complete: false, truncated: expect.any(Object) });
      expect((await call('party_delete', { id: (await tx.party.findFirstOrThrow({ where: { name: 'IT-13S3a daftar 1' } })).id })).body).toMatchObject({ status: 'pending_approval' });
      expect((await call('je_create', {})).body).toMatchObject({ ok: false, error: expect.any(String) });
      const failed = await call('party_get', { id: '00000000-0000-4000-8000-000000000000' });
      expect(failed).toMatchObject({ isError: true, body: { ok: false } });
      for (const name of ['whoami', 'cari_tool']) expect((await call(name)).isError, name).toBe(false);
      expect((await call('dokumen_tool', { name: 'je_create' })).isError).toBe(false);
      expect((await call('pratinjau_tool', { tool: 'party_create', args: party('pratinjau') })).body).toMatchObject({ ok: true });
    } finally {
      await client.close();
    }
  }), 120_000);
});

d('dokumen_tool follows what is on and what the token reaches', () => {
  const doc = async (token: McpToken, args: Record<string, unknown>) => (await mcp.call(token, 'dokumen_tool', args));

  it('leaves out a tool the Admin switched off, by name and in the guides', run(async (tx) => {
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const guide = (await doc(token, { toolset: 'penjualan' })).body.markdown as string;
    expect(guide).toContain('`quot_cancel`');
    expect((await doc(token, { name: 'quot_cancel' })).body).toMatchObject({ boleh_dipakai: true });

    await tx.aiToolConfig.createMany({ data: ['quot_cancel', 'do_patch', 'si_create'].map((toolName) => ({ toolName, enabled: false })) });
    expect(await doc(token, { name: 'quot_cancel' })).toMatchObject({ isError: true, body: { ok: false, error: expect.stringContaining('cari_tool') } });
    const after = (await doc(token, { toolset: 'penjualan' })).body.markdown as string;
    expect(after).not.toMatch(/\b(quot_cancel|do_patch|si_create)\b/);
    expect(after).toContain('`quot_send`');
    // A row about the tool itself goes; a sentence that only mentions it stays.
    expect(guide).toContain('header saja: sopir, no. mobil');
    expect(after).not.toContain('header saja: sopir, no. mobil');
    expect(after).toContain('Penawaran `Sent` yang melewati `validUntil`');
    expect((await doc(token, { name: 'do_pending' })).body.markdown).not.toMatch(/\bsi_create\b/);
  }), 120_000);

  it('leaves out toolsets the token does not reach', run(async (tx) => {
    const token = await withView(await airaAdmin(tx, 'direct'), { allowedToolsets: ['laporan'] });
    expect((await doc(token, { name: 'je_create' })).isError).toBe(true);
    const refused = await doc(token, { toolset: 'penjualan' });
    expect(refused).toMatchObject({ isError: true, body: { ok: false, error: expect.stringContaining('laporan') } });
    expect(refused.body.error).not.toContain('kas-bank');
    expect((await doc(token, { toolset: 'laporan' })).body.markdown).toContain('rpt_ledger_book');
    expect((await doc(token, { name: 'rpt_ledger_book' })).body).toMatchObject({ boleh_dipakai: true });
  }), 120_000);

  it('P11: a tool the person may not use is still described, and without settings nothing changes', run(async (tx) => {
    const clerk = await createCapUser(tx, [], { perms: { sales_order: 'view' } });
    await tx.user.update({ where: { id: clerk.userId }, data: { airaEnabled: true, airaTier: 'standard' } });
    const [own, admins] = [await mcpToken(clerk), await mcpToken(await airaAdmin(tx, 'direct'))];
    for (const name of ['je_create', 'fy_close']) {
      const answer = await doc(own, { name });
      expect(answer.body, name).toMatchObject({ name, boleh_dipakai: false, inputSchema: expect.any(Object) });
      expect(answer.body.markdown).toBe((await doc(admins, { name })).body.markdown);
    }
    expect((await doc(own, { toolset: 'akuntansi' })).body).toEqual((await doc(admins, { toolset: 'akuntansi' })).body);
  }), 120_000);
});
