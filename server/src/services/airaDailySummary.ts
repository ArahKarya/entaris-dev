/**
 * Daily summary of what agents did (plan step 13 PR-13.O4, §0.5): sent at 17:00 WIB to every active
 * super-admin, in the app and on their linked Telegram. It only reads: the call history
 * (mcp_call_logs), the AIRA requests a person approved (approval_requests), and the audit trail for
 * the values of a control. Only server text, document numbers, dates and amounts are shown; names,
 * notes and reasons an agent wrote are not.
 *
 * The window runs from the end of the last summary sent (at most 7 days back) to the last 17:00, so a
 * server that was down at that hour loses nothing. A day without activity sends nothing.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AI_TOOL_DOC_PREFIX } from '../mcp/constants';
import { openCallsWhere } from '../mcp/callLog';
import { completeFacts, nothingPosted, POSTING_TOOLS, WENT_THROUGH, type NamedFacts, type PostedFacts } from '../mcp/postedFacts';
import type { QueuedToolPayload } from '../mcp/queue';
import { clock } from '../mcp/retry';
import { addDays, businessDayOf, startOfBusinessDay } from '../utils/businessDate';
import { code, controlText, CONTROL_AUDIT_TOOLS, dayText, rupiah, type AuditValues } from './airaControlText';
import { GATED_LABELS } from './approvalGate';
import { notifyUsers } from './notificationService';

export const AIRA_SUMMARY_TYPE = 'aira_daily_summary';
const SEND_HOUR = 17;
const HOUR_MS = 3_600_000;
const MAX_WINDOW_MS = 7 * 24 * HOUR_MS;
/** Identical calls closer together than this may be one transaction recorded twice. */
const TWIN_MS = 10 * 60_000;
/** Lines per section; the rest is in the call history. Telegram takes 4096 characters. */
const MAX_LINES = 12;
const MAX_CONTROL_LINES = 25;
const MAX_MESSAGE = 3_600;

/** The 14 tools that decide on someone's request (§2.2; 13.C1a moves the control tools to mcp/toolPolicy.ts). */
const DECISIONS: Readonly<Record<string, string>> = {
  appr_approve: 'menyetujui', appr_reject: 'menolak', appr_request_revision: 'meminta revisi',
  payreq_approve: 'menyetujui pengajuan dana', payreq_reject: 'menolak pengajuan dana', payreq_return: 'mengembalikan pengajuan dana',
  payreq_settlement_approve: 'menyetujui pertanggungjawaban', payreq_settlement_return: 'mengembalikan pertanggungjawaban',
  gmr_approve: 'menyetujui permintaan barang', gmr_reject: 'menolak permintaan barang',
  ga_veh_approve_service: 'menyetujui servis kendaraan', ga_veh_reject_service: 'menolak servis kendaraan',
  ga_veh_approve_tax_request: 'menyetujui pajak kendaraan', ga_veh_reject_tax_request: 'menolak pajak kendaraan',
};
const RECURRING: Readonly<Record<string, string>> = { rec_create: 'membuat', rec_update: 'mengubah', rec_delete: 'mematikan' };
const FREQUENCY: Readonly<Record<string, string>> = { daily: 'harian', weekly: 'mingguan', monthly: 'bulanan', quarterly: 'triwulanan', yearly: 'tahunan' };
const PAYMENT_KIND: Readonly<Record<string, string>> = {
  Receive: 'Penerimaan dari Customer', Pay: 'Pembayaran ke Supplier', CustomerDeposit: 'Uang muka dari Customer', VendorDeposit: 'Uang muka ke Supplier',
  CustomerRefund: 'Refund ke Customer', VendorRefund: 'Refund dari Supplier',
};

/** One successful write of an agent, direct or after an approval. */
interface Done {
  userId: string;
  tool: string;
  /** When the route was called and when it had answered. */
  start: Date;
  at: Date;
  facts: PostedFacts;
  argsHash?: string;
  /** The AIRA request a person approved. */
  approvalId?: string;
  /** Its route only queued the document's own approval (202). */
  submitted: boolean;
}
type Posting = Omit<Done, 'facts'> & { facts: NamedFacts };

