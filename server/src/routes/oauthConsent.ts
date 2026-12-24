// /api/oauth: people approve cloud clients and give them permission (plan step 13 §2.10). Only a person in
// their own browser session: a request with an Authorization header is refused, because authMiddleware skips
// the CSRF check for it, and so is a session of an agent (`via`). Feature off = 404.

import { Router, type NextFunction, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { AuthRequest } from '../middleware/auth';
import { ACCESS_DENIED } from '../mcp/oauth/constants';
import { describeRequest, giveConsent } from '../mcp/oauth/authorize';
import { approveClient } from '../mcp/oauth/clients';
import { activeOauth, type OauthAddresses } from '../mcp/oauth/metadata';
import { AIRA_FEATURE_DISABLED } from '../services/airaSwitches';
import { handleRouteError } from '../utils/errors';
import { validateBody } from '../utils/validate';

const router = Router();

router.use(async (req: AuthRequest, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  const addresses = await activeOauth();
  if (!addresses) return res.status(404).json({ error: 'Sambungan klien AI di cloud sedang tidak aktif.', code: AIRA_FEATURE_DISABLED });
  if (req.headers.authorization !== undefined || !req.user || req.user.via) {
    return res.status(403).json({ error: 'Izin ini hanya diberikan orangnya sendiri, dari sesinya di Entaris.', code: ACCESS_DENIED });
  }
  res.locals.oauth = addresses;
  return next();
});

/** Failed tries with a password, per person: ten in fifteen minutes, as at the login. */
const passwordLimiter = rateLimit({
  windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true,
  skip: (req) => !(req.body as { password?: unknown } | undefined)?.password,
  keyGenerator: (req) => (req as AuthRequest).user!.userId,
  message: { error: 'Terlalu banyak percobaan kata sandi. Coba lagi dalam 15 menit.', code: ACCESS_DENIED },
});

router.get('/request', async (req: AuthRequest, res) => {
  try {
    return res.json(await describeRequest(req.query, req.user!.userId, res.locals.oauth as OauthAddresses));
  } catch (error) {
    return handleRouteError(res, error, 'GET /oauth/request', 'Gagal memeriksa permintaan izin.');
  }
});

/** The request of the client as it arrived, plus the person's answer. */
const ConsentSchema = z.object({ request: z.record(z.string(), z.unknown()), allow: z.boolean(), password: z.string().max(500).optional() });

router.post('/consent', passwordLimiter, async (req: AuthRequest, res) => {
  const body = validateBody(ConsentSchema, req.body, res, () => 'Permintaan izin ini tidak lengkap.');
  if (!body) return;
  try {
    return res.json(await giveConsent({ params: body.request, allow: body.allow, password: body.password, userId: req.user!.userId }, res.locals.oauth as OauthAddresses));
  } catch (error) {
    return handleRouteError(res, error, 'POST /oauth/consent', 'Gagal memberi izin.');
  }
});

const ApproveSchema = z.object({
  reason: z.string().max(500).default(''),
  redirectUris: z.array(z.string().max(2000)).max(5),
  privilegedUserIds: z.array(z.string().min(1).max(64)).max(50).optional(),
});

router.post('/clients/:clientId/approve', async (req: AuthRequest, res) => {
  const body = validateBody(ApproveSchema, req.body, res, () => 'Persetujuan klien ini tidak lengkap.');
  if (!body) return;
  try {
    const client = await approveClient({ ...body, clientId: req.params.clientId as string, actor: req.user!, ip: req.ip });
    return res.json({ id: client.id, clientId: client.clientId, name: client.name, redirectUris: client.redirectUris, approvedAt: client.approvedAt, privilegedUserIds: client.privilegedUserIds });
  } catch (error) {
    return handleRouteError(res, error, 'POST /oauth/clients/:clientId/approve', 'Gagal menyetujui klien.');
  }
});

export default router;
