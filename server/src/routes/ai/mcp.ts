// Admin REST untuk layer MCP (AIRA): status + kill switch, token servis, riwayat panggilan.
// Mount: /api/ai/mcp dengan requirePerm('settings'); SEMUA endpoint tambah requireCap('rbac.manage').
// Token mentah & signing secret hanya muncul di respons create / rotate-secret (sekali).

import { Router, type Response } from 'express';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { requireCap, type AuthRequest } from '../../middleware/auth';
import { validateBody } from '../../utils/validate';
import { BusinessError, handleRouteError } from '../../utils/errors';
import { csvCell } from '../../utils/csv';
import { businessDayOf, businessToday } from '../../utils/businessDate';
import { localDayRange } from '../../utils/listQuery';
import { listTools } from '../../ai/registry';
import { TOOLSETS } from '../../ai/types';
import { getEngineConfig } from '../../services/chat/config';
import { signConsoleTicket } from '../../services/chat/consoleTicket';
import {
  confirmHeldToken,
  issueMcpToken,
  revokeMcpToken,
  rotateSigningSecret,
  toPublicToken,
  updateMcpToken,
  type PublicMcpToken,
} from '../../mcp/tokenService';
import { rejectRequestsOfToken, waitingRequestsByToken } from '../../mcp/tokenRequests';
import { listTokenPeople, reachesSuperAdmin, superAdminsAmong, unconfirmedSuperAdmins } from '../../mcp/tokenLimits';
import { openCallsWhere } from '../../mcp/callLog';
import { checkToken } from '../../mcp/tokenCheck';
import { LIST_VIEWS } from '../../mcp/listView';
import { RESOLVE_CHECK_OUTCOMES } from '../../mcp/needsCheck';
import { completeFacts, nothingPosted, POSTED, POSTING_TOOLS, postingUnknown, wentThrough } from '../../mcp/postedFacts';
import { clock, resolveUncertainCall } from '../../mcp/retry';
import { SUMMARY_CALLS } from '../../services/airaDailySummary';
import { airaSetting, setAiraOn } from '../../services/airaKillSwitch';
import { asHeld } from '../../services/airaRestoreHold';
import { readAiraMonitor } from '../../services/airaMonitor';
import { listAiraSwitches, maySetAiraSwitch, setAiraSwitch } from '../../services/airaSwitches';

const router = Router();
router.use(requireCap('rbac.manage'));
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Status and kill switch

router.get('/status', async (_req, res) => {
  try {
    const setting = await airaSetting();
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [tokens, calls, overrides] = await Promise.all([
      prisma.mcpToken.findMany({ select: { id: true, revokedAt: true, expiresAt: true } }).then((rows) => rows.map(asHeld)),
      prisma.mcpCallLog.groupBy({ by: ['decision'], where: { createdAt: { gte: since } }, _count: { _all: true } }),
      prisma.aiToolConfig.findMany({ where: { enabled: false } }),
    ]);
    const now = Date.now();
    const registry = listTools();
    const disabled = new Set(overrides.map((o) => o.toolName));
    const byDecision = Object.fromEntries(calls.map((c) => [c.decision, c._count._all]));
    return res.json({
      enabled: setting.agenticEnabled,
      endpoint: { path: '/mcp', transport: 'streamable-http', stateless: true },
      secretKeySource: process.env.MCP_SECRET_KEY ? 'MCP_SECRET_KEY' : 'JWT_SECRET',
      tokens: {
        active: tokens.filter((t) => !t.revokedAt && !(t.expiresAt && t.expiresAt.getTime() <= now)).length,
        total: tokens.length,
      },
      calls24h: { total: calls.reduce((s, c) => s + c._count._all, 0), ...byDecision },
      tools: { total: registry.length, enabled: registry.filter((t) => t.enabled && !disabled.has(t.name)).length },
    });
  } catch (error) {
    return handleRouteError(res, error, 'GET /ai/mcp/status', 'Gagal mengambil status MCP.');
  }
});

router.get('/monitor', async (_req, res) => {
  try {
    return res.json(await readAiraMonitor(new Date()));
  } catch (error) {
    return handleRouteError(res, error, 'GET /ai/mcp/monitor', 'Gagal mengambil pemantauan AIRA.');
  }
});

