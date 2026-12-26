// Orkestrasi satu tools/call: meta tool → atau tool domain (kebijakan tier → RBAC → idempotensi →
// eksekusi langsung / antrian approval) → catat riwayat. Selalu mengembalikan CallToolResult
// (kegagalan = isError dengan teks Indonesia), tidak pernah melempar ke transport.

import type { McpCallLog, McpToken, Prisma } from '@prisma/client';
import { logger } from '../lib/logger';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { getTool } from '../ai/registry';
import { ignoredArgs, LAYER_ARGS, unknownArgs, type IgnoredArg } from './args';
import { emitCall } from './callBus';
import { buildCard, type CardHint } from './cards';
import { buildIdentityBlock, neutralizeUserText, type IdentityChannel } from '../ai/identityBlock';
import {
  claimIdempotency, findEarlierCalls, finishClaimed, hashArgs, markChecked, openCall, PROCESS_LOST, recordCall, recordFacts, releaseClaim, routeKeyOf,
  type CallDecision, type EarlierCalls, type IdempotencyClaim,
} from './callLog';
import type { ActorContext } from './context';
import { callHandler, ArgsError, missingRequired, validateArgs } from './execute';
import { GROUP_NOTE, GROUP_TOOL_NAMES, groupAnswer, groupArgsProblem } from './groupAnswer';
import { findBadIds, formatBadIds, isEntityId } from './idShape';
import { findMissingIds, formatMissingIds } from './idExists';
import { cariTool, dokumenTool, isMetaTool, whoami, type MetaResult } from './meta';
import { nextStepsFor } from './nextSteps';
import { ownPressAnswer } from './ownPressAnswer';
import { IDEMPOTENT_REPLAY } from './resentCalls';
import { effectiveUserTier } from './policy';
import { closedAsRecorded, postedFacts, type PostedFacts } from './postedFacts';
import { buildPreview } from './preview';
import { isUncertainFailure, pendingApproval, queueToolCall, forwardedRequestOf } from './queue';
import { requestNow } from './requestFate';
import { formatHandlerResult, type AgentResult, rowsIn } from './resultFormat';
import { neutralizeDeep } from './resultSource';
import { isEmptied, RESULT_KEPT_DAYS } from './callRetention';
import { APPROVAL_LIST_TOOL, checkedWarning, fateOf, heldResult, heldTwinWarning, MAY_STILL_RUN, needsCheckResult, readToolFor, settleRecorded, warningFor, approvedTwinWarning, replacedBy, sameRequestMessage } from './retry';
import { allowedToolsFor, asksDocumentApproval, decideCall, describedToolsFor, isGroupLimited, loadActiveTools, type CallVerdict, type ToolEntry } from './toolAccess';
import { closeBeforeRun, reopenAfterRefusal, replaceLate } from './replaceCall';
import { takesReplaces } from './schema';
import type { HumanOnlyLock } from './toolPolicy';
import { AIRA_SWITCHES } from '../services/airaSwitches';
import { entarisLink } from '../services/approvalGate';
import { readerLanguage } from '../services/companyLanguage';
import { businessDayOf } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { redactForStorage } from '../utils/redact';
import { HUMAN_ONLY } from './constants';

export interface CallContext {
  token: McpToken;
  actor: ActorContext;
  clientIp?: string;
  /** The router could not read the options that apply to the request as a whole, so none of its writes may run. */
  guardsUnreadable?: boolean;
}

