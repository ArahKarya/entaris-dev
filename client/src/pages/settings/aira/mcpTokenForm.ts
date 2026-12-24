/** Token rows of Settings → AIRA (MCP) and what the create/edit form sends (server: mcp/tokenLimits.ts). */
import { toLocalIsoDate, todayLocal } from '@/lib/date';
import { mcpUrl } from '@/lib/mcpEndpoint';

export type TokenKind = 'banyak_orang' | 'satu_orang';

/** What tools/list shows for a token; it never changes what the agent may do (server: mcp/listView.ts). */
export const LIST_VIEWS = ['penuh', 'ringkas', 'toolset'] as const;
export type ListView = (typeof LIST_VIEWS)[number];

export interface McpTokenRow {
  id: string;
  name: string;
  prefix: string;
  status: 'active' | 'revoked' | 'expired';
  defaultActorUserId: string | null;
  defaultActorName: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  createdAt: string;
  rateLimitPerMin: number;
  /** null: made before tokens had limits. */
  tokenKind: string | null;
  allUsers: boolean;
  allowPrivileged: boolean;
  allowedUserIds: string[];
  allowedUsers: { id: string; fullName: string | null }[];
  maxTier: string | null;
  allowedToolsets: string[];
  listView: ListView;
  listToolsets: string[];
  /** Old token nobody has limited yet. */
  unlimited: boolean;
  actsAsSuperAdmin: boolean;
  /** Names of people promoted to super-admin after they were chosen; not served until a super-admin saves the token. */
  unconfirmedSuperAdmins: string[];
  createdByName: string | null;
}

export interface TokenPerson { id: string; fullName: string; role: string; airaTier: 'read' | 'standard' | 'direct' | null; superAdmin: boolean; privileged: boolean }

export const TOOLSETS = [
  'penjualan', 'pembelian', 'persediaan', 'produksi', 'akuntansi', 'kas-bank', 'aset-umum', 'pengajuan-pembayaran', 'persetujuan', 'laporan', 'dashboard', 'master-data', 'sistem', 'obrolan',
] as const;

export const TOKEN_DAYS: Record<TokenKind, number> = { banyak_orang: 180, satu_orang: 90 };

export interface TokenForm {
  name: string;
  /** null: an old token, which keeps its default actor. */
  kind: TokenKind | null;
  defaultActor: string | null;
  allUsers: boolean;
  allowPrivileged: boolean;
  people: string[];
  maxTier: string | null;
  toolsets: string[];
  view: ListView;
  viewToolsets: string[];
  /** Local day, '' = never. */
  expires: string;
  rate: string;
}

export const newTokenForm = (): TokenForm => ({
  name: '', kind: 'banyak_orang', defaultActor: null, allUsers: false, allowPrivileged: false, people: [], maxTier: null, toolsets: [], view: 'penuh', viewToolsets: [], expires: todayLocal(TOKEN_DAYS.banyak_orang), rate: '120',
});

/** `limit`: start from a choice of people instead of "everybody" (the button on an unlimited token). */
export const formOf = (row: McpTokenRow, limit = false): TokenForm => ({
  name: row.name,
  kind: row.tokenKind === 'banyak_orang' || row.tokenKind === 'satu_orang' ? row.tokenKind : null,
  defaultActor: row.defaultActorUserId,
  allUsers: limit ? false : row.allUsers,
  allowPrivileged: limit ? false : row.allowPrivileged,
  people: limit && row.defaultActorUserId ? [row.defaultActorUserId] : row.allowedUserIds,
  maxTier: row.maxTier,
  toolsets: row.allowedToolsets,
  view: row.listView,
  viewToolsets: row.listToolsets,
  expires: row.expiresAt ? toLocalIsoDate(new Date(row.expiresAt)) : '',
  rate: String(row.rateLimitPerMin),
});

export function tokenBody(f: TokenForm): Record<string, unknown> {
  return {
    name: f.name.trim(),
    ...(f.kind === null ? { defaultActorUserId: f.defaultActor } : {}),
    allUsers: f.allUsers,
    allowPrivileged: f.allUsers && f.allowPrivileged,
    allowedUserIds: f.allUsers ? [] : f.people,
    maxTier: f.maxTier,
    allowedToolsets: f.toolsets,
    listView: f.view,
    listToolsets: f.view === 'toolset' ? f.viewToolsets : [],
    expiresAt: f.expires ? new Date(`${f.expires}T23:59:59`).toISOString() : null,
    rateLimitPerMin: Number(f.rate) || 120,
  };
}

/** Only what the person changed, so renaming a token never touches its limits. `confirm`: a super-admin confirms the people on it, who are sent for that. */
export function changedBody(row: McpTokenRow, f: TokenForm, confirm = false): Record<string, unknown> {
  const before = tokenBody(formOf(row));
  return Object.fromEntries(Object.entries(tokenBody(f)).filter(([key, value]) => (confirm && key === 'allowedUserIds') || JSON.stringify(value) !== JSON.stringify(before[key])));
}

/** Whether "all AIRA users" of this form includes the person. */
export const isIncluded = (f: TokenForm, p: TokenPerson): boolean => (f.allUsers ? f.allowPrivileged || !p.privileged : f.people.includes(p.id));

/** Ready-to-paste entry for a client that reads the common `mcpServers` form. The compact header would win over the view `toolset`, so that one goes without it. */
export const clientConfig = (baseUrl: string, token: string, view: ListView = 'penuh'): string =>
  JSON.stringify({ mcpServers: { entaris: { url: mcpUrl(baseUrl), headers: { Authorization: `Bearer ${token}`, ...(view === 'toolset' ? {} : { 'X-Entaris-Tools': 'compact' }) } } } }, null, 2);