router.put('/status', async (req, res) => {
  const body = validateBody(z.object({ agenticEnabled: z.boolean() }), req.body, res);
  if (!body) return;
  try {
    return res.json({ enabled: (await setAiraOn(body.agenticEnabled)).agenticEnabled });
  } catch (error) {
    return handleRouteError(res, error, 'PUT /ai/mcp/status', 'Gagal menyimpan status MCP.');
  }
});

// Guard options and features: off until a super-admin switches one on (services/airaSwitches.ts)

const switchesView = async (req: AuthRequest) => ({ data: await listAiraSwitches(), canChange: await maySetAiraSwitch(req.user!) });

router.get('/switches', async (req: AuthRequest, res) => {
  try {
    return res.json(await switchesView(req));
  } catch (error) {
    return handleRouteError(res, error, 'GET /ai/mcp/switches', 'Gagal mengambil pilihan pengaman AIRA.');
  }
});

const SwitchSchema = z.object({ enabled: z.boolean(), reason: z.string().max(500).nullish() });

router.put('/switches/:key', async (req: AuthRequest, res) => {
  const body = validateBody(SwitchSchema, req.body, res);
  if (!body) return;
  try {
    await setAiraSwitch({ key: req.params.key as string, enabled: body.enabled, reason: body.reason ?? '', actor: req.user!, ip: req.ip });
    return res.json(await switchesView(req));
  } catch (error) {
    return handleRouteError(res, error, 'PUT /ai/mcp/switches/:key', 'Gagal mengubah pilihan AIRA. Muat ulang untuk melihat keadaannya, lalu coba lagi.');
  }
});

// Tokens

const futureDate = z
  .string()
  .datetime({ offset: true })
  .refine((v) => new Date(v).getTime() > Date.now(), { message: 'Tanggal kedaluwarsa harus di masa depan.' });

const userId = z.string().min(1).max(64);
/** What both forms may send (limits: mcp/tokenLimits.ts); a field left out keeps its value or gets the default of a new token. */
const tokenFields = {
  defaultActorUserId: userId.nullable().optional(),
  expiresAt: futureDate.transform((v) => new Date(v)).nullable().optional(),
  allUsers: z.boolean().optional(),
  allowPrivileged: z.boolean().optional(),
  allowedUserIds: z.array(userId).max(500).optional(),
  maxTier: z.enum(['read', 'standard']).nullable().optional(),
  allowedToolsets: z.array(z.enum(TOOLSETS)).max(TOOLSETS.length).optional(),
  rateLimitPerMin: z.number().int().min(1).max(6000).optional(),
  // Only what tools/list shows (mcp/listView.ts), not a limit.
  listView: z.enum(LIST_VIEWS).optional(),
  listToolsets: z.array(z.enum(TOOLSETS)).max(TOOLSETS.length).optional(),
};

const CreateTokenSchema = z.object({
  name: z.string().trim().min(1, 'Nama token wajib diisi.').max(80),
  tokenKind: z.enum(['banyak_orang', 'satu_orang', 'jadwal']).optional(),
  ...tokenFields,
});

const PatchTokenSchema = z
  .object({ name: z.string().trim().min(1).max(80).optional(), ...tokenFields })
  .refine((b) => Object.keys(b).length > 0, { message: 'Minimal satu field harus diisi.' });

/** With names, whether the token acts as a super-admin, and who on it waits for a super-admin to confirm; by the roles of today. */
const withNames = async (rows: PublicMcpToken[]) => {
  const ids = [...new Set(rows.flatMap((r) => [r.createdById, ...r.allowedUserIds, ...(r.defaultActorUserId ? [r.defaultActorUserId] : [])]))];
  const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } }) : [];
  const superAdmins = await superAdminsAmong(ids, prisma);
  const names = new Map(users.map((u) => [u.id, u.fullName]));
  return rows.map((r) => ({
    ...r,
    actsAsSuperAdmin: reachesSuperAdmin(r, superAdmins),
    unconfirmedSuperAdmins: unconfirmedSuperAdmins(r, superAdmins).map((id) => names.get(id) ?? id),
    createdByName: names.get(r.createdById) ?? null,
    defaultActorName: r.defaultActorUserId ? (names.get(r.defaultActorUserId) ?? null) : null,
    allowedUsers: r.allowedUserIds.map((id) => ({ id, fullName: names.get(id) ?? null })),
  }));
};

