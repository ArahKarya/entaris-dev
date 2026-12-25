// Eksekusi satu tool = memanggil handler Express ASLI lewat loopback HTTP dengan JWT
// berumur pendek atas nama aktor. Dengan begitu RBAC, validasi Zod, needsApproval, auditTrail
// dan semua gate bisnis berjalan persis seperti user memakai UI — tanpa jalur khusus.

import { generateShortLivedToken } from '../utils/auth';
import { deniedByPathValue } from '../ai/catalog/denylist';
import type { ToolDef } from '../ai/types';
import { CLEAR_ARG, clearIssues, clearableParams, clearedParams, isEmptyArg } from './args';
import { HANDLER_TIMEOUT_MS, INTERNAL_JWT_TTL_SEC, approvalIdempotencyKey } from './constants';

export class ArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArgsError';
  }
}

export interface BuiltRequest {
  method: string;
  path: string;
  query: string;
  body?: Record<string, unknown>;
}

const SAFE_PATH_VALUE = /^[^\s/\\?#%]+$/;

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20) return true;
  return false;
}

/** Argumen wajib (menurut params registry) yang belum diisi atau dikosongkan. */
export function missingRequired(tool: ToolDef, args: Record<string, unknown>): string[] {
  const cleared = clearedParams(tool, args);
  return (tool.params ?? []).filter((p) => p.required && isEmptyArg(args[p.name]) && !cleared.includes(p.name)).map((p) => p.name);
}

/**
 * Validasi ringan (fail-fast, SEBELUM antrian approval): enum + tipe dasar sesuai params registry.
 * Longgar untuk angka/boolean berbentuk teks. Validasi Zod handler tetap otoritatif.
 */
export function validateArgs(tool: ToolDef, args: Record<string, unknown>): string[] {
  const issues = clearIssues(tool, args);
  for (const p of tool.params ?? []) {
    const v = args[p.name];
    if (isEmptyArg(v)) continue;
    if (p.enum?.length) {
      if (!p.enum.includes(String(v))) issues.push(`${p.name} harus salah satu dari: ${p.enum.join(' / ')}`);
      continue;
    }
    if (p.type === 'number' && !(typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))))) issues.push(`${p.name} harus berupa angka`);
    else if (p.type === 'boolean' && !(typeof v === 'boolean' || v === 'true' || v === 'false')) issues.push(`${p.name} harus true/false`);
    else if (p.type.startsWith('array') && !Array.isArray(v)) issues.push(`${p.name} harus berupa daftar (array)`);
    else if (p.type === 'object' && !(typeof v === 'object' && !Array.isArray(v))) issues.push(`${p.name} harus berupa objek`);
    else if (['string', 'date', 'uuid', 'email'].includes(p.type) && typeof v !== 'string' && typeof v !== 'number') issues.push(`${p.name} harus berupa teks`);
  }
  return issues;
}

/**
 * Susun request HTTP dari tool + args:
 *  - `:param` di path disubstitusi dari args (wajib; bukan '.'/'..' agar tak keluar rute)
 *  - sisanya → query (GET/DELETE atau param ber-`in: query`) atau body JSON; GET tidak pernah ber-body
 *  - nilai path yang mengenai rute denylist di sebelahnya ditolak
 *  - nilai kosong dibuang; hanya nama di `kosongkan` yang dikirim sebagai null
 */
export function buildRequest(tool: Pick<ToolDef, 'handler' | 'params'>, args: Record<string, unknown>): BuiltRequest {
  const [method, rawPath] = tool.handler.split(' ');
  const inByName = new Map((tool.params ?? []).map((p) => [p.name, p.in]));
  const usedInPath = new Set<string>();
  const missing: string[] = [];

  const path = rawPath.replace(/:([A-Za-z0-9_]+)/g, (_m, key: string) => {
    const v = args[key];
    if (isEmptyArg(v)) {
      missing.push(key);
      return '';
    }
    if (typeof v !== 'string' && typeof v !== 'number') throw new ArgsError(`Argumen path '${key}' harus berupa teks atau angka.`);
    const s = String(v);
    if (!SAFE_PATH_VALUE.test(s) || /^\.+$/.test(s) || hasControlChar(s)) throw new ArgsError(`Argumen path '${key}' mengandung karakter yang tidak diizinkan.`);
    usedInPath.add(key);
    return encodeURIComponent(s);
  });
  if (missing.length) throw new ArgsError(`Argumen wajib belum diisi: ${missing.join(', ')}.`);
  if (deniedByPathValue(method, rawPath, path)) {
    throw new ArgsError(`Argumen path (${[...usedInPath].join(', ')}) harus berupa ID dokumen, bukan nama halaman. Bagian itu tidak tersedia untuk agen.`);
  }

  const readsInQuery = method === 'GET' || method === 'DELETE';
  const qs = new URLSearchParams();
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (usedInPath.has(k) || isEmptyArg(v) || (k === CLEAR_ARG && clearableParams(tool).length)) continue;
    // A GET has no body, whatever the registry says about its filters.
    const where = method === 'GET' && inByName.get(k) === 'body' ? 'query' : inByName.get(k) ?? (readsInQuery ? 'query' : 'body');
    if (where === 'path') continue; // param path yang tak muncul di handler: abaikan
    if (where === 'query') {
      if (Array.isArray(v)) for (const item of v) qs.append(k, typeof item === 'object' ? JSON.stringify(item) : String(item));
      else qs.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    } else {
      body[k] = v;
    }
  }
  for (const k of clearedParams(tool, args)) body[k] = null;
  const hasBody = !readsInQuery || Object.keys(body).length > 0;
  return { method, path, query: qs.toString(), ...(hasBody ? { body } : {}) };
}

