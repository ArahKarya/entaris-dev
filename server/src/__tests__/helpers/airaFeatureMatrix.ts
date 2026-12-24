/**
 * "Off means off" for the risky AIRA features (plan step 13 §2.9, rows M1-M12). M1, M6-M9 and M11 hold
 * for the switch itself (airaFeatureOff.integration.test.ts, services/__tests__/airaSwitches.test.ts).
 * The rows below belong to one feature: the PR that builds a path to it writes its probes here first,
 * and airaSwitches.test.ts fails while an installed feature still owes one.
 */
import { expect } from 'vitest';
import { openRegistration } from '../../mcp/oauth/clients';
import type { AiraFeatureKey } from '../../services/airaFeatures';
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
