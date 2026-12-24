/**
 * "Off means off" for the risky AIRA features (plan step 13 §2.9, rows M1-M12). M1, M6-M9 and M11 hold
 * for the switch itself (airaFeatureOff.integration.test.ts, services/__tests__/airaSwitches.test.ts).
 * The rows below belong to one feature: the PR that builds a path to it writes its probes here first,
 * and airaSwitches.test.ts fails while an installed feature still owes one.
 */
import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import { sha256Hex } from '../../mcp/crypto';
import { openRegistration } from '../../mcp/oauth/clients';
import { AIRA_FEATURES, type AiraFeatureKey } from '../../services/airaFeatures';
import { setAiraSwitch } from '../../services/airaSwitches';
import type { McpHarness, McpToken, Person } from './mcpHarness';
import type { Tx } from './routeHarness';

export interface FeatureWorld { tx: Tx; mcp: McpHarness; admin: Person; token: McpToken }

export interface OffProbe {
  row: 'M2' | 'M3' | 'M4' | 'M5' | 'M10' | 'M12';
  name: string;
  /** Calls the path while the feature is off and expects a refusal without a trace. */
  check: (w: FeatureWorld) => Promise<void>;
}

/** A valid permission request of an approved client, so only the switch can refuse it. */
async function cloudRequest({ tx, admin }: FeatureWorld): Promise<Record<string, string>> {
  const { clientId, redirectUris } = await tx.mcpOauthClient.create({
    data: { clientId: 'entcli_uji-mati', name: 'Uji', redirectUris: ['https://klien.example.test/cb'], approvedAt: new Date(), approvedBy: admin.userId, privilegedUserIds: [admin.userId] },
  });
  return {
    response_type: 'code', client_id: clientId, redirect_uri: redirectUris[0], code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', resource: 'https://erp.example.test/mcp',
  };
}

/** A code and a connection of that client that would both work, so only the switch can refuse them. */
async function cloudConnection({ tx, admin }: FeatureWorld, { client_id: clientId, redirect_uri: redirectUri, resource }: Record<string, string>) {
  const verifier = 'v'.repeat(43);
  const [code, refresh, access] = [`entoac_${'c'.repeat(43)}`, `entort_${'r'.repeat(43)}`, `entoat_${'a'.repeat(43)}`];
  const expiresAt = new Date(Date.now() + 60_000);
  const about = { clientId, userId: admin.userId, resource, scope: 'entaris.baca', expiresAt };
  await tx.mcpOauthCode.create({ data: { ...about, codeHash: sha256Hex(code), redirectUri, codeChallenge: createHash('sha256').update(verifier).digest('base64url') } });
  const row = await tx.mcpToken.create({ data: { name: 'it-uji-mati', prefix: 'it', tokenHash: 'it-uji-mati', signingSecretEnc: '-', createdById: admin.userId, tokenKind: 'oauth', allUsers: false, allowPrivileged: false, expiresAt } });
  const grant = await tx.mcpOauthGrant.create({ data: { ...about, mcpTokenId: row.id } });
  await tx.mcpOauthToken.createMany({ data: [{ tokenHash: sha256Hex(refresh), grantId: grant.id, kind: 'refresh', expiresAt }, { tokenHash: sha256Hex(access), grantId: grant.id, kind: 'access', expiresAt }] });
  const state = async () => [await tx.mcpOauthCode.findMany(), await tx.mcpOauthGrant.findMany(), await tx.mcpOauthToken.findMany({ orderBy: { tokenHash: 'asc' } }), await tx.mcpToken.count()];
  return {
    access, grantId: grant.id, tokenId: row.id, state,
    exchange: { grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier, resource },
    refresh: { grant_type: 'refresh_token', client_id: clientId, refresh_token: refresh, resource },
    revoke: { client_id: clientId, token: refresh },
  };
}

const atMcp = ({ mcp }: FeatureWorld, token: string) =>
  mcp.open('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' });

