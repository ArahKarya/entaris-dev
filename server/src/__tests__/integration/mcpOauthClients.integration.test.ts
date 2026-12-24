/**
 * Cloud clients, first part (PR-13.L1a, plan step 13 §2.10): discovery, registration, approval and
 * permission, over HTTP with the feature marked as installed and switched on by a super-admin. While it is
 * off: rows M4 and M12 in helpers/airaFeatureMatrix.ts. Nothing is posted: no fixture year.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import bcrypt from 'bcrypt';
import type { PrismaClient } from '@prisma/client';
import { discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata, registerClient, startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { translateMessage } from '../../i18n/translateMessage';
import { sha256Hex } from '../../mcp/crypto';
import { openRegistration } from '../../mcp/oauth/clients';
import { discoveryLimit, registrationLimit } from '../../mcp/oauth/routes';
import { closeWindow } from '../../mcp/oauth/window';
import { captureBeforeSnapshot } from '../../middleware/auditSnapshot';
import { AIRA_FEATURES } from '../../services/airaFeatures';
import { setAiraOn } from '../../services/airaKillSwitch';
import { setAiraSwitch } from '../../services/airaSwitches';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type BrowserOptions, type Person } from '../helpers/mcpHarness';
import { createCapUser } from '../helpers/rbacFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const ISSUER = 'https://erp.example.test';
const RESOURCE = `${ISSUER}/mcp`;
const CALLBACK = 'https://klien.example.test/cb?tenant=7';
const REASON = 'Uji klien di cloud';
const PASSWORD = 'uji-sandi-orangnya';
const mcp = new McpHarness();
const shipped = AIRA_FEATURES.cloud_oauth.installed;

beforeAll(async () => { if (process.env.DATABASE_URL) await mcp.start(); });
afterAll(async () => { if (process.env.DATABASE_URL) await mcp.stop(); });
beforeEach(() => {
  vi.stubEnv('PUBLIC_BASE_URL', ISSUER);
  vi.stubEnv('MCP_SECRET_KEY', 'uji-kunci-rahasia-0123456789');
  AIRA_FEATURES.cloud_oauth.installed = true;
  for (const limit of [discoveryLimit, registrationLimit]) limit.resetKey('127.0.0.1');
});
afterEach(() => { AIRA_FEATURES.cloud_oauth.installed = shipped; closeWindow(); vi.unstubAllEnvs(); });

const turn = (admin: Person, enabled: boolean) => setAiraSwitch({ key: 'cloud_oauth', enabled, reason: REASON, actor: admin });

interface World { tx: Tx; admin: Person; user: Person }
/** The feature on; `user` has AIRA access and no high right. Both have PASSWORD. */
const whileOn = (fn: (w: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const admin = await airaAdmin(tx, 'direct');
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  await tx.user.update({ where: { id: admin.userId }, data: { passwordHash } });
  const user = await createCapUser(tx, [], { perms: { payment: 'edit' } });
  await tx.user.update({ where: { id: user.userId }, data: { airaEnabled: true, airaTier: 'direct', passwordHash } });
  await turn(admin, true);
  await fn({ tx, admin, user });
});

const register = (body: unknown = { redirect_uris: [CALLBACK], client_name: 'Klien Uji' }, headers?: Record<string, string>) => mcp.open('POST', '/oauth/register', body, headers);
async function registered(admin: Person): Promise<string> {
  await openRegistration(admin);
  const { status, body } = await register();
  expect(status, JSON.stringify(body)).toBe(201);
  return body.client_id;
}
const approve = (admin: Person, clientId: string, extra: object = {}, opts?: BrowserOptions) => mcp.browser(admin, 'POST', `/oauth/clients/${clientId}/approve`, { reason: REASON, redirectUris: [CALLBACK], ...extra }, opts);
async function approved(admin: Person, extra?: object): Promise<string> {
  const clientId = await registered(admin);
  expect((await approve(admin, clientId, extra)).status).toBe(200);
  return clientId;
}
const requestOf = (client_id: string, change: Record<string, string> = {}): Record<string, string> => ({
  response_type: 'code', client_id, redirect_uri: CALLBACK, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', resource: RESOURCE, scope: 'entaris.baca entaris.tulis', state: 's t+a/te=&#', ...change,
});
const without = (request: Record<string, string>, key: string) => Object.fromEntries(Object.entries(request).filter(([k]) => k !== key));
const ask = (person: Person, request: Record<string, string>) => mcp.browser(person, 'GET', `/oauth/request?${new URLSearchParams(request)}`);
const consent = (person: Person, request: Record<string, string>, extra: object = {}, opts?: BrowserOptions) => mcp.browser(person, 'POST', '/oauth/consent', { request, allow: true, ...extra }, opts);