export interface SummaryWindow { from: Date; until: Date }
interface LastSummary { until?: string; openCalls?: string[] }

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
      risk: { not: 'read' }, decision: 'allowed',
      AND: [{ OR: [WENT_THROUGH, { httpStatus: 202 }] }, { OR: [{ id: { in: openBefore } }, { createdAt: { gt: new Date(w.from.getTime() - HOUR_MS), lte: w.until } }] }],
    },
    select: { id: true, actorUserId: true, tool: true, createdAt: true, durationMs: true, httpStatus: true, argsHash: true, docId: true, docNumber: true, amount: true },
    orderBy: { createdAt: 'asc' },
  });
  return rows.flatMap((r) => {
    const at = new Date(r.createdAt.getTime() + r.durationMs);
    if (!inWindow(at, w) && !openBefore.includes(r.id)) return [];
    return [{ userId: r.actorUserId ?? '', tool: r.tool, start: r.createdAt, at, facts: factsOf(r), argsHash: r.argsHash, submitted: r.httpStatus === 202 }];
  });
}

/** AIRA requests carried out after a person approved them. */
async function approvedRequests(w: SummaryWindow): Promise<Done[]> {
  const rows = await prisma.approvalRequest.findMany({
    where: { documentType: { startsWith: AI_TOOL_DOC_PREFIX }, status: 'Approved', decidedAt: { gt: w.from, lte: w.until } },
    select: { id: true, requestedBy: true, documentType: true, documentId: true, documentNumber: true, decidedAt: true, payload: true },
    orderBy: { decidedAt: 'asc' },
  });
  return rows.map((r) => {
    const result = (r.payload as Partial<QueuedToolPayload> | null)?.result;
    const facts = result?.facts ?? factsOf({ docId: r.documentId, docNumber: r.documentNumber, amount: null });
    return { userId: r.requestedBy, tool: r.documentType.slice(AI_TOOL_DOC_PREFIX.length), start: r.decidedAt!, at: r.decidedAt!, facts, approvalId: r.id, submitted: result?.status === 202 };
  });
}

interface AuditRow extends AuditValues { userId: string; createdAt: Date; viaMeta: Prisma.JsonValue }

/** The audit row of each control call: by its request, else the person's row for that tool while the call ran. */
async function auditOf(calls: readonly Done[]): Promise<Map<Done, AuditValues>> {
  if (!calls.length) return new Map();
  const times = calls.map((c) => c.start.getTime());
  const rows: AuditRow[] = await prisma.auditLog.findMany({
    // An approved request stores its decision after its route ran.
    where: { via: 'mcp', userId: { in: [...new Set(calls.map((c) => c.userId))] }, createdAt: { gte: new Date(Math.min(...times) - HOUR_MS), lte: new Date(Math.max(...calls.map((c) => c.at.getTime())) + HOUR_MS) } },
    select: { userId: true, createdAt: true, viaMeta: true, oldValues: true, newValues: true },
    orderBy: { createdAt: 'asc' },
  });
  const meta = (r: AuditRow) => (r.viaMeta ?? {}) as { tool?: string; approvalId?: string };
  const free = new Set(rows);
  const found = new Map<Done, AuditValues>();
  // Second pass: a call whose answer was lost, whose route went on after it.
  for (const slack of [1_000, 5 * 60_000]) {
    for (const c of calls.filter((x) => !found.has(x))) {
      const row = [...free].find((r) => r.userId === c.userId && meta(r).tool === c.tool && (c.approvalId
        ? meta(r).approvalId === c.approvalId
        : !meta(r).approvalId && r.createdAt.getTime() >= c.start.getTime() - 1_000 && r.createdAt.getTime() <= c.at.getTime() + slack));
      if (!row) continue;
      free.delete(row);
      found.set(c, row);
    }
  }
  return found;
}

const section = (title: string, lines: string[], max = MAX_LINES): string[] => (lines.length
  ? ['', `${title} (${lines.length})`, ...lines.slice(0, max).map((l) => `- ${l}`), ...(lines.length > max ? [`- dan ${lines.length - max} lainnya, lihat riwayat panggilan`] : [])]
  : []);
const viaApproval = (d: Done | Posting): string => (d.approvalId ? ' (lewat persetujuan)' : '');

type NameOf = (userId: string) => string;

async function controlLines(done: readonly Done[], nameOf: NameOf): Promise<string[]> {
  const calls = done.filter((d) => CONTROL_AUDIT_TOOLS.has(d.tool) && !d.submitted);
  const audits = await auditOf(calls);
  return calls
    .flatMap((d) => {
      const said = controlText(d.tool, audits.get(d), d.facts);
      return said ? [{ ...said, line: `${stamp(d.at)} ${nameOf(d.userId)}${viaApproval(d)}: ${said.text}` }] : [];
    })
    .sort((a, b) => a.rank - b.rank)
    .map((c) => c.line);
}