const CLOUD_OFF: readonly OffProbe[] = [
  {
    row: 'M4', name: 'every address answers 404 JSON, a static token still works',
    check: async (w) => {
      const request = await cloudRequest(w);
      const wanted: [string, string, unknown?][] = [
        ['GET', '/.well-known/oauth-protected-resource/mcp'], ['GET', '/.well-known/oauth-authorization-server'],
        ['POST', '/oauth/register', { redirect_uris: ['https://klien.example.test/cb'] }], ['POST', '/oauth/token', {}], ['POST', '/oauth/revoke', {}],
      ];
      for (const [method, path, body] of wanted) {
        const answer = await w.mcp.open(method, path, body);
        expect({ path, status: answer.status, body: answer.body }).toEqual({ path, status: 404, body: { error: 'not_found' } });
      }
      const off = { status: 404, body: { code: 'AIRA_FEATURE_DISABLED' } };
      expect(await w.mcp.browser(w.admin, 'GET', `/oauth/request?${new URLSearchParams(request)}`)).toMatchObject(off);
      expect(await w.mcp.browser(w.admin, 'POST', '/oauth/consent', { request, allow: true })).toMatchObject(off);
      expect((await w.mcp.rpc(w.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200);
    },
  },
  {
    row: 'M4', name: 'a code and tokens from before are not exchanged, renewed, revoked or accepted',
    check: async (w) => {
      const before = await cloudConnection(w, await cloudRequest(w));
      const kept = await before.state();
      for (const [path, params] of [['/oauth/token', before.exchange], ['/oauth/token', before.refresh], ['/oauth/revoke', before.revoke]] as const) {
        const answer = await w.mcp.form(path, params);
        expect({ path, status: answer.status, body: answer.body }).toEqual({ path, status: 404, body: { error: 'not_found' } });
      }
      expect(await before.state()).toEqual(kept);
      const refused = await atMcp(w, before.access);
      expect([refused.status, refused.body.error.data.code, refused.headers.get('www-authenticate')]).toEqual([401, 'oauth_token_invalid', 'Bearer realm="entaris-mcp", error="invalid_token"']);
    },
  },
  {
    row: 'M10', name: 'off, on, off, on: a connection from before opens nothing again',
    check: async (w) => {
      const shipped = AIRA_FEATURES.cloud_oauth.installed;
      const turn = (enabled: boolean) => setAiraSwitch({ key: 'cloud_oauth', enabled, reason: 'Uji sakelar fitur', actor: w.admin });
      AIRA_FEATURES.cloud_oauth.installed = true;
      try {
        await turn(true);
        const before = await cloudConnection(w, await cloudRequest(w));
        expect((await atMcp(w, before.access)).status).toBe(200);
        for (const [enabled, code] of [[false, 'oauth_token_invalid'], [true, 'oauth_grant_revoked']] as const) {
          await turn(enabled);
          expect((await atMcp(w, before.access)).body.error.data.code).toBe(code);
        }
        expect(await w.mcp.form('/oauth/token', before.refresh)).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
        expect(await w.tx.mcpOauthGrant.findUniqueOrThrow({ where: { id: before.grantId } })).toMatchObject({ revokedAt: expect.any(Date), revokedReason: 'feature_switched' });
        await turn(false);
      } finally {
        AIRA_FEATURES.cloud_oauth.installed = shipped;
      }
    },
  },
  {
    row: 'M12', name: 'revoking the token row still ends its connection',
    check: async (w) => {
      const { grantId, tokenId } = await cloudConnection(w, await cloudRequest(w));
      expect((await w.mcp.api(w.admin, 'DELETE', `/ai/mcp/tokens/${tokenId}`)).body).toMatchObject({ id: tokenId, status: 'revoked' });
      expect(await w.tx.mcpOauthGrant.findUniqueOrThrow({ where: { id: grantId } })).toMatchObject({ revokedAt: expect.any(Date), revokedReason: 'token_revoked' });
    },
  },
  {
    row: 'M12', name: 'an Admin cannot open registration, approve a client or give permission',
    check: async (w) => {
      const request = await cloudRequest(w);
      const waiting = await w.tx.mcpOauthClient.create({ data: { clientId: 'entcli_uji-menunggu', name: 'Uji', redirectUris: ['https://klien.example.test/cb'] } });
      const clients = () => w.tx.mcpOauthClient.findMany({ orderBy: { clientId: 'asc' } });
      const before = await clients();
      await expect(openRegistration(w.admin)).rejects.toMatchObject({ status: 403, code: 'AIRA_FEATURE_DISABLED' });
      const refused = [
        await w.mcp.browser(w.admin, 'POST', `/oauth/clients/${waiting.clientId}/approve`, { reason: 'Uji menyetujui saat mati', redirectUris: waiting.redirectUris }),
        await w.mcp.browser(w.admin, 'POST', '/oauth/consent', { request, allow: true }),
        await w.mcp.open('POST', '/oauth/register', { redirect_uris: ['https://klien.example.test/cb'] }),
      ];
      expect(refused.map((r) => r.status)).toEqual([404, 404, 404]);
      expect(await clients()).toEqual(before);
      expect(await w.tx.mcpOauthCode.count()).toBe(0);
      expect(await w.tx.auditLog.count({ where: { userId: w.admin.userId, OR: [{ entityType: 'oauth' }, { action: 'OAUTH_CLIENT_APPROVED' }] } })).toBe(0);
    },
  },
];

export const FEATURE_MATRIX: Record<AiraFeatureKey, { due: readonly OffProbe['row'][]; probes: readonly OffProbe[] }> = {
  direct_limits: { due: ['M2', 'M3', 'M10', 'M12'], probes: [] },
  cloud_oauth: { due: ['M4', 'M10', 'M12'], probes: CLOUD_OFF },
  opening_tools: { due: ['M5', 'M12'], probes: [] },
};
