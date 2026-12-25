// The tool list of Settings > AIRA (MCP): every tool of the registry with the Admin's setting and what
// that setting comes to. The answer is a page of small rows; the full registry entries are over 1 MB.

import { z } from 'zod';
import { effectiveTools } from '../ai/registry';
import { TOOLSETS, type EffectiveTool } from '../ai/types';
import { prisma } from '../lib/prisma';
import { readAiraSwitches, type AiraSwitchKey } from '../services/airaSwitches';
import { decideTool, DOCUMENT_APPROVAL_TOOLS, isAutoSetting, locksOn, toolClass, type ToolClass, type ToolLock } from './toolPolicy';

export const ToolSettingsQuery = z.object({
  page: z.coerce.number().int().min(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().max(100).optional(),
  toolset: z.enum(TOOLSETS).optional(),
  risk: z.enum(['read', 'write', 'critical']).optional(),
  toolClass: z.enum(['kendali', 'bebas', 'biasa', 'uang']).optional(),
  status: z.enum(['off', 'auto', 'must_approve', 'locked']).optional(),
});

export interface ToolSettingRow {
  name: string;
  desc: string;
  toolset: string | null;
  risk: EffectiveTool['risk'];
  /** null: a tool that only reads. */
  toolClass: ToolClass | null;
  enabled: boolean;
  /** What the Admin chose; null = the default of its class. */
  setting: 'auto' | 'must_approve' | null;
  /** That choice makes it run at once for everybody, level Standar and group chats included. */
  runsForAll: boolean;
  /** For a role without approval.bypass the approval of the document is the one `must_approve` asks for (toolPolicy row 5). */
  documentApproval: boolean;
  locks: ToolLock[];
}

function toRow(tool: EffectiveTool, pinned: boolean, guards: ReadonlySet<AiraSwitchKey>): ToolSettingRow {
  const writes = tool.risk !== 'read';
  const auto = writes && pinned && isAutoSetting(tool, tool.tier);
  return {
    name: tool.name, desc: tool.desc, toolset: tool.toolset ?? null, risk: tool.risk, enabled: tool.enabled,
    toolClass: writes ? toolClass(tool) : null,
    setting: auto ? 'auto' : writes && pinned && tool.tier === 'must_approve' ? 'must_approve' : null,
    runsForAll: auto && tool.enabled && decideTool({ tool, pinned, airaTier: 'standard', groupFloor: true, guards }).decision === 'execute',
    documentApproval: DOCUMENT_APPROVAL_TOOLS.has(tool.name),
    locks: locksOn(tool, guards),
  };
}

function matches(row: ToolSettingRow, q: z.infer<typeof ToolSettingsQuery>): boolean {
  const words = (q.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const text = `${row.name} ${row.desc}`.toLowerCase();
  if (!words.every((word) => text.includes(word))) return false;
  if ((q.toolset && row.toolset !== q.toolset) || (q.risk && row.risk !== q.risk) || (q.toolClass && row.toolClass !== q.toolClass)) return false;
  if (q.status === 'off') return !row.enabled;
  if (q.status === 'locked') return row.locks.length > 0;
  return !q.status || row.setting === q.status;
}

export async function listToolSettings(q: z.infer<typeof ToolSettingsQuery>) {
  const [overrides, { on, readable }] = await Promise.all([prisma.aiToolConfig.findMany(), readAiraSwitches(prisma)]);
  const set = new Map(overrides.map((o) => [o.toolName, { enabled: o.enabled, tier: o.tier }]));
  const rows = effectiveTools(set).map((tool) => toRow(tool, set.get(tool.name)?.tier != null, on)).filter((row) => matches(row, q));
  // `guardsReadable` false: the locks are unknown, not absent.
  return { data: rows.slice((q.page - 1) * q.limit, q.page * q.limit), total: rows.length, page: q.page, limit: q.limit, guardsReadable: readable };
}
