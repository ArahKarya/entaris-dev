// AIRA config: per-tool overrides and kill switch. Mounted behind requirePerm('settings')
// (GET = view, writes = edit); sensitive endpoints also require rbac.manage.
// MCP tokens, status and call history live in routes/ai/mcp.ts.

import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { requireCap, type AuthRequest } from '../../middleware/auth';
import { validateBody } from '../../utils/validate';
import { BusinessError, handleRouteError } from '../../utils/errors';
import { effectiveTools, getTool, riskToTier } from '../../ai/registry';
import type { ToolDef, ToolTier } from '../../ai/types';
import { isAutoOnBooks } from '../../mcp/toolPolicy';
import { ToolSettingsQuery, listToolSettings } from '../../mcp/toolSettings';
import { AIRA_SWITCHES, readAiraSwitches } from '../../services/airaSwitches';
import { AIRA_GUARDS_UNREADABLE } from '../../middleware/humanOnly';

/** The kunci_auto option keeps tools that change or control the books from being set to run without approval. */
export const AIRA_AUTO_LOCKED = 'AIRA_AUTO_LOCKED';

const router = Router();

// Config responses are sensitive; keep them out of browser/proxy caches.
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Tools

/** The page names the guard options that are on, so it needs the right that GET /ai/mcp/switches needs. */
const requireCapForPage = (req: AuthRequest, res: Response, next: NextFunction) =>
  req.query.page === undefined ? next() : requireCap('rbac.manage')(req, res, next);

// GET /api/ai/config/tools — daftar tool (registry + override) = status efektif. With `page`: one page
// of small rows for the settings screen, with filters (mcp/toolSettings.ts).
router.get('/tools', requireCapForPage, async (req, res) => {
  try {
    if (req.query.page !== undefined) {
      const query = ToolSettingsQuery.safeParse(req.query);
      if (!query.success) return res.status(400).json({ error: 'Parameter tidak valid.' });
      return res.json(await listToolSettings(query.data));
    }
    const overrides = await prisma.aiToolConfig.findMany();
    const map = new Map(overrides.map((o) => [o.toolName, { enabled: o.enabled, tier: o.tier }]));
    return res.json(effectiveTools(map));
  } catch (error) {
    return handleRouteError(res, error, 'GET /ai/config/tools', 'Gagal mengambil daftar tool.');
  }
});

/** Only the fields sent change; null takes the override away, back to the registry default. */
const PatchToolSchema = z
  .object({
    enabled: z.boolean().nullish(),
    tier: z.enum(['auto', 'draft', 'must_approve']).nullish(),
  })
  .refine((b) => b.enabled !== undefined || b.tier !== undefined, {
    message: 'Minimal satu dari enabled/tier harus diisi.',
  });

/** Refuses a setting that lets such a tool run without approval while the kunci_auto option is on. */
async function assertAutoAllowed(tool: ToolDef, tier: ToolTier): Promise<void> {
  if (!isAutoOnBooks(tool, tier)) return;
  const { on, readable } = await readAiraSwitches(prisma);
  if (!readable) throw new BusinessError('Pilihan pengaman AIRA sedang tidak terbaca. Coba lagi sebentar.', AIRA_GUARDS_UNREADABLE, 409);
  if (on.has('kunci_auto')) {
    throw new BusinessError(`Tool '${tool.name}' mengubah atau mengendalikan pembukuan dan tidak bisa disetel otomatis selama pengaman "${AIRA_SWITCHES.kunci_auto.name}" menyala.`, AIRA_AUTO_LOCKED, 409);
  }
}

// PATCH /api/ai/config/tools/:name — ubah enabled/tier 1 tool (override DB)
router.patch('/tools/:name', requireCap('rbac.manage'), async (req: AuthRequest, res) => {
  const body = validateBody(PatchToolSchema, req.body, res);
  if (!body) return;

  try {
    const name = req.params.name as string;
    const tool = getTool(name);
    if (!tool) throw new BusinessError(`Tool '${name}' tidak terdaftar di registry.`);

    // Tool read terkunci ke auto (tak boleh dinaikkan tier-nya).
    if (tool.risk === 'read' && body.tier && body.tier !== 'auto') {
      throw new BusinessError('Tool read terkunci ke tier auto.');
    }

    if (body.tier) await assertAutoAllowed(tool, body.tier);

    const data = {
      ...(body.enabled !== undefined && { enabled: body.enabled }),
      ...(body.tier !== undefined && { tier: body.tier }),
      updatedBy: req.user?.userId ?? null,
    };
    const saved = await prisma.aiToolConfig.upsert({
      where: { toolName: name },
      create: { toolName: name, ...data },
      update: data,
    });
    return res.json({
      name,
      enabled: saved.enabled ?? tool.enabled,
      tier: (saved.tier as ToolTier) ?? riskToTier(tool.risk),
      source: 'override',
    });
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /ai/config/tools/:name', 'Gagal mengubah tool.');
  }
});

// Kill switch

// GET /api/ai/config/settings — singleton; buat default jika belum ada.
router.get('/settings', requireCap('rbac.manage'), async (_req, res) => {
  try {
    let s = await prisma.aiSetting.findFirst();
    if (!s) s = await prisma.aiSetting.create({ data: {} });
    return res.json({ id: s.id, agenticEnabled: s.agenticEnabled, updatedAt: s.updatedAt });
  } catch (error) {
    return handleRouteError(res, error, 'GET /ai/config/settings', 'Gagal mengambil pengaturan AI.');
  }
});

const PutSettingsSchema = z.object({ agenticEnabled: z.boolean() });

// PUT /api/ai/config/settings — kill switch (gate rbac.manage)
router.put('/settings', requireCap('rbac.manage'), async (req, res) => {
  const body = validateBody(PutSettingsSchema, req.body, res);
  if (!body) return;

  try {
    const existing = await prisma.aiSetting.findFirst();
    const saved = existing
      ? await prisma.aiSetting.update({ where: { id: existing.id }, data: { agenticEnabled: body.agenticEnabled } })
      : await prisma.aiSetting.create({ data: { agenticEnabled: body.agenticEnabled } });
    return res.json({ id: saved.id, agenticEnabled: saved.agenticEnabled, updatedAt: saved.updatedAt });
  } catch (error) {
    return handleRouteError(res, error, 'PUT /ai/config/settings', 'Gagal menyimpan pengaturan AI.');
  }
});

export default router;
