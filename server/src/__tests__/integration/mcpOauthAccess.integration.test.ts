/**
 * Cloud clients, last server part (PR-13.L1c, plan step 13 §2.10 and row 5a of §2.2, fixture year 2624):
 * /mcp takes the access token of a connection. Over HTTP with the feature marked as installed and
 * switched on; while it is off: rows M4 and M10 in helpers/airaFeatureMatrix.ts.
 */
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcrypt';
import type { PrismaClient } from '@prisma/client';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { CAPABILITY_KEYS, MODULE_KEYS } from '../../constants/modules';
import { translateMessage } from '../../i18n/translateMessage';
import { logger } from '../../lib/logger';
import { sha256Hex } from '../../mcp/crypto';
import { discoveryLimit, registrationLimit, tokenLimit } from '../../mcp/oauth/routes';
import { openRegistration } from '../../mcp/oauth/clients';
import { purgeExpiredOauth } from '../../mcp/oauth/grants';
import { closeWindow } from '../../mcp/oauth/window';
import { resetRateLimits } from '../../mcp/rateLimit';
import { PRIVILEGED_CAPS } from '../../mcp/tokenLimits';
import { checkUploader } from '../../mcp/uploadGate';
import { AIRA_FEATURES } from '../../services/airaFeatures';
import { invalidatePermissionCache } from '../../services/permissionService';
import { signActor } from '../helpers/actorSigner';
import { McpHarness, airaAdmin, answerOf, inRollback, mcpToken, type McpAnswer, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2624;
const DAY = `${Y}-03-10`;
const ISSUER = 'https://erp.example.test';
const RESOURCE = `${ISSUER}/mcp`;
const METADATA = `resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`;
const CALLBACK = 'https://klien.example.test/cb';
const VERIFIER = 'pembukti-uji-0123456789-0123456789-0123456789';
const PASSWORD = 'Sandi-uji-lama-1!';
const REASON = 'Uji klien di cloud';
const BOTH = 'entaris.baca entaris.tulis';
const PING = { jsonrpc: '2.0', id: 1, method: 'ping' };
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const mcp = new McpHarness();
const shipped = AIRA_FEATURES.cloud_oauth.installed;

beforeAll(async () => { if (process.env.DATABASE_URL) await mcp.start(); });
afterAll(async () => { if (process.env.DATABASE_URL) await mcp.stop(); });
beforeEach(() => {
  vi.stubEnv('PUBLIC_BASE_URL', ISSUER);
  vi.stubEnv('MCP_SECRET_KEY', 'uji-kunci-rahasia-0123456789');
  AIRA_FEATURES.cloud_oauth.installed = true;
  for (const limit of [discoveryLimit, registrationLimit, tokenLimit]) limit.resetKey('127.0.0.1');
  resetRateLimits();
});
afterEach(() => { AIRA_FEATURES.cloud_oauth.installed = shipped; closeWindow(); vi.unstubAllEnvs(); });

type Args = Record<string, unknown>;
interface Tokens { access_token: string; refresh_token: string }
interface World {
  tx: Tx; w: PaymentFlowWorld;
  admin: Person;
  /** Level Langsung, every module right, no high right. */
  user: Person;
  clientId: string;
  pay: (amount: number) => Args;
  purchase: (amount: number) => Args;
  payments: () => Promise<number>;
  row: (id: string) => ReturnType<Tx['approvalRequest']['findUniqueOrThrow']>;
  me: (data: object) => Promise<unknown>;
  set: (key: string, enabled: boolean) => Promise<void>;
}

const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  await setCutoverDay(tx, `${Y}-01-01`);
  await salesInvoice(tx, w, { day: DAY, amount: 1_000_000 }); // what the payments below pay
  const admin = await airaAdmin(tx, 'read');
  const user = await createCapUser(tx, CAPABILITY_KEYS.filter((c) => !(PRIVILEGED_CAPS as readonly string[]).includes(c)), { perms: Object.fromEntries(MODULE_KEYS.map((m) => [m, 'edit' as const])) });
  const me = (data: object) => tx.user.update({ where: { id: user.userId }, data });
  await me({ airaEnabled: true, airaTier: 'direct', passwordHash: await bcrypt.hash(PASSWORD, 4) });
  const set = async (key: string, enabled: boolean) => { expect((await mcp.api(admin, 'PUT', `/ai/mcp/switches/${key}`, { enabled, reason: REASON })).status).toBe(200); };
  await set('cloud_oauth', true);
  // The name is whatever the client wrote; it travels with every call.
  const { clientId } = await tx.mcpOauthClient.create({ data: { clientId: `entcli_uji-${tag()}`, name: 'Klien Uji 你好 ✨', redirectUris: [CALLBACK], approvedAt: new Date(), approvedBy: admin.userId } });
  await fn({
    tx, w, admin, user, clientId, me, set,
    pay: (amount) => ({ date: DAY, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount }),
    purchase: (amount) => ({ date: DAY, partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13L1c jasa', rate: amount, timbanganDiterima: 1 })] }),
    payments: () => tx.payment.count({ where: { partyId: w.customerA.id } }),
    row: (id) => tx.approvalRequest.findUniqueOrThrow({ where: { id } }),
  });
});

/** A connection of `user`, from a code as the consent address stores it. */
async function connect({ tx, user, clientId }: World, scope = BOTH): Promise<Tokens> {
  const code = `entoac_${tag().padEnd(43, 'x')}`;
  const codeChallenge = createHash('sha256').update(VERIFIER).digest('base64url');
  await tx.mcpOauthCode.create({ data: { codeHash: sha256Hex(code), clientId, userId: user.userId, redirectUri: CALLBACK, codeChallenge, resource: RESOURCE, scope, expiresAt: new Date(Date.now() + 60_000) } });
  const { status, body } = await mcp.form('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: CALLBACK, code_verifier: VERIFIER, resource: RESOURCE });
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}
const send = (token: string, body: unknown = PING, headers: Record<string, string> = {}) =>
  mcp.open('POST', '/mcp', body, { accept: 'application/json, text/event-stream', ...(token && { authorization: `Bearer ${token}` }), ...headers });
async function call({ access_token }: Pick<Tokens, 'access_token'>, name: string, args: Args = {}): Promise<McpAnswer> {
  const { status, body } = await send(access_token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  if (!body.result) throw new Error(`/mcp HTTP ${status}: ${JSON.stringify(body)}`);
  return answerOf(body.result);
}
const refusal = async (token: string, headers?: Record<string, string>, body?: unknown) => {
  const answer = await send(token, body, headers);
  const { code, message } = { ...answer.body.error?.data, message: answer.body.error?.message };
  if (code.startsWith('oauth_') || code === 'actor_not_allowed') expect(translateMessage(message, 'en'), message).not.toBe(message);
  return [answer.status, code];
};
const grantOf = async (tx: Tx, { access_token }: Tokens) => {
  const { grantId } = await tx.mcpOauthToken.findUniqueOrThrow({ where: { tokenHash: sha256Hex(access_token) } });
  return tx.mcpOauthGrant.findUniqueOrThrow({ where: { id: grantId } });
};
const press = (as: Person, id: string) => mcp.api(as, 'POST', `/approvals/requests/${id}/confirm`);
const decide = (as: Person, id: string, action: string) => mcp.api(as, 'POST', `/approvals/requests/${id}/${action}`, { notes: 'IT-13L1c alasan uji' });
const OWN_PRESS = { ok: true, status: 'pending_approval', konfirmasi_sendiri: true };

d('cloud clients at /mcp', () => {
  it('the official client registers, gets permission and tools, and a payment waits for one press of the person', withWorld(async (c) => {
    const { tx, admin, user } = c;
    const fetchFn = ((url: string | URL, init?: RequestInit) => fetch(String(url).replace(ISSUER, mcp.base), init)) as typeof fetch;
    const kept: { client?: any; tokens?: any; verifier?: string; visit?: URL } = {};
    const provider: OAuthClientProvider = {
      redirectUrl: CALLBACK,
      clientMetadata: { redirect_uris: [CALLBACK], client_name: 'Klien Resmi', scope: BOTH },
      clientInformation: () => kept.client,
      saveClientInformation: (info) => { kept.client = info; },
      tokens: () => kept.tokens,
      saveTokens: (tokens) => { kept.tokens = tokens; },
      redirectToAuthorization: (url) => { kept.visit = url; },
      saveCodeVerifier: (verifier) => { kept.verifier = verifier; },
      codeVerifier: () => kept.verifier!,
    };
    const open = () => new StreamableHTTPClientTransport(new URL(RESOURCE), { authProvider: provider, fetch: fetchFn });
    const about = { name: 'uji', version: '1' };

    // Nothing but the address of /mcp is known to the client: the 401 tells it the rest.
    await openRegistration(admin);
    const first = open();
    await expect(new Client(about).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
    const clientId: string = kept.client.client_id;
    const approved = await mcp.browser(admin, 'POST', `/oauth/clients/${clientId}/approve`, { reason: REASON, redirectUris: [CALLBACK] });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const consent = await mcp.browser(user, 'POST', '/oauth/consent', { request: Object.fromEntries(kept.visit!.searchParams), allow: true, password: PASSWORD });
    expect(consent.status, JSON.stringify(consent.body)).toBe(200);
    await first.finishAuth(new URL(consent.body.redirectTo).searchParams.get('code')!);

    const client = new Client(about);
    await client.connect(open());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['whoami', 'pay_list', 'pay_record', 'party_create']));
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toContain('beli-barang');
    expect((await client.readResource({ uri: 'entaris://prosedur/beli-barang' })).contents).toHaveLength(1);
    const me = answerOf(await client.callTool({ name: 'whoami', arguments: {} })).body;
    expect(me).toMatchObject({ actor: { id: user.userId }, channel: 'cloud', identitas_dari: 'sambungan_cloud', aira: { level: 'direct', level_efektif: 'confirm', arti: expect.stringContaining('menekan Jalankan') } });

    const { body } = answerOf(await client.callTool({ name: 'pay_record', arguments: c.pay(50_000) }));
    expect(body).toMatchObject(OWN_PRESS);
    await client.close();
    const grant = await tx.mcpOauthGrant.findFirstOrThrow({ where: { clientId } });
    expect(await c.row(body.approvalId)).toMatchObject({ status: 'Pending', confirmMode: 'self', via: 'mcp', channel: 'cloud', mcpTokenId: grant.mcpTokenId, requestedBy: user.userId });
    expect(await tx.mcpCallLog.findFirstOrThrow({ where: { approvalId: body.approvalId } })).toMatchObject({ tokenId: grant.mcpTokenId, actorUserId: user.userId, channel: 'cloud', decision: 'queued' });
    expect(await c.payments()).toBe(0);
    expect((await press(admin, body.approvalId)).body).toMatchObject({ code: 'AIRA_CONFIRM_NOT_ALLOWED' });
    expect(await press(user, body.approvalId)).toMatchObject({ status: 200, body: { ok: true, status: 'Approved' } });
    expect(await c.payments()).toBe(1);
    await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [c.w.customerA.id] });
  }), 120_000);

  it('never runs by itself what changes the books: not on level Langsung, not with a tool set to auto, whatever the token row says', withWorld(async (c) => {
    const tokens = await connect(c);
    await c.tx.aiToolConfig.create({ data: { toolName: 'pay_record', tier: 'auto' } });
    await c.tx.mcpToken.update({ where: { id: (await grantOf(c.tx, tokens)).mcpTokenId }, data: { maxTier: null, allUsers: true, allowPrivileged: true, defaultActorUserId: c.admin.userId } });
    for (const [tool, args] of [['pay_record', c.pay(1_000)], ['panggil_tool', { tool: 'pay_record', args: c.pay(1_001) }], ['wh_create', { code: 'IT-13L1C', name: 'IT-13L1c gudang' }]] as [string, Args][]) {
      expect((await call(tokens, tool, args)).body, tool).toMatchObject(OWN_PRESS);
    }
    expect(await c.payments()).toBe(0);
    // Light steps and drafts run; a purchase invoice goes to the one approval of its document.
    expect((await call(tokens, 'party_create', { name: 'IT-13L1c pihak', partyType: 'Customer' })).body).toMatchObject({ ok: true, status: 201 });
    const invoice = (await call(tokens, 'pi_create', c.purchase(10_000))).body;
    expect(invoice).toMatchObject({ ok: true, status: 202, diteruskan_ke_persetujuan: true });
    expect(await c.row(invoice.approvalId)).toMatchObject({ documentType: 'PurchaseInvoice', channel: 'cloud', confirmMode: null });
    await c.tx.aiToolConfig.updateMany({ data: { tier: 'must_approve' } });
    const pinned = (await call(tokens, 'pay_record', c.pay(1_002))).body;
    expect(pinned).toMatchObject({ ok: true, status: 'pending_approval' });
    expect(pinned).not.toHaveProperty('konfirmasi_sendiri');
  }), 90_000);

  it('a level that is lowered counts from the next call, and a waiting request can no longer be pressed', withWorld(async (c) => {
    const tokens = await connect(c);
    const { approvalId } = (await call(tokens, 'pay_record', c.pay(2_000))).body;
    await c.tx.aiToolConfig.create({ data: { toolName: 'pay_record', tier: 'auto' } });
    await c.me({ airaTier: 'standard' });
    const queued = (await call(tokens, 'pay_record', c.pay(2_001))).body;
    expect(queued).toMatchObject({ ok: true, status: 'pending_approval' });
    expect(queued).not.toHaveProperty('konfirmasi_sendiri');
    expect(await press(c.user, approvalId)).toMatchObject({ status: 403, body: { code: 'AIRA_CONFIRM_NOT_ALLOWED' } });
    await c.me({ airaTier: 'read' });
    expect((await call(tokens, 'pay_record', c.pay(2_002))).isError).toBe(true);
    expect((await call(tokens, 'pay_list')).isError).toBe(false);
    expect(await c.payments()).toBe(0);
  }), 90_000);

  it('scope entaris.baca: no write tool in the list, and none can be called', withWorld(async (c) => {
    const tokens = await connect(c, 'entaris.baca');
    const { body } = await send(tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const writes = body.result.tools.filter((t: { annotations?: { readOnlyHint?: boolean } }) => t.annotations?.readOnlyHint !== true);
    expect([body.result.tools.length > 50, writes]).toEqual([true, []]);
    for (const [tool, args] of [['party_create', { name: 'IT-13L1c pihak', partyType: 'Customer' }], ['panggil_tool', { tool: 'pay_record', args: c.pay(1_000) }]] as [string, Args][]) {
      const refused = await call(tokens, tool, args);
      expect([refused.isError, refused.text], tool).toEqual([true, expect.stringContaining('hanya mengizinkan tool baca')]);
    }
    expect((await call(tokens, 'pay_list')).isError).toBe(false);
    expect(await c.tx.approvalRequest.count({ where: { requestedBy: c.user.userId } })).toBe(0);
  }), 60_000);
});

d('cloud clients at /mcp: every call is checked again', () => {
  const CASES: Record<string, [change: (c: World, t: Tokens) => Promise<unknown>, status: number, code: string]> = {
    'the connection is revoked': [async (c, t) => mcp.api(c.admin, 'DELETE', `/ai/mcp/tokens/${(await grantOf(c.tx, t)).mcpTokenId}`), 401, 'oauth_grant_revoked'],
    'only its token row is revoked': [async (c, t) => c.tx.mcpToken.update({ where: { id: (await grantOf(c.tx, t)).mcpTokenId }, data: { revokedAt: new Date() } }), 401, 'oauth_grant_revoked'],
    'the client is revoked': [(c) => c.tx.mcpOauthClient.updateMany({ data: { revokedAt: new Date() } }), 401, 'oauth_grant_revoked'],
    'the client is no longer approved': [(c) => c.tx.mcpOauthClient.updateMany({ data: { approvedAt: null } }), 401, 'oauth_grant_revoked'],
    'AIRA access is taken away': [(c) => mcp.api(c.admin, 'PUT', `/users/${c.user.userId}`, { airaEnabled: false }), 401, 'oauth_grant_revoked'],
    'AIRA access is gone from the table': [(c) => c.me({ airaEnabled: false }), 403, 'actor_not_registered'],
    'the person is deactivated': [(c) => mcp.api(c.admin, 'PATCH', `/users/${c.user.userId}/toggle`), 401, 'oauth_grant_revoked'],
    'the person is inactive in the table': [(c) => c.me({ isActive: false }), 403, 'actor_inactive'],
    'the access token is over': [(c) => c.tx.mcpOauthToken.updateMany({ where: { kind: 'access' }, data: { expiresAt: new Date() } }), 401, 'oauth_token_expired'],
    'the 90 days are over': [(c) => c.tx.mcpOauthGrant.updateMany({ data: { expiresAt: new Date() } }), 401, 'oauth_token_expired'],
    'it was made for another address': [(c) => c.tx.mcpOauthGrant.updateMany({ data: { resource: 'https://lain.example.test/mcp' } }), 401, 'oauth_token_invalid'],
    'Entaris has another address now': [async () => vi.stubEnv('PUBLIC_BASE_URL', 'https://baru.example.test'), 401, 'oauth_token_invalid'],
    'the connection is gone': [(c) => c.tx.mcpOauthGrant.deleteMany(), 401, 'oauth_token_invalid'],
    'the switch cannot be read': [async () => { state.block = 'airaSwitch'; }, 401, 'oauth_token_invalid'],
    'AIRA is switched off': [(c) => c.tx.aiSetting.updateMany({ data: { agenticEnabled: false } }), 503, 'agentic_disabled'],
  };
  it.each(Object.entries(CASES))('%s: the next call is refused', async (_name, [change, status, code]) => withWorld(async (c) => {
    const tokens = await connect(c);
    expect((await send(tokens.access_token)).status).toBe(200);
    await change(c, tokens);
    expect(await refusal(tokens.access_token)).toEqual([status, code]);
    state.block = null;
  })(), 60_000);

  it('an upload link (13.F1) made through a connection ends with it, and is only for its person', withWorld(async (c) => {
    const upload = (tokenId: string, userId = c.user.userId) => checkUploader({ tokenId, userId, standsFor: 'att_upload' });
    const { mcpTokenId, id } = await grantOf(c.tx, await connect(c));
    expect(await upload(mcpTokenId)).toMatchObject({ ok: true, role: c.user.role });
    expect(await upload(mcpTokenId, c.admin.userId)).toMatchObject({ ok: false, status: 403 });
    expect(await upload((await grantOf(c.tx, await connect(c, 'entaris.baca'))).mcpTokenId)).toMatchObject({ ok: false, status: 403 });
    await c.tx.mcpOauthGrant.update({ where: { id }, data: { revokedAt: new Date() } });
    expect(await upload(mcpTokenId)).toMatchObject({ ok: false, status: 403, error: expect.stringContaining('dicabut') });
    const other = await grantOf(c.tx, await connect(c));
    expect(await upload(other.mcpTokenId)).toMatchObject({ ok: true });
    await c.tx.airaSwitch.updateMany({ where: { key: 'cloud_oauth' }, data: { enabled: false } });
    expect(await upload(other.mcpTokenId)).toMatchObject({ ok: false, status: 403 });
  }), 60_000);

  it('someone who gets a high right after the permission waits until a super-admin names them on the client', withWorld(async (c) => {
    const tokens = await connect(c);
    const role = await c.tx.role.findUniqueOrThrow({ where: { key: c.user.role } });
    const names = (privilegedUserIds: string[]) => c.tx.mcpOauthClient.update({ where: { clientId: c.clientId }, data: { privilegedUserIds } });
    // A role that gained one, and a promotion to Admin that went past the user form (which ends the connection).
    await c.tx.roleCapability.create({ data: { roleId: role.id, capability: 'journal.control' } });
    const promote = () => c.me({ role: c.admin.role });
    for (const change of [async () => undefined, promote]) {
      await change();
      invalidatePermissionCache();
      expect(await refusal(tokens.access_token)).toEqual([403, 'actor_not_allowed']);
      await names([c.user.userId]);
      expect((await call(tokens, 'pay_record', c.pay(3_000))).body).toMatchObject(OWN_PRESS);
      await names([]);
    }
  }), 60_000);

  it('an identity sent along is refused, also a signed one and one in the arguments; "cloud" is no channel to sign', withWorld(async (c) => {
    const tokens = await connect(c);
    const signed = signActor('entsig_apa-saja', { uid: c.user.userId, ch: 'cli' });
    const inArguments = (args: Args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: args } });
    const pair = { _entaris_actor: signed['X-Entaris-Actor'], _entaris_actor_sig: signed['X-Entaris-Actor-Sig'] };
    expect(await refusal(tokens.access_token, signed)).toEqual([403, 'actor_not_allowed']);
    expect(await refusal(tokens.access_token, { 'x-entaris-actor-sig': 'x' })).toEqual([403, 'actor_not_allowed']);
    for (const args of [pair, { _entaris_actor: pair._entaris_actor }]) expect(await refusal(tokens.access_token, {}, inArguments(args))).toEqual([403, 'actor_not_allowed']);
    const engine = await mcpToken(c.user);
    expect(await refusal(engine.token, signActor(engine.signingSecret, { uid: c.user.userId, ch: 'cloud' as 'cli' }))).toEqual([401, 'actor_assertion_malformed']);
  }), 60_000);

  it('only an access token opens /mcp: not a refresh token, and not the ordinary token behind the connection', withWorld(async (c) => {
    const tokens = await connect(c);
    const leaked = `entmcp_${'k'.repeat(43)}`;
    await c.tx.mcpToken.update({ where: { id: (await grantOf(c.tx, tokens)).mcpTokenId }, data: { tokenHash: sha256Hex(leaked), defaultActorUserId: c.user.userId } });
    expect(await refusal(leaked)).toEqual([401, 'token_invalid']);
    expect(await refusal(tokens.refresh_token)).toEqual([401, 'token_invalid']);
    expect(await refusal(`entoat_${tokens.refresh_token.slice('entort_'.length)}`)).toEqual([401, 'oauth_token_invalid']);
    // Presented as an access token, the hash of a refresh token opens nothing either.
    await c.tx.mcpOauthToken.updateMany({ where: { tokenHash: sha256Hex(tokens.access_token) }, data: { kind: 'refresh' } });
    expect(await refusal(tokens.access_token)).toEqual([401, 'oauth_token_invalid']);
  }), 60_000);

  it('over the limit of wrong tokens a connection whose old access token was cleaned up still gets the 401 it renews on', withWorld(async (c) => {
    const tokens = await connect(c);
    await c.tx.mcpOauthToken.updateMany({ where: { kind: 'access' }, data: { expiresAt: new Date(Date.now() - 1) } });
    await purgeExpiredOauth();
    const wrong = `entoat_${'z'.repeat(43)}`;
    for (let i = 0; i < 20; i++) await send(wrong);
    expect(await refusal('entmcp_salah')).toEqual([429, 'token_attempts_limited']);

    const warn = vi.spyOn(logger, 'warn');
    for (const token of [wrong, tokens.access_token]) {
      const answer = await send(token);
      expect([answer.status, answer.body.error.data.code]).toEqual([401, 'oauth_token_invalid']);
      expect(answer.headers.get('www-authenticate')).toContain(METADATA);
    }
    expect(warn).not.toHaveBeenCalled(); // over the limit nothing is logged one by one
    warn.mockRestore();
    const renewed = await mcp.form('/oauth/token', { grant_type: 'refresh_token', client_id: c.clientId, refresh_token: tokens.refresh_token, resource: RESOURCE });
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(200);
    expect((await send(renewed.body.access_token)).status).toBe(200);

    // While the feature is off there is nothing to renew: the limit counts for every wrong token.
    await c.set('cloud_oauth', false);
    expect(await refusal(wrong)).toEqual([429, 'token_attempts_limited']);
  }), 60_000);

  it('a 401 names the metadata only while the feature is on; the other tokens work as before', withWorld(async (c) => {
    const engine = await mcpToken(c.user);
    const header = async (token: string) => (await send(token)).headers.get('www-authenticate');
    const [plain, dead] = ['Bearer realm="entaris-mcp"', 'Bearer realm="entaris-mcp", error="invalid_token"'];
    const works = async (amount: number) => {
      expect((await mcp.call(engine, 'pay_record', c.pay(amount))).body).toMatchObject({ ok: true, status: 201 });
      const signed = await mcp.call(engine, 'pay_record', c.pay(amount + 1), { uid: c.user.userId, ch: 'whatsapp' });
      expect(signed.body).toMatchObject({ ok: true, status: 201 });
    };
    const { access_token } = await connect(c);
    expect(await header('')).toBe(`${plain}, ${METADATA}`);
    expect(await header('entmcp_salah')).toBe(`${dead}, ${METADATA}`);
    await works(4_000);
    await c.set('cloud_oauth', false);
    expect(await header('')).toBe(plain);
    expect(await header('entmcp_salah')).toBe(dead);
    expect(await header(access_token)).toBe(dead);
    await works(4_010);
    expect(await c.payments()).toBe(4);
  }), 90_000);
});

