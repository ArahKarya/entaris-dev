/**
 * Daily summary of what agents did (plan step 13 PR-13.O4, §0.5): sent at 17:00 WIB to every active
 * super-admin, in the app and on their linked Telegram. It only reads: the call history
 * (mcp_call_logs), the requests of agents that were approved (approval_requests), and the audit trail
 * for the values of a control. Only server text, document numbers, dates and amounts are shown; names,
 * notes and reasons an agent wrote are not.
 *
 * The window runs from the end of the last summary sent (at most 7 days back) to the last 17:00, so a
 * server that was down at that hour loses nothing. A day without activity sends nothing.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AI_TOOL_DOC_PREFIX, AI_TOOL_NEEDS_CHECK } from '../mcp/constants';
import { openCallsWhere } from '../mcp/callLog';
import { completeFacts, nothingPosted, POSTING_TOOLS, postingUnknown, WENT_THROUGH, type NamedFacts, type PostedFacts } from '../mcp/postedFacts';
import type { QueuedToolPayload } from '../mcp/queue';
import { clock } from '../mcp/retry';
import { controlToolsOf } from '../mcp/toolPolicy';
import { addDays, businessDayOf, startOfBusinessDay } from '../utils/businessDate';
import { withAuditValues, type AuditedCall } from './airaControlAudit';
import { BANK_TARGET, code, controlLines, CONTROL_AUDIT_TOOLS, dayText, docCode, rupiah, type ControlLine } from './airaControlText';
import { appText, controlSection, section, telegramText, totalsSection, type SummaryLine } from './airaSummaryText';
import { GATED_DOCUMENT_TYPES, GATED_LABELS, type GatedDocumentType } from './approvalGate';
import { notifyUsers } from './notificationService';
import { activeSuperAdminIds } from './superAdmins';

export const AIRA_SUMMARY_TYPE = 'aira_daily_summary';
const SEND_HOUR = 17;
const HOUR_MS = 3_600_000;
const MAX_WINDOW_MS = 7 * 24 * HOUR_MS;
/** Identical calls closer together than this may be one transaction recorded twice. */
const TWIN_MS = 10 * 60_000;
const MAX_NAME = 40;

/** The tools that decide on someone's request, and what each did. */
const DECISIONS: ReadonlySet<string> = new Set(controlToolsOf('putusan_oleh_orang'));
export const DECISION_TEXT: Readonly<Record<string, string>> = {
  appr_approve: 'menyetujui', appr_reject: 'menolak', appr_request_revision: 'meminta revisi',
  payreq_approve: 'menyetujui Pengajuan Pembayaran', payreq_reject: 'menolak Pengajuan Pembayaran', payreq_return: 'mengembalikan Pengajuan Pembayaran',
  payreq_settlement_approve: 'menyetujui pertanggungjawaban', payreq_settlement_return: 'mengembalikan pertanggungjawaban',
  gmr_approve: 'menyetujui permintaan barang', gmr_reject: 'menolak permintaan barang',
  ga_veh_approve_service: 'menyetujui servis kendaraan', ga_veh_reject_service: 'menolak servis kendaraan',
  ga_veh_approve_tax_request: 'menyetujui pajak kendaraan', ga_veh_reject_tax_request: 'menolak pajak kendaraan',
};
/** The tool behind an approval of a document itself, which its route asked for (202). */
const DOCUMENT_TOOL: Readonly<Record<GatedDocumentType, string>> = {
  PurchaseInvoice: 'pi_create', ProductionRun: 'prod_draft_post', SalesReturn: 'sret_create', DeliveryOrder: 'do_create', PurchaseReturn: 'pret_create',
  ProductionRunEdit: 'prod_run_update', PurchaseInvoiceRevisePrice: 'pi_revise_price', SalesInvoiceCloseRemainder: 'si_close_remainder',
  DeliveryOrderCloseRemainder: 'do_close_remainder', StockOpname: 'opn_create',
};
const RECURRING: Readonly<Record<string, string>> = { rec_create: 'membuat', rec_update: 'mengubah', rec_delete: 'mematikan' };
const FREQUENCY: Readonly<Record<string, string>> = { daily: 'harian', weekly: 'mingguan', monthly: 'bulanan', quarterly: 'triwulanan', yearly: 'tahunan' };
const SUMMARY_TOOLS: Prisma.McpCallLogWhereInput = { tool: { in: [...new Set([...Object.keys(POSTING_TOOLS), ...CONTROL_AUDIT_TOOLS, ...DECISIONS, ...Object.keys(RECURRING)])] } };
/** Calls the summary tells about, for the filter of the call history (`summary=true`): they went through, wait for an approval, or nobody knows their outcome. */
export const SUMMARY_CALLS: Prisma.McpCallLogWhereInput = {
  risk: { not: 'read' },
  OR: [
    { ...SUMMARY_TOOLS, AND: [{ OR: [WENT_THROUGH, { httpStatus: 202 }, { decision: 'queued' }] }] },
    { decision: { in: ['uncertain', 'inflight'] } },
  ],
};
const PAYMENT_KIND: Readonly<Record<string, string>> = {
  Receive: 'Penerimaan dari Customer', Pay: 'Pembayaran ke Supplier', CustomerDeposit: 'Uang muka dari Customer', VendorDeposit: 'Uang muka ke Supplier',
  CustomerRefund: 'Refund ke Customer', VendorRefund: 'Refund dari Supplier',
};

