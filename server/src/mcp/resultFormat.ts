// Bentuk hasil handler → hasil MCP: redaksi rahasia, pemotongan ukuran, petunjuk paginasi,
// pesan error Indonesia dari upstream (apa adanya, tanpa membocorkan stack).

import { redactSecrets } from '../utils/redact';
import { MAX_RESULT_CHARS } from './constants';
import type { HandlerResult } from './execute';
import { CURSOR_LISTS, cursorArgs, cutAdvice, pageArgs, planCut, type CutPlan, type FollowUpArgs, type PageMeta, type ResultCall } from './resultPaging';
import { containsText, sourceOf } from './resultSource';

export interface AgentResult {
  isError: boolean;
  structured: Record<string, unknown>;
  text: string;
}

const ARRAY_KEYS = ['data', 'items', 'rows', 'entries', 'results', 'records'];

function findArrayHolder(data: unknown): { holder: Record<string, unknown>; key: string } | { holder: null; key: null } {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    for (const k of ARRAY_KEYS) if (Array.isArray(obj[k])) return { holder: obj, key: k };
    // Array terbesar di level atas.
    let best: string | null = null;
    for (const [k, v] of Object.entries(obj)) if (Array.isArray(v) && (best === null || v.length > (obj[best] as unknown[]).length)) best = k;
    if (best) return { holder: obj, key: best };
  }
  return { holder: null, key: null };
}

/** Rows in an answer: of the list it is, or of the list it holds; undefined when it holds none. */
export function rowsIn(data: unknown): number | undefined {
  if (Array.isArray(data)) return data.length;
  const { holder, key } = findArrayHolder(data);
  return holder ? (holder[key] as unknown[]).length : undefined;
}

/** The list to cut: the one the tool's cursor pages through when cutting it is enough, else as findArrayHolder. */
function cutTarget(data: unknown, maxChars: number, call: ResultCall | undefined): ReturnType<typeof findArrayHolder> {
  const key = call && CURSOR_LISTS[call.tool.name]?.rows;
  if (key && data && typeof data === 'object') {
    const holder = data as Record<string, unknown>;
    const rows = holder[key];
    if (Array.isArray(rows) && size({ ...holder, [key]: rows.slice(0, 1) }) <= maxChars) return { holder, key };
  }
  return findArrayHolder(data);
}

function pageMeta(data: unknown): PageMeta | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const d = data as Record<string, unknown>;
  const src = (d.pagination && typeof d.pagination === 'object' ? d.pagination : d) as Record<string, unknown>;
  const page = Number(src.page);
  const limit = Number(src.limit);
  const total = Number(src.total);
  if (!Number.isFinite(page) || !Number.isFinite(limit) || !Number.isFinite(total) || limit <= 0) return undefined;
  return { page, limit, total };
}

function paginationView({ page, limit, total }: PageMeta): Record<string, unknown> & { hasMore: boolean } {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const hasMore = page < totalPages;
  return {
    page, limit, total, totalPages, hasMore,
    hint: hasMore ? `Halaman ${page} dari ${totalPages}. Panggil lagi dengan page=${page + 1} (atau persempit filter / kecilkan limit).` : `Halaman terakhir (${page} dari ${totalPages}).`,
  };
}

function size(x: unknown): number {
  return JSON.stringify(x).length;
}

export interface Cut {
  data: unknown;
  truncated?: Record<string, unknown>;
  next?: FollowUpArgs;
}

const DEFAULT_ADVICE = 'Gunakan filter atau paginasi (page/limit).';

function largestFit(count: number, sizeOf: (n: number) => number, maxChars: number): number {
  let n = count;
  while (n > 1 && sizeOf(n) > maxChars) n = Math.floor(n / 2);
  return n;
}

/**
 * Potong data agar JSON hasil ≤ maxChars. Mengembalikan data baru + keterangan. With `call`, the rows
 * shown and the advice are the ones a follow-up call can continue from (resultPaging.ts).
 */
