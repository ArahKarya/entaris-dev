// Orkestrasi satu tools/call: meta tool → atau tool domain (kebijakan tier → RBAC → idempotensi →
// eksekusi langsung / antrian approval) → catat riwayat. Selalu mengembalikan CallToolResult
// (kegagalan = isError dengan teks Indonesia), tidak pernah melempar ke transport.

import type { McpCallLog, McpToken, Prisma } from '@prisma/client';
import { logger } from '../lib/logger';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { emitCall } from './callBus';
import { buildCard, type CardHint } from './cards';
import { buildIdentityBlock, type IdentityChannel } from '../ai/identityBlock';
import {
  claimIdempotency, findEarlierCalls, finishClaimed, hashArgs, markChecked, openCall, PROCESS_LOST, recordCall, recordFacts, releaseClaim, routeKeyOf,
  type CallDecision, type EarlierCalls, type IdempotencyClaim,
} from './callLog';
import type { ActorContext } from './context';
import { callHandler, ArgsError, missingRequired, validateArgs } from './execute';
import { findBadIds, formatBadIds, isEntityId } from './idShape';
import { findMissingIds, formatMissingIds } from './idExists';
import { cariTool, dokumenTool, isMetaTool, whoami, type MetaResult } from './meta';
import { nextStepsFor } from './nextSteps';
import { IDEMPOTENT_REPLAY } from './resentCalls';
import { effectiveUserTier } from './policy';
import { closedAsRecorded, postedFacts, type PostedFacts } from './postedFacts';
import { buildPreview } from './preview';
import { closeBeforeRun, reopenAfterRefusal, replaceLate } from './replaceCall';
import { forwardedRequestOf, isUncertainFailure, pendingApproval, queueToolCall } from './queue';
import { formatHandlerResult, rowsIn, type AgentResult } from './resultFormat';
import { RESULT_KEPT_DAYS } from './callRetention';
import { APPROVAL_LIST_TOOL, approvedTwinWarning, checkedWarning, fateOf, heldResult, MAY_STILL_RUN, needsCheckResult, readToolFor, replacedBy, sameRequestMessage, settleRecorded, warningFor } from './retry';
import { takesReplaces } from './schema';
import { allowedToolsFor, asksDocumentApproval, decideCall, loadActiveTools, type CallVerdict, type ToolEntry } from './toolAccess';
import type { HumanOnlyLock } from './toolPolicy';
import { AIRA_SWITCHES } from '../services/airaSwitches';
import { entarisLink } from '../services/approvalGate';
import { businessDayOf } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { HUMAN_ONLY } from './constants';

export interface CallContext {
  token: McpToken;
  actor: ActorContext;
  clientIp?: string;
}

interface Outcome {
  result: AgentResult;
  decision: CallDecision;
  httpStatus?: number;
  approvalId?: string;
  error?: string;
  card?: CardHint;
  /** For `peringatan`. */
  warning?: string;
  /** Document a successful write recorded (call history, daily summary). */
  facts?: PostedFacts;
  /** Rows a read tool handed to the agent. */
  rowCount?: number;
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

const fromMeta = (m: MetaResult): AgentResult => ({ isError: m.isError, structured: m.structured, text: JSON.stringify(m.structured) });

export async function handleToolCall(ctx: CallContext, name: string, rawArgs: unknown): Promise<CallToolResult> {
  const started = Date.now();
  let toolName = name;
  let args = isPlainObject(rawArgs) ? rawArgs : {};
  let risk = 'read';
  let out: Outcome;
  const ref = ctx.actor.ref;
  if (ref) emitCall({ phase: 'start', ref, tool: name === 'panggil_tool' && typeof args.tool === 'string' ? args.tool : name });

  try {
    // Mode ringkas: panggil_tool membungkus tool domain; riwayat dicatat atas nama tool dalam.
    if (name === 'panggil_tool') {
      const inner = typeof args.tool === 'string' ? args.tool : '';
      if (!inner || isMetaTool(inner)) {
        out = { result: errorResult(inner ? `'${inner}' dipanggil langsung, bukan lewat panggil_tool.` : 'Argumen tool wajib diisi.'), decision: 'denied' };
        toolName = 'panggil_tool';
      } else {
        toolName = inner;
        args = innerArgs(args);
        const r = await runDomainTool(ctx, toolName, args);
        out = r.outcome;
        risk = r.risk;
      }
    } else if (name === 'pratinjau_tool') {
      // Dicatat atas nama pratinjau_tool (risk read): tidak ada yang dijalankan.
      out = await previewDomainTool(ctx, args);
    } else if (isMetaTool(name)) {
      out = { result: await runMeta(ctx, name, args), decision: 'allowed' };
    } else {
      const r = await runDomainTool(ctx, name, args);
      out = r.outcome;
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
      argsHash: hashArgs(args),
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
      phase: 'end', ref, tool: toolName, risk, decision: out.decision, callId,
      durationMs: Date.now() - started, error: out.error ?? null, card: (out.card as unknown as Record<string, unknown>) ?? null,
    });
  }
  return toCallToolResult(out.result);
}