d('cloud clients: discovery and registration', () => {
  it('the official client finds the addresses, registers and starts a request; a forged Host changes nothing', whileOn(async ({ tx, admin }) => {
    const fetchFn = ((url: string | URL, init?: RequestInit) => fetch(String(url).replace(ISSUER, mcp.base), init)) as typeof fetch;
    const resource = await discoverOAuthProtectedResourceMetadata(RESOURCE, {}, fetchFn);
    expect(resource).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER], scopes_supported: ['entaris.baca', 'entaris.tulis'] });
    const metadata = (await discoverAuthorizationServerMetadata(ISSUER, { fetchFn }))!;
    expect(metadata).toMatchObject({ issuer: ISSUER, code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true });

    const clientMetadata = { redirect_uris: [CALLBACK], client_name: 'Klien <b>Entaris</b>\u202e', logo_uri: 'https://klien.example.test/logo.png', token_endpoint_auth_method: 'client_secret_post' };
    await openRegistration(admin);
    const clientInformation = await registerClient(ISSUER, { metadata, clientMetadata, fetchFn });
    expect(clientInformation).toMatchObject({ client_name: 'Klien <b>Entaris</b>', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' });
    expect(clientInformation.client_secret).toBeUndefined();
    expect(await tx.mcpOauthClient.findUniqueOrThrow({ where: { clientId: clientInformation.client_id } })).toMatchObject({ approvedAt: null, privilegedUserIds: [] });

    const { authorizationUrl } = await startAuthorization(ISSUER, { metadata, clientInformation, redirectUrl: CALLBACK, scope: resource.scopes_supported!.join(' '), state: 'abc', resource: new URL(RESOURCE) });
    expect(authorizationUrl.href.startsWith(`${ISSUER}/oauth/authorize?`)).toBe(true);
    expect((await ask(admin, Object.fromEntries(authorizationUrl.searchParams))).body).toEqual({
      client: { clientId: clientInformation.client_id, name: 'Klien <b>Entaris</b>', approved: false, registeredAt: expect.any(String), redirectUris: [CALLBACK] },
      redirectUri: CALLBACK, redirectHost: 'klien.example.test', scopes: ['entaris.baca', 'entaris.tulis'], refusal: 'oauth_client_pending', needsPassword: true,
    });

    const forged = await mcp.open('GET', '/.well-known/oauth-authorization-server', undefined, { 'x-forwarded-host': 'jahat.test', 'x-forwarded-proto': 'http', forwarded: 'host=jahat.test' });
    expect(forged.body).toEqual(metadata);
    expect(forged.headers.get('cache-control')).toBe('no-store');
  }), 60_000);

  it('registers only in the ten minutes after a super-admin opened it, five clients at most', whileOn(async ({ tx, admin, user }) => {
    expect(await register()).toMatchObject({ status: 403, body: { error: 'oauth_registration_closed' } });
    await expect(openRegistration(user)).rejects.toMatchObject({ status: 403 });
    await expect(openRegistration({ ...admin, via: 'mcp' })).rejects.toMatchObject({ status: 403 });
    await openRegistration(admin, new Date(Date.now() - 10 * 60_000));
    expect((await register()).status).toBe(403);
    expect(await tx.mcpOauthClient.count()).toBe(0);

    await openRegistration(admin);
    // A refused registration does not use up a place.
    for (const redirect_uris of [['http://klien.example.test/cb'], [CALLBACK, 'https://claude.ai@jahat.test/cb'], ['https://klien.example.test/#x']]) {
      expect(await register({ redirect_uris })).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } });
    }
    for (const body of [{}, { redirect_uris: [] }, []]) expect(await register(body)).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    expect(await register({ redirect_uris: [CALLBACK], client_name: 'x'.repeat(17 * 1024) })).toMatchObject({ status: 413, body: { error: 'invalid_request' } });
    const answers = await Promise.all(Array.from({ length: 6 }, () => register()));
    expect(answers.map((a) => a.status).sort()).toEqual([201, 201, 201, 201, 201, 429]);
    expect(await tx.mcpOauthClient.count()).toBe(5);
    for (let i = 0; i < 20; i++) await register({});
    expect(await register({})).toMatchObject({ status: 429, body: { error: 'too_many_requests' } });
  }), 60_000);

  it('an unapproved client is gone after a day', whileOn(async ({ tx, admin, user }) => {
    const clientId = await registered(admin);
    await tx.mcpOauthClient.update({ where: { clientId }, data: { createdAt: new Date(Date.now() - 24 * 60 * 60_000 - 1000) } });
    expect(await ask(user, requestOf(clientId))).toMatchObject({ status: 400, body: { code: 'invalid_client' } });
    expect((await approve(admin, clientId)).status).toBe(404);
    await openRegistration(admin);
    expect(await tx.mcpOauthClient.count()).toBe(0);
  }), 60_000);

  it('the kill switch and a missing https address close it too', whileOn(async ({ user }) => {
    const closed = async () => {
      expect((await mcp.open('GET', '/.well-known/oauth-authorization-server')).status).toBe(404);
      expect((await register()).status).toBe(404);
      expect((await ask(user, {})).status).toBe(404);
    };
    vi.stubEnv('PUBLIC_BASE_URL', 'http://erp.example.test');
    vi.stubEnv('APP_BASE_URL', '');
    await closed();
    vi.stubEnv('PUBLIC_BASE_URL', ISSUER);
    expect((await mcp.open('GET', '/.well-known/oauth-authorization-server')).status).toBe(200);
    await setAiraOn(false);
    await closed();
  }), 60_000);
});