// Whom a token can be made for, and whether this person may choose a super-admin among them.
router.get('/token-people', async (req: AuthRequest, res) => {
  try {
    return res.json({ data: await listTokenPeople(), canChooseSuperAdmin: await maySetAiraSwitch(req.user!) });
  } catch (error) {
    return handleRouteError(res, error, 'GET /ai/mcp/token-people', 'Gagal mengambil daftar pengguna AIRA.');
  }
});

router.get('/tokens', async (_req, res) => {
  try {
    const rows = await prisma.mcpToken.findMany({ orderBy: { createdAt: 'desc' } });
    const waiting = await waitingRequestsByToken(rows.map((r) => r.id));
    return res.json((await withNames(rows.map(toPublicToken))).map((r) => ({ ...r, waitingRequests: waiting.get(r.id) ?? 0 })));
  } catch (error) {
    return handleRouteError(res, error, 'GET /ai/mcp/tokens', 'Gagal mengambil daftar token.');
  }
});

router.post('/tokens', async (req: AuthRequest, res) => {
  const body = validateBody(CreateTokenSchema, req.body, res);
  if (!body) return;
  try {
    const created = await issueMcpToken(body, req.user!);
    // token + signingSecret: ditampilkan SEKALI. Tidak disimpan dalam bentuk terbaca.
    return res.status(201).json({ ...(await withNames([created.record]))[0], token: created.token, signingSecret: created.signingSecret });
  } catch (error) {
    return handleRouteError(res, error, 'POST /ai/mcp/tokens', 'Gagal membuat token MCP.');
  }
});

router.patch('/tokens/:id', async (req: AuthRequest, res) => {
  const body = validateBody(PatchTokenSchema, req.body, res);
  if (!body) return;
  try {
    return res.json((await withNames([await updateMcpToken(req.params.id as string, body, req.user!)]))[0]);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /ai/mcp/tokens/:id', 'Gagal mengubah token MCP.');
  }
});

const RevokeSchema = z.object({ rejectRequests: z.boolean().optional() });

// With `rejectRequests`, also rejects what the token asked for and still waits. The token is revoked
// first, and stays so whatever becomes of the requests: `requests.failed` names those left.
const revoke = async (req: AuthRequest, res: import('express').Response) => {
  const body = validateBody(RevokeSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const token = await revokeMcpToken(req.params.id as string);
    return res.json(body.rejectRequests ? { ...token, requests: await rejectRequestsOfToken(token, req.user!) } : token);
  } catch (error) {
    return handleRouteError(res, error, 'revoke /ai/mcp/tokens/:id', 'Gagal mencabut token MCP.');
  }
};
router.delete('/tokens/:id', revoke);
router.post('/tokens/:id/revoke', revoke);

router.post('/tokens/:id/rotate-secret', async (req: AuthRequest, res) => {
  try {
    const r = await rotateSigningSecret(req.params.id as string, req.user!);
    return res.json({ ...r.record, signingSecret: r.signingSecret });
  } catch (error) {
    return handleRouteError(res, error, 'POST /ai/mcp/tokens/:id/rotate-secret', 'Gagal memutar signing secret.');
  }
});

// A super-admin confirms a token that a restored backup left without its limits (services/airaTokenHold.ts).
router.post('/tokens/:id/confirm-limits', async (req: AuthRequest, res) => {
  try {
    return res.json((await withNames([await confirmHeldToken(req.params.id as string, req.user!)]))[0]);
  } catch (error) {
    return handleRouteError(res, error, 'POST /ai/mcp/tokens/:id/confirm-limits', 'Gagal mengonfirmasi token MCP.');
  }
});

// What a call for this person through this token would get now; reads only (mcp/tokenCheck.ts).
router.post('/tokens/:id/check', async (req: AuthRequest, res) => {
  const body = validateBody(z.object({ userId }), req.body, res);
  if (!body) return;
  try {
    const result = await checkToken(req.params.id as string, body.userId);
    return result ? res.json(result) : res.status(404).json({ error: 'Token MCP tidak ditemukan.' });
  } catch (error) {
    return handleRouteError(res, error, 'POST /ai/mcp/tokens/:id/check', 'Gagal menguji sambungan token.');
  }
});

// Konsol pengaturan engine AIRA: tiket sekali pakai untuk masuk sebagai pengguna ini.
// Tiket dikirim di field `token` (disamarkan oleh audit trail); URL lengkap dirakit klien.