interface Outcome {
  result: AgentResult;
  decision: CallDecision;
  httpStatus?: number;
  approvalId?: string;
  error?: string;
  card?: CardHint;
  /** Document a successful write recorded (call history, daily summary). */
  facts?: PostedFacts;
  /** Rows a read tool handed to the agent. */
  rowCount?: number;
  /** For `peringatan`. */
  warning?: string;
  /** id baris mcp_call_logs bila sudah ditulis runDomainTool. */
  logId?: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function errorResult(message: string, extra: Record<string, unknown> = {}): AgentResult {
  return { isError: true, structured: { ok: false, error: message, ...extra }, text: message };
}

function toCallToolResult(r: AgentResult): CallToolResult {
  return { content: [{ type: 'text', text: r.text }], structuredContent: r.structured, isError: r.isError };
}

const isUsableKey = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 100;

/**
 * Arguments of a tool in panggil_tool; those about the call itself also count beside `args`. A key there
 * that cannot be used is ignored, as before it counted: some engines fill unused fields with null.
 */
function innerArgs(outer: Record<string, unknown>): Record<string, unknown> {
  const { idempotencyKey, sudahDicek, menggantikan, memangKembar } = outer;
  const aboutCall = Object.fromEntries(Object.entries({ sudahDicek, menggantikan, memangKembar }).filter(([, v]) => v !== undefined));
  return { ...(isUsableKey(idempotencyKey) ? { idempotencyKey } : {}), ...aboutCall, ...(isPlainObject(outer.args) ? outer.args : {}) };
}

/** The arguments without those about the call itself, as runDomainTool hashes them: a later identical call must find this one. */
const withoutRetryArgs = (args: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(args).filter(([k]) => !LAYER_ARGS.has(k)));

/** The result as the agent may read it: text from the data cannot pose as an identity block or turn marker. */
function neutralized(r: AgentResult): AgentResult {
  const structured = neutralizeDeep(r.structured) as Record<string, unknown>;
  return { isError: r.isError, structured, text: r.isError ? neutralizeUserText(r.text) : JSON.stringify(structured) };
}

const ignoredText = (list: IgnoredArg[]) => list.map((a) => `${a.nama}: ${a.keterangan}`).join(' ');

/** Without this an agent may send a posted transaction again with the name corrected. */
const DO_NOT_RESEND = 'Panggilan ini sudah diproses tanpa argumen yang tidak dikenal itu. Jangan mengirimnya ulang: lengkapi datanya lewat tool ubah, atau beri tahu pengguna.';

/** Tells the agent which of its arguments did nothing. A refusal by level, right or option says only that. */
function withIgnored(out: Outcome, tool: string, args: Record<string, unknown>, { preview = false } = {}): Outcome {
  const def = out.decision === 'denied' ? undefined : getTool(tool);
  const unknown = def ? unknownArgs(def, args) : [];
  const ignored = def ? ignoredArgs(def, args, unknown) : [];
  if (!def || !ignored.length) return out;
  const written = !preview && !out.result.isError && def.risk !== 'read' && unknown.length > 0;
  const result = withFields(out.result, { argumen_diabaikan: ignored, ...(written ? { petunjuk_argumen: DO_NOT_RESEND } : {}) });
  return { ...out, result: out.result.isError ? { ...result, text: `${out.result.text} Argumen diabaikan: ${ignoredText(ignored)}` } : result };
}

const fromMeta = (m: MetaResult): AgentResult => ({ isError: m.isError, structured: m.structured, text: JSON.stringify(m.structured) });

export async function handleToolCall(ctx: CallContext, name: string, rawArgs: unknown): Promise<CallToolResult> {
  const started = Date.now();
  let toolName = name;
  let args = isPlainObject(rawArgs) ? rawArgs : {};
  let risk = 'read';
  let out: Outcome;
  const ref = ctx.actor.ref;
  if (ref) emitCall({ phase: 'start', ref, actorUserId: ctx.actor.id, tool: (name === 'panggil_tool' || name === 'baca_tool') && typeof args.tool === 'string' ? args.tool : name });

  try {
    // Mode ringkas: panggil_tool dan baca_tool membungkus tool domain; riwayat dicatat atas nama tool dalam.
    if (name === 'panggil_tool' || name === 'baca_tool') {
      const inner = typeof args.tool === 'string' ? args.tool : '';
      if (!inner || isMetaTool(inner)) {
        out = { result: errorResult(inner ? `'${inner}' dipanggil langsung, bukan lewat ${name}.` : 'Argumen tool wajib diisi.'), decision: 'denied' };
        toolName = name;
      } else {
        toolName = inner;
        args = innerArgs(args);
        const r = await runDomainTool(ctx, toolName, args, name === 'baca_tool');
        out = withIgnored(r.outcome, toolName, args);
        risk = r.risk;
      }
    } else if (name === 'pratinjau_tool') {
      // Dicatat atas nama pratinjau_tool (risk read): tidak ada yang dijalankan.
      out = await previewDomainTool(ctx, args);
    } else if (isMetaTool(name)) {
      out = { result: await runMeta(ctx, name, args), decision: 'allowed' };
    } else {
      const r = await runDomainTool(ctx, name, args);
      out = withIgnored(r.outcome, name, args);
      risk = r.risk;
    }
  } catch (err) {
    logger.error({ err, tool: toolName }, 'MCP: tools/call gagal tak terduga');
    out = { result: errorResult('Terjadi kesalahan internal saat memproses tool. Coba lagi; bila berulang hubungi admin.'), decision: 'error', error: err instanceof Error ? err.message : String(err) };
  }

  // Baris yang sudah ditulis runDomainTool tidak diduplikasi.
  let callId: string | undefined = out.logId;
  if (!callId) {
    callId = await recordCall({
      tokenId: ctx.token.id,
      actorUserId: ctx.actor.id,
      channel: ctx.actor.channel,
      tool: toolName,
      risk,
      argsHash: hashArgs(withoutRetryArgs(args)),
      decision: out.decision,
      httpStatus: out.httpStatus,
      durationMs: Date.now() - started,
      approvalId: out.approvalId,
      error: out.error,
      ref,
      card: out.card as unknown as Prisma.InputJsonValue | undefined,
      clientIp: ctx.clientIp,
      rowCount: out.rowCount,
    });
  }
  if (callId && out.facts) await recordFacts({ id: callId }, out.facts);
  if (ref) {
    emitCall({
      phase: 'end', ref, actorUserId: ctx.actor.id, tool: toolName, risk, decision: out.decision, callId,
      durationMs: Date.now() - started, error: out.error ?? null, card: (out.card as unknown as Record<string, unknown>) ?? null,
    });
  }
  return toCallToolResult(out.result);
}

async function runMeta(ctx: CallContext, name: string, args: Record<string, unknown>): Promise<AgentResult> {
  if (name === 'dokumen_tool') {
    const { allowed, hidden } = await describedToolsFor(ctx.actor);
    return fromMeta(dokumenTool(args, allowed, hidden));
  }
  const allowed = await allowedToolsFor(ctx.actor);
  if (name === 'cari_tool') return fromMeta(cariTool(allowed, args));
  const channel: IdentityChannel = ctx.actor.channel ?? 'cli';
  const { groupFloor, maxTier, toolsets } = ctx.actor;
  const identity = await buildIdentityBlock(ctx.actor.id, { channel, groupFloor, maxTier, toolsets }).catch(() => null);
  return fromMeta(whoami(ctx.actor, ctx.token.name, allowed, identity?.text, await isGroupLimited(ctx.actor)));
}

interface CheckedCall {
  entry: ToolEntry;
  verdict: Extract<CallVerdict, { keyRequired: boolean }>;
  args: Record<string, unknown>;
  idempotencyKey?: string;
  /** The agent says it checked the data of an earlier uncertain call. */
  checked: boolean;
  /** `menggantikan`: the person's own request this call takes the place of. */
  replaces?: string;
  /** `memangKembar`: an identical request on purpose. */
  intendedTwin: boolean;
}

/** Refusal of something an option of the Admin leaves to people, with the screen where they do it. */
function humanOnlyOutcome({ option, screen }: HumanOnlyLock): Outcome {
  const link = entarisLink(screen);
  const message = `Tidak dijalankan: Admin menyalakan pengaman "${AIRA_SWITCHES[option].name}". Ini hanya dilakukan orang di layar Entaris: ${link}. Beri tahu pengguna, dan jangan mencoba jalan lain.`;
  return { result: errorResult(message, { code: HUMAN_ONLY, layar: link }), decision: 'denied', httpStatus: 403, error: 'human_only' };
}

/** Refusal of a tool that `grup_ringkas` keeps out of group chats. */
function groupOutcome(name: string): Outcome {
  const message = `Tidak dijalankan: Admin menyalakan pengaman "${AIRA_SWITCHES.grup_ringkas.name}", jadi '${name}' tidak tersedia di chat grup. Yang bisa di sini: ${GROUP_TOOL_NAMES.join(', ')}. Minta pengguna melanjutkan di chat pribadi.`;
  return { result: errorResult(message, { code: 'GROUP_LIMITED' }), decision: 'denied', httpStatus: 403, error: 'group_limited' };
}

/** Refusal of a tool set to must_approve whose answer (a link) an approval cannot hand to the agent. */
function notDeliverableOutcome(name: string): Outcome {
  const message = `Tidak dijalankan: Admin menyetel tool '${name}' ke wajib disetujui, dan tautannya tidak bisa dikirim sesudah disetujui. Tidak ada permintaan yang dibuat. Minta pengguna mengunggah berkasnya di layar Entaris.`;
  return { result: errorResult(message, { code: 'UPLOAD_LINK_NOT_DELIVERABLE' }), decision: 'denied', httpStatus: 403, error: 'answer_not_deliverable' };
}

/** Tool aktif, tier + RBAC, argumen wajib dan valid: sama untuk panggilan dan pratinjau. */
async function checkDomainCall(
  ctx: CallContext,
  name: string,
  rawArgs: Record<string, unknown>,
  readOnly = false,
): Promise<{ ok: true; call: CheckedCall } | { ok: false; risk: string; outcome: Outcome }> {
  const entry = (await loadActiveTools()).find((e) => e.tool.name === name);
  if (!entry) {
    return {
      ok: false,
      risk: 'read',
      outcome: { result: errorResult(`Tool '${name}' tidak tersedia (tidak terdaftar, dinonaktifkan, atau termasuk denylist). Gunakan cari_tool.`), decision: 'denied', error: 'tool_not_available' },
    };
  }
  const { tool } = entry;
  if (readOnly && tool.risk !== 'read') {
    const message = `Tidak dijalankan: '${name}' mengubah data (${tool.risk}), sedangkan baca_tool hanya menjalankan tool baca. Panggil lewat panggil_tool.`;
    return { ok: false, risk: tool.risk, outcome: { result: errorResult(message, { code: 'READ_TOOL_ONLY' }), decision: 'denied', error: 'read_tool_only' } };
  }
  const verdict = await decideCall(entry, ctx.actor, rawArgs, ctx.guardsUnreadable);
  if (verdict.decision === 'deny') {
    if (verdict.reason === 'unknown_args') {
      const message = `Tidak dijalankan: Admin menyalakan pengaman "${AIRA_SWITCHES.argumen_ketat.name}". Perbaiki namanya, lalu kirim lagi. ${ignoredText(verdict.unknown)}`;
      return { ok: false, risk: tool.risk, outcome: { result: errorResult(message, { code: 'UNKNOWN_ARGUMENT' }), decision: 'denied', httpStatus: 400, error: 'unknown_argument' } };
    }
    if (verdict.reason === 'human_only') return { ok: false, risk: tool.risk, outcome: humanOnlyOutcome(verdict.lock) };
    if (verdict.reason === 'group') return { ok: false, risk: tool.risk, outcome: groupOutcome(name) };
    if (verdict.reason === 'answer_not_deliverable') return { ok: false, risk: tool.risk, outcome: notDeliverableOutcome(name) };
    const { airaTier, groupFloor, maxTier, toolsets = [] } = ctx.actor;
    const byToken = airaTier !== 'read' && maxTier === 'read' ? ', dibatasi oleh token ini' : '';
    const msg = verdict.reason === 'tier'
      ? `Level akses AIRA Anda (${effectiveUserTier(airaTier, groupFloor, maxTier)}${byToken}) hanya mengizinkan tool baca. Tool '${name}' bersifat ${tool.risk}.`
      : verdict.reason === 'toolset'
        ? `Token ini hanya boleh memakai toolset ${toolsets.join(', ')}. Tool '${name}' ada di toolset ${tool.toolset ?? 'lain'}. Beri tahu pengguna; Admin bisa mengubah batas token di Pengaturan > AIRA (MCP).`
        : `Akses ditolak: peran ${ctx.actor.role} tidak memiliki izin untuk '${name}' (modul ${tool.module}).`;
    return { ok: false, risk: tool.risk, outcome: { result: errorResult(msg), decision: 'denied', error: verdict.reason } };
  }
  if (verdict.decision === 'retry') {
    return { ok: false, risk: tool.risk, outcome: { result: errorResult('Tidak dijalankan: pilihan pengaman AIRA sedang tidak terbaca. Coba lagi sebentar; bila berulang hubungi admin.'), decision: 'error', httpStatus: 503, error: 'guards_unreadable' } };
  }

  const { idempotencyKey, sudahDicek, menggantikan, memangKembar, ...args } = rawArgs;
  if (idempotencyKey !== undefined && !isUsableKey(idempotencyKey)) {
    return { ok: false, risk: tool.risk, outcome: { result: errorResult('idempotencyKey harus teks 1-100 karakter.'), decision: 'error', httpStatus: 400, error: 'bad_idempotency_key' } };
  }
  const replaces = tool.risk === 'read' || menggantikan === null || menggantikan === '' ? undefined : menggantikan;
  if (replaces !== undefined && !(typeof replaces === 'string' && isEntityId(replaces))) {
    return { ok: false, risk: tool.risk, outcome: { result: errorResult('menggantikan harus approvalId permintaan Anda sendiri (lihat appr_requests_list dengan mine: true).'), decision: 'error', httpStatus: 400, error: 'bad_replaced_id' } };
  }
  if (replaces !== undefined && !takesReplaces(tool)) {
    return { ok: false, risk: tool.risk, outcome: { result: errorResult(`Tidak dijalankan: ${name} tidak menerima menggantikan, dan tidak ada permintaan yang ditutup. Kirim lagi tanpa argumen itu; permintaan sendiri yang batal ditarik dengan appr_withdraw.`), decision: 'error', httpStatus: 400, error: 'replaces_not_allowed' } };
  }
  const missing = missingRequired(tool, args);
  if (missing.length) {
    return { ok: false, risk: tool.risk, outcome: { result: errorResult(`Argumen wajib belum diisi: ${missing.join(', ')}. Lihat dokumen_tool(name="${name}").`), decision: 'error', httpStatus: 400, error: 'missing_args' } };
  }

  const groupProblem = verdict.brief ? groupArgsProblem(name, args) : undefined;
  const invalid = [...validateArgs(tool, args), ...(groupProblem ? [groupProblem] : [])];
  if (invalid.length) {
    return { ok: false, risk: tool.risk, outcome: { result: errorResult(`Argumen tidak valid: ${invalid.join('; ')}.`), decision: 'error', httpStatus: 400, error: 'invalid_args' } };
  }
  // Bentuk ID (UUID/CUID) untuk tool tulis: nama/nomor dokumen ditolak SEBELUM antrean persetujuan,
  // bukan baru gagal saat disetujui. Keberadaan di DB dicek terpisah (mcp/idExists.ts).
  const badIds = findBadIds(tool, args);
  if (badIds.length) {
    return { ok: false, risk: tool.risk, outcome: { result: errorResult(`Argumen tidak valid: ${formatBadIds(badIds)}.`), decision: 'error', httpStatus: 400, error: 'invalid_id' } };
  }
  return {
    ok: true,
    call: {
      entry, verdict, args, idempotencyKey: tool.risk === 'read' ? undefined : idempotencyKey, checked: String(sudahDicek) === 'true',
      replaces, intendedTwin: String(memangKembar) === 'true',
    },
  };
}

/** Separate from checkDomainCall: a repeated delete gets its first answer, not "ID not found". */
async function missingIdOutcome({ tool }: ToolEntry, args: Record<string, unknown>): Promise<Outcome | null> {
  const missing = await findMissingIds(tool, args);
  if (!missing.length) return null;
  return { result: errorResult(`Argumen tidak valid: ${formatMissingIds(missing)}.`), decision: 'error', httpStatus: 404, error: 'id_not_found' };
}

async function previewDomainTool(ctx: CallContext, rawArgs: Record<string, unknown>): Promise<Outcome> {
  const name = typeof rawArgs.tool === 'string' ? rawArgs.tool : '';
  if (!name || isMetaTool(name)) {
    return { result: errorResult(name ? `'${name}' bukan tool domain.` : 'Argumen tool wajib diisi.'), decision: 'denied', error: 'bad_preview_target' };
  }
  const inner = isPlainObject(rawArgs.args) ? rawArgs.args : {};
  const checked = await checkDomainCall(ctx, name, inner);
  if (!checked.ok) return withIgnored(checked.outcome, name, inner, { preview: true });
  const { entry, verdict, args } = checked.call;
  const missing = await missingIdOutcome(entry, args);
  if (missing) return withIgnored(missing, name, inner, { preview: true });
  const structured = (await buildPreview(entry.tool, verdict.awaitsDocument ? 'queue' : verdict.decision, args, { ...verdict, lang: await readerLanguage(ctx.actor.id) })) as unknown as Record<string, unknown>;
  return withIgnored({ result: neutralized({ isError: false, structured, text: '' }), decision: 'allowed' }, name, inner, { preview: true });
}

function withFields(result: AgentResult, fields: Record<string, unknown>): AgentResult {
  const structured = { ...result.structured, ...fields };
  return { ...result, structured, text: JSON.stringify(structured) };
}

const withGroupNote = (result: AgentResult): AgentResult => (result.isError ? result : withFields(result, { ringkasan_grup: GROUP_NOTE }));

/** What the history still knows of an answer whose text was removed (mcp/callRetention.ts), so the agent does not take the repeat for a new call. */
async function forgottenAnswer(row: McpCallLog): Promise<Record<string, unknown>> {
  const day = businessDayOf(row.createdAt);
  const gone = `Isi jawabannya hanya disimpan ${RESULT_KEPT_DAYS} hari; baca datanya dengan tool baca. Untuk transaksi baru pakai idempotencyKey baru.`;
  if (row.httpStatus === 202) {
    // The route made a request for approval of the document and recorded nothing.
    const approvalId = (row.decision === 'queued' && row.approvalId && (await forwardedRequestOf(row.approvalId))) || row.approvalId;
    return {
      ok: true, status: 202, data: { pendingApproval: true }, diteruskan_ke_persetujuan: true, ...(approvalId ? { approvalId } : {}),
      keterangan: `Panggilan ini pada ${day} diteruskan ke persetujuan dokumen dan tidak dijalankan lagi: datanya belum tercatat sampai permintaan itu disetujui. Periksa dengan ${APPROVAL_LIST_TOOL} apakah sudah disetujui atau ditolak. ${gone}`,
    };
  }
  if (closedAsRecorded(row) && (row.httpStatus ?? 500) >= 300) {
    return { ok: true, status: 200, data: null, keterangan: `Panggilan pada ${day} ini sudah diperiksa di Entaris dan dinyatakan sudah tercatat; tidak dijalankan lagi. ${gone}` };
  }
  const queued = row.decision === 'queued' && row.httpStatus === null; // a status = approved and carried out since
  return {
    ok: true,
    status: row.httpStatus ?? (queued ? 'pending_approval' : 200),
    data: row.docId || row.docNumber ? { id: row.docId, nomor: row.docNumber } : null,
    ...(row.approvalId ? { approvalId: row.approvalId } : {}),
    keterangan: `Panggilan ini sudah ${queued ? 'diajukan untuk disetujui' : 'dijalankan'} pada ${day} dan tidak dijalankan lagi. ${gone}`,
  };
}

/** Answer to a key that was used before. Nothing runs. */
async function answerSeenKey(ctx: CallContext, claim: Exclude<IdempotencyClaim, { kind: 'claimed' }>, { name, args, readTool, replaces }: { name: string; args: Record<string, unknown>; readTool: string; replaces?: string }): Promise<Outcome> {
  if (claim.kind === 'reused') {
    const message = 'idempotencyKey ini sudah Anda pakai untuk tool atau argumen lain. Tidak ada yang dijalankan. Pakai kunci baru untuk transaksi baru, atau kirim ulang panggilan lama persis seperti semula.';
    return { result: errorResult(message, { code: 'IDEMPOTENCY_KEY_REUSED' }), decision: 'denied', httpStatus: 409, error: 'idempotency_key_reused' };
  }
  if (claim.kind === 'inflight') {
    return { result: errorResult('Panggilan dengan idempotencyKey ini sedang diproses. Coba lagi sebentar.'), decision: 'error', httpStatus: 409, error: 'idempotency_inflight' };
  }
  let stored = isEmptied(claim.row.resultJson) ? null : claim.row.resultJson as Record<string, unknown>;
  if (claim.kind === 'unknown') {
    const fate = await fateOf(claim.row, args);
    if (fate.kind === 'running') {
      return { result: errorResult('Panggilan dengan idempotencyKey ini masih berjalan. Tunggu sebentar, lalu kirim ulang persis sama untuk mendapat hasilnya.'), decision: 'error', httpStatus: 409, error: 'idempotency_inflight' };
    }
    if (fate.kind === 'unknown') {
      if (claim.row.decision === 'inflight') await finishClaimed(claim.row.id, { decision: 'uncertain', durationMs: claim.row.durationMs, error: PROCESS_LOST });
      return { result: needsCheckResult({ error: 'Hasil panggilan ini belum pasti; tidak dijalankan lagi.', readTool, keyed: true }), decision: 'error', httpStatus: 409, error: 'needs_check' };
    }
    const { result } = await withExtras(ctx, name, args, { result: fate.result, decision: fate.decision });
    await settleRecorded(claim.row, { ...fate, result });
    stored = { ...result.structured, ...replacedBy(claim.row.resultJson) };
  }
  // Once the stored answer is gone (mcp/callRetention.ts), the request itself tells whose press it waited for.
  const mayBeOwn = stored ? stored.konfirmasi_sendiri === true : claim.row.decision === 'queued';
  let known = stored ?? { ...(await forgottenAnswer(claim.row)), ...replacedBy(claim.row.resultJson) };
  if (replaces && known.menggantikan !== replaces) {
    const first = typeof known.approvalId === 'string' ? known.approvalId : claim.row.approvalId;
    try {
      known = await replaceLate(ctx, name, { rowId: claim.row.id, stored: known, first, replaces });
    } catch (err) {
      if (!(err instanceof BusinessError)) throw err;
      const message = `${err.message} Panggilan pertama dengan idempotencyKey ini tetap berlaku${first ? ` (approvalId ${first}); bila tidak diperlukan, tarik dengan appr_withdraw` : ''}.`;
      return { result: errorResult(message, { code: err.code, ...(first ? { approvalId: first } : {}) }), decision: 'denied', httpStatus: err.status, error: err.code ?? err.message };
    }
  }
  const own = mayBeOwn && typeof known.approvalId === 'string' ? await ownPressAnswer(known.approvalId, readTool) : null;
  if (own) return withExtras(ctx, name, args, { result: own, decision: 'allowed', error: IDEMPOTENT_REPLAY });
  const now = typeof known.approvalId === 'string' && claim.row.actorUserId ? await requestNow(known.approvalId, claim.row.actorUserId) : {};
  const body = { ...known, ...now, replayed: true };
  return { result: neutralized({ isError: false, structured: body, text: '' }), decision: 'allowed', error: IDEMPOTENT_REPLAY };
}

interface LookBack {
  earlier: EarlierCalls;
  /** Warning about the calls the agent says it checked. */
  afterCheck?: string;
}

/** Earlier calls that matter to this one. With `sudahDicek` they are marked checked and hold nothing any more. */
async function lookBack(q: Parameters<typeof findEarlierCalls>[0], checked: boolean, readTool: string): Promise<LookBack> {
  let past: LookBack = { earlier: { unknown: [] } };
  try {
    past = { earlier: await findEarlierCalls(q) };
    if (checked) {
      past = { ...past, afterCheck: await checkedWarning(past.earlier.unknown, readTool) };
      await markChecked(past.earlier.unknown);
    }
  } catch (err) {
    if (q.keyed) throw err;
    // As before this lookup existed: a call without a key does not depend on the call log.
    logger.error({ err, tool: q.tool }, 'MCP: riwayat panggilan tidak terbaca; panggilan tanpa kunci tetap dijalankan');
  }
  return past;
}

type DomainRun = { outcome: Outcome; risk: string };

/** `readOnly`: the caller promised its client that nothing changes (baca_tool). */
async function runDomainTool(ctx: CallContext, name: string, rawArgs: Record<string, unknown>, readOnly = false): Promise<DomainRun> {
  const started = Date.now();
  const checked = await checkDomainCall(ctx, name, rawArgs, readOnly);
  if (!checked.ok) return { risk: checked.risk, outcome: checked.outcome };
  const { entry, args, idempotencyKey, replaces } = checked.call;
  const { tool } = entry;
  if (tool.risk === 'read') {
    return { risk: tool.risk, outcome: await withExtras(ctx, name, args, (await missingIdOutcome(entry, args)) ?? (await execute(ctx, checked.call))) };
  }

  if (checked.call.verdict.keyRequired && !idempotencyKey) {
    const message = `Tidak dijalankan: Admin menyalakan pengaman "${AIRA_SWITCHES.wajib_kunci.name}". Kirim lagi dengan idempotencyKey: teks 1-100 karakter, baru untuk tiap transaksi, dan sama persis saat mengulang panggilan yang sama.`;
    return { risk: tool.risk, outcome: { result: errorResult(message, { code: 'IDEMPOTENCY_KEY_REQUIRED' }), decision: 'denied', httpStatus: 400, error: 'idempotency_key_required' } };
  }

  const log = {
    tokenId: ctx.token.id,
    actorUserId: ctx.actor.id,
    channel: ctx.actor.channel,
    tool: name,
    risk: tool.risk,
    argsHash: hashArgs(args),
    durationMs: 0,
    ref: ctx.actor.ref ?? null,
    clientIp: ctx.clientIp,
  };
  // What such a route records first is a request for approval, not the document.
  const documentRequest = await asksDocumentApproval(ctx.actor.role, name);
  const readTool = documentRequest ? APPROVAL_LIST_TOOL : readToolFor(tool);
  let rowId: string | undefined;
  if (idempotencyKey) {
    const claim = await claimIdempotency({ ...log, decision: 'inflight', idempotencyKey, ...(replaces ? { resultJson: { menggantikan: replaces } } : {}) });
    if (claim.kind !== 'claimed') return { risk: tool.risk, outcome: await answerSeenKey(ctx, claim, { name, args, readTool, replaces }) };
    rowId = claim.logId;
  }

  const finish = async (raw: Outcome): Promise<DomainRun> => {
    const o = await withExtras(ctx, name, args, raw);
    if (rowId && idempotencyKey && o.result.isError && o.decision !== 'uncertain') {
      // Penolakan pasti: lepas klaim, catat sebagai baris biasa.
      await releaseClaim(rowId);
      return { outcome: o, risk: tool.risk };
    }
    if (rowId) {
      await finishClaimed(rowId, {
        decision: o.decision, httpStatus: o.httpStatus, durationMs: Date.now() - started, approvalId: o.approvalId, error: o.error,
        ...(idempotencyKey ? { resultJson: redactForStorage(o.result.structured) as never } : {}),
        card: o.card as never,
      });
    }
    return { outcome: { ...o, logId: rowId }, risk: tool.risk };
  };

  let past: LookBack;
  try {
    past = await lookBack({ actorUserId: ctx.actor.id, tool: name, argsHash: log.argsHash, keyed: !!idempotencyKey, excludeId: rowId }, checked.call.checked, readTool);
    if (!checked.call.checked && past.earlier.unknown.length) {
      return await finish({ result: await heldResult(past.earlier.unknown[0], args, readTool, !!idempotencyKey), decision: 'error', httpStatus: 409, error: 'needs_check' });
    }
    const missing = await missingIdOutcome(entry, args);
    if (missing) return await finish(missing);
  } catch (err) {
    if (rowId) await releaseClaim(rowId); // nothing ran yet
    throw err;
  }

  if (!rowId && checked.call.verdict.decision === 'execute') rowId = await openCall({ ...log, decision: 'inflight' });
  const routeKey = rowId && routeKeyOf({ id: rowId, actorUserId: ctx.actor.id, idempotencyKey: idempotencyKey ?? null });
  const outcome = await execute(ctx, checked.call, { callId: rowId, routeKey, readTool, documentRequest });
  const peringatan = outcome.result.isError ? undefined : [past.afterCheck, warningFor(past.earlier, readTool), outcome.warning].filter(Boolean).join(' ');
  return finish(peringatan ? { ...outcome, result: withFields(outcome.result, { peringatan }) } : outcome);
}

/** The outcome as the agent may read it; an answer that is not a refusal also gets its card and `langkah_berikutnya`. */
async function withExtras(ctx: CallContext, name: string, args: Record<string, unknown>, o: Outcome): Promise<Outcome> {
  const result = neutralized(o.result);
  if (result.isError) return { ...o, result };
  const card = buildCard(name, result.structured);
  const steps = await nextStepsFor({ actor: ctx.actor, tool: name, args, answer: result.structured });
  const fields = { ...(card ? { card } : {}), ...(steps.length ? { langkah_berikutnya: steps } : {}) };
  return { ...o, ...(card ? { card } : {}), result: Object.keys(fields).length ? withFields(result, fields) : result };
}

const CLOSED_ALREADY = 'Permintaan lama yang digantikan sudah ditarik. Perbaiki panggilan ini lalu kirim lagi.';

interface RunOptions {
  callId?: string;
  routeKey?: string;
  readTool?: string;
  /** The route makes a request for the document, and closes the replaced one in the same transaction. */
  documentRequest?: boolean;
}

/** Queues the call or runs its route. Never throws; an outcome nobody knows is `uncertain`. */
async function execute(ctx: CallContext, { entry: { tool }, verdict, args, idempotencyKey, replaces, intendedTwin }: CheckedCall, { callId, routeKey, readTool, documentRequest }: RunOptions = {}): Promise<Outcome> {
  const queued = verdict.decision === 'queue';
  const uncertain = (error: string, res?: { status: number; structured: Record<string, unknown> }): Outcome => ({
    result: needsCheckResult({
      error, readTool: queued ? APPROVAL_LIST_TOOL : readTool ?? readToolFor(tool), keyed: !!idempotencyKey, extra: { ...res?.structured, ...(replaces ? { menggantikan: replaces } : {}) },
      ...(queued || res ? {} : { lead: MAY_STILL_RUN }),
    }),
    decision: 'uncertain', httpStatus: res?.status, error,
  });
  const closedBefore = !!replaces && !queued && !documentRequest;
  let tookPlace = false;
  // The replaced request stays closed after a sure refusal, and the answer says so.
  const refusedAfterClosing = async (r: AgentResult): Promise<AgentResult> => {
    if (tookPlace) await reopenAfterRefusal(replaces!);
    return { ...r, structured: { ...r.structured, menggantikan: replaces, petunjuk: CLOSED_ALREADY }, text: `${r.text} ${CLOSED_ALREADY}` };
  };
  try {
    if (queued) {
      const q = await queueToolCall({
        tool, args,
        actor: { id: ctx.actor.id, fullName: ctx.actor.fullName, role: ctx.actor.role, airaJabatan: ctx.actor.airaJabatan },
        tokenName: ctx.token.name, tokenId: ctx.token.id, channel: ctx.actor.channel, ref: ctx.actor.ref,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(verdict.heldBy ? { heldBy: verdict.heldBy } : {}),
        ...(verdict.confirmSelf ? { confirmSelf: true } : {}),
        ...(replaces ? { replaces } : {}),
        ...(intendedTwin ? { intendedTwin } : {}),
      });
      const result = withFields(pendingApproval(q), {
        ...(q.waitsUntil ? { berlaku_sampai: q.waitsUntil } : {}),
        ...(replaces ? { menggantikan: replaces } : {}),
        ...(q.sameAs ? { sudah_diajukan: true, message: sameRequestMessage(q.sameAs, q.sameRan) } : {}),
      });
      const warning = [q.approvedTwin && approvedTwinWarning(q.approvedTwin), q.heldTwin && heldTwinWarning(q.heldTwin)].filter(Boolean).join(' ');
      return { result, decision: 'queued', approvalId: q.approvalId, ...(warning ? { warning } : {}) };
    }

    if (closedBefore) tookPlace = await closeBeforeRun(ctx, tool.name, replaces);

    const res = await callHandler({
      tool, args,
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      tokenName: ctx.token.name, tokenId: ctx.token.id, channel: ctx.actor.channel, clientIp: ctx.clientIp, ref: ctx.actor.ref, callId, idempotencyKey: routeKey,
      replaces: documentRequest ? replaces : undefined,
    });
    const shown = verdict.brief ? groupAnswer(tool.name, res) : res;
    const read = formatHandlerResult(shown, undefined, { tool, args });
    const answer = verdict.brief ? withGroupNote(read) : read;
    const error = res.ok ? undefined : String(answer.structured.error ?? '');
    const code = res.body.kind === 'json' && isPlainObject(res.body.data) ? res.body.data.code : undefined;
    if (tool.risk !== 'read' && !res.ok && isUncertainFailure(res.status, typeof code === 'string' ? code : undefined)) {
      return uncertain(error ?? '', { status: res.status, structured: answer.structured });
    }
    const formatted = !replaces ? answer : res.ok ? withFields(answer, { menggantikan: replaces }) : closedBefore ? await refusedAfterClosing(answer) : answer;
    const decision: CallDecision = res.status === 401 || res.status === 403 ? 'denied' : res.status >= 500 ? 'error' : 'allowed';
    const { approvalId } = formatted.structured;
    const rowCount = tool.risk === 'read' && res.ok ? rowsIn(formatted.structured.data) : undefined;
    const facts = tool.risk === 'read' ? {} : postedFacts(tool.name, args, res.status, res.body.kind === 'json' ? res.body.data : null);
    return {
      result: formatted, decision, httpStatus: res.status, error,
      ...(typeof approvalId === 'string' ? { approvalId } : {}), ...(Object.keys(facts).length ? { facts } : {}),
      ...(rowCount === undefined ? {} : { rowCount }),
    };
  } catch (err) {
    if (err instanceof ArgsError) {
      const refused = errorResult(err.message);
      return { result: closedBefore ? await refusedAfterClosing(refused) : refused, decision: 'error', httpStatus: 400, error: err.message };
    }
    // From making a request or closing the replaced one: refused, and nothing was recorded or run.
    if (err instanceof BusinessError) {
      return { result: errorResult(err.message, { code: err.code }), decision: 'denied', httpStatus: err.status, error: err.code ?? err.message };
    }
    const reason = err instanceof Error ? err.message : String(err);
    const aborted = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    logger.error({ err, tool: tool.name }, 'MCP: eksekusi handler gagal');
    if (tool.risk !== 'read') return { ...uncertain(aborted ? 'Sistem tidak merespons tepat waktu.' : 'Koneksi ke layanan Entaris terputus sebelum ada jawaban.'), error: reason };
    return {
      result: errorResult(aborted ? 'Sistem tidak merespons tepat waktu. Operasi mungkin belum selesai; periksa datanya sebelum mengulang.' : 'Gagal menghubungi layanan Entaris. Coba lagi.'),
      decision: 'error',
      error: reason,
    };
  }
}
