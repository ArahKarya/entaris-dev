// Calls whose outcome is unknown (plan step 13 §2.1): looking up what became of them, what the agent
// is told, and a person closing one from the call history. Nothing here runs a tool. The agent never
// needs a person to go on: it checks the data with the named read tool and repeats with `sudahDicek`.

import type { McpCallLog, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { getTool, listTools } from '../ai/registry';
import type { ToolDef } from '../ai/types';
import { APPROVAL_NOT_PERMITTED, canDecideApprovals } from '../services/approvalAuthority';
import { businessMinuteOfDay } from '../utils/businessDate';
import { STALE_STATUS } from '../utils/cancelClaim';
import { BusinessError } from '../utils/errors';
import { CLOSED_AS_RECORDED, finishClaimed, recordFacts, routeKeyOf, type EarlierCalls } from './callLog';
import { AI_TOOL_DOC_PREFIX, AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK, approvalIdempotencyKey, OUTCOME_UNCERTAIN } from './constants';
import { AIRA_EXECUTION_IN_FLIGHT, type ResolveCheckOutcome } from './needsCheck';
import { postedFacts, type PostedFacts } from './postedFacts';
import { findAuditedAnswer, pendingApproval, pickRef, type QueuedToolPayload } from './queue';
import { documentRequestOf, formatHandlerResult, type AgentResult } from './resultFormat';

export type CallFate =
  | { kind: 'recorded'; decision: 'allowed' | 'queued'; httpStatus?: number; approvalId?: string; result: AgentResult; facts?: PostedFacts }
  | { kind: 'running' }
  | { kind: 'unknown' };

function recorded(name: string, args: Record<string, unknown> | null, status: number, data: unknown): CallFate {
  const tool = getTool(name);
  const result = formatHandlerResult({ status, ok: true, body: { kind: 'json', data } }, undefined, tool && { tool, args: {} });
  return { kind: 'recorded', decision: 'allowed', httpStatus: status, approvalId: documentRequestOf(data), result, facts: postedFacts(name, args, status, data) };
}

/** What the claim of a route's Idempotency-Key says; null when it says nothing. */
async function claimFate(userId: string, key: string, tool: string, args: Record<string, unknown> | null): Promise<CallFate | null> {
  const run = await prisma.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
  if (run?.status === 'done') return recorded(tool, args, run.responseStatus ?? 200, run.responseBody);
  return run?.status === 'inflight' ? { kind: 'running' } : null;
}

/** What became of a call: its route's Idempotency-Key, the request it queued, or the audit row of a hotfix version (4.2.6). `args` = its arguments, when the caller has them: the history keeps only their hash. */
export async function fateOf(row: McpCallLog, args: Record<string, unknown> | null = null): Promise<CallFate> {
  if (!row.actorUserId) return { kind: 'unknown' };
  const claim = await claimFate(row.actorUserId, routeKeyOf(row), row.tool, args);
  if (claim) return claim;
  if (!row.idempotencyKey) return { kind: 'unknown' };
  const agentKey = row.idempotencyKey.replace(`${row.actorUserId}:`, '');
  const queued = await prisma.approvalRequest.findFirst({
    where: {
      requestedBy: row.actorUserId, documentType: `${AI_TOOL_DOC_PREFIX}${row.tool}`, createdAt: { gte: row.createdAt },
      payload: { path: ['idempotencyKey'], equals: agentKey },
    },
    select: { id: true, payload: true, confirmMode: true, expiresAt: true },
  });
  if (queued) {
    const { confirm, hanya_orang: heldBy } = queued.payload as unknown as QueuedToolPayload;
    const result = pendingApproval({ approvalId: queued.id, confirm, ...(queued.confirmMode && queued.expiresAt ? { expiresAt: queued.expiresAt } : {}), heldBy });
    return { kind: 'recorded', decision: 'queued', approvalId: queued.id, result };
  }
  const audited = await findAuditedAnswer(row.actorUserId, 'callId', row.id);
  return audited ? recorded(row.tool, args, 200, audited.newValues) : { kind: 'unknown' };
}

/** What the person's own press on Jalankan came to (mcp/ownConfirm.ts); null for any other request, and before the press. */
async function pressFate(approvalId: string | null | undefined): Promise<CallFate | null> {
  const request = approvalId ? await prisma.approvalRequest.findUnique({ where: { id: approvalId } }) : null;
  if (!request?.confirmMode) return null;
  const closed = request.status === 'Approved';
  if (!closed && request.status !== AI_TOOL_NEEDS_CHECK) return null;
  const tool = request.documentType.slice(AI_TOOL_DOC_PREFIX.length);
  const args = (request.payload as unknown as QueuedToolPayload | null)?.args ?? null;
  const claim = await claimFate(request.requestedBy, approvalIdempotencyKey(request.id), tool, args);
  return claim ?? (closed ? recorded(tool, args, 200, { id: request.documentId, documentNumber: request.documentNumber }) : { kind: 'unknown' });
}

/** `call`: fateOf, unknown when the row itself says all there is; `press`: what the person's own press on its request came to. */
async function fatesOf(row: McpCallLog, args: Record<string, unknown> | null = null): Promise<{ call: CallFate; press: CallFate | null }> {
  const call: CallFate = row.error === CLOSED_AS_RECORDED || row.decision === 'queued' ? { kind: 'unknown' } : await fateOf(row, args);
  return { call, press: await pressFate(row.approvalId ?? (call.kind === 'recorded' ? call.approvalId : null)) };
}

/** `menggantikan` the call of this row carried, or replaced later (replaceCall.replaceLate). */
export const replacedBy = (stored: unknown): { menggantikan?: string } => {
  const id = (stored as { menggantikan?: unknown } | null)?.menggantikan;
  return typeof id === 'string' ? { menggantikan: id } : {};
};

/** Stores the answer that was lost, so the row says what happened. */
export async function settleRecorded(row: McpCallLog, fate: Extract<CallFate, { kind: 'recorded' }>, note?: string): Promise<void> {
  await finishClaimed(row.id, {
    decision: fate.decision, httpStatus: fate.httpStatus, approvalId: fate.approvalId, durationMs: row.durationMs, error: note,
    resultJson: { ...fate.result.structured, ...replacedBy(row.resultJson) } as Prisma.InputJsonValue,
  });
  if (fate.facts) await recordFacts({ id: row.id }, fate.facts);
}

/** The read tool that lists what `tool` writes: its namesake (`je_create` -> `je_list`), else the nearest GET above its route. */
export function readToolFor(tool: Pick<ToolDef, 'name' | 'handler'>): string {
  const reads = listTools().filter((t) => t.risk === 'read' && t.enabled);
  const namesake = tool.name.replace(/_[^_]+$/, '_list');
  if (reads.some((t) => t.name === namesake)) return namesake;
  const lists = new Map(reads.map((t) => [t.handler, t.name]));
  const parts = tool.handler.split(' ')[1].split('/:')[0].split('/');
  for (let n = parts.length; n > 2; n--) {
    const name = lists.get(`GET ${parts.slice(0, n).join('/')}`);
    if (name) return name;
  }
  return 'cari_tool';
}

export const clock = (at: Date): string => {
  const minutes = businessMinuteOfDay(at);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}.${String(minutes % 60).padStart(2, '0')} WIB`;
};

export const APPROVAL_LIST_TOOL = 'appr_requests_list';
/** A route may outlive the MCP call by a minute (transactions of up to 120 s) and then wait for its locks. */
const RUNNING_MAX_MS = 5 * 60_000;
/** Lead of the advice when the connection ended before the route did. */
export const MAY_STILL_RUN = 'Data mungkin sudah tercatat, atau panggilannya masih berjalan: tunggu sebentar, karena data yang belum selesai diproses belum terlihat.';
const WAIT = 'Tunggu sebentar: datanya baru terlihat setelah panggilan itu selesai. Lalu kirim lagi panggilan ini persis sama untuk mengetahui hasilnya.';

interface NeedsCheckInput {
  error: string;
  readTool: string;
  /** The call carried an idempotencyKey: the repeat after the check needs a new one. */
  keyed: boolean;
  /** More fields of the answer; `status` and `details` of a failed route stay as they were. */
  extra?: Record<string, unknown>;
  /** First sentence of the advice. */
  lead?: string;
  /** Replaces the whole advice. */
  advice?: string;
}

/** isError answer of a call that may have been recorded. */
export function needsCheckResult({ error, readTool, keyed, extra, lead = 'Data mungkin sudah tercatat.', advice }: NeedsCheckInput): AgentResult {
  const petunjuk = advice ?? `${lead} Periksa dulu dengan ${readTool}. `
    + (keyed ? 'Mengirim ulang dengan idempotencyKey yang sama aman: tidak dijalankan lagi, dan hasil aslinya diberikan bila sudah ada. ' : '')
    + `Bila sudah diperiksa dan memang perlu dijalankan, kirim lagi dengan sudahDicek: true${keyed ? ' dan idempotencyKey baru' : ''}.`;
  return {
    isError: true,
    structured: { ...extra, ok: false, error, code: OUTCOME_UNCERTAIN, needs_check: true, periksa_dengan: readTool, petunjuk },
    text: `${error} ${petunjuk}`,
  };
}

interface Left { status: 'tercatat' | 'diajukan'; id?: string; nomor?: string; approvalId?: string }

/** What a finished call left behind: a document, or only a request for approval (202 of the route, or an AIRA request), which posted nothing. */
function leftBy(result: Record<string, unknown> | null): Left {
  if (result?.status === 'pending_approval') return { status: 'diajukan', approvalId: String(result.approvalId) };
  const data = result?.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : {};
  if (result?.status === 202 || data.pendingApproval === true) {
    // `data` may have been cut to a text; the id beside it never is.
    const approvalId = typeof result?.approvalId === 'string' ? result.approvalId : documentRequestOf(data);
    return { status: 'diajukan', ...(approvalId ? { approvalId } : {}) };
  }
  const { id, number } = pickRef(data);
  const nomor = number ?? Object.entries(data).find(([k, v]) => k.endsWith('Number') && typeof v === 'string')?.[1];
  return { status: 'tercatat', ...(id ? { id } : {}), ...(nomor ? { nomor: String(nomor) } : {}) };
}

const describeLeft = ({ status, nomor }: Left): string => (status === 'diajukan' ? 'sudah diajukan untuk persetujuan' : `sudah tercatat${nomor ? ` (${nomor})` : ''}`);

/** An identical call (`args`) came after `row`, whose outcome the agent does not know: it is not run until `sudahDicek`. */
export async function heldResult(row: McpCallLog, args: Record<string, unknown>, readTool: string, keyed: boolean, now: Date = new Date()): Promise<AgentResult> {
  const waktu = row.createdAt.toISOString();
  const { call, press } = await fatesOf(row, args);
  if (call.kind === 'recorded') await settleRecorded(row, call, CLOSED_AS_RECORDED);
  const fate = press ?? call;
  if (fate.kind === 'recorded' || (!press && row.error === CLOSED_AS_RECORDED)) {
    const left = leftBy(fate.kind === 'recorded' ? fate.result.structured : (row.resultJson as Record<string, unknown> | null));
    const error = `Tidak dijalankan: panggilan yang sama persis pukul ${clock(row.createdAt)} ${describeLeft(left)}.`;
    return needsCheckResult({
      error, keyed, extra: { sebelumnya: { waktu, ...left } },
      ...(left.status === 'diajukan' ? { readTool: APPROVAL_LIST_TOOL, lead: 'Datanya baru tercatat setelah pengajuan itu disetujui.' } : { readTool }),
    });
  }
  const [status, what] = fate.kind === 'running' ? ['masih_berjalan', 'masih berjalan'] : ['belum_pasti', 'hasilnya belum pasti'];
  const error = `Tidak dijalankan: panggilan yang sama persis pukul ${clock(row.createdAt)} ${what}.`;
  // Reading the data proves nothing while the call runs, so `sudahDicek` is only named once a claim looks stuck.
  const wait = fate.kind === 'running' && now.getTime() - row.createdAt.getTime() < RUNNING_MAX_MS;
  return needsCheckResult({ error, readTool, keyed, extra: { sebelumnya: { waktu, status } }, ...(wait ? { advice: WAIT } : {}) });
}

/**
 * Warning on a call that runs with `sudahDicek` although the server knows better than the agent could:
 * the earlier call still runs, or it was recorded without the agent being told. It is not held again;
 * on level Langsung `sudahDicek` always runs (plan §2.11).
 */
export async function checkedWarning(rows: readonly McpCallLog[], readTool: string): Promise<string | undefined> {
  const parts: string[] = [];
  for (const row of rows) {
    if (row.error === CLOSED_AS_RECORDED) continue; // the agent was told, or a person closed it
    const { call, press } = await fatesOf(row);
    const fate = press ?? call;
    if (fate.kind === 'unknown') continue;
    const what = fate.kind === 'running' ? 'masih berjalan saat ini dikirim' : describeLeft(leftBy(fate.result.structured));
    parts.push(`Panggilan yang sama persis pukul ${clock(row.createdAt)} ${what}, jadi datanya bisa dobel.`);
  }
  return parts.length ? `${parts.join(' ')} Periksa dengan ${readTool} dan beri tahu pengguna.` : undefined;
}

const PRESS_STATE: Record<string, string> = { Pending: 'masih menunggu pengguna menekan Jalankan', [AI_TOOL_EXECUTING]: 'sedang dijalankan', Approved: 'sudah dijalankan pengguna' };

/** `message` when an identical request answers for the call; `ran` when that one was carried out before (mcp/requestFate.ts). */
export const sameRequestMessage = (at: Date, ran?: string): string => `Tidak diajukan lagi: permintaan yang sama persis sudah diajukan pukul ${clock(at)}${ran ? `. ${ran} Beri tahu pengguna. ` : ' dan belum selesai. Beri tahu pengguna bahwa permintaan itu masih diproses. '}`
  + 'Hanya bila pengguna memang menginginkan transaksi kedua yang sama, kirim lagi dengan memangKembar: true dan idempotencyKey baru.';

/** Warning on a request identical to one that was approved a moment ago. */
export const approvedTwinWarning = (at: Date): string => `Sama persis dengan permintaan pukul ${clock(at)} yang sudah disetujui. Bila ini pengulangan, tarik yang baru ini dengan appr_withdraw, dan beri tahu pengguna.`;

/** Warning on a request identical to one that nobody can approve now (mcp/requestAge.findHeldRequests). */
export const heldTwinWarning = ({ id, at }: { id: string; at: Date }): string => `Permintaan yang sama persis pukul ${clock(at)} (approvalId ${id}) tertahan karena token atau sambungannya sudah tidak berlaku, jadi yang ini diajukan tersendiri. Tarik yang lama dengan appr_withdraw, supaya tidak dijalankan dua kali.`;

/** Warning on a call that runs, or waits for its person's press, although an earlier one deserves a look. */
export function warningFor({ otherUnknown, twin, pressTwin }: EarlierCalls, readTool: string): string | undefined {
  const parts = [
    otherUnknown && `Panggilan sebelumnya ke tool ini pukul ${clock(otherUnknown.createdAt)}, dengan argumen lain, hasilnya belum pasti. Periksa dengan ${readTool} apakah sudah tercatat.`,
    twin && `Sama persis dengan panggilan pukul ${clock(twin.createdAt)} yang ${twin.decision === 'inflight' ? 'belum selesai saat ini dikirim' : 'sudah dijalankan'}. Bila ini pengulangan, datanya tercatat dua kali; periksa dengan ${readTool} dan beri tahu pengguna.`,
    pressTwin && `Sama persis dengan permintaan pukul ${clock(pressTwin.createdAt)} (approvalId ${pressTwin.approvalId}) yang ${PRESS_STATE[pressTwin.requestStatus]}. Bila ini pengulangan, hanya satu yang boleh dijalankan, karena datanya bisa tercatat dua kali; beri tahu pengguna.`,
  ].filter(Boolean);
  return parts.length ? parts.join(' ') : undefined;
}

/** Audit action of a person closing an uncertain call (audit_trail.action). */
export const CALL_RESOLVE_AUDIT_ACTION = 'MCP_CALL_RESOLVE';
/** "Not recorded" about a call whose answer turned up. */
export const MCP_CALL_RECORDED = 'MCP_CALL_RECORDED';

/**
 * A person's answer to an uncertain call in the history, for someone who may decide approvals:
 * sudah_tercatat keeps the key for good (a repeat gets this answer), belum_tercatat frees it. Refused
 * while the route still runs. It tidies the history; the agent does not wait for it.
 */
export async function resolveUncertainCall(input: { callId: string; outcome: ResolveCheckOutcome; userId: string; note?: string }): Promise<{ decision: string } | null> {
  const row = await prisma.mcpCallLog.findUnique({ where: { id: input.callId } });
  if (!row) return null;
  const user = await prisma.user.findUnique({ where: { id: input.userId }, select: { role: true, isActive: true } });
  if (!user?.isActive || !(await canDecideApprovals(user.role))) {
    throw new BusinessError('Hanya pemegang hak memutus persetujuan yang dapat menutup panggilan ini.', APPROVAL_NOT_PERMITTED, 403);
  }
  const stale = () => new BusinessError('Panggilan ini tidak lagi berstatus Belum pasti.', STALE_STATUS, 409);
  if (row.decision !== 'uncertain') throw stale();
  const fate = await fateOf(row);
  if (fate.kind === 'running') throw new BusinessError('Panggilan ini masih berjalan. Tunggu sampai selesai, lalu periksa lagi.', AIRA_EXECUTION_IN_FLIGHT, 409);

  const done = input.outcome === 'sudah_tercatat';
  if (!done && fate.kind === 'recorded') throw new BusinessError('Panggilan ini ternyata sudah tercatat. Pilih "sudah tercatat".', MCP_CALL_RECORDED, 409);
  const answer = fate.kind === 'recorded'
    ? fate.result.structured
    : { ok: true, status: 200, data: null, keterangan: 'Sudah diperiksa di Entaris dan dinyatakan sudah tercatat; tidak dijalankan lagi.' };
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.mcpCallLog.updateMany({
      where: { id: row.id, decision: 'uncertain' },
      data: done
        ? {
          decision: 'allowed', error: CLOSED_AS_RECORDED, resultJson: { ...answer, ...replacedBy(row.resultJson) } as Prisma.InputJsonValue,
          ...(fate.kind === 'recorded' ? { decision: fate.decision, httpStatus: fate.httpStatus, approvalId: fate.approvalId } : {}),
        }
        : { decision: 'error', error: 'belum_tercatat', idempotencyKey: null },
    });
    if (count !== 1) throw stale();
    // A claim cut off by a restart would answer the freed key with "needs check" again.
    if (!done) await tx.idempotencyKey.deleteMany({ where: { userId: row.actorUserId ?? '', key: routeKeyOf(row), status: 'abandoned' } });
    await tx.auditLog.create({
      data: { userId: input.userId, action: CALL_RESOLVE_AUDIT_ACTION, entityType: 'mcp_calls', entityId: row.id, newValues: { outcome: input.outcome, tool: row.tool, note: input.note?.trim() || null } },
    });
  });
  if (done && fate.kind === 'recorded' && fate.facts) await recordFacts({ id: row.id }, fate.facts);
  return { decision: done ? 'allowed' : 'error' };
}
