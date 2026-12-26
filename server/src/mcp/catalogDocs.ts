// Dokumentasi tool untuk `dokumen_tool`: dari docs/ai-tools/catalog.json (hasil generate) bila
// tersedia di deployment; bila tidak (image Docker tanpa docs/), dirakit dari registry.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../lib/logger';
import { getTool, listTools } from '../ai/registry';
import type { Procedure } from '../ai/catalog/procedures';
import { CLEAR_ARG, clearableParams } from './args';
import { TOOLSETS, type ToolDef, type ToolParam } from '../ai/types';

interface CatalogFile {
  tools: Array<{ name: string; doc?: string }>;
  toolsets: Array<{ id: string; title: string; purpose?: string; guide?: string }>;
  procedures?: Procedure[];
}

interface Catalog { docs: Map<string, string>; toolsets: Map<string, string>; procedures: Procedure[] }

let cached: Catalog | null | undefined;

const CANDIDATES = [
  join(__dirname, '../../../docs/ai-tools/catalog.json'), // src/mcp atau dist/mcp → <repo>/docs
  join(__dirname, '../../docs/ai-tools/catalog.json'),
  join(__dirname, '../ai/catalog.json'),
];

function load(): Catalog | null {
  if (cached !== undefined) return cached;
  cached = null;
  const file = (process.env.AI_CATALOG_PATH ? [process.env.AI_CATALOG_PATH] : CANDIDATES).find((p) => existsSync(p));
  if (!file) return cached;
  try {
    const c = JSON.parse(readFileSync(file, 'utf8')) as CatalogFile;
    cached = {
      docs: new Map(c.tools.filter((t) => t.doc).map((t) => [t.name, t.doc as string])),
      toolsets: new Map(c.toolsets.map((s) => [s.id, `# ${s.title}\n\n${s.purpose ?? ''}\n\n${s.guide ?? ''}`.trim()])),
      procedures: c.procedures ?? [],
    };
  } catch (err) {
    logger.warn({ err, file }, 'MCP: catalog.json tidak terbaca; dokumen_tool memakai registry');
  }
  return cached;
}

function paramRows(params: ToolParam[], prefix = ''): string[] {
  return params.flatMap((p) => [
    `| \`${prefix}${p.name}\` | ${p.in} | \`${p.type}\` | ${p.required ? 'ya' : 'tidak'} | ${(p.description ?? '').replace(/\|/g, '/')}${p.enum ? ` (${p.enum.join(' / ')})` : ''} |`,
    ...(p.fields ? paramRows(p.fields, `${prefix}${p.name}.`) : []),
  ]);
}

/** Dokumen markdown tool dibangun dari registry (fallback). */
export function docFromRegistry(t: ToolDef): string {
  const lines = [
    `### ${t.name}`,
    '',
    `**Ringkasan:** ${t.desc}`,
    '',
    `- **Risk:** \`${t.risk}\`${t.draftCapable ? ' (draft-capable)' : ''}`,
    `- **Handler:** \`${t.handler}\``,
    `- **Izin:** modul \`${t.module}\`${t.orModule ? ` atau \`${t.orModule}\`` : ''} / ${t.permAction}${t.requiresCapability ? `, capability \`${t.requiresCapability}\`` : ''}${t.requiresSuperAdmin ? ', hanya super-admin' : ''}`,
  ];
  if (t.postingEffect) lines.push(`- **Efek:** ${t.postingEffect}`);
  if (t.confirm_template) lines.push(`- **Konfirmasi:** ${t.confirm_template}`);
  if (t.accessNote) lines.push(`- **Catatan akses:** ${t.accessNote}`);
  if (t.params?.length) lines.push('', '| Nama | Lokasi | Tipe | Wajib | Keterangan |', '|---|---|---|---|---|', ...paramRows(t.params));
  const clearable = clearableParams(t);
  if (clearable.length) lines.push('', `**Bisa dikosongkan** (argumen \`${CLEAR_ARG}\`): ${clearable.join(', ')}`);
  if (t.outputSummary) lines.push('', `**Hasil:** ${t.outputSummary}`);
  if (t.related?.length) lines.push('', `**Terkait:** ${t.related.join(', ')}`);
  return lines.join('\n');
}

const NONE: ReadonlySet<string> = new Set();
const ABSENT = '(tool tidak tersedia)';
/** The tools a table row or bullet is about: the names it starts with. */
const SUBJECT = /^\s*[|*-]\s*((?:`\w+[^`]*`(?:\s*(?:[,/+→]|dan|atau)\s*)?)+)/;

/** Documentation without these tools: a row or bullet about them goes, a mention elsewhere loses the name and keeps its sentence. */
export function withoutTools(markdown: string, hidden: ReadonlySet<string>): string {
  if (hidden.size === 0) return markdown;
  const isGone = (line: string): boolean => {
    const subject = [...(SUBJECT.exec(line)?.[1] ?? '').matchAll(/`(\w+)[^`]*`/g)];
    return subject.length > 0 && subject.every(([, name]) => hidden.has(name));
  };
  return markdown.split('\n').filter((line) => !isGone(line)).join('\n')
    .replace(/\[`(\w+)`\]\([^)]*\)|`(\w+)`|\b(\w+)\b/g, (text, link?: string, code?: string, word?: string) => (hidden.has(link ?? code ?? word ?? '') ? ABSENT : text));
}

/** Toolsets with at least one tool left. */
export const openToolsets = (hidden: ReadonlySet<string>): string[] =>
  TOOLSETS.filter((id) => listTools().some((t) => t.toolset === id && !hidden.has(t.name)));

export function docForTool(name: string, hidden = NONE): string | null {
  const t = getTool(name);
  if (!t) return null;
  return withoutTools(load()?.docs.get(name) ?? docFromRegistry(t), hidden);
}

export function docForToolset(id: string, hidden = NONE): string | null {
  if (!openToolsets(hidden).includes(id)) return null;
  const fromRegistry = () => [`# Toolset ${id}`, '', ...listTools().filter((t) => t.toolset === id).map((t) => `- \`${t.name}\` (${t.risk}) — ${t.desc}`)].join('\n');
  return withoutTools(load()?.toolsets.get(id) || fromRegistry(), hidden);
}

/** Procedures per job, in the order they are listed; none in an installation without catalog.json. */
export const listProcedures = (): readonly Procedure[] => load()?.procedures ?? [];

const isWrite = (name: string): boolean => ['write', 'critical'].includes(getTool(name)?.risk ?? '');

/** Procedures with at least one write tool left: without any, the job itself is switched off. */
export const openProcedures = (hidden: ReadonlySet<string>): Procedure[] =>
  listProcedures().filter((p) => p.tools.some((name) => isWrite(name) && !hidden.has(name)));

export function docForProcedure(id: string, hidden = NONE): string | null {
  const found = openProcedures(hidden).find((p) => p.id === id);
  return found ? withoutTools(found.markdown, hidden) : null;
}

export function resetCatalogCache(): void {
  cached = undefined;
}
