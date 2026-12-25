// Antrian persetujuan untuk tool write/critical: panggilan TIDAK dijalankan, disimpan sebagai
// ApprovalRequest `ai_tool:<nama>`. Saat manusia menyetujui (services/approvalDecision.ts),
// panggilan yang sama dijalankan lewat handler internal sebagai AKTOR ASLI. Ditolak = tak ada efek.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { getTool } from '../ai/registry';
import type { ToolDef } from '../ai/types';
import { approvalsLink, entarisLink } from '../services/approvalGate';
import { closeReplacedInTx } from '../services/approvalWithdraw';
import { AIRA_SWITCHES, type AiraSwitchKey } from '../services/airaSwitches';
import { canRunOwnRequests, HUMAN_ONLY_FIELD, snapshotRequiredRoleInTx, otherRequiredRole } from '../services/approvalAuthority';
import { requestOriginInTx, type RequestSession, scheduleMaker } from '../services/approvalOrigin';
import { notifyApprovers } from '../services/approvalNotice';
import { notifyUsers } from '../services/notificationService';
import { redactForStorage } from '../utils/redact';
import { toolShape } from './args';
import { ArgsError, callHandler, type HandlerResult } from './execute';
import { IDEMPOTENCY_IN_FLIGHT, IDEMPOTENCY_NEEDS_CHECK } from '../middleware/idempotency';
import { findHeldRequests, findTwinInTx, runOfWaiting, waitsUntil } from './requestAge';
import { documentRequestOf, formatHandlerResult, type AgentResult } from './resultFormat';
import type { PostedFacts } from './postedFacts';
import { AI_TOOL_DOC_PREFIX, isAiToolDocumentType, approvalIdempotencyKey, CONFIRM_SELF, CONFIRM_SELF_HOURS } from './constants';
import {
  contentChanged, describeRequest, messageLines, OWN_REQUEST_CONTENT_CHANGED_MESSAGE, REQUEST_CONTENT_CHANGED, REQUEST_CONTENT_CHANGED_MESSAGE, sameContent, type RequestDigest, type RequestSummary,
} from './requestSummary';

export { AI_TOOL_DOC_PREFIX, isAiToolDocumentType };

export interface QueuedToolPayload {
  tool: string;
  args: Record<string, unknown>;
  handler: string;
  risk: string;
  /** Title for people: no word of the agent, no bare id (requestSummary.titleOf). */
  confirm: string;
  /** What was asked, as the server read it then; absent on requests from before 13.A1a. */
  summary?: RequestSummary;
  /** requestSummary.RequestDigest.fixedContent */
  fixedContent?: unknown;
  actor: { userId: string; name: string; role: string; jabatan: string | null };
  via: 'mcp';
  tokenName: string;
  channel: string | null;
  ref?: string;
  idempotencyKey?: string;
  /** args.toolShape of the tool when the request was made; absent on requests from before 13.V1. */
  toolShape?: string;
  /** When it closes without a decision (mcp/requestExpiry.ts); none on requests older than that rule. */
  expiresAt?: string;
  /** `approvalId`: the route made a request for the document instead of the document. */
  result?: { status: number; at: string; summary: unknown; approvalId?: string; facts?: PostedFacts };
  /** The guard option this request comes from: only a person decides it (approvalAuthority.assertPersonDecides). */
  [HUMAN_ONLY_FIELD]?: AiraSwitchKey;
}

/** Render confirm_template dengan args (`{id}` → nilai; yang tak ada dibiarkan). */
export function renderConfirm(tpl: string | undefined, args: Record<string, unknown>): string {
  if (!tpl) return '';
  return tpl.replace(/\{(\w+)\}/g, (_m, k: string) => {
    const v = args[k];
    if (Array.isArray(v)) return String(v.length);
    return v === undefined || v === null || typeof v === 'object' ? `{${k}}` : String(v);
  });
}

export interface QueueInput {
  tool: Pick<ToolDef, 'name' | 'handler' | 'risk' | 'confirm_template' | 'params'>;
  args: Record<string, unknown>;
  actor: { id: string; fullName: string; role: string; airaJabatan: string | null };
  tokenName: string;
  tokenId?: string;
  channel: string | null;
  ref?: string;
  idempotencyKey?: string;
  /** Guard option that holds this call. */
  heldBy?: AiraSwitchKey;
  /** The requester runs it with one press (toolPolicy row 6), instead of somebody else's decision. */
  confirmSelf?: boolean;
  /** Own request this one takes the place of; both happen or neither. */
  replaces?: string;
  /** The person wants it a second time: an identical request does not answer for it. */
  intendedTwin?: boolean;
  now?: Date;
}