async function decisionLines(done: readonly Done[], nameOf: NameOf): Promise<string[]> {
  const calls = done.filter((d) => d.tool in DECISIONS);
  const ids = calls.flatMap((d) => (d.tool.startsWith('appr_') && d.facts.docId ? [d.facts.docId] : []));
  const requests = new Map((await prisma.approvalRequest.findMany({
    where: { id: { in: ids } }, select: { id: true, documentType: true, documentNumber: true, amount: true, requester: { select: { fullName: true } } },
  })).map((r) => [r.id, r]));
  return calls.map((d) => {
    const request = requests.get(d.facts.docId ?? '');
    const tool = request?.documentType.startsWith(AI_TOOL_DOC_PREFIX) ? request.documentType.slice(AI_TOOL_DOC_PREFIX.length) : undefined;
    const type = request && ((GATED_LABELS as Record<string, string>)[request.documentType] ?? code(request.documentType));
    const kind = tool ? (POSTING_TOOLS[tool]?.label ?? tool) : type;
    const number = d.facts.docNumber ?? request?.documentNumber;
    const parts = [kind, number ? code(number) : null, request?.amount ? rupiah(request.amount) : null, request ? `diajukan ${request.requester.fullName}` : null].filter(Boolean);
    return `${stamp(d.at)} ${nameOf(d.userId)}${viaApproval(d)} ${DECISIONS[d.tool]}${parts.length ? `: ${parts.join(', ')}` : ''}`;
  });
}

const labelOf = (p: Posting): string => (['pay_record', 'pay_cancel'].includes(p.tool) && p.facts.paymentType ? PAYMENT_KIND[p.facts.paymentType] : undefined) ?? POSTING_TOOLS[p.tool].label;

