/** Helper tampilan untuk Settings → AIRA (MCP): URL endpoint, header Authorization, health check. */

import i18n from '@/i18n';

/** Hapus garis miring akhir & spasi; kosong tetap kosong. */
export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export const BASE_URL_KEY = 'aira-mcp-base-url';

/** The address clients use, as last typed on the endpoint card; otherwise the one of this page. */
export function savedBaseUrl(): string {
  try {
    return localStorage.getItem(BASE_URL_KEY) || window.location.origin;
  } catch {
    return window.location.origin;
  }
}

export function mcpUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/mcp`;
}

/** Header Authorization yang dipasang klien MCP mana pun (placeholder bila token tak diberikan). */
export function authorizationHeader(token = '<TOKEN_MCP>'): string {
  return `Authorization: Bearer ${token}`;
}

/** Cek jangkauan tanpa auth. */
export function healthCurl(baseUrl: string): string {
  return `curl -s ${mcpUrl(baseUrl)}/health`;
}

/** Contoh initialize dengan token (placeholder bila token tak diberikan). */
export function initializeCurl(baseUrl: string, token = '<TOKEN_MCP>'): string {
  const body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}';
  return [
    `curl -s ${mcpUrl(baseUrl)} \\`,
    `  -H 'Authorization: Bearer ${token}' \\`,
    `  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \\`,
    `  -d '${body}'`,
  ].join('\n');
}

export type CallDecision = 'allowed' | 'queued' | 'denied' | 'error' | 'inflight' | 'uncertain';

export const CALL_DECISIONS: readonly CallDecision[] = ['allowed', 'queued', 'denied', 'error', 'uncertain', 'inflight'];

const isCallDecision = (d: string): d is CallDecision => (CALL_DECISIONS as readonly string[]).includes(d);

/** Label keputusan, diterjemahkan saat dipanggil; nilai tak dikenal dikembalikan apa adanya. */
export function decisionLabel(decision: string): string {
  return isCallDecision(decision) ? i18n.t(`aira:mcp.decision.${decision}`) : decision;
}

export const DECISION_TONE: Record<CallDecision, 'success' | 'warning' | 'danger' | 'neutral' | 'info'> = {
  allowed: 'success',
  queued: 'warning',
  denied: 'danger',
  error: 'danger',
  inflight: 'info',
  uncertain: 'warning',
};

export const TIER_LABEL = { read: 'Baca saja', standard: 'Standar', direct: 'Langsung' } as const;
export type AiraTier = keyof typeof TIER_LABEL;