/** One successful write of an agent, direct or after an approval. */
interface Done extends AuditedCall {
  facts: PostedFacts;
  /** Whether it posted anything is not known. */
  unsure: boolean;
  argsHash?: string;
  /** Its route only queued the document's own approval (202), which is `requestId`. */
  submitted: boolean;
  requestId?: string;
}
type Posting = Omit<Done, 'facts'> & { facts: NamedFacts };

export interface SummaryWindow { from: Date; until: Date }
/** openCalls: calls without an outcome then, looked at again. toldOpen: the open outcomes that summary told about. */
interface LastSummary { until?: string; openCalls?: string[]; toldOpen?: string[] }

/** The last 17:00 WIB at or before `now`. */
export function summaryCutoff(now: Date): Date {
  const at = (day: string) => new Date(startOfBusinessDay(day).getTime() + SEND_HOUR * HOUR_MS);
  const today = businessDayOf(now);
  return at(today) <= now ? at(today) : at(addDays(today, -1));
}

const inWindow = (at: Date, w: SummaryWindow): boolean => at > w.from && at <= w.until;
const stamp = (at: Date): string => `${dayText(businessDayOf(at))} ${clock(at).replace(' WIB', '')}`;
const factsOf = (r: { docId: string | null; docNumber: string | null; amount: Prisma.Decimal | null }): PostedFacts => ({
  ...(r.docId ? { docId: r.docId } : {}), ...(r.docNumber ? { docNumber: r.docNumber } : {}), ...(r.amount ? { amount: r.amount.toFixed(2) } : {}),
});

/** Direct calls that ended in the window, and calls whose outcome was still open at the last summary. */
async function directCalls(w: SummaryWindow, openBefore: string[]): Promise<Done[]> {
  const rows = await prisma.mcpCallLog.findMany({
    where: {
      ...SUMMARY_TOOLS, risk: { not: 'read' }, decision: 'allowed',
      AND: [{ OR: [WENT_THROUGH, { httpStatus: 202 }] }, { OR: [{ id: { in: openBefore } }, { createdAt: { gt: new Date(w.from.getTime() - HOUR_MS), lte: w.until } }] }],
    },
    select: { id: true, actorUserId: true, tool: true, createdAt: true, durationMs: true, httpStatus: true, approvalId: true, argsHash: true, docId: true, docNumber: true, amount: true },
    orderBy: { createdAt: 'asc' },
  });
  return rows.flatMap((r) => {
    const at = new Date(r.createdAt.getTime() + r.durationMs);
    if (!inWindow(at, w) && !openBefore.includes(r.id)) return [];
    const facts = factsOf(r);
    const submitted = r.httpStatus === 202;
    return [{
      callId: r.id, userId: r.actorUserId ?? '', tool: r.tool, start: r.createdAt, at, since: r.createdAt, facts, unsure: postingUnknown(r.tool, facts), argsHash: r.argsHash,
      submitted, ...(submitted && r.approvalId ? { requestId: r.approvalId } : {}),
    }];
  });
}

