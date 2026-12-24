// Antrian persetujuan untuk tool write/critical: panggilan TIDAK dijalankan, disimpan sebagai
// ApprovalRequest `ai_tool:<nama>`. Saat manusia menyetujui (services/approvalDecision.ts),
// panggilan yang sama dijalankan lewat handler internal sebagai AKTOR ASLI. Ditolak = tak ada efek.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { getTool } from '../ai/registry';
import type { ToolDef } from '../ai/types';
import { approvalsLink } from '../services/approvalGate';
import { closeReplacedInTx } from '../services/approvalWithdraw';
import { AIRA_SWITCHES, type AiraSwitchKey } from '../services/airaSwitches';
import { HUMAN_ONLY_FIELD, snapshotRequiredRoleInTx } from '../services/approvalAuthority';
import { requestOriginInTx, scheduleMaker, type RequestSession } from '../services/approvalOrigin';
import { notifyApprovers } from '../services/approvalNotice';
import { redactSecrets } from '../utils/redact';
import { ArgsError, callHandler, type HandlerResult } from './execute';
import { IDEMPOTENCY_IN_FLIGHT, IDEMPOTENCY_NEEDS_CHECK } from '../middleware/idempotency';
import { findTwinInTx, waitsUntil } from './requestAge';
import { documentRequestOf, formatHandlerResult, type AgentResult } from './resultFormat';
import { AI_TOOL_DOC_PREFIX, isAiToolDocumentType } from './constants';
import { contentChanged, describeRequest, messageLines, REQUEST_CONTENT_CHANGED, REQUEST_CONTENT_CHANGED_MESSAGE, sameContent, type RequestSummary } from './requestSummary';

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
  /** When it closes without a decision (mcp/requestExpiry.ts); none on requests older than that rule. */
  expiresAt?: string;
  /** `approvalId`: the route made a request for the document instead of the document. */
  result?: { status: number; at: string; summary: unknown; approvalId?: string };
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
  tool: Pick<ToolDef, 'name' | 'handler' | 'risk' | 'params'> & { confirm_template?: string };
  args: Record<string, unknown>;
  actor: { id: string; fullName: string; role: string; airaJabatan: string | null };
  tokenName: string;
  tokenId?: string;
  channel: string | null;
  ref?: string;
  idempotencyKey?: string;
  /** Guard option that holds this call. */
  heldBy?: AiraSwitchKey;
  /** Own request this one takes the place of; both happen or neither. */
  replaces?: string;
  /** The person wants it a second time: an identical request does not answer for it. */
  intendedTwin?: boolean;
  now?: Date;
}

export interface QueuedCall {
  approvalId: string;
  confirm: string;
  /** Guard option on the request, also when an earlier one answers. */
  heldBy?: AiraSwitchKey;
  expiresAt?: string;
  /** When the identical request was made that answers for this call: nothing new was made. */
  sameAs?: Date;
  /** When an identical request was made that has been approved since. */
  approvedTwin?: Date;
}

/** First lines of the notification about a held request: the approver may decide in Telegram, without the details page. */
const HELD_NOTICE = 'Hasil panggilan AIRA sebelumnya ke tool ini belum pasti. Sebelum menyetujui, cek apakah transaksinya sudah tercatat.\n\n';

export async function queueToolCall(input: QueueInput): Promise<QueuedCall> {
  const now = input.now ?? new Date();
  const digest = await describeRequest(input.tool, input.args, input.actor);
  const { amount, amountState, contentHash, fixedContent, summary } = digest;
  const confirm = summary.judul;
  const payload: QueuedToolPayload = {
    tool: input.tool.name,
    args: input.args,
    handler: input.tool.handler,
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
    ...(input.heldBy ? { [HUMAN_ONLY_FIELD]: input.heldBy } : {}),
    expiresAt: waitsUntil(now),
  };
  const documentType = `${AI_TOOL_DOC_PREFIX}${input.tool.name}`;
  const session: RequestSession = {
    userId: input.actor.id, role: input.actor.role, via: 'mcp', mcpTokenId: input.tokenId, mcpTool: input.tool.name,
    mcpChannel: input.channel ?? undefined, mcpRef: input.ref?.slice(0, 200),
  };
  const { replaces } = input;
  const { req, twin } = await prisma.$transaction(async (tx) => {
    const twin = input.intendedTwin ? null : await findTwinInTx(tx, {
      requestedBy: input.actor.id, documentType, args: input.args, scheduledBy: await scheduleMaker(tx, session), replaces, heldBy: input.heldBy, now,
    });
    const found = twin?.status === 'Pending' && !sameContent(twin, input.tool.name, digest) ? null : twin;
    const answers = !!found && found.status !== 'Approved';
    if (replaces) await closeReplacedInTx(tx, session, replaces, { resent: answers });
    if (answers) {
      // Refused at the limit of batas_pending like any other call: nothing about that option changes.
      await requestOriginInTx(tx, session, input.actor.id);
      return { req: null, twin: found };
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
        requiredRole: await snapshotRequiredRoleInTx(tx, documentType, amount),
        notes: confirm || null,
        ...(await requestOriginInTx(tx, session, input.actor.id)),
      },
    });
    return { req: made, twin: found };
  });
  if (!req) {
    const { [HUMAN_ONLY_FIELD]: heldBy, expiresAt, confirm: asked } = twin!.payload as unknown as QueuedToolPayload;
    return { approvalId: twin!.id, confirm: asked, heldBy, expiresAt, sameAs: twin!.createdAt };
  }
  const link = approvalsLink(req.id);
  const asked = `${input.heldBy ? HELD_NOTICE : ''}${input.actor.fullName} (via AIRA/${input.channel ?? 'mcp'}) meminta: ${confirm || input.tool.name}`;
  const footer = link ? `\n\n🔗 Buka & proses: ${link}` : '';
  await notifyApprovers(req, {
    alone: !!input.heldBy, // its warning is only in this notice
    title: '🔔 Persetujuan: Permintaan AIRA',
    message: `${[asked, messageLines(digest)].filter(Boolean).join('\n')}${footer}`,
    groupMessage: `${asked}${footer}`,
  });
  return { approvalId: req.id, confirm, heldBy: input.heldBy, expiresAt: payload.expiresAt, ...(twin ? { approvedTwin: twin.createdAt } : {}) };
}

