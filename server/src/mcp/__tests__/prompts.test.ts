/** Procedures as prompts and resources (plan step 13, PR-13.S3b): which ones are listed, and what a name outside the list gets. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const access = vi.hoisted(() => ({ allowed: new Set<string>(), hidden: new Set<string>() }));
vi.mock('../toolAccess', () => ({ describedToolsFor: vi.fn(async () => access) }));

import { listTools } from '../../ai/registry';
import { TOOLSETS } from '../../ai/types';
import { docForProcedure, listProcedures, resetCatalogCache } from '../catalogDocs';
import { dokumenTool, metaToolDefs } from '../meta';
import { serveDocumentation } from '../prompts';

const ALL = listTools();
const PROCEDURES = listProcedures().map((p) => p.id);
const ACTOR = { role: 'x', airaTier: 'direct', groupFloor: false };
/** What this person may call; `hidden`: tools that do not exist for them. */
function may(allowed: (t: (typeof ALL)[number]) => boolean, hidden: (t: (typeof ALL)[number]) => boolean = () => false): void {
  access.hidden = new Set(ALL.filter(hidden).map((t) => t.name));
  access.allowed = new Set(ALL.filter((t) => allowed(t) && !hidden(t)).map((t) => t.name));
}

async function connect(): Promise<Client> {
  const server = new Server({ name: 't', version: '1' }, { capabilities: { prompts: {}, resources: {} } });
  serveDocumentation(server, ACTOR);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const listed = async () => {
  const client = await connect();
  const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
  return { client, prompts, uris: (await client.listResources()).resources.map((r) => r.uri) };
};
/** The procedures dokumen_tool offers in tools/list. */
const offered = () => (metaToolDefs(false, access.hidden).find((t) => t.name === 'dokumen_tool')!.inputSchema.properties as Record<string, { enum?: string[] }>).prosedur;
const uri = (id: string) => `entaris://prosedur/${id}`;

afterEach(() => { delete process.env.AI_CATALOG_PATH; resetCatalogCache(); });

describe('procedures as prompts and resources', () => {
  it('lists all of them and every toolset guide to who may use everything, without arguments', async () => {
    may(() => true);
    const { client, prompts, uris } = await listed();
    expect(prompts).toEqual(PROCEDURES);
    expect(uris).toEqual([...PROCEDURES.map(uri), ...TOOLSETS.map((id) => `entaris://toolset/${id}`)]);
    for (const p of (await client.listPrompts()).prompts) expect(Object.keys(p).sort(), p.name).toEqual(['description', 'name', 'title']);
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
  });

  it('leaves out a procedure with a toolset this person has nothing in, and that guide', async () => {
    may((t) => t.toolset !== 'pembelian');
    const { prompts, uris } = await listed();
    expect(prompts).toEqual(listProcedures().filter((p) => !p.toolsets.includes('pembelian')).map((p) => p.id));
    expect(prompts).toContain('jual-barang');
    expect(prompts).not.toContain('beli-barang');
    expect(uris).not.toContain('entaris://toolset/pembelian');
  });

  it('a group chat limited to seven reads (option grup_ringkas) gets no procedure, only the guides of those tools', async () => {
    const seven = new Set(['inv_items_list', 'so_list', 'so_get', 'po_list', 'po_get', 'do_list', 'do_get']);
    may((t) => seven.has(t.name), (t) => !seven.has(t.name));
    const { client, prompts, uris } = await listed();
    expect(prompts).toEqual([]);
    expect(offered()).toBeUndefined();
    expect(uris).toEqual(['penjualan', 'pembelian', 'persediaan'].map((id) => `entaris://toolset/${id}`));
    for (const u of uris) {
      const [{ text }] = (await client.readResource({ uri: u })).contents as { text: string }[];
      expect((text.match(/\w+/g) ?? []).filter((w) => access.hidden.has(w)), u).toEqual([]);
    }
  });

  it('a procedure whose write tools are all off is gone everywhere; one missing tool only loses its name', async () => {
    const opname = new Set(listProcedures().find((p) => p.id === 'opname')!.tools);
    may(() => true, (t) => (opname.has(t.name) && t.risk !== 'read') || t.name === 'pay_record');
    const { client, prompts } = await listed();
    expect(prompts).toEqual(PROCEDURES.filter((id) => id !== 'opname'));
    expect(offered().enum).toEqual(prompts);
    expect(dokumenTool({ prosedur: 'opname' }, access.allowed, access.hidden)).toMatchObject({ isError: true });
    const { messages } = await client.getPrompt({ name: 'beli-barang' });
    const { structured } = dokumenTool({ prosedur: 'beli-barang' }, access.allowed, access.hidden);
    expect(messages).toEqual([{ role: 'user', content: { type: 'text', text: structured.markdown } }]);
    expect(structured.markdown).toContain('(tool tidak tersedia)');
    expect(JSON.stringify(structured)).not.toContain('pay_record');
  });

  it('a name that is not listed gets the error of the protocol, the same whether it exists or not', async () => {
    may((t) => t.toolset !== 'pembelian');
    const { client } = await listed();
    for (const name of ['beli-barang', 'tidak-ada']) {
      await expect(client.getPrompt({ name }), name).rejects.toMatchObject({ code: -32602, message: expect.stringContaining(`Prosedur '${name}' tidak ada atau tidak tersedia`) });
      await expect(client.readResource({ uri: uri(name) }), name).rejects.toMatchObject({ code: -32002, data: { uri: uri(name) } });
    }
    await expect(client.readResource({ uri: 'file:///etc/passwd' })).rejects.toMatchObject({ code: -32002 });
  });

  it('an installation without procedures lists none and still has the guides', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'it-13s3b-'));
    try {
      writeFileSync(join(dir, 'catalog.json'), JSON.stringify({ tools: [], toolsets: [] }));
      process.env.AI_CATALOG_PATH = join(dir, 'catalog.json');
      resetCatalogCache();
      may(() => true);
      const { client, prompts, uris } = await listed();
      expect(prompts).toEqual([]);
      expect(uris).toEqual(TOOLSETS.map((id) => `entaris://toolset/${id}`));
      expect((await client.readResource({ uri: uris[0] })).contents[0]).toMatchObject({ mimeType: 'text/markdown', text: expect.stringContaining('so_create') });
      expect(docForProcedure('beli-barang')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