/** AIRA requests carried out after a person approved them. */
async function approvedRequests(w: SummaryWindow): Promise<Done[]> {
  const rows = await prisma.approvalRequest.findMany({
    where: { documentType: { startsWith: AI_TOOL_DOC_PREFIX }, status: 'Approved', decidedAt: { gt: w.from, lte: w.until } },
    select: { id: true, requestedBy: true, documentType: true, documentId: true, documentNumber: true, createdAt: true, decidedAt: true, payload: true },
    orderBy: { decidedAt: 'asc' },
  });
  return rows.map((r) => {
    const result = (r.payload as Partial<QueuedToolPayload> | null)?.result;
    const facts = result?.facts ?? factsOf({ docId: r.documentId, docNumber: r.documentNumber, amount: null });
    const tool = r.documentType.slice(AI_TOOL_DOC_PREFIX.length);
    return {
      userId: r.requestedBy, tool, start: r.decidedAt!, at: r.decidedAt!, since: r.createdAt, approvalId: r.id, submitted: result?.status === 202,
      facts, unsure: postingUnknown(tool, result?.facts ?? {}), requestId: result?.approvalId,
    };
  });
}

/**
 * What was posted when it was approved, for documents that cannot say it (any more): a later price
 * revision changes the total of an Invoice and has its own line. Other documents say it themselves.
 */
function approvedAmount(r: { documentType: string; amount: Prisma.Decimal | null; payload: Prisma.JsonValue }): Prisma.Decimal | null {
  if (r.documentType === 'PurchaseInvoice' || r.documentType === 'SalesInvoiceCloseRemainder') return r.amount;
  if (r.documentType !== 'PurchaseInvoiceRevisePrice') return null;
  const delta = (r.payload as { previewTotalDelta?: unknown } | null)?.previewTotalDelta;
  return typeof delta === 'number' ? new Prisma.Decimal(delta) : null;
}

/** Documents an agent submitted whose own approval was given: made then, on nobody's call. Without a payload (POST /approvals/requests) an approval runs nothing. */
async function approvedDocuments(w: SummaryWindow): Promise<Done[]> {
  const rows = await prisma.approvalRequest.findMany({
    where: { documentType: { in: [...GATED_DOCUMENT_TYPES] }, via: 'mcp', payload: { not: Prisma.AnyNull }, status: 'Approved', decidedAt: { gt: w.from, lte: w.until } },
    select: { id: true, requestedBy: true, documentType: true, documentId: true, documentNumber: true, amount: true, createdAt: true, decidedAt: true, payload: true },
    orderBy: { decidedAt: 'asc' },
  });
  return rows.map((r) => ({
    userId: r.requestedBy, tool: DOCUMENT_TOOL[r.documentType as GatedDocumentType], start: r.decidedAt!, at: r.decidedAt!, since: r.createdAt, approvalId: r.id,
    submitted: false, unsure: false, facts: factsOf({ docId: r.documentId, docNumber: r.documentNumber, amount: approvedAmount(r) }),
  }));
}

/** Submitted documents nobody had decided on yet at the end of the window. */
async function stillWaiting(submitted: readonly Done[], w: SummaryWindow): Promise<Done[]> {
  const decided = new Set((await prisma.approvalRequest.findMany({
    where: { id: { in: submitted.flatMap((d) => d.requestId ?? []) }, decidedAt: { lte: w.until } }, select: { id: true },
  })).map((r) => r.id));
  return submitted.filter((d) => !d.requestId || !decided.has(d.requestId));
}

const viaApproval = (d: Done | Posting): string => (d.approvalId ? ' (lewat persetujuan)' : '');

type NameOf = (userId: string) => string;

type ControlChange = ControlLine & { who: string; first: Date; at: Date; times: number };

/**
 * Which changes stay when not all fit: every rank in turn, and within a rank the value now in force of
 * each target, then its earliest change (the oldest old value), then the rest from the newest on.
 */
