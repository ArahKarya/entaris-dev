/**
 * An agent that knows what its user wants and no tool of Entaris: it finds the first one with cari_tool
 * and goes on with what the answers and the schemas say. mcpClientFlows.integration.test.ts fails when
 * the name of any other tool is written in this file.
 */
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { NextStep } from '../../mcp/nextSteps';
import { stepsOf, type McpAgent } from './mcpClient';
import type { McpAnswer } from './mcpHarness';

type Rec = Record<string, unknown>;
type Schema = { type?: string; properties?: Record<string, Schema>; items?: Schema };

/** What the user said, by the names a schema gives such data. */
export interface Sale { date: string; customer: string; item: string; warehouse: string; cashAccount: string; quantity: number; unit: string; rate: number }

export interface SearchingAgentOptions {
  /** A person decides the request the agent is waiting for. */
  decide: (requestId: string) => Promise<void>;
}

interface Found { name: string; risk: string; wajib: string[] }

const MAX_TURNS = 30;
/** How many of the lists found are looked at for a name. */
const MAX_LISTS = 3;

export class SearchingAgent {
  /** Tools that were called, in order. */
  readonly path: string[] = [];
  private tools = new Map<string, Tool>();

  constructor(private readonly agent: McpAgent, private readonly options: SearchingAgentOptions) {}

  async start(): Promise<this> {
    this.tools = new Map((await this.agent.tools()).map((t) => [t.name, t]));
    return this;
  }

  private async call(tool: string, args: Rec): Promise<McpAnswer> {
    this.path.push(tool);
    const answer = await this.agent.call(tool, args);
    if (answer.isError) throw new Error(`${tool} ${JSON.stringify(args)}: ${answer.text}`);
    return answer;
  }

  /** What fits an everyday request, best first. */
  private async find(request: string): Promise<Found[]> {
    const { tools } = (await this.agent.call('cari_tool', { query: request })).body;
    if (!tools.length) throw new Error(`nothing found for "${request}"`);
    return tools;
  }

  private schemaOf(tool: string): Schema {
    return this.tools.get(tool)!.inputSchema as Schema;
  }

  /** Id of the row with this name, from the first lists that `request` finds. */
  private async idOf(request: string, name: string): Promise<string> {
    const lists = (await this.find(request)).filter((t) => t.risk === 'read' && t.wajib.length === 0).slice(0, MAX_LISTS);
    for (const { name: tool } of lists) {
      const { data } = (await this.call(tool, fill(this.schemaOf(tool), { search: name }))).body;
      const rows: unknown = Array.isArray(data) ? data : data?.data;
      const row = Array.isArray(rows) ? (rows as Rec[]).find((r) => r.name === name) : undefined;
      if (row) return String(row.id);
    }
    throw new Error(`none of ${lists.map((t) => t.name).join(', ')} lists ${name}`);
  }

  /** From the user's order to the money received, or as far as the answers lead. */
  async sell(sale: Sale): Promise<McpAnswer> {
    const line = {
      inventoryItemId: await this.idOf('cari barang di persediaan', sale.item), itemName: sale.item,
      warehouseId: await this.idOf('daftar gudang', sale.warehouse), quantity: sale.quantity, unit: sale.unit, rate: sale.rate,
    };
    const known: Rec = {
      date: sale.date, partyId: await this.idOf('cari customer', sale.customer),
      accountId: await this.idOf('daftar akun', sale.cashAccount), items: [line],
    };
    const [{ name: first }] = await this.find('buat pesanan penjualan');
    let answer = await this.call(first, fill(this.schemaOf(first), known));
    for (let turn = 0; turn < MAX_TURNS; turn += 1) {
      const steps = stepsOf(answer);
      if (steps.length === 0) return answer;
      const waiting = answer.body.data?.status === 'Pending' ? String(answer.body.data.id) : undefined;
      if (waiting && steps[0].args.id === waiting) await this.options.decide(waiting);
      answer = await this.follow(steps, known, line);
    }
    throw new Error(`no end after ${this.path.join(' > ')}`);
  }

  /** Reads what the steps say to read, then takes the last one with what it learned. */
  private async follow(steps: NextStep[], known: Rec, line: Rec): Promise<McpAnswer> {
    const goal = steps[steps.length - 1];
    let learned = known;
    for (const { tool, args, untuk } of steps.slice(0, -1)) {
      if (!this.tools.get(tool)?.annotations?.readOnlyHint) throw new Error(`${tool} is not only a look at the data`);
      learned = { ...learned, ...learn(meant((await this.call(tool, { ...fill(this.schemaOf(tool), learned), ...args })).body.data, untuk), untuk, goal.untuk, line) };
    }
    return this.call(goal.tool, { ...fill(this.schemaOf(goal.tool), learned), ...goal.args });
  }
}

/** The document a step is about: of a list, the one whose id the hint gives. */
function meant(data: Rec | Rec[], hint: string): Rec {
  if (!Array.isArray(data)) return data;
  const row = data.find((r) => hint.includes(String(r.id)));
  if (!row) throw new Error(`not in the list: ${hint}`);
  return row;
}

/** The lines of a document under the name the hint gives their id, and what is left to pay of an invoice. */
function learn(document: Rec, hint: string, goalHint: string, line: Rec): Rec {
  const lineId = /(\w+) = items\[\]\.id/.exec(hint)?.[1];
  const invoiceType = /invoiceType (\w+)/.exec(goalHint)?.[1];
  return {
    ...(lineId ? { items: (document.items as Rec[]).map((i) => ({ ...line, quantity: i.quantity, [lineId]: i.id })) } : {}),
    ...(invoiceType ? { amount: document.outstanding, allocations: [{ invoiceType, invoiceId: document.id, amount: document.outstanding }] } : {}),
  };
}

/** The part of `known` that a schema asks for, in the types it asks for. */
function fill(schema: Schema, known: Rec): Rec {
  return Object.fromEntries(Object.entries(schema.properties ?? {}).flatMap(([name, property]) => {
    const value = known[name];
    if (value === undefined || value === null) return [];
    if (property.type === 'array') return [[name, (value as Rec[]).map((row) => fill(property.items ?? {}, row))]];
    return [[name, property.type === 'number' ? Number(value) : value]];
  }));
}