const heldMessage = (heldBy: AiraSwitchKey): string => `Belum dijalankan: Admin menyalakan pengaman "${AIRA_SWITCHES[heldBy].name}", dan panggilan sebelumnya ke tool ini hasilnya belum pasti. `
  + 'Permintaan ini menunggu persetujuan orang di Entaris (menu Persetujuan) dan tidak bisa diputus lewat AIRA. '
  + 'Panggilan berikutnya ke tool ini juga ditahan sampai hasil yang belum pasti itu jelas: kirim ulang panggilan itu persis sama dengan idempotencyKey-nya, atau minta orang menutupnya di Pengaturan > AIRA (MCP) > Riwayat panggilan. Beri tahu pengguna.';

/** Answer to a call that waits for a person; `heldBy` when a guard option made it wait. */
export function pendingApproval(approvalId: string, confirm: string, heldBy?: AiraSwitchKey): AgentResult {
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

/**
 * The audit row of an agent call that versions 4.2.x carried out for this approval request or call log
 * row. Those versions audit refused answers too, so only a stored 2xx status proves that it ran; rows
 * without a status prove nothing.
 */
export function findAuditedAnswer(userId: string, by: 'approvalId' | 'callId', id: string): Promise<{ newValues: Prisma.JsonValue } | null> {
  return prisma.auditLog.findFirst({
    where: { userId, via: 'mcp', AND: [{ viaMeta: { path: [by], equals: id } }, { viaMeta: { path: ['status'], gte: 200, lt: 300 } }] },
    select: { newValues: true },
  });
}

/**
 * Jalankan panggilan tersimpan sebagai aktor asli. Dipanggil approvalDecision pada approve.
 * Gagal pasti (4xx / aktor tak valid / argumen) → {ok:false,error}; pemanggil mengembalikan
 * pengajuan ke Pending agar approver bisa menolak / mencoba lagi. Gagal tidak pasti (timeout,
 * abort, jaringan, 5xx, 409 IDEMPOTENCY_NEEDS_CHECK/IN_FLIGHT) → {ok:false, uncertain:true}: NeedsCheck.
 */
export async function executeApprovedToolCall(request: ApprovalRequest, deps: { call?: typeof callHandler } = {}): Promise<ApprovedExecution & { payload?: QueuedToolPayload; documentId?: string }> {
  const payload = request.payload as unknown as QueuedToolPayload | null;
  if (!payload?.tool) return { ok: false, error: 'Payload pengajuan AIRA tidak valid.' };
  const tool = getTool(payload.tool);
  if (!tool) return { ok: false, error: `Tool '${payload.tool}' sudah tidak terdaftar di registry.` };

  const actor = await prisma.user.findUnique({ where: { id: request.requestedBy }, select: { id: true, role: true, isActive: true, airaEnabled: true, fullName: true } });
  if (!actor || !actor.isActive) return { ok: false, error: 'Pengaju sudah tidak aktif; pengajuan tidak dapat dijalankan.' };
  if (!actor.airaEnabled) return { ok: false, error: `Akses AIRA untuk ${actor.fullName} sudah dicabut; pengajuan tidak dapat dijalankan.` };

  // Run by an earlier version that lost its answer and put the request back to Pending: never a second time.
  let before: Awaited<ReturnType<typeof findAuditedAnswer>>;
  try {
    before = await findAuditedAnswer(actor.id, 'approvalId', request.id);
    if (!before && await contentChanged(request, tool, payload.args ?? {})) return { ok: false, status: 409, code: REQUEST_CONTENT_CHANGED, error: REQUEST_CONTENT_CHANGED_MESSAGE };
  } catch (err) {
    // Nothing was sent yet, so nothing can have been recorded.
    logger.error({ err, requestId: request.id }, 'MCP: isi pengajuan tidak terbaca; tidak dijalankan');
    return { ok: false, error: 'Isi pengajuan sedang tidak terbaca, jadi tidak dijalankan. Coba lagi sebentar.' };
  }

  let res: HandlerResult;
  try {
    res = before ? { status: 200, ok: true, body: { kind: 'json', data: before.newValues } } : await (deps.call ?? callHandler)({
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
    result: { status: res.status, at: new Date().toISOString(), summary: redactSecrets(formatted.structured.data), ...(forwardedTo ? { approvalId: forwardedTo } : {}) },
  };
  return { ok: true, status: res.status, docNumber: ref.number, documentId: ref.id, forwardedTo, payload: next };
}
