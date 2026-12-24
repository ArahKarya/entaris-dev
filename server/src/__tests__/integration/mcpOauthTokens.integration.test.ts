/**
 * Cloud clients, second part (PR-13.L1b, plan step 13 §2.10): a code becomes a connection, its tokens
 * rotate, and what ends it. Over HTTP with the feature marked as installed and switched on; while it is
 * off: rows M4 and M12 in helpers/airaFeatureMatrix.ts. The races commit their own rows on separate
 * connections and delete them. Nothing is posted: no fixture year.
 */
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcrypt';
import type { PrismaClient } from '@prisma/client';
import { exchangeAuthorization, refreshAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { translateMessage } from '../../i18n/translateMessage';
import { logger } from '../../lib/logger';
import { sha256Hex } from '../../mcp/crypto';
import { giveConsent } from '../../mcp/oauth/authorize';
import { clearCloudOauthInTx } from '../../mcp/oauth/clear';
import { purgeExpiredOauth } from '../../mcp/oauth/grants';
import { authorizationServerMetadata } from '../../mcp/oauth/metadata';
import { tokenLimit } from '../../mcp/oauth/routes';
import { answerTokenRequest } from '../../mcp/oauth/token';
import usersRouter from '../../routes/users';
import { AIRA_FEATURES } from '../../services/airaFeatures';
import { setAiraSwitch } from '../../services/airaSwitches';
import { generateToken } from '../../utils/auth';
import { McpHarness, airaAdmin, inRollback, type Person } from '../helpers/mcpHarness';
import { createCapUser } from '../helpers/rbacFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const ISSUER = 'https://erp.example.test';
const RESOURCE = `${ISSUER}/mcp`;
const ADDRESSES = { issuer: ISSUER, resource: RESOURCE };
const CALLBACK = 'https://klien.example.test/cb';
const VERIFIER = 'pembukti-uji-0123456789-0123456789-0123456789';
const PASSWORD = 'Sandi-uji-lama-1!';
const DAY = 24 * 60 * 60_000;
const s256 = (text: string) => createHash('sha256').update(text).digest('base64url');
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const mcp = new McpHarness();
const shipped = AIRA_FEATURES.cloud_oauth.installed;
/** Everything the test run logs. */
const logged: string[] = [];

beforeAll(async () => { if (process.env.DATABASE_URL) await mcp.start(); });
afterAll(async () => { if (process.env.DATABASE_URL) await mcp.stop(); });
beforeEach(() => {
  vi.stubEnv('PUBLIC_BASE_URL', ISSUER);
  vi.stubEnv('MCP_SECRET_KEY', 'uji-kunci-rahasia-0123456789');
  AIRA_FEATURES.cloud_oauth.installed = true;
  tokenLimit.resetKey('127.0.0.1');
  logged.length = 0;
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => { logged.push(inspect(args, { depth: 12 })); });
  }
});
afterEach(() => { AIRA_FEATURES.cloud_oauth.installed = shipped; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const addClient = (tx: Tx, privilegedUserIds: string[] = []) => tx.mcpOauthClient.create({
  data: { clientId: `entcli_uji-${tag()}`, name: 'Klien Uji', redirectUris: [CALLBACK], approvedAt: new Date(), approvedBy: 'it', privilegedUserIds },
}).then((c) => c.clientId);

/** AIRA access and PASSWORD, which giving permission asks for. */
const enable = async (tx: Tx, { userId }: Person) => tx.user.update({ where: { id: userId }, data: { airaEnabled: true, airaTier: 'direct', passwordHash: await bcrypt.hash(PASSWORD, 4) } });

interface World { tx: Tx; admin: Person; user: Person; clientId: string }
/** The feature on, an approved client, and `user`: AIRA access, no high right. */
const whileOn = (fn: (w: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const admin = await airaAdmin(tx, 'direct');
  const user = await createCapUser(tx, [], { perms: { payment: 'edit' } });
  await enable(tx, user);
  await setAiraSwitch({ key: 'cloud_oauth', enabled: true, reason: 'Uji klien di cloud', actor: admin });
  await fn({ tx, admin, user, clientId: await addClient(tx) });
});

const requestOf = (clientId: string, scope = 'entaris.baca entaris.tulis') => ({ response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, code_challenge: s256(VERIFIER), code_challenge_method: 'S256', resource: RESOURCE, scope });
/** A code from the consent address, as a person gives it. */
async function codeFor({ user, clientId }: Pick<World, 'user' | 'clientId'>, scope?: string): Promise<string> {
  const { status, body } = await mcp.browser(user, 'POST', '/oauth/consent', { request: requestOf(clientId, scope), allow: true, password: PASSWORD });
  expect(status, JSON.stringify(body)).toBe(200);
  return new URL(body.redirectTo).searchParams.get('code')!;
}
const exchangeOf = (clientId: string, code: string): Record<string, string> => ({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: CALLBACK, code_verifier: VERIFIER, resource: RESOURCE });
const refreshOf = (clientId: string, refresh_token: string): Record<string, string> => ({ grant_type: 'refresh_token', client_id: clientId, refresh_token, resource: RESOURCE });
const without = (params: Record<string, string>, key: string) => Object.fromEntries(Object.entries(params).filter(([k]) => k !== key));
const token = (params: Record<string, string> | [string, string][]) => mcp.form('/oauth/token', params);
const refused = (status: number, error: string) => ({ status, body: { error } });

interface Tokens { access_token: string; refresh_token: string; scope: string; expires_in: number }
async function connect(w: Pick<World, 'user' | 'clientId'>, scope?: string): Promise<Tokens> {
  const { status, body } = await token(exchangeOf(w.clientId, await codeFor(w, scope)));
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}
const grantOf = async (tx: Tx, someToken: string) => {
  const { grantId } = await tx.mcpOauthToken.findUniqueOrThrow({ where: { tokenHash: sha256Hex(someToken) } });
  return tx.mcpOauthGrant.findUniqueOrThrow({ where: { id: grantId } });
};
/** The connection is over: marked with the reason, its row in mcp_tokens revoked, nothing renewable. */
async function expectDead(w: World, tokens: Tokens, reason: string) {
  const grant = await grantOf(w.tx, tokens.refresh_token);
  expect(grant).toMatchObject({ revokedAt: expect.any(Date), revokedReason: reason });
  expect((await w.tx.mcpToken.findUniqueOrThrow({ where: { id: grant.mcpTokenId } })).revokedAt).toEqual(expect.any(Date));
  expect(await token(refreshOf(w.clientId, tokens.refresh_token))).toMatchObject(refused(400, 'invalid_grant'));
}
async function expectAlive(w: World, tokens: Tokens) {
  expect((await grantOf(w.tx, tokens.refresh_token)).revokedAt).toBeNull();
}

d('cloud clients: from a code to a connection', () => {
  it('the official client exchanges and renews; the database holds hashes only and the logs nothing', whileOn(async (w) => {
    const { tx, user, clientId } = w;
    const fetchFn = ((url: string | URL, init?: RequestInit) => fetch(String(url).replace(ISSUER, mcp.base), init)) as typeof fetch;
    const official = { metadata: { ...authorizationServerMetadata(ADDRESSES), scopes_supported: undefined }, clientInformation: { client_id: clientId, token_endpoint_auth_method: 'none' }, resource: RESOURCE as unknown as URL, fetchFn };
    const code = await codeFor(w);
    const first = await exchangeAuthorization(ISSUER, { ...official, authorizationCode: code, codeVerifier: VERIFIER, redirectUri: CALLBACK });
    expect(first).toEqual({
      access_token: expect.stringMatching(/^entoat_[\w-]{43}$/), refresh_token: expect.stringMatching(/^entort_[\w-]{43}$/), token_type: 'Bearer', expires_in: 900, scope: 'entaris.baca entaris.tulis',
    });

    const grant = await grantOf(tx, first.access_token);
    expect(grant).toMatchObject({ clientId, userId: user.userId, resource: RESOURCE, scope: 'entaris.baca entaris.tulis', revokedAt: null });
    expect(grant.expiresAt.getTime() - grant.createdAt.getTime()).toBe(90 * DAY);
    expect(await tx.mcpOauthCode.findMany()).toMatchObject([{ codeHash: sha256Hex(code), usedAt: expect.any(Date), grantId: grant.id }]);
    const row = await tx.mcpToken.findUniqueOrThrow({ where: { id: grant.mcpTokenId } });
    expect(row).toMatchObject({
      name: 'Klien cloud: Klien Uji', tokenKind: 'oauth', createdById: user.userId, defaultActorUserId: null, allUsers: false, allowPrivileged: false, allowedUserIds: [user.userId], confirmedUserIds: [], maxTier: 'confirm', expiresAt: grant.expiresAt, revokedAt: null,
    });

    const second = await refreshAuthorization(ISSUER, { ...official, refreshToken: first.refresh_token! });
    expect(second).toMatchObject({ token_type: 'Bearer', scope: first.scope });
    expect(new Set([first.access_token, second.access_token, first.refresh_token, second.refresh_token]).size).toBe(4);
    const stored = await tx.mcpOauthToken.findMany({ where: { grantId: grant.id } });
    expect(stored).toHaveLength(4);
    expect(stored.find((t) => t.tokenHash === sha256Hex(first.refresh_token!))).toMatchObject({ kind: 'refresh', rotatedAt: expect.any(Date) });
    const life = (t: string) => Math.round((stored.find((x) => x.tokenHash === sha256Hex(t))!.expiresAt.getTime() - Date.now()) / 60_000);
    expect([life(second.access_token), life(second.refresh_token!)]).toEqual([15, 30 * 24 * 60]);

    await token({ ...exchangeOf(clientId, code), code_verifier: `${VERIFIER}x` }); // used again: logged
    const all = JSON.stringify([stored, row, grant, await tx.mcpOauthCode.findMany(), await tx.auditLog.findMany({ where: { userId: user.userId } }), logged]);
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of [code, VERIFIER, PASSWORD, first.access_token, first.refresh_token!, second.access_token, second.refresh_token!]) expect(all).not.toContain(secret);
  }), 60_000);

  it('refuses a code that is unknown, expired, of another client, or without its proof, and leaves it unused', whileOn(async (w) => {
    const { tx, clientId } = w;
    const code = await codeFor(w);
    const good = exchangeOf(clientId, code);
    const bad: Record<string, string>[] = [
      { ...good, code: `${code}x` }, { ...good, client_id: await addClient(tx) }, { ...good, code_verifier: `${VERIFIER}x` }, { ...good, code_verifier: s256(VERIFIER) },
      { ...good, redirect_uri: `${CALLBACK}/` }, without(good, 'redirect_uri'),
    ];
    for (const params of bad) expect(await token(params)).toMatchObject(refused(400, 'invalid_grant'));
    const codeHash = sha256Hex(code);
    const { expiresAt } = await tx.mcpOauthCode.findUniqueOrThrow({ where: { codeHash } });
    await tx.mcpOauthCode.update({ where: { codeHash }, data: { expiresAt: new Date() } });
    expect(await token(good)).toMatchObject(refused(400, 'invalid_grant'));
    await tx.mcpOauthCode.update({ where: { codeHash }, data: { expiresAt } });
    await tx.user.update({ where: { id: w.user.userId }, data: { airaEnabled: false } });
    expect(await token(good)).toMatchObject(refused(400, 'invalid_grant'));
    await tx.user.update({ where: { id: w.user.userId }, data: { airaEnabled: true } });
    expect(await tx.mcpOauthGrant.count()).toBe(0);
    expect((await token(good)).status).toBe(200);
  }), 60_000);

  it('answers a wrong request with the codes of the standard, never to be cached', whileOn(async (w) => {
    const good = exchangeOf(w.clientId, await codeFor(w));
    const wanted: [number, string, Record<string, string> | [string, string][]][] = [
      [400, 'invalid_request', {}], [400, 'invalid_request', without(good, 'code')], [400, 'invalid_request', without(good, 'code_verifier')], [400, 'invalid_request', without(good, 'client_id')],
      [400, 'invalid_request', [...Object.entries(good), ['code', good.code]]], [400, 'invalid_request', Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, '1']))],
      [400, 'unsupported_grant_type', { ...good, grant_type: 'client_credentials' }], [400, 'unsupported_grant_type', { ...good, grant_type: 'password' }],
      [401, 'invalid_client', { ...good, client_id: 'entcli_lain' }], [401, 'invalid_client', { ...good, client_id: 'a\u0000' }], [401, 'invalid_client', { ...good, client_id: `${w.clientId}\u0000` }],
      [400, 'invalid_target', without(good, 'resource')], [400, 'invalid_target', { ...good, resource: 'https://lain.test/mcp' }], [400, 'invalid_target', { ...good, resource: `${RESOURCE}/` }],
      [413, 'invalid_request', { ...good, x: 'x'.repeat(17 * 1024) }],
    ];
    for (const [status, error, params] of wanted) {
      const answer = await token(params);
      expect({ status: answer.status, error: answer.body.error, cache: answer.headers.get('cache-control') }).toEqual({ status, error, cache: 'no-store' });
    }
    expect((await mcp.open('POST', '/oauth/token', good)).body.error).toBe('invalid_request'); // JSON instead of a form
    await w.tx.mcpOauthClient.updateMany({ data: { approvedAt: null } });
    expect(await token(good)).toMatchObject(refused(401, 'invalid_client'));
    await w.tx.mcpOauthClient.updateMany({ data: { approvedAt: new Date() } });
    const ok = await token(good);
    expect([ok.status, ok.headers.get('cache-control')]).toEqual([200, 'no-store']);
    for (let i = 0; i < 60; i++) await token({});
    expect(await token({})).toMatchObject(refused(429, 'too_many_requests'));
  }), 60_000);

  it('a code used twice ends the connection it became, whatever else is wrong with the second use', whileOn(async (w) => {
    for (const change of [{}, { code_verifier: 'x'.repeat(43) }, { client_id: await addClient(w.tx) }] as Record<string, string>[]) {
      const code = await codeFor(w);
      const tokens = (await token(exchangeOf(w.clientId, code))).body;
      expect(await token({ ...exchangeOf(w.clientId, code), ...change })).toMatchObject(refused(400, 'invalid_grant'));
      await expectDead(w, tokens, 'reused');
    }
  }), 60_000);
});