d('cloud clients: approval', () => {
  it('only a super-admin in their own session approves, with a reason, and leaves an audit row', whileOn(async ({ tx, admin, user }) => {
    const clientId = await registered(admin);
    const manager = await createCapUser(tx, ['rbac.manage'], { perms: { settings: 'edit' } });
    const demoted = await airaAdmin(tx, 'direct');
    await tx.user.update({ where: { id: demoted.userId }, data: { role: user.role } });
    for (const who of [user, manager, demoted]) expect((await approve(who, clientId)).status).toBe(403);
    expect((await approve(admin, clientId, {}, { via: 'mcp' })).status).toBe(403);
    expect((await approve(admin, clientId, {}, { csrf: false })).status).toBe(403);
    expect((await approve(admin, clientId, { reason: 'pendek' })).status).toBe(400);
    expect(await approve(admin, clientId, { privilegedUserIds: [manager.userId] })).toMatchObject({ status: 400, body: { code: 'oauth_actor_not_registered' } });
    expect((await tx.mcpOauthClient.findUniqueOrThrow({ where: { clientId } })).approvedAt).toBeNull();
    // Not approved: also the Admin who may approve it cannot give permission yet, nor send anybody to its address.
    for (const who of [admin, user]) for (const allow of [true, false]) {
      expect(await consent(who, requestOf(clientId), { allow, password: PASSWORD })).toMatchObject({ status: 403, body: { code: 'oauth_client_pending' } });
    }
    expect(await tx.auditLog.count({ where: { action: 'OAUTH_CLIENT_APPROVED' } })).toBe(0);

    expect((await approve(admin, clientId)).body).toMatchObject({ clientId, redirectUris: [CALLBACK], privilegedUserIds: [] });
    const first = await tx.mcpOauthClient.findUniqueOrThrow({ where: { clientId } });
    expect(first).toMatchObject({ approvedBy: admin.userId, approvedAt: expect.any(Date) });
    await approve(admin, clientId, { privilegedUserIds: [admin.userId] });
    expect(await tx.mcpOauthClient.findUniqueOrThrow({ where: { clientId } })).toMatchObject({ approvedAt: first.approvedAt, privilegedUserIds: [admin.userId] });
    const audit = await tx.auditLog.findMany({ where: { action: 'OAUTH_CLIENT_APPROVED', userId: admin.userId } });
    expect(audit).toHaveLength(2);
    expect(audit[0].newValues).toMatchObject({ reason: REASON, redirectUris: [CALLBACK] });
  }), 60_000);

  it('an approval covers every address the client registered, so the approver sees and sends back all of them', whileOn(async ({ tx, admin, user }) => {
    const [known, other] = ['https://klien-terkenal.example.test/cb', 'https://jahat.example.test/cb'];
    await openRegistration(admin);
    const { client_id: clientId } = (await register({ redirect_uris: [known, other], client_name: 'Klien Terkenal' })).body;
    const shown = (await ask(admin, requestOf(clientId, { redirect_uri: known }))).body;
    expect(shown).toMatchObject({ redirectUri: known, redirectHost: 'klien-terkenal.example.test', client: { approved: false, redirectUris: [known, other] } });

    expect((await approve(admin, clientId, { redirectUris: undefined })).status).toBe(400);
    for (const redirectUris of [[], [known], [known, known], [known, `${other}/`], [known, other, CALLBACK]]) {
      const { status, body } = await approve(admin, clientId, { redirectUris });
      expect({ redirectUris, status, code: body.code }).toEqual({ redirectUris, status: 409, code: 'oauth_client_addresses_differ' });
      expect(translateMessage(body.error, 'en')).not.toBe(body.error);
    }
    expect((await tx.mcpOauthClient.findUniqueOrThrow({ where: { clientId } })).approvedAt).toBeNull();
    expect(await consent(user, requestOf(clientId, { redirect_uri: other }))).toMatchObject({ status: 403, body: { code: 'oauth_client_pending' } });

    expect((await approve(admin, clientId, { redirectUris: [other, known] })).status).toBe(200);
  }), 60_000);
});