async function runMeta(ctx: CallContext, name: string, args: Record<string, unknown>): Promise<AgentResult> {
  const allowed = await allowedToolsFor(ctx.actor);
  if (name === 'cari_tool') return fromMeta(cariTool(allowed, args));
  if (name === 'dokumen_tool') return fromMeta(dokumenTool(args, new Set(allowed.map((a) => a.tool.name))));
  const channel: IdentityChannel = ctx.actor.channel ?? 'cli';
  const { groupFloor, maxTier, toolsets } = ctx.actor;
  const identity = await buildIdentityBlock(ctx.actor.id, { channel, groupFloor, maxTier, toolsets }).catch(() => null);
  return fromMeta(whoami(ctx.actor, ctx.token.name, allowed, identity?.text));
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

/** Tool aktif, tier + RBAC, argumen wajib dan valid: sama untuk panggilan dan pratinjau. */
async function checkDomainCall(
  ctx: CallContext,
  name: string,
  rawArgs: Record<string, unknown>,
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
  const verdict = await decideCall(entry, ctx.actor, rawArgs);
  if (verdict.decision === 'deny') {
    if (verdict.reason === 'human_only') return { ok: false, risk: tool.risk, outcome: humanOnlyOutcome(verdict.lock) };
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

  const invalid = validateArgs(tool, args);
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
  const checked = await checkDomainCall(ctx, name, isPlainObject(rawArgs.args) ? rawArgs.args : {});
  if (!checked.ok) return checked.outcome;
  const { entry, verdict, args } = checked.call;
  const missing = await missingIdOutcome(entry, args);
  if (missing) return missing;
  const structured = (await buildPreview(entry.tool, verdict.awaitsDocument ? 'queue' : verdict.decision, args)) as unknown as Record<string, unknown>;
  return { result: { isError: false, structured, text: JSON.stringify(structured) }, decision: 'allowed' };
}

function withFields(result: AgentResult, fields: Record<string, unknown>): AgentResult {
  const structured = { ...result.structured, ...fields };
  return { ...result, structured, text: JSON.stringify(structured) };
}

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
  let stored = claim.row.resultJson as Record<string, unknown> | null;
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
  if (replaces && stored?.menggantikan !== replaces) {
    const first = typeof stored?.approvalId === 'string' ? stored.approvalId : claim.row.approvalId;
    try {
      stored = await replaceLate(ctx, name, { rowId: claim.row.id, stored: stored ?? { ok: true }, first, replaces });
    } catch (err) {
      if (!(err instanceof BusinessError)) throw err;
      const message = `${err.message} Panggilan pertama dengan idempotencyKey ini tetap berlaku${first ? ` (approvalId ${first}); bila tidak diperlukan, tarik dengan appr_withdraw` : ''}.`;
      return { result: errorResult(message, { code: err.code, ...(first ? { approvalId: first } : {}) }), decision: 'denied', httpStatus: err.status, error: err.code ?? err.message };
    }
  }
  const body = { ...(stored ?? (await forgottenAnswer(claim.row))), replayed: true };
  return { result: { isError: false, structured: body, text: JSON.stringify(body) }, decision: 'allowed', error: IDEMPOTENT_REPLAY };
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

async function runDomainTool(ctx: CallContext, name: string, rawArgs: Record<string, unknown>): Promise<DomainRun> {
  const started = Date.now();
  const checked = await checkDomainCall(ctx, name, rawArgs);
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
        ...(idempotencyKey ? { resultJson: o.result.structured as never } : {}),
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

/** Adds the card and `langkah_berikutnya` to an answer that is not a refusal. */
async function withExtras(ctx: CallContext, name: string, args: Record<string, unknown>, o: Outcome): Promise<Outcome> {
  if (o.result.isError) return o;
  const card = buildCard(name, o.result.structured);
  const steps = await nextStepsFor({ actor: ctx.actor, tool: name, args, answer: o.result.structured });
  if (!card && steps.length === 0) return o;
  const fields = { ...(card ? { card } : {}), ...(steps.length ? { langkah_berikutnya: steps } : {}) };
  return { ...o, ...(card ? { card } : {}), result: withFields(o.result, fields) };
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
        ...(replaces ? { replaces } : {}),
        ...(intendedTwin ? { intendedTwin } : {}),
      });
      const result = withFields(pendingApproval(q.approvalId, q.confirm, q.heldBy), {
        ...(q.expiresAt ? { berlaku_sampai: q.expiresAt } : {}),
        ...(replaces ? { menggantikan: replaces } : {}),
        ...(q.sameAs ? { sudah_diajukan: true, message: sameRequestMessage(q.sameAs) } : {}),
      });
      return { result, decision: 'queued', approvalId: q.approvalId, ...(q.approvedTwin ? { warning: approvedTwinWarning(q.approvedTwin) } : {}) };
    }

    if (closedBefore) tookPlace = await closeBeforeRun(ctx, tool.name, replaces);

    const res = await callHandler({
      tool, args,
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      tokenName: ctx.token.name, tokenId: ctx.token.id, channel: ctx.actor.channel, clientIp: ctx.clientIp, ref: ctx.actor.ref, callId, idempotencyKey: routeKey,
      replaces: documentRequest ? replaces : undefined,
    });
    const answer = formatHandlerResult(res);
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