router.post('/console', async (req: AuthRequest, res) => {
  try {
    const engine = getEngineConfig();
    if (!engine.turnSecret || !engine.consoleUrl) {
      throw new BusinessError(
        'AIRA Engine belum dikonfigurasi: isi AIRA_ENGINE_TURN_SECRET dan AIRA_ENGINE_URL (atau AIRA_CONSOLE_URL) di server.',
      );
    }
    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { id: true, fullName: true, username: true, isActive: true },
    });
    if (!user?.isActive) throw new BusinessError('Pengguna tidak aktif.');
    const { ticket, expiresAt } = signConsoleTicket(engine.turnSecret, user.id, user.fullName || user.username);
    return res.json({ consoleUrl: engine.consoleUrl, token: ticket, expiresAt });
  } catch (error) {
    return handleRouteError(res, error, 'POST /ai/mcp/console', 'Gagal membuat tautan AIRA Engine.');
  }
});

// Call history

const CallsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  decision: z.enum(['allowed', 'queued', 'denied', 'error', 'inflight', 'uncertain']).optional(),
  tool: z.string().max(100).optional(),
  tokenId: z.string().max(64).optional(),
  actor: z.string().max(100).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** true = only calls that posted something. */
  posted: z.enum(['true', 'false']).optional(),
  /** true = only calls of the kinds the daily summary tells about: controls and decisions too. */
  summary: z.enum(['true', 'false']).optional(),
  /** csv = every call of the filter, without pages. */
  format: z.enum(['json', 'csv']).default('json'),
});

type CallsFilter = z.infer<typeof CallsQuery>;

async function callsWhere(q: CallsFilter): Promise<Prisma.McpCallLogWhereInput> {
  let actorIds: string[] | undefined;
  if (q.actor) {
    const users = await prisma.user.findMany({
      where: { OR: [{ id: q.actor }, { fullName: { contains: q.actor, mode: 'insensitive' } }, { email: { contains: q.actor, mode: 'insensitive' } }] },
      select: { id: true },
      take: 50,
    });
    actorIds = users.map((u) => u.id);
  }
  const range = localDayRange(q.startDate, q.endDate);
  return {
    ...(q.decision && { decision: q.decision }),
    ...(q.tokenId && { tokenId: q.tokenId }),
    ...(actorIds && { actorUserId: { in: actorIds } }),
    ...((range.gte || range.lt) && { createdAt: range }),
    AND: [q.tool ? { tool: { contains: q.tool, mode: 'insensitive' } } : {}, q.posted === 'true' ? POSTED : {}, q.summary === 'true' ? SUMMARY_CALLS : {}],
  };
}

/** Rows of the call history, newest first, with the document each write recorded. */
async function callRows(where: Prisma.McpCallLogWhereInput, page: { skip?: number; take: number; cursor?: { id: string } }) {
  const rows = await prisma.mcpCallLog.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...page,
    // resultJson (hasil replay) tidak dikirim ke daftar.
    select: {
      id: true, tokenId: true, actorUserId: true, channel: true, tool: true, risk: true, decision: true, httpStatus: true,
      durationMs: true, approvalId: true, error: true, idempotencyKey: true, createdAt: true, docId: true, docNumber: true, amount: true,
      clientIp: true, rowCount: true,
      token: { select: { name: true } },
    },
  });
  const ids = [...new Set(rows.map((r) => r.actorUserId).filter((x): x is string => !!x))];
  const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } }) : [];
  const names = new Map(users.map((u) => [u.id, u.fullName]));
  const facts = await completeFacts(rows.map((r) => ({
    tool: r.tool, facts: { docId: r.docId ?? undefined, docNumber: r.docNumber ?? undefined, amount: r.amount?.toFixed(2) },
  })));
  return rows.map(({ token, ...r }, i) => {
    const went = r.risk !== 'read' && wentThrough(r);
    const none = nothingPosted(facts[i]);
    const byApproval = r.decision === 'queued' || (r.decision === 'allowed' && r.httpStatus === 202);
    return {
      ...r, tokenName: token.name, actorName: r.actorUserId ? (names.get(r.actorUserId) ?? null) : null,
      docNumber: facts[i].docNumber ?? null, amount: none ? null : facts[i].amount ?? null,
      /** A posting whose value nobody told. */
      amountUnknown: went && !none && !facts[i].amount && r.tool in POSTING_TOOLS && !postingUnknown(r.tool, facts[i]),
      mode: byApproval ? 'persetujuan' : went ? 'langsung' : null,
    };
  });
}

