/**
 * An agent on the official client of the MCP SDK, talking to `/mcp` of a McpHarness. Each request is
 * signed for the person it acts for, as the client guide asks; without a person the token's own one acts.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { NextStep } from '../../mcp/nextSteps';
import { signActor } from './actorSigner';
import { answerOf, type McpAnswer, type McpHarness, type McpToken, type Person } from './mcpHarness';

const open = new Set<Client>();

export interface AgentOptions { as?: Person; compact?: boolean }

export class McpAgent {
  private constructor(readonly client: Client) {}

  static async connect(mcp: McpHarness, token: McpToken, { as, compact }: AgentOptions = {}): Promise<McpAgent> {
    const transport = new StreamableHTTPClientTransport(new URL(`${mcp.base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token.token}`, ...(compact ? { 'x-entaris-tools': 'compact' } : {}) } },
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        if (as) for (const [name, value] of Object.entries(signActor(token.signingSecret, { uid: as.userId, ch: 'whatsapp' }))) headers.set(name, value);
        return fetch(url, { ...init, headers });
      },
    });
    const client = new Client({ name: 'it-klien-mcp', version: '1.0.0' });
    open.add(client);
    await client.connect(transport);
    return new McpAgent(client);
  }

  async tools(): Promise<Tool[]> {
    return (await this.client.listTools()).tools;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<McpAnswer> {
    return answerOf(await this.client.callTool({ name, arguments: args }));
  }
}

export async function closeAgents(): Promise<void> {
  await Promise.all([...open].map((client) => client.close()));
  open.clear();
}

export const stepsOf = (answer: McpAnswer): NextStep[] => answer.body.langkah_berikutnya ?? [];

/** The request this answer waits on: of AIRA (pending_approval) or of the document (202). */
export const waitsOn = (answer: McpAnswer): string | undefined =>
  (answer.body.status === 'pending_approval' || answer.body.diteruskan_ke_persetujuan ? answer.body.approvalId : undefined);