d('cloud clients: requests that wait when the connection ends', () => {
  /** Through the settings of the role, which leave the connection as it is. */
  const gainHighRight = async ({ tx, user }: World) => {
    const role = await tx.role.findUniqueOrThrow({ where: { key: user.role } });
    await tx.roleCapability.create({ data: { roleId: role.id, capability: 'journal.control' } });
    invalidatePermissionCache();
  };
  const ENDS: Record<string, [end: (c: World, t: Tokens) => Promise<unknown>, warning: string]> = {
    'the connection is revoked': [async (c, t) => mcp.api(c.admin, 'DELETE', `/ai/mcp/tokens/${(await grantOf(c.tx, t)).mcpTokenId}`), 'sambungan_dicabut'],
    'the client is revoked': [(c) => c.tx.mcpOauthClient.updateMany({ data: { revokedAt: new Date() } }), 'sambungan_dicabut'],
    'the client is no longer approved': [(c) => c.tx.mcpOauthClient.updateMany({ data: { approvedAt: null } }), 'sambungan_dicabut'],
    'the person got a high right': [(c) => gainHighRight(c), 'klien_belum_diizinkan'],
    'the feature is switched off': [(c) => c.set('cloud_oauth', false), 'sambungan_dicabut'],
    'the feature is off without a clean-up, as after a restore': [(c) => c.tx.airaSwitch.deleteMany(), 'sambungan_dicabut'],
    'AIRA is switched off': [(c) => c.tx.aiSetting.updateMany({ data: { agenticEnabled: false } }), 'aira_mati'],
  };
  it.each(Object.entries(ENDS))('%s: they cannot be approved, with no option on, only rejected', async (_name, [end, warning]) => withWorld(async (c) => {
    const tokens = await connect(c);
    const own = (await call(tokens, 'pay_record', c.pay(5_000))).body.approvalId as string;
    const invoice = (await call(tokens, 'pi_create', c.purchase(5_001))).body.approvalId as string;
    await c.me({ airaTier: 'standard' });
    const other = (await call(tokens, 'pay_record', c.pay(5_002))).body.approvalId as string;
    await c.me({ airaTier: 'direct' });
    const ids = [own, invoice, other];
    const shown = async (id: string) => (await mcp.api(c.admin, 'GET', `/approvals/requests/${id}`)).body;
    for (const id of ids) expect(await shown(id)).toMatchObject({ channel: 'cloud', originHeld: false, originWarnings: [] });

    await end(c, tokens);
    for (const id of ids) expect(await shown(id)).toMatchObject({ originHeld: true, originWarnings: [{ code: warning }] });
    for (const refused of [await press(c.user, own), await decide(c.admin, invoice, 'approve'), await decide(c.admin, other, 'approve')]) {
      expect(refused).toMatchObject({ status: 409, body: { code: 'AIRA_REQUEST_HELD', error: expect.stringContaining('klien AI di cloud') } });
      expect(translateMessage(refused.body.error, 'en')).toMatch(/^Cannot be approved/);
    }
    expect([await c.payments(), await c.tx.purchaseInvoice.count({ where: { partyId: c.w.supplierA.id } })]).toEqual([0, 0]);
    for (const id of ids) {
      expect((await decide(c.admin, id, 'reject')).body).toMatchObject({ ok: true, status: 'Rejected' });
    }
  })(), 90_000);

  it('a request of a high-right person runs only while a super-admin names them on the client', withWorld(async (c) => {
    const tokens = await connect(c);
    await gainHighRight(c);
    const name = async (privilegedUserIds: string[]) => {
      const { status, body } = await mcp.browser(c.admin, 'POST', `/oauth/clients/${c.clientId}/approve`, { reason: REASON, redirectUris: [CALLBACK], privilegedUserIds });
      expect(status, JSON.stringify(body)).toBe(200);
    };
    await name([c.user.userId]);
    const own = (await call(tokens, 'pay_record', c.pay(7_000))).body.approvalId as string;
    const shown = async () => (await mcp.api(c.admin, 'GET', `/approvals/requests/${own}`)).body;
    expect(await shown()).toMatchObject({ originHeld: false, originWarnings: [] });

    await name([]);
    expect(await refusal(tokens.access_token)).toEqual([403, 'actor_not_allowed']);
    expect(await shown()).toMatchObject({ originHeld: true, originWarnings: [{ code: 'klien_belum_diizinkan' }] });
    expect(await press(c.user, own)).toMatchObject({ status: 409, body: { code: 'AIRA_REQUEST_HELD' } });
    expect(await c.payments()).toBe(0);

    await name([c.user.userId]);
    expect((await press(c.user, own)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.payments()).toBe(1);
  }), 60_000);

  it('a connection that only ran out holds nothing, and neither does a revoked ordinary token', withWorld(async (c) => {
    const tokens = await connect(c);
    const own = (await call(tokens, 'pay_record', c.pay(6_000))).body.approvalId as string;
    const past = new Date('2026-01-05T00:00:00Z');
    await c.tx.mcpOauthGrant.updateMany({ data: { expiresAt: past } });
    await c.tx.mcpToken.updateMany({ where: { tokenKind: 'oauth' }, data: { expiresAt: past } });
    expect((await press(c.user, own)).body).toMatchObject({ ok: true, status: 'Approved' });

    await c.me({ airaTier: 'standard' });
    const engine = await mcpToken(c.user);
    const { approvalId } = (await mcp.call(engine, 'pay_record', c.pay(6_001))).body;
    await c.tx.mcpToken.update({ where: { id: engine.id }, data: { revokedAt: new Date() } });
    expect((await decide(c.admin, approvalId, 'approve')).body).toMatchObject({ ok: true, status: 'Approved', originWarnings: [{ code: 'token_dicabut' }] });
    expect(await c.payments()).toBe(2);
  }), 60_000);
});