/** First lines of the notification about a request held after an uncertain call: the approver may decide in Telegram, without the details page. */
const HELD_NOTICE = 'Hasil panggilan AIRA sebelumnya ke tool ini belum pasti. Sebelum menyetujui, cek apakah transaksinya sudah tercatat.\n\n';

/**
 * What the private Telegram chat of the person gets about a request that waits for their own press: what
 * it does, and the Jalankan button. Without the button when the value is unknown (read it on the screen
 * first) or their role cannot press.
 */
async function ownRunMessage(requestId: string, digest: RequestDigest, role: string, link: string | null): Promise<{ message: string; runRequestId?: string }> {
  const button = digest.amountState !== 'tidak_diketahui' && (await canRunOwnRequests(role));
  const press = button ? 'Tekan Jalankan di bawah ini, atau' : 'Tekan Jalankan';
  const footer = `\nBelum ada yang tercatat. ${press} di menu Persetujuan, dalam ${CONFIRM_SELF_HOURS} jam.${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`;
  return {
    message: [`AIRA menyiapkan: ${digest.summary.judul}`, messageLines(digest, { withParts: true }), footer].filter(Boolean).join('\n'),
    ...(button ? { runRequestId: requestId } : {}),
  };
}

export interface QueuedCall {
  approvalId: string;
  confirm: string;
  /** Guard option that made it wait for a person's decision, also when an earlier request answers. */
  heldBy?: AiraSwitchKey;
  /** Set when the requester runs it: until when. */
  expiresAt?: Date;
  /** Until when somebody else can decide it. */
  waitsUntil?: string;
  /** When the identical request was made that answers for this call: nothing new was made. */
  sameAs?: Date;
  /** That identical request already ran, although it waits: what the agent hears about it. */
  sameRan?: string;
  /** When an identical request was made that has been approved since. */
  approvedTwin?: Date;
  /** An identical request that nobody can approve now, so it did not answer for this call. */
  heldTwin?: { id: string; at: Date };
}

