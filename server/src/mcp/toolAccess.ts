// Akses tool per aktor: registry + override DB → tool efektif; lalu saring dengan keputusan
// mcp/toolPolicy.ts (level AIRA, kelas, setelan, pilihan pengaman) ∩ RBAC role aktor. Handler asli
// tetap menegakkan RBAC sebenarnya — penyaringan ini hanya agar tools/list jujur.

import { prisma } from '../lib/prisma';
import { effectiveTools, listTools } from '../ai/registry';
import type { EffectiveTool } from '../ai/types';
import { readAiraSwitches, type AiraSwitchKey } from '../services/airaSwitches';
import { can, hasCap, isSuperAdminRole } from '../services/permissionService';
import { unknownArgs, type IgnoredArg } from './args';
import { hasUncertainCall } from './callLog';
import { needsApproval } from '../services/approvalGate';
import { decideTool, DOCUMENT_APPROVAL_TOOLS, touchesBooks, type PolicyVerdict } from './toolPolicy';

/** Modul registry yang tidak ada di taksonomi RBAC (terbuka bagi user login; handler yang menjaga). */
const OPEN_MODULES = new Set(['notifications', 'attachments', 'payment_request', 'chat_history']);

/**
 * Reference data every AIRA user may read, as their routes already allow every signed-in user: names,
 * dates and rates without balances or totals (services/agentFigures.ts). Listed by name, so no other
 * tool of the same module opens with them; the account tools with balances keep needing the `coa` right.
 */
const OPEN_REFERENCE = new Set(['coa_reference', 'fy_list', 'payreqtype_list', 'sysacct_get', 'tax_get_config']);

export interface ToolEntry {
  tool: EffectiveTool;
  /** true bila tier berasal dari override eksplisit admin. */
  pinned: boolean;
}

/** Every tool of the registry with the Admin's settings, also one that is switched off. */
export async function loadTools(): Promise<ToolEntry[]> {
  const rows = await prisma.aiToolConfig.findMany();
  const overrides = new Map(rows.map((o) => [o.toolName, { enabled: o.enabled, tier: o.tier }]));
  return effectiveTools(overrides).map((tool) => ({ tool, pinned: overrides.get(tool.name)?.tier != null }));
}

/** Semua tool aktif (registry + override AiToolConfig). */
export const loadActiveTools = async (): Promise<ToolEntry[]> => (await loadTools()).filter((e) => e.tool.enabled);

export interface ActorForAccess {
  role: string;
  airaTier: string;
  groupFloor: boolean;
  /** Limits of the token the call came with; none outside /mcp. */
  maxTier?: string | null;
  toolsets?: readonly string[];
}

const levelOf = ({ airaTier, groupFloor, maxTier, toolsets }: ActorForAccess) => ({ airaTier, groupFloor, maxTier, toolsets });

export async function roleMayCall(role: string, tool: EffectiveTool): Promise<boolean> {
  const open = OPEN_MODULES.has(tool.module) || OPEN_REFERENCE.has(tool.name);
  const granted = open || (await can(role, tool.module, tool.permAction)) || (!!tool.orModule && (await can(role, tool.orModule, tool.permAction)));
  if (!granted) return false;
  if (tool.requiresSuperAdmin && !(await isSuperAdminRole(role))) return false;
  if (tool.requiresCapability && !(await hasCap(role, tool.requiresCapability))) return false;
  return true;
}

/** Whether the route of `tool` will ask for approval of the document when this role calls it. */
export const asksDocumentApproval = async (role: string, tool: string): Promise<boolean> => DOCUMENT_APPROVAL_TOOLS.has(tool) && (await needsApproval(role));

export interface AllowedTool extends ToolEntry {
  decision: 'execute' | 'queue';
  /** It runs, and its route makes a request for the document. */
  awaitsDocument?: true;
  /** It waits for one press of this person. */
  confirmSelf?: true;
}

export type CallVerdict =
  | Extract<PolicyVerdict, { decision: 'deny' }>
  | { decision: 'deny'; reason: 'rbac' }
  /** Option argumen_ketat: names the tool does not know. */
  | { decision: 'deny'; reason: 'unknown_args'; unknown: IgnoredArg[] }
  /** The options cannot be read: no write runs, so a guard that is on is never skipped. */
  | { decision: 'retry' }
  /** `heldBy`: the option that holds the call, also one that would wait anyway; only a person decides that request. */
  | { decision: 'execute' | 'queue'; brief?: true; awaitsDocument?: true; confirmSelf?: true; heldBy?: AiraSwitchKey; keyRequired: boolean };

