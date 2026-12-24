// Addresses of cloud_oauth outside /api, mounted in index.ts before the general `/.well-known` 404. While
// the feature is off they answer 404 before a body is read: without a query or a limit while it is not
// installed, and behind the limit per address once a super-admin could switch it on. The OAuth server
// helpers of the MCP SDK (mcpAuthRouter) are not used: they stay open while a feature is off, take
// registrations at any time, issue client secrets, accept another port on localhost than the one
// registered and open CORS to every site.
// Giving permission needs an Entaris session and is in routes/oauthConsent.ts.

import express, { Router, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { logger } from '../../lib/logger';
import { wellKnownNotFound as notFound } from '../wellKnown';
import { OauthError, registerClient } from './clients';
import { INVALID_REQUEST, OAUTH_BODY_LIMIT } from './constants';
import { activeOauth, authorizationServerMetadata, isOauthInstalled, protectedResourceMetadata, type OauthAddresses } from './metadata';
import { answerRevokeRequest, answerTokenRequest } from './token';

const noStore = (res: Response) => res.setHeader('Cache-Control', 'no-store');

/** Requests per client address and minute; the /api limit does not cover these addresses. */
const perAddress = (limit: number) => rateLimit({
  windowMs: 60_000, limit, standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests', error_description: 'Terlalu banyak permintaan dari alamat ini. Coba lagi sebentar.' },
});

export const oauthDiscovery = Router();
export const discoveryLimit = perAddress(60);

/** Off: on to the 404 every other `/.well-known` address gets. */
const document = (path: string, build: (addresses: OauthAddresses) => object) => oauthDiscovery.get(
  path,
  (_req, _res, next) => next(isOauthInstalled() ? undefined : 'route'),
  discoveryLimit,
  async (_req, res, next) => {
    const addresses = await activeOauth();
    if (!addresses) return next();
    noStore(res);
    return res.json(build(addresses));
  },
);
document('/oauth-protected-resource/mcp', protectedResourceMetadata);
document('/oauth-authorization-server', authorizationServerMetadata);

export const oauthEndpoints = Router();

// The consent screen is a page of the client (13.L2).
oauthEndpoints.get('/authorize', (_req, _res, next) => next('router'));

const whileInstalled = (req: Request, res: Response, next: NextFunction) => (isOauthInstalled() ? next() : notFound(req, res));
const whileOn = async (req: Request, res: Response, next: NextFunction) => {
  res.locals.oauth = await activeOauth();
  return res.locals.oauth ? next() : notFound(req, res);
};

/** On top of the five clients per window: what a refused registration costs. */
export const registrationLimit = perAddress(20);
oauthEndpoints.post('/register', whileInstalled, registrationLimit, whileOn, express.json({ limit: OAUTH_BODY_LIMIT }), async (req, res) => {
  const client = await registerClient(req.body);
  logger.warn({ clientId: client.clientId, name: client.name, ip: req.ip }, 'OAuth: klien baru mendaftar, menunggu super-admin');
  noStore(res);
  res.status(201).json({
    client_id: client.clientId, client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000), client_name: client.name, redirect_uris: client.redirectUris,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  });
});

/** Shared by both: a client renews about four times an hour for each person. */
export const tokenLimit = perAddress(60);
const form = express.urlencoded({ extended: false, limit: OAUTH_BODY_LIMIT, parameterLimit: 20 });
oauthEndpoints.post('/token', whileInstalled, tokenLimit, whileOn, form, async (req, res) => {
  const answer = await answerTokenRequest(req.body, res.locals.oauth as OauthAddresses);
  noStore(res);
  res.json(answer);
});
oauthEndpoints.post('/revoke', whileInstalled, tokenLimit, whileOn, form, async (req, res) => {
  await answerRevokeRequest(req.body);
  noStore(res);
  res.json({});
});

oauthEndpoints.use(notFound);

oauthEndpoints.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  noStore(res);
  if (err instanceof OauthError) return res.status(err.status).json({ error: err.code, error_description: err.message });
  const { type } = (err ?? {}) as { type?: string };
  if (type === 'entity.too.large') return res.status(413).json({ error: INVALID_REQUEST, error_description: `Isi permintaan melebihi ${OAUTH_BODY_LIMIT}.` });
  if (type && /^(entity|encoding|charset|parameters)\./.test(type)) {
    return res.status(400).json({ error: INVALID_REQUEST, error_description: 'Isi permintaan tidak bisa dibaca.' });
  }
  logger.error({ err }, 'OAuth: permintaan gagal');
  return res.status(500).json({ error: 'server_error', error_description: 'Kesalahan internal. Coba lagi.' });
});
