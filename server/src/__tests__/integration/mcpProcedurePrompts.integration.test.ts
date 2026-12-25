/**
 * Procedures and toolset guides as MCP prompts and resources (plan step 13, PR-13.S3b), with the official
 * client over HTTP on /mcp. Nothing here posts: the texts are those of dokumen_tool, for the same person.
 */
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

import { getTool } from '../../ai/registry';
import { TOOLSETS } from '../../ai/types';
import { listProcedures } from '../../mcp/catalogDocs';
import { McpHarness, airaAdmin, inRollback, mcpToken, type McpToken } from '../helpers/mcpHarness';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

const run = (fn: (tx: Tx) => Promise<void>) => () => inRollback(state, fn);
const PROCEDURES = listProcedures().map((p) => p.id);
const writesOf = (id: string) => listProcedures().find((p) => p.id === id)!.tools.filter((name) => getTool(name)?.risk !== 'read');

async function withClient<T>(token: McpToken, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'it-13s3b', version: '1' }, { enforceStrictCapabilities: true });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${mcp.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token.token}` } } }));
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}
const names = (token: McpToken) => withClient(token, async (c) => (await c.listPrompts()).prompts.map((p) => p.name));
const uris = (token: McpToken) => withClient(token, async (c) => (await c.listResources()).resources.map((r) => r.uri));
const list = (method: string) => ({ jsonrpc: '2.0', id: 1, method });

interface DocTool { name: string; inputSchema: { properties: { prosedur?: { enum: string[]; description: string } } } }
/** The procedures the listed dokumen_tool offers; undefined when it has no such argument. */
const offered = async (token: McpToken, query = '') => {
  const res = await fetch(`${mcp.base}/mcp${query}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(list('tools/list')),
  });
  const { result } = await res.json() as { result: { tools: DocTool[] } };
  return result.tools.find((t) => t.name === 'dokumen_tool')!.inputSchema.properties.prosedur;
};