d('cloud clients: renewing', () => {
  it('a refresh token works once: using it again ends the whole connection', whileOn(async (w) => {
    const first = await connect(w);
    const other = await connect(w);
    const second = (await token(refreshOf(w.clientId, first.refresh_token))).body;
    expect(await token(refreshOf(w.clientId, first.refresh_token))).toMatchObject(refused(400, 'invalid_grant'));
    await expectDead(w, second, 'reused');
    await expectAlive(w, other);
  }), 60_000);

  it('never for another address, client or wider scope, nor with an access token; a refusal uses nothing up', whileOn(async (w) => {
    const { tx, clientId } = w;
    const reading = await connect(w, 'entaris.baca');
    expect(reading.scope).toBe('entaris.baca');
    expect((await tx.mcpToken.findUniqueOrThrow({ where: { id: (await grantOf(tx, reading.access_token)).mcpTokenId } })).maxTier).toBe('read');
    const good = refreshOf(clientId, reading.refresh_token);
    expect(await token({ ...good, resource: 'https://lain.test/mcp' })).toMatchObject(refused(400, 'invalid_target'));
    expect(await token(without(good, 'resource'))).toMatchObject(refused(400, 'invalid_target'));
    for (const scope of ['entaris.baca entaris.tulis', 'entaris.tulis', 'admin']) expect(await token({ ...good, scope })).toMatchObject(refused(400, 'invalid_scope'));
    expect(await token({ ...good, client_id: await addClient(tx) })).toMatchObject(refused(400, 'invalid_grant'));
    expect(await token({ ...good, refresh_token: reading.access_token })).toMatchObject(refused(400, 'invalid_grant'));
    expect(await token({ ...good, scope: 'entaris.baca' })).toMatchObject({ status: 200, body: { scope: 'entaris.baca' } });
  }), 60_000);

  it('stops at the end of the token and of the 90 days, which renewing does not move', whileOn(async (w) => {
    const tokens = await connect(w);
    const grant = await grantOf(w.tx, tokens.refresh_token);
    const at = (ms: number) => new Date(grant.createdAt.getTime() + ms);
    const renew = (refresh_token: string, now: Date) => answerTokenRequest(refreshOf(w.clientId, refresh_token), ADDRESSES, now);
    await expect(renew(tokens.refresh_token, at(30 * DAY + 1000))).rejects.toMatchObject({ status: 400, code: 'invalid_grant' });
    let current = tokens.refresh_token;
    for (const day of [29, 58, 87]) current = (await renew(current, at(day * DAY))).refresh_token;
    const last = await renew(current, at(90 * DAY - 60_000));
    expect(last.expires_in).toBe(60);
    const ends = await w.tx.mcpOauthToken.findMany({ where: { tokenHash: { in: [sha256Hex(last.access_token), sha256Hex(last.refresh_token)] } } });
    expect(ends.map((t) => t.expiresAt)).toEqual([grant.expiresAt, grant.expiresAt]);
    await expect(renew(last.refresh_token, at(90 * DAY))).rejects.toMatchObject({ code: 'invalid_grant' });
  }), 60_000);

  it('someone who gets a high right waits until a super-admin names them on the client', whileOn(async (w) => {
    const { tx, user, clientId } = w;
    const tokens = await connect(w);
    const role = await tx.role.findUniqueOrThrow({ where: { key: user.role } });
    await tx.roleCapability.create({ data: { roleId: role.id, capability: 'journal.control' } });
    expect(await token(refreshOf(clientId, tokens.refresh_token))).toMatchObject(refused(400, 'invalid_grant'));
    await expectAlive(w, tokens);
    await tx.mcpOauthClient.update({ where: { clientId }, data: { privilegedUserIds: [user.userId] } });
    expect((await token(refreshOf(clientId, tokens.refresh_token))).status).toBe(200);
  }), 60_000);
});

