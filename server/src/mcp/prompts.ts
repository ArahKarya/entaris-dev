// The procedures per job as MCP prompts, and those plus the toolset guides as resources (plan step 13,
// PR-13.S3b), for clients that let a person pick one. The same texts as dokumen_tool, from catalogDocs:
// no business data, no arguments. Only what this person can work with is listed; anything else is
// answered like a name that does not exist.

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema, ListResourceTemplatesRequestSchema, ListResourcesRequestSchema, McpError, ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { getTool } from '../ai/registry';
import type { Procedure } from '../ai/catalog/procedures';
import { docForProcedure, docForToolset, openProcedures, openToolsets } from './catalogDocs';
import { describedToolsFor, type ActorForAccess } from './toolAccess';

/** What the MCP specification answers for an unknown resource; the SDK has no name for it. */
const RESOURCE_NOT_FOUND = -32002;
const MIME = 'text/markdown';

interface Guide { uri: string; name: string; title: string; description: string; text: string }
interface Readable { procedures: Procedure[]; guides: Guide[]; hidden: ReadonlySet<string> }

/** Documentation of the toolsets this actor has a tool in (as whoami lists them); a procedure needs all of its toolsets. */
async function readableFor(actor: ActorForAccess): Promise<Readable> {
  const { allowed, hidden } = await describedToolsFor(actor);
  const usable = new Set([...allowed].map((name) => getTool(name)?.toolset as string | undefined));
  const procedures = openProcedures(hidden).filter((p) => p.toolsets.every((id) => usable.has(id)));
  const guides = openToolsets(hidden).filter((id) => usable.has(id)).map((id) => {
    const text = docForToolset(id, hidden) ?? '';
    return { uri: `entaris://toolset/${id}`, name: id, title: text.split('\n')[0].replace(/^# /, ''), description: `Alur bisnis dan daftar tool toolset ${id}.`, text };
  });
  return { procedures, guides, hidden };
}

const procedureGuide = (p: Procedure, hidden: ReadonlySet<string>): Guide =>
  ({ uri: `entaris://prosedur/${p.id}`, name: p.id, title: p.title, description: p.summary, text: docForProcedure(p.id, hidden) ?? '' });

async function resourcesFor(actor: ActorForAccess): Promise<Guide[]> {
  const { procedures, guides, hidden } = await readableFor(actor);
  return [...procedures.map((p) => procedureGuide(p, hidden)), ...guides];
}

/** Answers prompts/* and resources/* for this actor. The server must have both capabilities. */
export function serveDocumentation(server: Server, actor: ActorForAccess): void {
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: (await readableFor(actor)).procedures.map(({ id, title, summary }) => ({ name: id, title, description: summary })),
  }));
  server.setRequestHandler(GetPromptRequestSchema, async ({ params }) => {
    const { procedures, hidden } = await readableFor(actor);
    const found = procedures.find((p) => p.id === params.name);
    if (!found) throw new McpError(ErrorCode.InvalidParams, `Prosedur '${params.name}' tidak ada atau tidak tersedia. Daftarnya di prompts/list.`);
    return { description: found.summary, messages: [{ role: 'user', content: { type: 'text', text: procedureGuide(found, hidden).text } }] };
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: (await resourcesFor(actor)).map(({ text: _text, ...entry }) => ({ ...entry, mimeType: MIME })),
  }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params: { uri } }) => {
    const found = (await resourcesFor(actor)).find((r) => r.uri === uri);
    if (!found) throw new McpError(RESOURCE_NOT_FOUND, 'Dokumen tidak ada atau tidak tersedia. Daftarnya di resources/list.', { uri });
    return { contents: [{ uri, mimeType: MIME, text: found.text }] };
  });
}