function keepOrder(changes: readonly ControlChange[]): Map<ControlChange, number> {
  const newest = (a: ControlChange, b: ControlChange) => b.at.getTime() - a.at.getTime();
  const tiers = new Map(grouped(changes, (c) => `${c.rank}|${c.target}`).flatMap((same) => {
    const last = same[same.length - 1]; // `changes` is in order of time within a rank
    const first = [...same].sort((a, b) => a.first.getTime() - b.first.getTime())[0];
    return same.map((c): [ControlChange, number] => [c, c === last ? (c.target === BANK_TARGET ? 0 : 1) : c === first ? 2 : 3]);
  }));
  return new Map(grouped(changes, (c) => String(c.rank)).flatMap((rank) => [...rank]
    .sort((a, b) => tiers.get(a)! - tiers.get(b)! || newest(a, b))
    .map((c, i): [ControlChange, number] => [c, i * 10 + c.rank])));
}

/** One line per change; the same change made again by the same person is counted on its line. */
async function changeLines(done: readonly Done[], nameOf: NameOf): Promise<SummaryLine[]> {
  const calls = done.filter((d) => CONTROL_AUDIT_TOOLS.has(d.tool) && !d.submitted).sort((a, b) => a.at.getTime() - b.at.getTime());
  const said = await withAuditValues(calls, (d, audit) => controlLines(d.tool, audit, d.facts).map((c) => ({ ...c, userId: d.userId, who: `${nameOf(d.userId)}${viaApproval(d)}`, at: d.at })));
  const changes = grouped(said, (c) => JSON.stringify([c.userId, c.who, c.target, c.text]))
    .map((same): ControlChange => ({ ...same[same.length - 1], first: same[0].at, times: same.length }))
    .sort((a, b) => a.rank - b.rank || a.at.getTime() - b.at.getTime());
  const keep = keepOrder(changes);
  return changes.map((c) => ({
    text: `${stamp(c.at)} ${c.who}: ${c.times > 1 ? `(${c.times} kali sejak ${stamp(c.first)}) ` : ''}${c.text}`,
    keep: keep.get(c)!,
  }));
}

/** Requests whose number and amount someone typed (POST /approvals/requests): they carry no payload, and no purchase order has their number. */
async function typedRequests(ids: string[]): Promise<Set<string>> {
  const bare = await prisma.approvalRequest.findMany({ where: { id: { in: ids }, payload: { equals: Prisma.AnyNull } }, select: { id: true, documentId: true, documentNumber: true } });
  const orders = new Map((await prisma.purchaseOrder.findMany({ where: { id: { in: bare.flatMap((r) => r.documentId ?? []) } }, select: { id: true, poNumber: true } })).map((o) => [o.id, o.poNumber]));
  return new Set(bare.filter((r) => !r.documentNumber || orders.get(r.documentId ?? '') !== r.documentNumber).map((r) => r.id));
}

async function decisionLines(done: readonly Done[], nameOf: NameOf): Promise<string[]> {
  const calls = done.filter((d) => DECISIONS.has(d.tool));
  const ids = calls.flatMap((d) => (d.tool.startsWith('appr_') && d.facts.docId ? [d.facts.docId] : []));
  const requests = new Map((await prisma.approvalRequest.findMany({
    where: { id: { in: ids } }, select: { id: true, documentType: true, documentNumber: true, amount: true, requester: { select: { fullName: true } } },
  })).map((r) => [r.id, r]));
  const typed = await typedRequests(ids);
  return calls.map((d) => {
    const request = requests.get(d.facts.docId ?? '');
    const tool = request?.documentType.startsWith(AI_TOOL_DOC_PREFIX) ? request.documentType.slice(AI_TOOL_DOC_PREFIX.length) : undefined;
    const type = request && ((GATED_LABELS as Record<string, string>)[request.documentType] ?? code(request.documentType));
    const kind = tool ? (POSTING_TOOLS[tool]?.label ?? tool) : type;
    const number = d.facts.docNumber ?? request?.documentNumber;
    const figures = [number ? docCode(number) : null, request?.amount ? rupiah(request.amount) : null].filter(Boolean).join(', ');
    const parts = [kind, figures && typed.has(request?.id ?? '') ? `${figures} (ditulis pengaju)` : figures, request ? `diajukan ${request.requester.fullName.slice(0, MAX_NAME)}` : null].filter(Boolean);
    return `${stamp(d.at)} ${nameOf(d.userId)}${viaApproval(d)} ${DECISION_TEXT[d.tool] ?? `memutus (${d.tool})`}${parts.length ? `: ${parts.join(', ')}` : ''}`;
  });
}