d('cloud clients: what ends a connection', () => {
  const NEW_PASSWORD = 'Sandi-uji-baru-9!';
  const edit = ({ admin, user }: World, body: object) => mcp.api(admin, 'PUT', `/users/${user.userId}`, body);
  const cases: [string, string, (w: World) => Promise<{ status: number }>][] = [
    ['an Admin sets a new password', 'password_changed', (w) => edit(w, { password: NEW_PASSWORD })],
    ['the role changes', 'role_changed', async (w) => edit(w, { role: (await createCapUser(w.tx, [])).role })],
    ['the account is switched off in the form', 'deactivated', (w) => edit(w, { isActive: false })],
    ['the account is switched off in the list', 'deactivated', ({ admin, user }) => mcp.api(admin, 'PATCH', `/users/${user.userId}/toggle`)],
    ['AIRA access is taken away', 'aira_access_removed', (w) => edit(w, { airaEnabled: false })],
  ];
  it.each(cases)('%s: connections and unused codes are gone, and putting it back revives nothing', async (_name, reason, change) => whileOn(async (w) => {
    const { tx, user, clientId } = w;
    const tokens = await connect(w);
    const waiting = await codeFor(w);
    const other = await createCapUser(tx, []);
    await enable(tx, other);
    const theirs = await connect({ user: other, clientId });
    const { status } = await change(w);
    expect(status).toBe(200);
    await expectDead(w, tokens, reason);
    await tx.user.update({ where: { id: user.userId }, data: { role: user.role } });
    expect((await edit(w, { isActive: true, airaEnabled: true })).status).toBe(200);
    await expectDead(w, tokens, reason);
    expect(await token(exchangeOf(clientId, waiting))).toMatchObject(refused(400, 'invalid_grant'));
    await expectAlive(w, theirs);
  })(), 60_000);

  it('the own password changed; an edit that takes nothing away, and switching the account on, end nothing', whileOn(async (w) => {
    const { tx, user, admin } = w;
    const tokens = await connect(w);
    expect((await edit(w, { fullName: 'Nama Baru', role: user.role, isActive: true, airaEnabled: true, airaTier: 'standard' })).status).toBe(200);
    await tx.user.update({ where: { id: user.userId }, data: { isActive: false } });
    expect((await mcp.api(admin, 'PATCH', `/users/${user.userId}/toggle`)).body).toMatchObject({ isActive: true });
    await expectAlive(w, tokens);
    expect((await edit(w, { password: PASSWORD })).status).toBe(200);
    const again = await connect(w);
    expect((await mcp.api(user, 'PUT', '/users/me/password', { currentPassword: 'salah', newPassword: NEW_PASSWORD })).status).toBe(400);
    await expectAlive(w, again);
    expect((await mcp.api(user, 'PUT', '/users/me/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    await expectDead(w, again, 'password_changed');
  }), 60_000);

  it('a session from before the password changed makes no new connection, without a password or with the old one', whileOn(async (w) => {
    const { tx, user, clientId } = w;
    const cookie = `token=${generateToken(user)}; csrf-token=uji-csrf`;
    const consent = (password?: string) => mcp.browser(user, 'POST', '/oauth/consent', { request: requestOf(clientId), allow: true, password }, { headers: { cookie } });
    expect((await edit(w, { password: NEW_PASSWORD })).status).toBe(200);
    for (const password of [undefined, PASSWORD]) expect(await consent(password)).toMatchObject({ status: 403, body: { code: 'access_denied' } });
    expect(await tx.mcpOauthCode.count()).toBe(0);
    expect((await consent(NEW_PASSWORD)).status).toBe(200);
  }), 60_000);

  it('the token routes only revoke its row, also for an Admin, and that ends the connection', whileOn(async (w) => {
    const { tx, admin } = w;
    const tokens = await connect(w);
    const { mcpTokenId } = await grantOf(tx, tokens.access_token);
    const before = await tx.mcpToken.findUniqueOrThrow({ where: { id: mcpTokenId } });
    const path = `/ai/mcp/tokens/${mcpTokenId}`;
    for (const answer of [await mcp.api(admin, 'PATCH', path, { name: 'x' }), await mcp.api(admin, 'PATCH', path, { maxTier: null, allUsers: true }), await mcp.api(admin, 'POST', `${path}/rotate-secret`)]) {
      expect(answer).toMatchObject({ status: 400, body: { code: 'TOKEN_OAUTH_REVOKE_ONLY' } });
      expect(translateMessage(answer.body.error, 'en')).not.toBe(answer.body.error);
    }
    expect((await mcp.api(admin, 'POST', '/ai/mcp/tokens', { name: 'x', tokenKind: 'oauth', allUsers: true })).status).toBe(400);
    expect(await tx.mcpToken.findUniqueOrThrow({ where: { id: mcpTokenId } })).toEqual(before);
    await expectAlive(w, tokens);
    expect((await mcp.api(admin, 'POST', `${path}/revoke`)).body).toMatchObject({ id: mcpTokenId, status: 'revoked' });
    await expectDead(w, tokens, 'token_revoked');
  }), 60_000);

  it('the client gives it back with either token; an unknown token is no error, a token of another client is', whileOn(async (w) => {
    const revoke = (client_id: string, t: string) => mcp.form('/oauth/revoke', { client_id, token: t, token_type_hint: 'access_token' });
    for (const kind of ['access_token', 'refresh_token'] as const) {
      const tokens = await connect(w);
      expect(await revoke(await addClient(w.tx), tokens[kind])).toMatchObject(refused(400, 'invalid_grant'));
      for (const id of ['entcli_lain', 'a\u0000']) expect(await revoke(id, tokens[kind])).toMatchObject(refused(401, 'invalid_client'));
      await expectAlive(w, tokens);
      const answer = await revoke(w.clientId, tokens[kind]);
      expect([answer.status, answer.headers.get('cache-control')]).toEqual([200, 'no-store']);
      await expectDead(w, tokens, 'client_request');
      expect((await revoke(w.clientId, tokens[kind])).status).toBe(200);
    }
    expect((await revoke(w.clientId, 'entort_tidak-ada')).status).toBe(200);
    expect(await mcp.form('/oauth/revoke', { client_id: w.clientId })).toMatchObject(refused(400, 'invalid_request'));
  }), 60_000);

  it('switching the feature off ends every connection, and switching it on again revives none', whileOn(async (w) => {
    const tokens = await connect(w);
    const turn = (enabled: boolean) => setAiraSwitch({ key: 'cloud_oauth', enabled, reason: 'Uji klien di cloud', actor: w.admin });
    await turn(false);
    expect(await token(refreshOf(w.clientId, tokens.refresh_token))).toMatchObject(refused(404, 'not_found'));
    await turn(true);
    expect(await token(refreshOf(w.clientId, tokens.refresh_token))).toMatchObject(refused(401, 'invalid_client'));
    await w.tx.mcpOauthClient.updateMany({ where: { clientId: w.clientId }, data: { revokedAt: null } });
    await expectDead(w, tokens, 'feature_switched');
  }), 60_000);

  it('the hourly clean-up keeps used codes for a day, and connections as history', whileOn(async (w) => {
    const { tx } = w;
    const tokens = await connect(w);
    await codeFor(w);
    const start = Date.now();
    const left = async (ms: number) => {
      await purgeExpiredOauth(new Date(start + ms));
      return [await tx.mcpOauthCode.count(), await tx.mcpOauthToken.count(), await tx.mcpOauthGrant.count()];
    };
    expect(await left(0)).toEqual([2, 2, 1]);
    expect(await left(16 * 60_000)).toEqual([1, 1, 1]);
    expect(await left(DAY + 60_000)).toEqual([0, 1, 1]);
    expect(await left(31 * DAY)).toEqual([0, 0, 1]);
    expect((await tx.mcpOauthGrant.findMany()).map((g) => g.revokedAt)).toEqual([null]);
    expect(await token(refreshOf(w.clientId, tokens.refresh_token))).toMatchObject(refused(400, 'invalid_grant'));
  }), 60_000);
});

d('cloud clients: requests at the same moment (committed rows, separate connections)', () => {
  interface Committed { db: Tx; user: Person; clientId: string; code: string; exchange: () => ReturnType<typeof answerTokenRequest> }

  async function committed(fn: (c: Committed) => Promise<void>): Promise<void> {
    const db = state.real! as unknown as Tx;
    const user = await createCapUser(db, [], { perms: { users: 'edit' } });
    const clientId = await addClient(db);
    try {
      await enable(db, user);
      const code = `entoac_uji-${tag()}`;
      await db.mcpOauthCode.create({ data: { codeHash: sha256Hex(code), clientId, userId: user.userId, redirectUri: CALLBACK, codeChallenge: s256(VERIFIER), resource: RESOURCE, scope: 'entaris.baca', expiresAt: new Date(Date.now() + 60_000) } });
      await fn({ db, user, clientId, code, exchange: () => answerTokenRequest(exchangeOf(clientId, code), ADDRESSES) });
    } finally {
      const grants = await db.mcpOauthGrant.findMany({ where: { clientId }, select: { id: true } });
      await db.mcpOauthToken.deleteMany({ where: { grantId: { in: grants.map((g) => g.id) } } });
      for (const table of [db.mcpOauthGrant, db.mcpOauthCode, db.mcpOauthClient] as { deleteMany(q: object): Promise<unknown> }[]) await table.deleteMany({ where: { clientId } });
      await db.mcpToken.deleteMany({ where: { createdById: user.userId } });
      await db.user.delete({ where: { id: user.userId } });
      await db.role.delete({ where: { key: user.role } });
    }
  }

  /** Waits until `count` connections of this database wait for a row lock. */
  async function waiting(count: number): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const [{ n }] = await state.real!.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (n >= count) return;
      await new Promise((r) => { setTimeout(r, 50); });
    }
    throw new Error(`fewer than ${count} connections wait for a lock`);
  }

  /** Runs `start` steps one after the other while another connection holds the row, then lets them go. */
  async function heldUp<T>(lock: (tx: Tx) => Promise<unknown>, steps: (() => Promise<T>)[]): Promise<PromiseSettledResult<T>[]> {
    const running: Promise<T>[] = [];
    await state.real!.$transaction(async (tx) => {
      await lock(tx);
      for (const step of steps) {
        running.push(step());
        running.at(-1)!.catch(() => undefined);
        await waiting(running.length);
      }
    }, { timeout: 30_000 });
    return Promise.allSettled(running);
  }
  const codeLock = (code: string) => (tx: Tx) => tx.$queryRaw`SELECT 1 FROM mcp_oauth_codes WHERE code_hash = ${sha256Hex(code)} FOR UPDATE`;
  const verdicts = (results: PromiseSettledResult<unknown>[]) => results.map((r) => (r.status === 'fulfilled' ? 'ok' : (r.reason as { code?: string }).code)).sort();

  it('one code exchanged twice at once: one connection, then revoked', () => committed(async ({ db, clientId, code, exchange }) => {
    expect(verdicts(await heldUp(codeLock(code), [exchange, exchange]))).toEqual(['invalid_grant', 'ok']);
    expect(await db.mcpOauthGrant.findMany({ where: { clientId } })).toMatchObject([{ revokedAt: expect.any(Date), revokedReason: 'reused' }]);
  }), 60_000);

  it('one refresh token used twice at once: at most one new one, and the connection is revoked', () => committed(async ({ db, clientId, exchange }) => {
    const { refresh_token } = await exchange();
    const renew = () => answerTokenRequest(refreshOf(clientId, refresh_token), ADDRESSES);
    const [grant] = await db.mcpOauthGrant.findMany({ where: { clientId } });
    const results = await heldUp((tx) => tx.$queryRaw`SELECT 1 FROM mcp_oauth_grants WHERE id = ${grant.id} FOR UPDATE`, [renew, renew]);
    expect(verdicts(results)).toEqual(['invalid_grant', 'ok']);
    expect(await db.mcpOauthToken.count({ where: { grantId: grant.id, kind: 'refresh', rotatedAt: null } })).toBe(1);
    expect(await db.mcpOauthGrant.findUniqueOrThrow({ where: { id: grant.id } })).toMatchObject({ revokedReason: 'reused' });
  }), 60_000);

  type Off = [name: string, reason: string, run: (c: Committed) => Promise<unknown>];
  const offs: Off[] = [
    ['the account', 'deactivated', ({ user }) => callRoute(usersRouter, 'patch', '/:id/toggle', { params: { id: user.userId }, userId: 'it', role: user.role }).then((r) => { expect(r).toMatchObject({ status: 200, body: { isActive: false } }); })],
    ['the feature', 'feature_switched', () => state.real!.$transaction((tx) => clearCloudOauthInTx(tx))],
  ];
  it.each(offs)('%s is switched off just after a code is claimed: the new connection ends too', (_name, reason, off) => committed(async (c) => {
    expect(verdicts(await heldUp<unknown>(codeLock(c.code), [c.exchange, () => off(c)]))).toEqual(['ok', 'ok']);
    expect(await c.db.mcpOauthGrant.findMany({ where: { clientId: c.clientId } })).toMatchObject([{ revokedReason: reason }]);
  }), 60_000);

  it.each(offs)('%s is switched off just before a code is claimed: no connection', (_name, _reason, off) => committed(async (c) => {
    expect(verdicts(await heldUp<unknown>(codeLock(c.code), [() => off(c), c.exchange]))).toEqual(['invalid_grant', 'ok']);
    expect(await c.db.mcpOauthGrant.count({ where: { clientId: c.clientId } })).toBe(0);
  }), 60_000);

  const NEW_PASSWORD = 'Sandi-uji-baru-9!';
  const changePassword = async ({ user }: Committed) => {
    const answer = await callRoute(usersRouter, 'put', '/me/password', { body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, userId: user.userId, role: user.role });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  };
  const consent = ({ user, clientId }: Committed) => giveConsent({ params: requestOf(clientId), allow: true, password: PASSWORD, userId: user.userId }, ADDRESSES);
  const codesLeft = ({ db, user }: Committed) => db.mcpOauthCode.count({ where: { userId: user.userId } });

  it('the password changes after consent has compared the old one: no code is left', () => committed(async (c) => {
    const compare = bcrypt.compare.bind(bcrypt) as (data: string, hash: string) => Promise<boolean>;
    const spy = vi.spyOn(bcrypt, 'compare') as unknown as { mockImplementationOnce(fn: typeof compare): unknown };
    spy.mockImplementationOnce(async (data, hash) => {
      const same = await compare(data, hash);
      await changePassword(c);
      return same;
    });
    await expect(consent(c)).rejects.toMatchObject({ status: 403, code: 'access_denied' });
    expect(await codesLeft(c)).toBe(0);
  }), 60_000);

  it('the password changes while consent is storing its code: the change waits, then deletes it', () => committed(async (c) => {
    const noNewCodes = (tx: Tx) => tx.$executeRaw`LOCK TABLE mcp_oauth_codes IN SHARE MODE`;
    expect(verdicts(await heldUp<unknown>(noNewCodes, [() => consent(c), () => changePassword(c)]))).toEqual(['ok', 'ok']);
    expect(await codesLeft(c)).toBe(0);
  }), 60_000);
});