/** One page of the call history: the calls whose outcome nobody knows come first, whatever their date. */
async function callPage(where: Prisma.McpCallLogWhereInput, { page, limit }: CallsFilter) {
  const open = openCallsWhere(new Date());
  const among = (part: Prisma.McpCallLogWhereInput): Prisma.McpCallLogWhereInput => ({ ...where, AND: [...(where.AND as Prisma.McpCallLogWhereInput[]), part] });
  const [total, pinned] = [await prisma.mcpCallLog.count({ where }), await prisma.mcpCallLog.count({ where: among(open) })];
  const skip = (page - 1) * limit;
  const first = skip < pinned ? await callRows(among(open), { skip, take: limit }) : [];
  const rest = first.length < limit ? await callRows(among({ NOT: open }), { skip: Math.max(0, skip - pinned), take: limit - first.length }) : [];
  return { data: [...first, ...rest], total, page, limit };
}

const CSV_HEADER = ['Waktu', 'Orang', 'Channel', 'Token', 'Tool', 'Risiko', 'Keputusan', 'Cara', 'Status HTTP', 'Nomor dokumen', 'ID dokumen', 'Nilai', 'ID persetujuan', 'Galat', 'Alamat IP', 'Jumlah baris'];
const CSV_BATCH = 500;

/** Every call the filter finds, read in batches, so nothing is cut off. */
async function sendCallsCsv(res: Response, where: Prisma.McpCallLogWhereInput): Promise<void> {
  const line = (cells: unknown[]) => `${cells.map(csvCell).join(',')}\r\n`;
  let rows = await callRows(where, { take: CSV_BATCH });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="riwayat-aira-${businessToday()}.csv"`);
  res.write(`\uFEFF${line(CSV_HEADER)}`);
  while (rows.length) {
    res.write(rows.map((r) => line([
      `${businessDayOf(r.createdAt)} ${clock(r.createdAt)}`, r.actorName, r.channel, r.tokenName, r.tool, r.risk, r.decision, r.mode, r.httpStatus,
      r.docNumber, r.docId, r.amount === null ? (r.amountUnknown ? 'tidak diketahui' : null) : Number(r.amount), r.approvalId, r.error,
      r.clientIp, r.rowCount,
    ])).join(''));
    rows = rows.length < CSV_BATCH ? [] : await callRows(where, { take: CSV_BATCH, skip: 1, cursor: { id: rows[rows.length - 1].id } });
  }
  res.end();
}

router.get('/calls', async (req, res) => {
  const parsed = CallsQuery.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Parameter tidak valid.' });
  const q = parsed.data;
  try {
    const where = await callsWhere(q);
    if (q.format === 'csv') return await sendCallsCsv(res, where);
    return res.json(await callPage(where, q));
  } catch (error) {
    if (res.headersSent) { // a CSV cut off halfway must not look complete
      logger.error({ error }, 'GET /ai/mcp/calls (csv) error');
      return res.destroy();
    }
    return handleRouteError(res, error, 'GET /ai/mcp/calls', 'Gagal mengambil riwayat panggilan.');
  }
});

const ResolveCallSchema = z.object({ outcome: z.enum(RESOLVE_CHECK_OUTCOMES), notes: z.string().max(2000).optional() });

// A person closes an uncertain call: recorded, or not recorded (its key may run again).
router.post('/calls/:id/resolve', async (req: AuthRequest, res) => {
  if (req.user!.via) return res.status(403).json({ error: 'Panggilan yang belum pasti hanya ditutup orang di Entaris.' });
  const body = validateBody(ResolveCallSchema, req.body, res);
  if (!body) return;
  try {
    const result = await resolveUncertainCall({ callId: req.params.id as string, outcome: body.outcome, userId: req.user!.userId, note: body.notes });
    if (!result) return res.status(404).json({ error: 'Panggilan tidak ditemukan.' });
    return res.json({ ok: true, ...result });
  } catch (error) {
    return handleRouteError(res, error, 'POST /ai/mcp/calls/:id/resolve', 'Gagal menutup panggilan.');
  }
});

export default router;