const labelOf = (p: Posting): string => (['pay_record', 'pay_cancel'].includes(p.tool) && p.facts.paymentType ? PAYMENT_KIND[p.facts.paymentType] : undefined) ?? POSTING_TOOLS[p.tool].label;

function grouped<T>(rows: readonly T[], key: (row: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const group = groups.get(k);
    if (group) group.push(row);
    else groups.set(k, [row]);
  }
  return [...groups.values()];
}

const sum = (values: readonly Prisma.Decimal[]): Prisma.Decimal => values.reduce((s, v) => s.plus(v), new Prisma.Decimal(0));

/** One line per person and kind: how many, their total, and how many have no known value. */
function totalLines(postings: readonly Posting[], nameOf: NameOf, withNumbers: boolean): SummaryLine[] {
  return grouped(postings, (p) => `${p.userId}|${labelOf(p)}`).sort((a, b) => nameOf(a[0].userId).localeCompare(nameOf(b[0].userId))).map((rows) => {
    const known = rows.flatMap((p) => (p.facts.amount ? [new Prisma.Decimal(p.facts.amount)] : []));
    // A price revision may go down: the two directions never cancel out.
    const [up, down] = [sum(known.filter((v) => v.gte(0))), sum(known.filter((v) => v.lt(0))).abs()];
    const total = down.isZero() ? rupiah(up) : `${up.isZero() ? '' : `naik ${rupiah(up)}, `}turun ${rupiah(down)}`;
    const unknown = rows.length - known.length;
    const approved = rows.filter((p) => p.approvalId).length;
    const numbers = withNumbers ? rows.flatMap((p) => (p.facts.docNumber ? [docCode(p.facts.docNumber)] : [])) : [];
    const parts = [
      known.length ? total : null,
      unknown ? `${known.length ? `${unknown} ` : ''}nilai tidak diketahui` : null,
      approved ? `${approved} lewat persetujuan` : null,
      numbers.length ? numbers.slice(0, 5).join(', ') + (numbers.length > 5 ? ', dan lainnya' : '') : null,
    ].filter(Boolean);
    return { text: `${nameOf(rows[0].userId)}: ${labelOf(rows[0])} ${rows.length}, ${parts.join('; ')}`, keep: -up.plus(down).toNumber() };
  });
}

/** Calls that were identical, minutes apart, and both posted. */
function twinLines(postings: readonly Posting[], nameOf: NameOf): string[] {
  return grouped(postings.filter((p) => p.argsHash), (p) => `${p.userId}|${p.tool}|${p.argsHash}`).flatMap((rows) => {
    const twins = rows.filter((p, i) => [rows[i - 1], rows[i + 1]].some((o) => o && Math.abs(o.start.getTime() - p.start.getTime()) <= TWIN_MS));
    if (!twins.length) return [];
    return [`${stamp(twins[0].start)} ${nameOf(twins[0].userId)}: ${labelOf(twins[0])} ${twins.length} kali dengan isi sama persis (${twins.map((p) => (p.facts.docNumber ? docCode(p.facts.docNumber) : 'tanpa nomor')).slice(0, 5).join(', ')})`];
  });
}

async function recurringLines(done: readonly Done[], nameOf: NameOf): Promise<string[]> {
  const calls = done.filter((d) => d.tool in RECURRING);
  const ids = calls.flatMap((d) => (d.facts.docId ? [d.facts.docId] : []));
  const templates = new Map((await prisma.recurringTemplate.findMany({ where: { id: { in: ids } }, select: { id: true, frequency: true, nextRunDate: true, isActive: true } })).map((t) => [t.id, t]));
  return calls.map((d) => {
    const t = templates.get(d.facts.docId ?? '');
    const now = t && (t.isActive ? `${FREQUENCY[t.frequency] ?? t.frequency}, berikutnya ${dayText(businessDayOf(t.nextRunDate), true)}` : 'tidak aktif');
    return `${stamp(d.at)} ${nameOf(d.userId)}${viaApproval(d)} ${RECURRING[d.tool]} template${now ? ` (${now})` : ''}`;
  });
}