/**
 * What ONE call comes to: the policy (mcp/toolPolicy.ts), the actor's rights, then the options that hold any level's calls.
 * `guardsUnreadable`: an earlier read for the same request failed; a later one that succeeds does not let a write through.
 */
export async function decideCall(entry: ToolEntry, actor: ActorForAccess & { id: string }, args: Record<string, unknown>, guardsUnreadable = false): Promise<CallVerdict> {
  const { tool, pinned } = entry;
  if (tool.risk === 'read' && !actor.groupFloor) {
    const read = decideTool({ tool, pinned, ...levelOf(actor) });
    if (read.decision === 'deny') return read;
    if (!(await roleMayCall(actor.role, tool))) return { decision: 'deny', reason: 'rbac' };
    const unknown = unknownArgs(tool, args);
    const strict = unknown.length > 0 && (await readAiraSwitches(prisma)).on.has('argumen_ketat');
    return strict ? { decision: 'deny', reason: 'unknown_args', unknown } : { decision: 'execute', keyRequired: false };
  }
  // A read in a group chat also depends on grup_ringkas.
  const { on, readable } = await readAiraSwitches(prisma);
  const documentApproval = await asksDocumentApproval(actor.role, tool.name);
  const own = decideTool({ tool, pinned, ...levelOf(actor), documentApproval, guards: on, args });
  if (own.decision === 'deny') return own;
  if (!(await roleMayCall(actor.role, tool))) return { decision: 'deny', reason: 'rbac' };
  if (tool.risk !== 'read' && (guardsUnreadable || !readable)) return { decision: 'retry' };
  const unknown = on.has('argumen_ketat') ? unknownArgs(tool, args) : [];
  if (unknown.length) return { decision: 'deny', reason: 'unknown_args', unknown };
  if (tool.risk === 'read') return { ...own, keyRequired: false };
  const keyRequired = on.has('wajib_kunci');
  // Whatever the level or tool setting makes of it: an unmarked request could be approved by an agent.
  const held = on.has('tahan_sesudah_tak_pasti') && touchesBooks(tool) && (await hasUncertainCall(actor.id, tool.name));
  return held ? { decision: 'queue', heldBy: 'tahan_sesudah_tak_pasti', keyRequired } : { ...own, keyRequired };
}

/** Refusals about the person, or something an Admin left to people: the tool is there and stays described. */
const STILL_DESCRIBED: ReadonlySet<string> = new Set(['tier', 'human_only']);

/**
 * The tools that do not exist for this caller (switched off, or outside the token). A refusal for a
 * reason not listed above hides the tool too.
 */
export async function hiddenToolsFor(actor: ActorForAccess, entries: ToolEntry[]): Promise<ReadonlySet<string>> {
  const { on } = await readAiraSwitches(prisma);
  const described = new Set(entries.filter((e) => {
    const own = decideTool({ ...e, ...levelOf(actor), guards: on });
    return own.decision !== 'deny' || STILL_DESCRIBED.has(own.reason);
  }).map((e) => e.tool.name));
  return new Set(listTools().map((t) => t.name).filter((n) => !described.has(n)));
}

/** For the documentation: what the actor may call, and the tools that do not exist for this caller. */
export async function describedToolsFor(actor: ActorForAccess): Promise<{ allowed: ReadonlySet<string>; hidden: ReadonlySet<string> }> {
  const entries = await loadActiveTools();
  const allowed = await allowedToolsFor(actor, entries);
  return { allowed: new Set(allowed.map((a) => a.tool.name)), hidden: await hiddenToolsFor(actor, entries) };
}

/** Tool yang boleh dipanggil aktor (dengan keputusan eksekusi: langsung / antrian). */
export async function allowedToolsFor(actor: ActorForAccess, entries?: ToolEntry[]): Promise<AllowedTool[]> {
  const all = entries ?? (await loadActiveTools());
  // A listing with unreadable options shows the tools; the call itself then answers "try again".
  const { on } = await readAiraSwitches(prisma);
  const out: AllowedTool[] = [];
  for (const e of all) {
    const documentApproval = await asksDocumentApproval(actor.role, e.tool.name);
    const own = decideTool({ ...e, ...levelOf(actor), documentApproval, guards: on });
    if (own.decision === 'deny') continue;
    if (!(await roleMayCall(actor.role, e.tool))) continue;
    out.push({ ...e, ...own });
  }
  return out;
}

/** Whether the option grup_ringkas limits what this actor gets, also when none of its tools are left to them. */
export async function isGroupLimited({ groupFloor }: Pick<ActorForAccess, 'groupFloor'>): Promise<boolean> {
  return groupFloor && (await readAiraSwitches(prisma)).on.has('grup_ringkas');
}