export function truncateData(data: unknown, maxChars: number, call?: ResultCall): Cut {
  if (size(data) <= maxChars) return { data };
  const { holder, key } = cutTarget(data, maxChars, call);
  const list = Array.isArray(data) ? data : holder ? (holder[key] as unknown[]) : null;
  if (list) {
    const build = (n: number): unknown => (holder ? { ...holder, [key]: list.slice(0, n) } : list.slice(0, n));
    const fit = largestFit(list.length, (n) => size(build(n)), maxChars);
    if (fit === list.length) return { data }; // one oversized row: nothing was left out
    const plan: CutPlan = call ? planCut(call, key, fit, pageMeta(data)) : { rows: fit };
    const where = holder ? ` pada '${key}'` : '';
    const advice = call ? cutAdvice(call, plan) : DEFAULT_ADVICE;
    return {
      data: build(plan.rows),
      truncated: {
        ...(holder ? { field: key } : {}),
        shown: plan.rows,
        total: list.length,
        notice: `Hasil dipotong: ${plan.rows} dari ${list.length} baris${where}. ${advice}`,
      },
      ...(plan.next ? { next: plan.next } : {}),
    };
  }
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  const advice = call ? ` ${cutAdvice(call)}` : '';
  return { data: text.slice(0, maxChars), truncated: { shown: maxChars, total: text.length, notice: `Hasil dipotong pada ${maxChars} dari ${text.length} karakter.${advice}` } };
}

function upstreamMessage(status: number, data: unknown): string {
  if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    const m = o.error ?? o.message ?? o.detail;
    if (typeof m === 'string' && m) return m;
    if (m && typeof m === 'object') return JSON.stringify(m).slice(0, 500);
  }
  if (typeof data === 'string' && data) return data.slice(0, 500);
  if (status === 403) return 'Akses ditolak: Tidak memiliki izin.';
  if (status === 404) return 'Data tidak ditemukan.';
  return `Permintaan ditolak oleh sistem (HTTP ${status}).`;
}

/** Id of the request a route made instead of the document (202 `{pendingApproval, request}`); nothing is recorded until it is approved. */
export function documentRequestOf(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const { pendingApproval, request } = data as { pendingApproval?: unknown; request?: { id?: unknown } | null };
  return pendingApproval === true && typeof request?.id === 'string' ? request.id : undefined;
}

/**
 * Request a document still waits on, from a tool's answer (structuredContent): `approvalRequestId` in
 * the document, or the 202 above. A posted production draft keeps the id of the request that posted it.
 */
export function waitingDocumentRequest(answer: Record<string, unknown>): string | undefined {
  const data = answer.data && typeof answer.data === 'object' ? answer.data as Record<string, unknown> : {};
  if (typeof data.approvalRequestId === 'string' && data.approvalRequestId && data.status !== 'Posted') return data.approvalRequestId;
  return answer.diteruskan_ke_persetujuan === true && typeof answer.approvalId === 'string' ? answer.approvalId : undefined;
}

/**
 * `complete: false` marks an answer that was cut. `ulangi_dengan` holds the only arguments to change to
 * read on, after a cut and after a full page alike.
 */
export function formatHandlerResult(res: HandlerResult, maxChars: number = MAX_RESULT_CHARS, call?: ResultCall): AgentResult {
  const b = res.body;
  let data: unknown;
  if (b.kind === 'json') data = redactSecrets(b.data);
  else if (b.kind === 'text') data = b.data;
  else if (b.kind === 'binary') data = { notice: `Respons berkas (${b.contentType}, ${b.bytes} byte) tidak dapat ditampilkan lewat MCP. Unduh lewat aplikasi Entaris.` };
  else data = null;

  if (!res.ok) {
    const error = upstreamMessage(res.status, data);
    const structured = { ok: false, status: res.status, error, ...(res.status >= 400 && res.status < 500 && data && typeof data === 'object' ? { details: data } : {}) };
    return { isError: true, structured, text: `Gagal (HTTP ${res.status}): ${error}` };
  }

  const cut = truncateData(data, maxChars, call);
  const meta = pageMeta(cut.data);
  const page = meta && paginationView(meta);
  const pagination = page && cut.truncated && call ? { ...page, hint: String(cut.truncated.notice) } : page;
  const nextPage = (c: ResultCall) => cursorArgs(c, cut.data) ?? (meta && page?.hasMore && !cut.truncated ? pageArgs(c.tool, meta.page + 1, meta.limit) : undefined);
  const next = cut.next ?? (call?.tool.risk === 'read' ? nextPage(call) : undefined);
  const hasText = (b.kind === 'json' || b.kind === 'text') && containsText(cut.data);
  const approvalId = documentRequestOf(data);
  const structured: Record<string, unknown> = {
    ok: true,
    status: res.status,
    ...(call && hasText ? { sumber: sourceOf(call.tool) } : {}),
    data: cut.data,
    ...(cut.truncated ? { complete: false, truncated: cut.truncated } : {}),
    ...(pagination ? { pagination } : {}),
    ...(approvalId ? { diteruskan_ke_persetujuan: true, approvalId } : {}),
    ...(next ? { ulangi_dengan: next } : {}),
  };
  return { isError: false, structured, text: JSON.stringify(structured) };
}