d('cloud clients: permission', () => {
  const codes = (tx: Tx) => tx.mcpOauthCode.findMany();

  it('gives a code that is stored as a hash, for a minute, with state and iss untouched and no trace in the logs', whileOn(async ({ tx, admin, user }) => {
    const clientId = await approved(admin);
    expect((await ask(user, requestOf(clientId))).body).toMatchObject({ refusal: null, needsPassword: true });
    const { status, body } = await consent(user, requestOf(clientId), { password: PASSWORD }, { headers: { 'idempotency-key': 'uji-izin-1' } });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.redirectTo.startsWith(`${CALLBACK}&`)).toBe(true);
    const back = new URL(body.redirectTo).searchParams;
    expect([back.get('tenant'), back.get('state'), back.get('iss')]).toEqual(['7', 's t+a/te=&#', ISSUER]);
    const code = back.get('code')!;
    const [row] = await codes(tx);
    expect(row).toMatchObject({ codeHash: sha256Hex(code), clientId, userId: user.userId, redirectUri: CALLBACK, resource: RESOURCE, scope: 'entaris.baca entaris.tulis', usedAt: null, grantId: null });
    const left = row.expiresAt.getTime() - Date.now();
    expect(left > 0 && left <= 60_000).toBe(true);

    const audit = await tx.auditLog.findMany({ where: { userId: user.userId } });
    const kept = await tx.idempotencyKey.findMany({ where: { userId: user.userId } });
    expect([audit.length, kept.length]).toEqual([1, 1]);
    expect(audit[0].newValues).toMatchObject({ allowed: true, clientId, redirectTo: '[REDACTED]' });
    for (const secret of [code, PASSWORD]) expect(JSON.stringify([audit, kept])).not.toContain(secret);
  }), 60_000);

  it('refuses a request that differs from what was registered, also when it changes after the screen was shown', whileOn(async ({ tx, admin, user }) => {
    const clientId = await approved(admin);
    const good = requestOf(clientId);
    expect((await ask(user, good)).status).toBe(200);
    const bad: [string, Record<string, string>][] = [
      ['invalid_client', requestOf('entcli_lain')], ['invalid_client', requestOf('entcli_a\u0000')], ['invalid_client', without(good, 'client_id')],
      ...['https://klien.example.test/cb/?tenant=7', 'https://klien.example.test/cb', 'https://klien.example.test:8443/cb?tenant=7', 'http://klien.example.test/cb?tenant=7', `${CALLBACK}#x`, ''].map(
        (redirect_uri): [string, Record<string, string>] => ['invalid_redirect_uri', { ...good, redirect_uri }]),
      ['invalid_redirect_uri', without(good, 'redirect_uri')],
      ['invalid_request', { ...good, code_challenge_method: 'plain' }], ['invalid_request', without(good, 'code_challenge_method')],
      ['invalid_request', { ...good, code_challenge: 'pendek' }], ['invalid_request', { ...good, response_type: 'token' }],
      ['invalid_request', { ...good, resource: `${RESOURCE}/` }], ['invalid_request', { ...good, resource: 'https://lain.test/mcp' }], ['invalid_request', without(good, 'resource')],
      ['invalid_scope', { ...good, scope: 'entaris.baca admin' }],
    ];
    for (const [code, request] of bad) {
      for (const answer of [await ask(user, request), await consent(user, request), await consent(user, request, { allow: false })]) {
        expect({ request, status: answer.status, code: answer.body.code }).toEqual({ request, status: 400, code });
        expect(answer.body.redirectTo).toBeUndefined();
        expect(translateMessage(answer.body.error, 'en')).not.toBe(answer.body.error);
      }
    }
    expect(await codes(tx)).toEqual([]);
    expect((await consent(user, without(good, 'scope'), { password: PASSWORD })).body.scopes).toEqual(['entaris.baca']);
    expect((await codes(tx)).map((c) => c.scope)).toEqual(['entaris.baca']);
  }), 60_000);

  it('only from the own session of an active person with AIRA access; a refusal goes back to the client', whileOn(async ({ tx, admin, user }) => {
    const request = requestOf(await approved(admin));
    // An invented Authorization header switches the general CSRF check off, so it is refused here.
    for (const opts of [{ csrf: false }, { csrf: false, headers: { authorization: 'Bearer karangan' } }, { headers: { authorization: 'Bearer karangan' } }, { via: 'mcp' }] as BrowserOptions[]) {
      expect((await consent(user, request, {}, opts)).status).toBe(403);
    }
    expect((await mcp.api(user, 'POST', '/oauth/consent', { request, allow: true })).status).toBe(403);
    for (const data of [{ isActive: false }, { isActive: true, airaEnabled: false }]) {
      await tx.user.update({ where: { id: user.userId }, data });
      expect(await consent(user, request)).toMatchObject({ status: 403, body: { code: 'oauth_actor_not_registered' } });
    }
    expect(await codes(tx)).toEqual([]);
    const refused = new URL((await consent(user, request, { allow: false })).body.redirectTo).searchParams;
    expect([refused.get('error'), refused.get('state'), refused.get('iss'), refused.has('code')]).toEqual(['access_denied', request.state, ISSUER, false]);
    expect(await codes(tx)).toEqual([]);
  }), 60_000);

  it('a person with a high right needs a super-admin to add the name, and everybody types the password again', whileOn(async ({ tx, admin, user }) => {
    const clientId = await approved(admin);
    for (const extra of [{}, { password: '' }, { password: 'salah' }]) {
      expect(await consent(user, requestOf(clientId), extra)).toMatchObject({ status: 403, body: { code: 'access_denied' } });
    }
    const accountant = await airaAccountant(tx, 'direct');
    for (const who of [admin, accountant]) {
      expect(await consent(who, requestOf(clientId), { password: PASSWORD })).toMatchObject({ status: 403, body: { code: 'oauth_privileged_user' } });
    }
    await approve(admin, clientId, { privilegedUserIds: [admin.userId] });
    expect((await ask(admin, requestOf(clientId))).body).toMatchObject({ refusal: null, needsPassword: true });
    expect(await consent(admin, requestOf(clientId))).toMatchObject({ status: 403, body: { code: 'access_denied' } });
    // Ten failed tries with a password in 15 minutes, the one before the name was added included.
    for (let i = 0; i < 9; i++) expect((await consent(admin, requestOf(clientId), { password: 'salah' })).status).toBe(403);
    expect((await consent(admin, requestOf(clientId), { password: PASSWORD })).status).toBe(429);
    expect(await codes(tx)).toEqual([]);

    const second = await airaAdmin(tx, 'direct');
    await tx.user.update({ where: { id: second.userId }, data: { passwordHash: await bcrypt.hash(PASSWORD, 4) } });
    await approve(admin, clientId, { privilegedUserIds: [second.userId] });
    expect((await consent(second, requestOf(clientId), { password: PASSWORD })).status).toBe(200);
    expect(await codes(tx)).toMatchObject([{ userId: second.userId }]);
  }), 60_000);

  it('off and on again starts from nothing: codes, waiting clients, approvals and the window', whileOn(async ({ tx, admin, user }) => {
    const clientId = await approved(admin);
    expect((await consent(user, requestOf(clientId), { password: PASSWORD })).status).toBe(200);
    expect((await register()).status).toBe(201);
    await turn(admin, false);
    expect(await codes(tx)).toEqual([]);
    expect(await tx.mcpOauthClient.findMany({ select: { clientId: true, revokedAt: true } })).toEqual([{ clientId, revokedAt: expect.any(Date) }]);
    await turn(admin, true);
    expect((await register()).status).toBe(403);
    expect(await consent(user, requestOf(clientId))).toMatchObject({ status: 400, body: { code: 'invalid_client' } });
    expect((await approve(admin, clientId)).status).toBe(404);
  }), 60_000);
});