export interface HandlerCallInput {
  tool: ToolDef;
  args: Record<string, unknown>;
  actor: { id: string; role: string };
  tokenName: string;
  /** Recorded as the origin of an approval request the route makes. */
  tokenId?: string;
  channel?: string | null;
  approvalId?: string;
  /** Row of a direct write in the call history, stored with its audit row. */
  callId?: string;
  /** Own approval request that the one this route makes takes the place of. */
  replaces?: string;
  /** Idempotency-Key of a direct write (callLog.routeKeyOf); an approved request has its own. */
  idempotencyKey?: string;
  clientIp?: string;
  /** Referensi opak chat/sesi (actor assertion `ref`). */
  ref?: string;
}

export type HandlerBody = { kind: 'json'; data: unknown } | { kind: 'text'; data: string } | { kind: 'binary'; contentType: string; bytes: number } | { kind: 'empty' };

export interface HandlerResult {
  status: number;
  ok: boolean;
  body: HandlerBody;
}

export async function callHandler(input: HandlerCallInput): Promise<HandlerResult> {
  const req = buildRequest(input.tool, input.args);
  const jwt = generateShortLivedToken(
    {
      userId: input.actor.id,
      role: input.actor.role,
      via: 'mcp',
      mcpToken: input.tokenName,
      mcpTokenId: input.tokenId,
      mcpChannel: input.channel ?? undefined,
      mcpTool: input.tool.name,
      mcpApprovalId: input.approvalId,
      ...(input.callId ? { mcpCallId: input.callId } : {}),
      mcpReplaces: input.replaces,
      ...(input.ref ? { mcpRef: input.ref.slice(0, 200) } : {}),
    },
    INTERNAL_JWT_TTL_SEC,
  );
  const port = process.env.PORT || 3001;
  const url = `http://127.0.0.1:${port}${req.path}${req.query ? `?${req.query}` : ''}`;
  // An approved request always runs under the same key: approving it again after an uncertain
  // end replays the recorded answer instead of posting twice (E7-R4).
  const idempotencyKey = input.approvalId ? approvalIdempotencyKey(input.approvalId) : input.idempotencyKey;
  const res = await fetch(url, {
    method: req.method,
    redirect: 'manual',
    signal: AbortSignal.timeout(HANDLER_TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${jwt}`,
      accept: 'application/json',
      // A cloud client writes its own name, and a header takes no characters beyond Latin-1.
      'user-agent': `entaris-mcp/1 (${input.tokenName.replace(/[^\x20-\x7e\xa0-\xff]/g, '?')})`,
      ...(req.body ? { 'content-type': 'application/json' } : {}),
      // express `trust proxy: 1` → req.ip = IP klien MCP asli (audit + rate limit per klien, bukan 127.0.0.1)
      ...(input.clientIp ? { 'x-forwarded-for': input.clientIp } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    },
    body: req.body ? JSON.stringify(req.body) : undefined,
  });
  const ct = res.headers.get('content-type') ?? '';
  let body: HandlerBody;
  if (res.status === 204) body = { kind: 'empty' };
  else if (ct.includes('json')) body = { kind: 'json', data: await res.json().catch(() => null) };
  else if (ct.startsWith('text/')) body = { kind: 'text', data: await res.text() };
  else body = { kind: 'binary', contentType: ct || 'application/octet-stream', bytes: (await res.arrayBuffer()).byteLength };
  return { status: res.status, ok: res.ok, body };
}
