// Drift guard for tool parameters: what a tool documents against what its route reads (Zod schemas and
// requestKeys.ts). A name the route does not know is dropped without a word, and one the tool does not
// mention cannot be used by an agent, so every difference is fixed or listed in paramDifferences.ts.

import { NOT_CLEARABLE, NOT_OFFERED, NOT_SEEN, NOT_USED, OPEN_FIELDS, S12_PENDING_PARAMS } from '../paramDifferences';
import type { ToolDef, ToolParam } from '../types';
import { normalizeHandlerPath, type RouteRecord } from './inventoryRoutes';
import { schemaParams } from './zodFields';

export type ParamDrift = Readonly<Record<'missing' | 'unknown' | 'openFields' | 'notClearable' | 'clearableWithoutNull', string[]>>;

const LISTED = { missing: { ...NOT_OFFERED, ...NOT_USED, ...S12_PENDING_PARAMS }, unknown: NOT_SEEN, openFields: OPEN_FIELDS, notClearable: NOT_CLEARABLE, clearableWithoutNull: {} };

function compareNames(tool: ToolParam[], route: ToolParam[], prefix: string, drift: ParamDrift): void {
  for (const p of route) if (!tool.some((t) => t.name === p.name)) drift.missing.push(`${prefix}${p.name}`);
  for (const t of tool) {
    const p = route.find((r) => r.name === t.name);
    if (!p) drift.unknown.push(`${prefix}${t.name}`);
    else if (t.fields && p.fields) compareNames(t.fields, p.fields, `${prefix}${t.name}.`, drift);
    else if (t.fields) drift.openFields.push(`${prefix}${t.name}`);
  }
}

/** Every difference, listed or not, as `tool.param`. */
function paramDrift(tools: readonly ToolDef[], routes: readonly RouteRecord[]): ParamDrift {
  const drift: ParamDrift = { missing: [], unknown: [], openFields: [], notClearable: [], clearableWithoutNull: [] };
  const byHandler = new Map(routes.map((r) => [`${r.method} ${normalizeHandlerPath(r.path)}`, r]));
  for (const tool of tools) {
    const [method, path] = tool.handler.split(' ');
    const route = byHandler.get(`${method} ${normalizeHandlerPath(path)}`);
    if (!route) continue; // reported by the handler check
    const body = route.bodySchemas.flatMap((s) => schemaParams(s, route.file));
    const plain = [...route.queryKeys, ...route.bodyKeys].map((name): ToolParam => ({ name, in: 'query', type: 'any', required: false }));
    const known = [...body, ...route.querySchemas.flatMap((s) => schemaParams(s, route.file, 'query'))];
    const own = (tool.params ?? []).filter((p) => p.in !== 'path');
    compareNames(own, [...known, ...plain.filter((p) => !known.some((k) => k.name === p.name))], `${tool.name}.`, drift);

    const takesNull = new Set(body.filter((p) => p.nullable).map((p) => p.name));
    for (const p of own) if (p.nullable && !(p.in === 'body' && takesNull.has(p.name))) drift.clearableWithoutNull.push(`${tool.name}.${p.name}`);
    const changes = method === 'PUT' || method === 'PATCH';
    if (changes && own.some((p) => !p.nullable && !p.required && takesNull.has(p.name))) drift.notClearable.push(tool.name);
  }
  return drift;
}

/** Differences without a reason in paramDifferences.ts, and reasons whose difference is gone. Both must be empty. */
export function checkParams(tools: readonly ToolDef[], routes: readonly RouteRecord[]): { unexplained: string[]; stale: string[] } {
  const drift = paramDrift(tools, routes);
  const kinds = Object.keys(LISTED) as (keyof ParamDrift)[];
  return {
    unexplained: kinds.flatMap((kind) => drift[kind].filter((k) => !Object.hasOwn(LISTED[kind], k)).map((k) => `${kind}: ${k}`)),
    stale: kinds.flatMap((kind) => Object.keys(LISTED[kind]).filter((k) => !drift[kind].includes(k)).map((k) => `${kind}: ${k}`)),
  };
}