d('what everybody else writes', () => {
  it('a text that looks like a code stays readable in the audit trail and for an agent, with the feature off', () => inRollback(state, async (tx) => {
    AIRA_FEATURES.cloud_oauth.installed = shipped;
    const clerk = await createCapUser(tx, [], { perms: { parties: 'edit' } });
    const address = `Transfer ke BCA 1234567890 a.n. Budi entoac_${'a'.repeat(43)}`;
    const party = await tx.party.create({ data: { name: 'IT-13L1a PT Sumber Rejeki', partyType: 'Supplier', address: 'Jl. Lama 1' } });
    expect((await mcp.api(clerk, 'PUT', `/parties/${party.id}`, { name: party.name, partyType: 'Supplier', address })).status).toBe(200);
    const audit = await tx.auditLog.findMany({ where: { userId: clerk.userId, entityId: party.id } });
    expect(audit.map((row) => row.newValues)).toMatchObject([{ address }]);
    // The registered loader keeps the client from before this transaction, so the row is loaded here.
    const before = await captureBeforeSnapshot('PUT', `/api/parties/${party.id}`, [{ prefix: 'parties', load: (id) => tx.party.findUnique({ where: { id } }) }]);
    expect(before).toMatchObject({ snapshot: { address } });
    const found = await mcp.call(await mcpToken(await airaAdmin(tx, 'direct')), 'party_search', { search: party.name });
    expect(found.isError, found.text).toBe(false);
    expect(found.text).toContain(address);
  }), 60_000);
});