d('prompts and resources', () => {
  it('give a person of level Langsung the ten procedures and every guide, word for word as dokumen_tool', run(async (tx) => {
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const { length } = mcp.seen;
    await withClient(token, async (client) => {
      expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(PROCEDURES);
      expect(PROCEDURES).toHaveLength(10);
      const { resources } = await client.listResources();
      expect(resources).toHaveLength(PROCEDURES.length + TOOLSETS.length);

      for (const id of PROCEDURES) {
        const { body } = await mcp.call(token, 'dokumen_tool', { prosedur: id });
        const { messages } = await client.getPrompt({ name: id });
        expect(messages, id).toEqual([{ role: 'user', content: { type: 'text', text: body.markdown } }]);
        expect((await client.readResource({ uri: `entaris://prosedur/${id}` })).contents, id).toEqual([{ uri: `entaris://prosedur/${id}`, mimeType: 'text/markdown', text: body.markdown }]);
      }
      for (const id of TOOLSETS) {
        const { body } = await mcp.call(token, 'dokumen_tool', { toolset: id });
        expect((await client.readResource({ uri: `entaris://toolset/${id}` })).contents[0], id).toMatchObject({ text: body.markdown });
      }
    });
    expect(mcp.seen).toHaveLength(length);
  }), 120_000);

  it('follow the rights of the person, the toolsets of the token and the tools the Admin switched off', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const clerk = await createCapUser(tx, [], { perms: { sales_order: 'view' } });
    await tx.user.update({ where: { id: clerk.userId }, data: { airaEnabled: true, airaTier: 'standard' } });
    const [full, own, limited] = [await mcpToken(admin), await mcpToken(clerk), await mcpToken(admin)];

    expect(await names(own)).not.toContain('beli-barang');
    expect(await uris(own)).toContain('entaris://toolset/penjualan');
    expect(await uris(own)).not.toContain('entaris://toolset/pembelian');

    expect((await mcp.api(admin, 'PATCH', `/ai/mcp/tokens/${limited.id}`, { allowedToolsets: ['penjualan', 'pembelian'] })).status).toBe(200);
    expect(await names(limited)).toEqual(['retur-dan-koreksi']);
    expect(await uris(limited)).toEqual(['prosedur/retur-dan-koreksi', 'toolset/penjualan', 'toolset/pembelian'].map((u) => `entaris://${u}`));

    // dokumen_tool also explains a job this person may not do, so it keeps offering all of them.
    for (const token of [full, own]) expect((await offered(token))?.enum).toEqual(PROCEDURES);
    await tx.aiToolConfig.createMany({ data: [...writesOf('opname'), 'pay_record'].map((toolName) => ({ toolName, enabled: false })) });
    expect(await names(full)).toEqual(PROCEDURES.filter((id) => id !== 'opname'));
    expect((await mcp.call(full, 'dokumen_tool', { prosedur: 'opname' })).isError).toBe(true);
    for (const query of ['', '?mode=compact']) {
      const argument = await offered(full, query);
      expect(argument?.enum, query).toEqual(PROCEDURES.filter((id) => id !== 'opname'));
      expect(argument?.description, query).not.toMatch(/opname/i);
    }
    const { messages } = await withClient(full, (c) => c.getPrompt({ name: 'beli-barang' }));
    expect(JSON.stringify(messages)).not.toMatch(/\bpay_record\b/);
    expect(messages[0].content).toMatchObject({ text: (await mcp.call(full, 'dokumen_tool', { prosedur: 'beli-barang' })).body.markdown });
  }), 120_000);

  it('a group chat gets no more than the same person does in private, and nothing outside the token', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    const inGroup = async (method: string) => (await mcp.rpc(token, list(method), { uid: admin.userId, ch: 'telegram', gf: true })).body.result;
    expect((await inGroup('prompts/list')).prompts.map((p: { name: string }) => p.name)).toEqual(await names(token));
    expect((await mcp.api(admin, 'PATCH', `/ai/mcp/tokens/${token.id}`, { allowedToolsets: ['persediaan'] })).status).toBe(200);
    expect((await inGroup('prompts/list')).prompts.map((p: { name: string }) => p.name)).toEqual(['opname']);
    expect((await inGroup('resources/list')).resources.map((r: { uri: string }) => r.uri)).toEqual(['entaris://prosedur/opname', 'entaris://toolset/persediaan']);
  }), 120_000);

  it('a group chat under grup_ringkas gets the guides of its seven tools and no procedure', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    expect((await mcp.api(admin, 'PUT', '/ai/mcp/switches/grup_ringkas', { enabled: true, reason: 'Uji pilihan pengaman' })).status).toBe(200);
    const read = async (method: string, gf: boolean) => (await mcp.rpc(token, list(method), { uid: admin.userId, ch: 'telegram', gf })).body.result;
    expect((await read('prompts/list', true)).prompts).toEqual([]);
    expect((await read('resources/list', true)).resources.map((r: { uri: string }) => r.uri).sort()).toEqual(['pembelian', 'penjualan', 'persediaan'].map((id) => `entaris://toolset/${id}`));
    expect((await read('prompts/list', false)).prompts).toHaveLength(PROCEDURES.length);
  }), 60_000);

  it('answer a name that does not exist with the error of the protocol', run(async (tx) => {
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    await withClient(token, async (client) => {
      await expect(client.getPrompt({ name: 'tidak-ada' })).rejects.toMatchObject({ code: -32602 });
      await expect(client.readResource({ uri: 'entaris://toolset/tidak-ada' })).rejects.toMatchObject({ code: -32002, data: { uri: 'entaris://toolset/tidak-ada' } });
    });
    const { status, body } = await mcp.rpc(token, { ...list('prompts/get'), params: { name: 'tidak-ada' } });
    expect({ status, body }).toMatchObject({ status: 200, body: { id: 1, error: { code: -32602 } } });
  }), 60_000);

  it('change nothing for a client that does not know them', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    const tools = (await mcp.rpc(token, list('tools/list'))).body.result.tools as { name: string }[];
    expect(tools.length).toBeGreaterThan(500);
    expect(tools.filter((t) => /prompt|resource/.test(t.name))).toEqual([]);
    expect((await mcp.call(token, 'whoami')).isError).toBe(false);

    // Without a person there is nothing to read, so such a connection does not announce them.
    await tx.mcpToken.update({ where: { id: token.id }, data: { defaultActorUserId: null } });
    const hello = { ...list('initialize'), params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'it-13s3b', version: '1' } } };
    expect((await mcp.rpc(token, hello)).body.result.capabilities).toEqual({ tools: {} });
    expect(await mcp.rpc(token, list('resources/list'))).toMatchObject({ status: 401, body: { error: { data: { code: 'actor_required' } } } });
  }), 60_000);
});
