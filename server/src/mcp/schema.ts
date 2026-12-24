// Konversi definisi tool registry → definisi tool MCP (JSON Schema input, annotations, deskripsi).

import type { ToolDef, ToolParam } from '../ai/types';
import { CLEAR_ARG, clearableParams } from './args';
import { tierHint, type ToolDecision } from './policy';

export type JsonSchema = Record<string, unknown>;

const SCALAR: Record<string, JsonSchema> = {
  string: { type: 'string' },
  number: { type: 'number' },
  boolean: { type: 'boolean' },
  date: { type: 'string', description: 'Tanggal ISO: YYYY-MM-DD.' },
  uuid: { type: 'string', description: 'ID (UUID).' },
  email: { type: 'string', format: 'email' },
};

function typeToSchema(type: string, enumVals?: string[], fields?: ToolParam[]): JsonSchema {
  if (enumVals?.length) return { type: 'string', enum: enumVals };
  if (type.startsWith('array<') && type.endsWith('>')) {
    return { type: 'array', items: typeToSchema(type.slice(6, -1), undefined, fields) };
  }
  if (type === 'array') return { type: 'array', items: {} };
  if (type === 'object') return fields?.length ? objectSchema(fields) : { type: 'object', additionalProperties: true };
  if (type === 'any') return {};
  return { ...(SCALAR[type] ?? { type: 'string' }) };
}

/** The param's own description first, then the format its type adds, unless the text already names it. */
function describe(own: string | undefined, type: string, generic: unknown): string | undefined {
  if (typeof generic !== 'string') return own;
  if (!own) return generic;
  const said = type === 'date' ? /YYYY-MM-DD/ : /uuid/i;
  return said.test(own) ? own : `${own} ${generic}`;
}

function paramSchema(p: ToolParam): JsonSchema {
  const s = typeToSchema(p.type, p.enum, p.fields);
  const description = describe(p.description, p.type, s.description);
  return { ...s, ...(description ? { description } : {}) };
}

function objectSchema(params: ToolParam[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const p of params) {
    properties[p.name] = paramSchema(p);
    if (p.required && !p.nullable) required.push(p.name); // a nullable one may be in `kosongkan` instead
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: true };
}

export const IDEMPOTENCY_PROP: JsonSchema = {
  type: 'string',
  maxLength: 100,
  description: 'Opsional: kunci pengulangan, unik per transaksi. Panggilan ulang yang persis sama mengembalikan hasil pertama (tidak menjalankan ulang).',
};

const CHECKED_PROP: JsonSchema = { type: 'boolean', description: 'true sesudah data diperiksa karena jawaban needs_check.' };
const REPLACES_PROP: JsonSchema = { type: 'string', description: 'approvalId permintaan sendiri yang digantikan panggilan ini.' };
const TWIN_PROP: JsonSchema = { type: 'boolean', description: 'true bila permintaan kedua yang sama persis memang disengaja.' };

const clearProp = (names: string[]): JsonSchema => ({
  type: 'array', items: { type: 'string', enum: names },
  description: 'Nama argumen yang isinya dihapus. Hanya ini yang mengosongkan; null dan teks kosong dianggap tidak dikirim.',
});

/** Tools about approval requests and rules: `menggantikan` there could close the very request the call works on. */
export const takesReplaces = (tool: Pick<ToolDef, 'handler'>): boolean => !tool.handler.split(' ')[1].startsWith('/api/approvals/');

/** JSON Schema input satu tool. Tool write/critical mendapat argumen opsional tentang panggilannya sendiri. */
export function inputSchemaFor(tool: ToolDef): JsonSchema {
  let schema: JsonSchema;
  if (tool.params?.length) {
    schema = objectSchema(tool.params);
  } else {
    const props = Object.entries(tool.input ?? {}).map(([name, t]) => ({ name, in: 'body' as const, type: typeof t === 'string' ? t : 'any', required: false }));
    schema = objectSchema(props);
  }
  if (tool.risk !== 'read') {
    const clearable = clearableParams(tool);
    const properties = {
      ...(schema.properties as Record<string, JsonSchema>), ...(clearable.length ? { [CLEAR_ARG]: clearProp(clearable) } : {}),
      idempotencyKey: IDEMPOTENCY_PROP, sudahDicek: CHECKED_PROP,
      ...(takesReplaces(tool) ? { menggantikan: REPLACES_PROP } : {}), memangKembar: TWIN_PROP,
    };
    schema = { ...schema, properties };
  }
  return schema;
}

export function descriptionFor(tool: ToolDef, decision: Exclude<ToolDecision, 'deny'>, waits: Parameters<typeof tierHint>[1] = {}): string {
  const parts = [tool.desc.trim()];
  if (tool.risk !== 'read' && tool.postingEffect) parts.push(`Efek: ${tool.postingEffect.trim()}`);
  const hint = tierHint(decision, waits);
  if (hint) parts.push(hint);
  return parts.join(' ');
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: { title: string; readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  outputSchema?: JsonSchema;
}

/**
 * Schema of every result: the envelope only, and nothing required. A client refuses a result that does
 * not match, so this promises no more than what holds for each answer (a queued call has a text status).
 * What `data` holds is described in dokumen_tool. Kept short: it is repeated for every listed tool.
 */
export const RESULT_ENVELOPE: JsonSchema = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, status: { type: ['integer', 'string'] }, data: {}, pagination: { type: 'object' }, error: { type: 'string' } },
  additionalProperties: true,
};

/** Handler paths that undo or remove a record without the DELETE method. */
const REMOVAL_PATH = /\/(delete|cancel(-[a-z-]+)?|discard|unmatch)$/;

/** Hint for the client that a call may destroy something: every critical tool, and any delete or cancel. */
function isDestructive(tool: ToolDef): boolean {
  if (tool.risk === 'read') return false;
  const [method, path = ''] = tool.handler.split(' ');
  return tool.risk === 'critical' || method === 'DELETE' || REMOVAL_PATH.test(path);
}

export function toMcpTool(tool: ToolDef, decision: Exclude<ToolDecision, 'deny'>, waits: Parameters<typeof tierHint>[1] = {}): McpToolDef {
  const method = tool.handler.split(' ')[0];
  return {
    name: tool.name,
    description: descriptionFor(tool, decision, waits),
    inputSchema: { type: 'object', ...inputSchemaFor(tool) },
    annotations: {
      title: tool.name,
      readOnlyHint: tool.risk === 'read',
      destructiveHint: isDestructive(tool),
      idempotentHint: tool.risk === 'read' || method === 'PUT' || method === 'DELETE',
      openWorldHint: false,
    },
    outputSchema: RESULT_ENVELOPE,
  };
}