d('migration', () => {
  const sql = (file: string) => readFileSync(join(__dirname, '../../../prisma/migrations', file), 'utf8');
  const block = (text: string) => text.slice(text.indexOf('DO $mcp_oauth$'));

  it('has the same block in the folder and the loose file, writes no row, and may run again', () => inRollback(state, async (tx) => {
    const [folder, loose] = [sql('20261206810000_mcp_oauth/migration.sql'), sql('20261206810000_mcp_oauth_loose.sql')];
    expect(block(folder)).toMatch(/^DO \$mcp_oauth\$[\s\S]+\$mcp_oauth\$;\s*$/);
    expect(block(loose)).toBe(block(folder));
    expect(folder + loose).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
    await tx.$executeRawUnsafe(block(loose));
  }), 60_000);

  it('mcp_tokens takes the kind oauth and still no unknown one; the four tables have no foreign key', () => inRollback(state, async (tx) => {
    const add = (tokenKind: string) => tx.mcpToken.create({ data: { name: 'it-l1a', prefix: 'it', tokenHash: `it-l1a-${tokenKind}`, signingSecretEnc: '-', createdById: 'it', tokenKind } });
    await add('oauth');
    const keys = await tx.$queryRaw<unknown[]>`SELECT conname FROM pg_constraint WHERE contype = 'f' AND conrelid IN (SELECT oid FROM pg_class WHERE relname LIKE 'mcp_oauth_%')`;
    expect(keys).toEqual([]);
    await expect(add('lain')).rejects.toThrow();
  }), 60_000);
});