interface OpenOutcome { id: string; userId: string; at: Date; what: string; approvalId?: string }

/** Outcomes nobody knows yet: direct calls, and approved requests that wait for a check (NeedsCheck). */
async function openOutcomes(w: SummaryWindow, now: Date): Promise<OpenOutcome[]> {
  const label = (tool: string) => POSTING_TOOLS[tool]?.label ?? tool;
  const calls = await prisma.mcpCallLog.findMany({
    where: { risk: { not: 'read' }, createdAt: { lte: w.until }, ...openCallsWhere(now) },
    select: { id: true, tool: true, actorUserId: true, createdAt: true },
  });
  const requests = await prisma.approvalRequest.findMany({
    where: { documentType: { startsWith: AI_TOOL_DOC_PREFIX }, status: AI_TOOL_NEEDS_CHECK },
    select: { id: true, requestedBy: true, documentType: true, amount: true, createdAt: true, payload: true },
  });
  return [
    ...calls.map((c) => ({ id: c.id, userId: c.actorUserId ?? '', at: c.createdAt, what: label(c.tool) })),
    ...requests.map((r) => {
      const cutOff = new Date((r.payload as { lastErrorAt?: string } | null)?.lastErrorAt ?? NaN);
      const at = Number.isNaN(cutOff.getTime()) ? r.createdAt : cutOff;
      const kind = label(r.documentType.slice(AI_TOOL_DOC_PREFIX.length));
      return {
        id: `${r.id}@${at.toISOString()}`, approvalId: r.id, userId: r.requestedBy, at, // approved and cut off again = new
        what: `${kind}${r.amount ? `, ${rupiah(r.amount)}` : ''} (sudah disetujui; tutup di menu Persetujuan)`,
      };
    }),
  ].filter((o) => o.at <= w.until).sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** When the oldest call of the summary was made: an approved request keeps the day it was queued. */
async function oldestCall(done: readonly Done[], open: readonly OpenOutcome[], from: Date): Promise<Date> {
  const requests = [...done, ...open].flatMap((d) => d.approvalId ?? []);
  const queued = requests.length ? await prisma.mcpCallLog.aggregate({ where: { approvalId: { in: requests } }, _min: { createdAt: true } }) : null;
  return [...done.map((d) => d.start), ...open.map((o) => o.at), queued?._min.createdAt ?? from].reduce((min, at) => (at < min ? at : min), from);
}

/** Lines of one kind of call, counted per person. */
const countLines = (calls: readonly Done[], nameOf: NameOf): string[] =>
  grouped(calls, (d) => `${d.userId}|${d.tool}`).map((rows) => `${nameOf(rows[0].userId)}: ${POSTING_TOOLS[rows[0].tool].label} ${rows.length}`);

export interface AiraSummary {
  title: string;
  /** Every section, for the app. */
  message: string;
  /** The same, short enough for one Telegram message. */
  telegram: string;
  /** When its oldest call was made. */
  oldest: Date;
  openCalls: string[];
  toldOpen: string[];
}

/** The summary of one window, or null when agents did nothing worth telling. */
export async function buildAiraSummary(w: SummaryWindow, last: Pick<LastSummary, 'openCalls' | 'toldOpen'>, now: Date): Promise<AiraSummary | null> {
  const done = [...await directCalls(w, last.openCalls ?? []), ...await approvedRequests(w), ...await approvedDocuments(w)].sort((a, b) => a.start.getTime() - b.start.getTime());
  const undecided = await prisma.mcpCallLog.findMany({
    where: { risk: { not: 'read' }, decision: { in: ['uncertain', 'inflight'] } }, select: { id: true }, orderBy: { createdAt: 'asc' },
  });
  const open = await openOutcomes(w, now);
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set([...done, ...open].map((d) => d.userId))] } }, select: { id: true, fullName: true } });
  const names = new Map(users.map((u) => [u.id, u.fullName.slice(0, MAX_NAME)]));
  const nameOf: NameOf = (id) => names.get(id) ?? 'Pengguna tidak dikenal';

  const posting = done.filter((d) => d.tool in POSTING_TOOLS && !POSTING_TOOLS[d.tool].control && !nothingPosted(d.facts));
  const posted = posting.filter((d) => !d.submitted && !d.unsure);
  const unsure = posting.filter((d) => !d.submitted && d.unsure);
  const facts = await completeFacts(posted);
  const postings: Posting[] = posted.map((d, i) => ({ ...d, facts: facts[i] }));
  const made = postings.filter((p) => !POSTING_TOOLS[p.tool].cancels);
  const cancelled = postings.filter((p) => POSTING_TOOLS[p.tool].cancels);
  const waiting = await stillWaiting(posting.filter((d) => d.submitted), w);

  const controls = await changeLines(done, nameOf);
  const decisions = await decisionLines(done.filter((d) => !d.submitted), nameOf);
  const recurring = await recurringLines(done, nameOf);
  const told = new Set(last.toldOpen ?? []);
  const activity = [controls, decisions, recurring, postings, unsure, waiting, open.filter((o) => !told.has(o.id))].some((list) => list.length > 0);
  if (!activity) return null;

  const head = `${stamp(w.from)} s.d. ${stamp(w.until)} WIB. ${made.length} diposting, ${cancelled.length} dibatalkan.`;
  const sections = [
    controlSection('KENDALI YANG DIUBAH AGEN', controls),
    section('PERSETUJUAN YANG DIPUTUS AGEN', decisions),
    section('HASIL BELUM PASTI, BELUM DITUTUP', open.map((o) => `${stamp(o.at)} ${nameOf(o.userId)}: ${o.what}`)),
    section('MUNGKIN TERCATAT DOBEL', twinLines(postings, nameOf)),
    totalsSection('DIPOSTING', totalLines(made, nameOf, false)),
    totalsSection('DIBATALKAN', totalLines(cancelled, nameOf, true)),
    section('TRANSAKSI BERULANG', recurring),
    section('TIDAK DIKETAHUI APAKAH MEMPOSTING', countLines(unsure, nameOf)),
    section('DIAJUKAN, MENUNGGU PERSETUJUAN DOKUMEN', countLines(waiting, nameOf)),
  ];
  return {
    title: `Ringkasan AIRA ${dayText(businessDayOf(w.until), true)}`,
    message: appText(head, sections),
    telegram: telegramText(head, sections),
    oldest: await oldestCall(done, open, w.from),
    openCalls: undecided.map((o) => o.id),
    toldOpen: open.map((o) => o.id),
  };
}