function grouped<T>(rows: readonly T[], key: (row: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return [...groups.values()];
}

/** One line per person and kind: how many, their total, and how many have no known value. */
function totalLines(postings: readonly Posting[], nameOf: NameOf, withNumbers: boolean): string[] {
  return grouped(postings, (p) => `${nameOf(p.userId)}|${p.userId}|${labelOf(p)}`).sort((a, b) => nameOf(a[0].userId).localeCompare(nameOf(b[0].userId))).map((rows) => {
    const known = rows.flatMap((p) => (p.facts.amount ? [p.facts.amount] : []));
    const total = known.reduce((s, v) => s.plus(v), new Prisma.Decimal(0));
    const unknown = rows.length - known.length;
    const approved = rows.filter((p) => p.approvalId).length;
    const numbers = withNumbers ? rows.flatMap((p) => (p.facts.docNumber ? [code(p.facts.docNumber)] : [])) : [];
    const parts = [
      known.length ? rupiah(total) : null,
      unknown ? `${known.length ? `${unknown} ` : ''}nilai tidak diketahui` : null,
      approved ? `${approved} lewat persetujuan` : null,
      numbers.length ? numbers.slice(0, 5).join(', ') + (numbers.length > 5 ? ', dan lainnya' : '') : null,
    ].filter(Boolean);
    return `${nameOf(rows[0].userId)}: ${labelOf(rows[0])} ${rows.length}, ${parts.join('; ')}`;
  });
}

/** Calls that were identical, minutes apart, and both posted. */
function twinLines(postings: readonly Posting[], nameOf: NameOf): string[] {
  return grouped(postings.filter((p) => p.argsHash), (p) => `${p.userId}|${p.tool}|${p.argsHash}`).flatMap((rows) => {
    const twins = rows.filter((p, i) => [rows[i - 1], rows[i + 1]].some((o) => o && Math.abs(o.start.getTime() - p.start.getTime()) <= TWIN_MS));
    if (!twins.length) return [];
    return [`${stamp(twins[0].start)} ${nameOf(twins[0].userId)}: ${labelOf(twins[0])} ${twins.length} kali dengan isi sama persis (${twins.map((p) => (p.facts.docNumber ? code(p.facts.docNumber) : 'tanpa nomor')).slice(0, 5).join(', ')})`];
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

export interface AiraSummary { title: string; message: string; openCalls: string[] }

/** The summary of one window, or null when agents did nothing worth telling. */
export async function buildAiraSummary(w: SummaryWindow, openBefore: string[], now: Date): Promise<AiraSummary | null> {
  const done = [...await directCalls(w, openBefore), ...await approvedRequests(w)];
  const undecided = await prisma.mcpCallLog.findMany({
    where: { risk: { not: 'read' }, decision: { in: ['uncertain', 'inflight'] } }, select: { id: true }, orderBy: { createdAt: 'asc' },
  });
  const open = await prisma.mcpCallLog.findMany({
    where: { risk: { not: 'read' }, createdAt: { lte: w.until }, ...openCallsWhere(now) },
    select: { id: true, tool: true, actorUserId: true, createdAt: true }, orderBy: { createdAt: 'desc' },
  });
  const users = await prisma.user.findMany({ where: { id: { in: [...done.map((d) => d.userId), ...open.map((o) => o.actorUserId ?? '')] } }, select: { id: true, fullName: true } });
  const names = new Map(users.map((u) => [u.id, u.fullName]));
  const nameOf: NameOf = (id) => names.get(id) ?? 'Pengguna tidak dikenal';

  const posting = done.filter((d) => d.tool in POSTING_TOOLS && !POSTING_TOOLS[d.tool].control && !nothingPosted(d.facts));
  const posted = posting.filter((d) => !d.submitted);
  const facts = await completeFacts(posted);
  const postings: Posting[] = posted.map((d, i) => ({ ...d, facts: facts[i] }));
  const made = postings.filter((p) => !POSTING_TOOLS[p.tool].cancels);
  const cancelled = postings.filter((p) => POSTING_TOOLS[p.tool].cancels);
  const waiting = posting.filter((d) => d.submitted);

  const controls = await controlLines(done, nameOf);
  const decisions = await decisionLines(done.filter((d) => !d.submitted), nameOf);
  const recurring = await recurringLines(done, nameOf);
  const activity = [controls, decisions, recurring, postings, waiting, open.filter((o) => !openBefore.includes(o.id))].some((list) => list.length > 0);
  if (!activity) return null;

  const lines = [
    `${stamp(w.from)} s.d. ${stamp(w.until)} WIB. ${made.length} diposting, ${cancelled.length} dibatalkan.`,
    ...section('KENDALI YANG DIUBAH AGEN', controls, MAX_CONTROL_LINES),
    ...section('PERSETUJUAN YANG DIPUTUS AGEN', decisions),
    ...section('HASIL BELUM PASTI, BELUM DITUTUP', open.map((o) => `${stamp(o.createdAt)} ${nameOf(o.actorUserId ?? '')}: ${POSTING_TOOLS[o.tool]?.label ?? o.tool}`)),
    ...section('MUNGKIN TERCATAT DOBEL', twinLines(postings, nameOf)),
    ...section('DIPOSTING', totalLines(made, nameOf, false)),
    ...section('DIBATALKAN', totalLines(cancelled, nameOf, true)),
    ...section('TRANSAKSI BERULANG', recurring),
    ...section('DIAJUKAN, MENUNGGU PERSETUJUAN DOKUMEN', grouped(waiting, (d) => `${d.userId}|${d.tool}`).map((rows) => `${nameOf(rows[0].userId)}: ${POSTING_TOOLS[rows[0].tool].label} ${rows.length}`)),
  ];
  const text = lines.join('\n');
  const message = text.length > MAX_MESSAGE ? `${text.slice(0, text.lastIndexOf('\n', MAX_MESSAGE))}\n(dipotong, selengkapnya di riwayat panggilan)` : text;
  return {
    title: `Ringkasan AIRA ${dayText(businessDayOf(w.until), true)}`,
    message,
    openCalls: undecided.map((o) => o.id),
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

  const roles = await prisma.role.findMany({ where: { isSuperAdmin: true, isActive: true }, select: { key: true } });
  const users = await prisma.user.findMany({ where: { isActive: true, role: { in: roles.map((r) => r.key) } }, select: { id: true } });
  if (!users.length) return 0;
  const summary = await buildAiraSummary({ from, until }, last.openCalls ?? [], now);
  if (!summary) return 0;

  const link = `/settings?tab=agentic&posted=true&startDate=${businessDayOf(from)}&endDate=${businessDayOf(until)}`;
  const base = (process.env.APP_BASE_URL ?? '').replace(/\/+$/, '');
  const message = `${summary.message}\n\nRincian: Pengaturan > AIRA (MCP) > Riwayat panggilan${base ? `\n${base}${link}` : ''}`;
  return notifyUsers(prisma, {
    userIds: users.map((u) => u.id),
    type: AIRA_SUMMARY_TYPE,
    title: summary.title,
    message,
    metadata: { from: from.toISOString(), until: until.toISOString(), openCalls: summary.openCalls, link },
  });
}