export async function queueToolCall(input: QueueInput): Promise<QueuedCall> {
  const now = input.now ?? new Date();
  const digest = await describeRequest(input.tool, input.args, input.actor);
  const { amount, amountState, contentHash, fixedContent, summary } = digest;
  const confirm = summary.judul;
  const documentType = `${AI_TOOL_DOC_PREFIX}${input.tool.name}`;
  // A rule leaves it to a role the requester does not have: their own press would be refused, so that role decides.
  const toOtherRole = !!input.confirmSelf && !!(await otherRequiredRole(prisma, { documentType, amount, amountState, requiredRole: null }, input.actor.role));
  const heldBy = input.heldBy ?? (toOtherRole ? 'konfirmasi_sendiri' : undefined);
  const expiresAt = input.confirmSelf && !toOtherRole ? new Date(now.getTime() + CONFIRM_SELF_HOURS * 3_600_000) : undefined;
  const payload: QueuedToolPayload = {
    tool: input.tool.name,
    args: input.args,
    handler: input.tool.handler,
    toolShape: toolShape(input.tool),
    risk: input.tool.risk,
    confirm,
    summary,
    ...(fixedContent ? { fixedContent } : {}),
    actor: { userId: input.actor.id, name: input.actor.fullName, role: input.actor.role, jabatan: input.actor.airaJabatan },
    via: 'mcp',
    tokenName: input.tokenName,
    channel: input.channel,
    ...(input.ref ? { ref: input.ref } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(heldBy ? { [HUMAN_ONLY_FIELD]: heldBy } : {}),
    ...(expiresAt ? {} : { expiresAt: waitsUntil(now) }),
  };
  const session: RequestSession = {
    userId: input.actor.id, role: input.actor.role, via: 'mcp', mcpTokenId: input.tokenId, mcpTool: input.tool.name,
    mcpChannel: input.channel ?? undefined, mcpRef: input.ref?.slice(0, 200),
  };
  const { replaces } = input;
  const mayRepeat = !input.intendedTwin && !expiresAt;
  const held = mayRepeat ? await findHeldRequests({ requestedBy: input.actor.id, documentType, tokenId: input.tokenId, now }) : [];
  const { req, twin, heldTwin } = await prisma.$transaction(async (tx) => {
    // One that waits for the person's own press is only warned about (retry.warningFor).
    const { twin: found, heldTwin } = mayRepeat ? await findTwinInTx(tx, {
      requestedBy: input.actor.id, documentType, args: input.args, scheduledBy: await scheduleMaker(tx, session), replaces, held, heldBy, now,
      stillValid: (request) => sameContent(request, input.tool.name, digest),
    }) : { twin: null, heldTwin: null };
    const answers = !!found && found.status !== 'Approved';
    if (replaces) await closeReplacedInTx(tx, session, replaces, { resent: answers });
    if (answers) {
      // Refused at the limit of batas_pending like any other call: nothing about that option changes.
      await requestOriginInTx(tx, session, input.actor.id);
      return { req: null, twin: found, heldTwin };
    }
    const made = await tx.approvalRequest.create({
      data: {
        documentType,
        amount,
        amountState,
        contentHash,
        payload: payload as unknown as Prisma.InputJsonValue,
        status: 'Pending',
        requestedBy: input.actor.id,
        requiredRole: await snapshotRequiredRoleInTx(tx, documentType, amount, amountState),
        notes: confirm || null,
        ...(expiresAt ? { confirmMode: CONFIRM_SELF, expiresAt } : {}),
        ...(await requestOriginInTx(tx, session, input.actor.id)),
      },
    });
    return { req: made, twin: found, heldTwin };
  });
  if (!req) {
    const { [HUMAN_ONLY_FIELD]: waitsFor, expiresAt: end, confirm: asked } = twin!.payload as unknown as QueuedToolPayload;
    const ran = await runOfWaiting(twin!);
    return { approvalId: twin!.id, confirm: asked, heldBy: waitsFor, waitsUntil: end, sameAs: twin!.createdAt, ...(ran ? { sameRan: ran.closed.message } : {}) };
  }
  const link = approvalsLink(req.id);
  if (expiresAt) {
    // A type of its own, so Telegram adds no Setuju button.
    await notifyUsers(prisma, {
      userIds: [input.actor.id],
      type: 'approval_confirm',
      title: 'Permintaan AIRA menunggu Anda',
      message: `AIRA menyiapkan ${input.tool.name}. Tekan Jalankan di menu Persetujuan dalam ${CONFIRM_SELF_HOURS} jam; belum ada yang tercatat.${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`,
      metadata: { kind: 'approval', requestId: req.id, documentType },
      privateChat: await ownRunMessage(req.id, digest, input.actor.role, link),
    });
    return { approvalId: req.id, confirm, expiresAt };
  }
  const asked = `${heldBy === 'tahan_sesudah_tak_pasti' ? HELD_NOTICE : ''}${input.actor.fullName} (via AIRA/${input.channel ?? 'mcp'}) meminta: ${confirm || input.tool.name}`;
  const footer = link ? `\n\n🔗 Buka & proses: ${link}` : '';
  await notifyApprovers(req, {
    alone: heldBy === 'tahan_sesudah_tak_pasti', // its warning is only in this notice
    title: '🔔 Persetujuan: Permintaan AIRA',
    message: `${[asked, messageLines(digest)].filter(Boolean).join('\n')}${footer}`,
    groupMessage: `${asked}${footer}`,
  });
  return { approvalId: req.id, confirm, ...(heldBy ? { heldBy } : {}), waitsUntil: payload.expiresAt, ...(twin ? { approvedTwin: twin.createdAt } : {}), ...(heldTwin ? { heldTwin: { id: heldTwin.id, at: heldTwin.createdAt } } : {}) };
}

const heldAfterUncertain = (heldBy: AiraSwitchKey): string => `Belum dijalankan: Admin menyalakan pengaman "${AIRA_SWITCHES[heldBy].name}", dan panggilan sebelumnya ke tool ini hasilnya belum pasti. `
  + 'Permintaan ini menunggu persetujuan orang di Entaris (menu Persetujuan) dan tidak bisa diputus lewat AIRA. '
  + 'Panggilan berikutnya ke tool ini juga ditahan sampai hasil yang belum pasti itu jelas: kirim ulang panggilan itu persis sama dengan idempotencyKey-nya, atau minta orang menutupnya di Pengaturan > AIRA (MCP) > Riwayat panggilan, atau di Persetujuan bila berstatus Perlu Cek. Beri tahu pengguna.';

const heldMessage = (heldBy: AiraSwitchKey): string => (heldBy === 'konfirmasi_sendiri'
  // Also a cloud connection with that option off (toolPolicy row 5a), so the message does not name it.
  ? 'Belum dijalankan: orang lain yang memutus panggilan ini, karena datang dari chat grup atau karena aturan persetujuan meminta peran lain. '
    + 'Permintaan ini menunggu persetujuan orang di Entaris (menu Persetujuan) dan tidak bisa diputus lewat AIRA. Beri tahu pengguna.'
  : heldAfterUncertain(heldBy));

/** Answer to a call that waits for one press of the person it is for. */
function pendingOwnPress(approvalId: string, confirm: string, expiresAt: Date): AgentResult {
  const link = entarisLink(`/approvals?request=${approvalId}`);
  const structured = {
    ok: true,
    status: 'pending_approval',
    approvalId,
    confirm,
    message: `Belum dijalankan. Pengguna sendiri yang menjalankannya, dengan menekan Jalankan di Entaris: ${link}. Berlaku ${CONFIRM_SELF_HOURS} jam. `
      + 'Beri tautannya kepada pengguna. Tidak bisa dijalankan atau disetujui lewat AIRA. '
      + 'Untuk tahu hasilnya, baca appr_request_get dengan id approvalId ini. Ajukan lagi, dengan idempotencyKey baru, hanya bila di sana statusnya masih Pending dan berlaku_sampai sudah lewat.',
    konfirmasi_sendiri: true,
    jalankan_di: link,
    berlaku_sampai: expiresAt.toISOString(),
  };
  return { isError: false, structured, text: JSON.stringify(structured) };
}

/** Answer to a call that waits: for a person's decision, or for the requester's own press. */
export function pendingApproval({ approvalId, confirm, expiresAt, heldBy }: QueuedCall): AgentResult {
  if (expiresAt) return pendingOwnPress(approvalId, confirm, expiresAt);
  const structured = {
    ok: true,
    status: 'pending_approval',
    approvalId,
    confirm,
    message: heldBy ? heldMessage(heldBy) : 'Belum dijalankan. Permintaan menunggu persetujuan manusia di Entaris (menu Persetujuan). Beritahu pengguna bahwa permintaan sudah diajukan; hasilnya akan diproses setelah disetujui.',
    ...(heldBy ? { ditahan_oleh: heldBy } : {}),
  };
  return { isError: false, structured, text: JSON.stringify(structured) };
}

export interface ApprovedExecution {
  ok: boolean;
  status?: number;
  docNumber?: string;
  /** The route made this request for the document; the document does not exist yet. */
  forwardedTo?: string;
  error?: string;
  /** The handler's error `code` (e.g. PERIOD_CLOSED), when it sent one. */
  code?: string;
  /**
   * The call ended without a certain answer (timeout, abort, network, 5xx, or a claim cut off by a
   * restart): it may have been recorded, so the request goes to NeedsCheck instead of Pending.
   */
  uncertain?: boolean;
  /** Part of the request that was not carried out, for the approver and the requester. */
  notice?: string;
}

/**
 * Whether a failed handler answer leaves the outcome unknown. A 4xx is a sure refusal (nothing
 * recorded), except a 409 on this approval's key: IDEMPOTENCY_NEEDS_CHECK (the earlier run was cut
 * off by a restart) and IDEMPOTENCY_IN_FLIGHT (it still runs), either of which may commit. A 5xx
 * may come after a commit.
 */
export function isUncertainFailure(status: number, code: string | undefined): boolean {
  if (status >= 500) return true;
  return status === 409 && (code === IDEMPOTENCY_NEEDS_CHECK || code === IDEMPOTENCY_IN_FLIGHT);
}

/** Document id and number from a handler's answer (or the claim body that stored it); none for a 202, which made no document. */
export function pickRef(data: unknown): { id?: string; number?: string } {
  if (!data || typeof data !== 'object' || documentRequestOf(data)) return {};
  const o = data as Record<string, unknown>;
  const inner = (o.request && typeof o.request === 'object' ? (o.request as Record<string, unknown>) : o);
  const number = [inner.documentNumber, inner.invoiceNumber, inner.poNumber, inner.runNumber, inner.number, inner.doNumber, inner.draftNumber]
    .find((x) => typeof x === 'string') as string | undefined;
  return { id: typeof inner.id === 'string' ? inner.id : undefined, number };
}

/** Id of the document request that the route of an approved AIRA request made (202). */
export async function forwardedRequestOf(approvalId: string): Promise<string | undefined> {
  const request = await prisma.approvalRequest.findUnique({ where: { id: approvalId }, select: { payload: true } });
  return (request?.payload as QueuedToolPayload | null | undefined)?.result?.approvalId;
}

/**
 * The document number to tell whoever pressed Jalankan: also those pickRef does not read. Kept apart
 * because pickRef writes the notification about a request somebody else approved, which stays as it was.
 */
function ownRunNumber(data: unknown): string | undefined {
  const { number } = pickRef(data);
  if (number || !data || typeof data !== 'object' || documentRequestOf(data)) return number;
  const o = data as Record<string, unknown>;
  return [o.paymentNumber, o.sttNumber, o.entryNumber, o.returnNumber, o.transferNumber].find((x) => typeof x === 'string') as string | undefined;
}

/**
 * The audit row of an agent call that versions 4.2.x carried out for this approval request or call log
 * row. Those versions audit refused answers too, so only a stored 2xx status proves that it ran; rows
 * without a status prove nothing.
 */
export function findAuditedAnswer(userId: string, by: 'approvalId' | 'callId', id: string, db: Pick<Prisma.TransactionClient, 'auditLog'> = prisma): Promise<{ newValues: Prisma.JsonValue } | null> {
  return db.auditLog.findFirst({
    where: { userId, via: 'mcp', AND: [{ viaMeta: { path: [by], equals: id } }, { viaMeta: { path: ['status'], gte: 200, lt: 300 } }] },
    select: { newValues: true },
  });
}

/** The tool of a queued request sends or accepts other arguments than when it was made; nothing ran. */
export const AIRA_TOOL_CHANGED = 'AIRA_TOOL_CHANGED';

const PRIOR_RUN_UNKNOWN = 'Eksekusi sebelumnya terputus atau masih berjalan, dan mungkin sudah tercatat.';
const END_DATE_KEPT = 'Tanggal akhir template tidak diubah: permintaan lama ini mengirimnya kosong tanpa menyebutnya. Untuk menghapus tanggal akhir, ajukan lagi dengan jelas.';

/**
 * A request from before `kosongkan` (no shape) with a null end date. One version dropped such a null, the
 * next cleared the date, and neither told the approver, so the null is dropped and the answer says so.
 */
const hasUntoldClear = (payload: QueuedToolPayload): boolean => !payload.toolShape && payload.tool === 'rec_update' && payload.args?.endDate === null;

/** What an earlier run under this approval's key left: its answer, 'unknown' (still running or cut off), or null for no run. */
async function priorRun(userId: string, approvalId: string): Promise<HandlerResult | 'unknown' | null> {
  const claim = await prisma.idempotencyKey.findUnique({
    where: { userId_key: { userId, key: approvalIdempotencyKey(approvalId) } },
    select: { status: true, responseStatus: true, responseBody: true },
  });
  if (!claim) return null;
  if (claim.status !== 'done') return 'unknown';
  return { status: claim.responseStatus ?? 200, ok: true, body: claim.responseBody === null ? { kind: 'empty' } : { kind: 'json', data: claim.responseBody } };
}

/**
 * Jalankan panggilan tersimpan sebagai aktor asli. Dipanggil approvalDecision pada approve.
 * Gagal pasti (4xx / aktor tak valid / argumen) → {ok:false,error}; pemanggil mengembalikan
 * pengajuan ke Pending agar approver bisa menolak / mencoba lagi. Gagal tidak pasti (timeout,
 * abort, jaringan, 5xx, 409 IDEMPOTENCY_NEEDS_CHECK/IN_FLIGHT) → {ok:false, uncertain:true}: NeedsCheck.
 */
export async function executeApprovedToolCall(request: ApprovalRequest, deps: { call?: typeof callHandler } = {}): Promise<ApprovedExecution & { payload?: QueuedToolPayload; documentId?: string; answer?: unknown }> {
  const payload = request.payload as unknown as QueuedToolPayload | null;
  if (!payload?.tool) return { ok: false, error: 'Payload pengajuan AIRA tidak valid.' };
  const tool = getTool(payload.tool);
  if (!tool) return { ok: false, error: `Tool '${payload.tool}' sudah tidak terdaftar di registry.` };

  const actor = await prisma.user.findUnique({ where: { id: request.requestedBy }, select: { id: true, role: true, isActive: true, airaEnabled: true, fullName: true } });
  if (!actor || !actor.isActive) return { ok: false, error: 'Pengaju sudah tidak aktif; pengajuan tidak dapat dijalankan.' };
  if (!actor.airaEnabled) return { ok: false, error: `Akses AIRA untuk ${actor.fullName} sudah dicabut; pengajuan tidak dapat dijalankan.` };

  const untoldClear = hasUntoldClear(payload);
  // Run by an earlier version that lost its answer and put the request back to Pending: never a second time.
  let before: Awaited<ReturnType<typeof findAuditedAnswer>>;
  let prior: HandlerResult | null;
  try {
    before = await findAuditedAnswer(actor.id, 'approvalId', request.id);
    const changed = !!payload.toolShape && (payload.handler !== tool.handler || payload.toolShape !== toolShape(tool));
    // The route replays only the very same request, so a request that is no longer the same asks the claim itself.
    const run = !before && (changed || untoldClear) ? await priorRun(actor.id, request.id) : null;
    if (run === 'unknown') return { ok: false, uncertain: true, error: PRIOR_RUN_UNKNOWN };
    if (!before && !run && changed) {
      return { ok: false, code: AIRA_TOOL_CHANGED, error: `Tool '${tool.name}' sudah berubah sejak permintaan ini dibuat, jadi tidak dijalankan. Tolak permintaan ini dan minta pengaju mengajukan ulang.` };
    }
    if (!before && !run && await contentChanged(request, tool, payload.args ?? {})) {
      return { ok: false, status: 409, code: REQUEST_CONTENT_CHANGED, error: request.confirmMode ? OWN_REQUEST_CONTENT_CHANGED_MESSAGE : REQUEST_CONTENT_CHANGED_MESSAGE };
    }
    prior = run;
  } catch (err) {
    // Nothing was sent yet, so nothing can have been recorded.
    logger.error({ err, requestId: request.id }, 'MCP: isi pengajuan tidak terbaca; tidak dijalankan');
    return { ok: false, error: 'Isi pengajuan sedang tidak terbaca, jadi tidak dijalankan. Coba lagi sebentar.' };
  }

  const replayed = !!(before ?? prior);
  let res: HandlerResult;
  try {
    res = before ? { status: 200, ok: true, body: { kind: 'json', data: before.newValues } } : prior ?? await (deps.call ?? callHandler)({
      tool,
      args: payload.args ?? {},
      actor: { id: actor.id, role: actor.role },
      tokenName: payload.tokenName,
      tokenId: request.mcpTokenId ?? undefined,
      channel: payload.channel,
      approvalId: request.id,
      ref: payload.ref,
    });
  } catch (err) {
    logger.error({ err, requestId: request.id }, 'MCP: eksekusi pengajuan gagal (jaringan/argumen)');
    // Bad arguments fail before the request is sent; anything else (timeout, abort, network, a body
    // cut off) may have reached a handler that committed.
    return { ok: false, error: err instanceof Error ? err.message : 'Eksekusi gagal.', ...(err instanceof ArgsError ? {} : { uncertain: true }) };
  }
  const formatted = formatHandlerResult(res, 4000);
  if (!res.ok) {
    const data = res.body.kind === 'json' ? (res.body.data as { code?: unknown } | null) : null;
    const code = typeof data?.code === 'string' ? data.code : undefined;
    return {
      ok: false,
      status: res.status,
      error: String(formatted.structured.error ?? `Handler menolak (HTTP ${res.status}).`),
      ...(code ? { code } : {}),
      ...(isUncertainFailure(res.status, code) ? { uncertain: true } : {}),
    };
  }
  const answer = res.body.kind === 'json' ? res.body.data : null;
  const [ref, forwardedTo] = [pickRef(answer), documentRequestOf(answer)];
  const next: QueuedToolPayload = {
    ...payload,
    result: { status: res.status, at: new Date().toISOString(), summary: redactForStorage(formatted.structured.data), ...(forwardedTo ? { approvalId: forwardedTo } : {}) },
  };
  return {
    ok: true, status: res.status, docNumber: request.confirmMode ? ownRunNumber(answer) : ref.number, documentId: ref.id, forwardedTo, payload: next, answer,
    ...(untoldClear && !replayed ? { notice: END_DATE_KEPT } : {}),
  };
}