/** Sends the summary that is due and returns how many people got it; the scheduler holds a lock around it. */
export async function runAiraDailySummary(now: Date = new Date()): Promise<number> {
  const until = summaryCutoff(now);
  const sent = await prisma.notification.findFirst({ where: { type: AIRA_SUMMARY_TYPE }, orderBy: { createdAt: 'desc' }, select: { metadata: true } });
  const last = (sent?.metadata ?? {}) as LastSummary;
  const lastEnd = last.until ? new Date(last.until) : null;
  if (lastEnd && lastEnd >= until) return 0;
  const from = new Date(Math.max(until.getTime() - MAX_WINDOW_MS, lastEnd?.getTime() ?? 0));

  const userIds = await activeSuperAdminIds();
  if (!userIds.length) return 0;
  const summary = await buildAiraSummary({ from, until }, last, now);
  if (!summary) return 0;

  const link = `/settings?tab=agentic&summary=true&startDate=${businessDayOf(summary.oldest)}&endDate=${businessDayOf(until)}`;
  const base = (process.env.APP_BASE_URL ?? '').replace(/\/+$/, '');
  const details = `\n\nRincian: Pengaturan > AIRA (MCP) > Riwayat panggilan${base ? `\n${base}${link}` : ''}`;
  return notifyUsers(prisma, {
    userIds,
    type: AIRA_SUMMARY_TYPE,
    title: summary.title,
    message: summary.message + details,
    metadata: { from: from.toISOString(), until: until.toISOString(), openCalls: summary.openCalls, toldOpen: summary.toldOpen, link },
  }, { telegramMessage: summary.telegram + details });
}
