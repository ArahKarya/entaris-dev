/**
 * A small company for one month of work by agents (plan step 13 PR-13.E2): the chart of accounts and its
 * roles, two warehouses, and the people. Everything else (parties, goods, documents) is made through /mcp.
 * MonthDesk keeps the calendar: a step a minute, the daily summary at 17:00, and who had to press a button.
 */
import { expect, vi } from 'vitest';
import type { AiraTier } from '../../mcp/constants';
import { getTool } from '../../ai/registry';
import { AIRA_SUMMARY_TYPE, runAiraDailySummary } from '../../services/airaDailySummary';
import { systemAccounts } from '../../services/systemAccounts';
import { addDays } from '../../utils/businessDate';
import { McpAgent, stepsOf, waitsOn } from './mcpClient';
import { airaAccountant, airaAdmin, type McpHarness, type McpToken, type Person } from './mcpHarness';
import { createCostStandard, mapProductionLeafAccounts, type StandardCostLine } from './productionFixture';
import { createCapUser } from './rbacFixture';
import { createRegisterWorld, mapRegisterRole, type RegisterWorld } from './registerFixture';
import { leaf, setCutoverDay } from './reportFixture';
import type { Tx } from './routeHarness';

type Args = Record<string, unknown>;

export interface MonthCompany extends RegisterWorld {
  accountNumbers: { expense: string; otherIncome: string };
  warehouses: { main: string; shop: string };
  /** 300 rupiah per kg of raw material. */
  conversion: StandardCostLine;
  types: { reimburse: string; advance: string };
}

export async function createMonthCompany(tx: Tx, year: number): Promise<MonthCompany> {
  await setCutoverDay(tx, `${year}-01-01`);
  const world = await createRegisterWorld(tx, year);
  await mapProductionLeafAccounts(tx);
  for (const [role, label, rootType, group] of [
    ['INVENTORY', 'PERSEDIAAN', 'ASSET', 'CURRENT_ASSET'], ['PURCHASE_PRICE_VARIANCE', 'SELISIH-HARGA', 'EXPENSE', 'COGS'],
    ['INVENTORY_VARIANCE', 'SELISIH-STOK', 'EXPENSE', 'COGS'],
    ['CUSTOMER_DEPOSIT', 'UM-CUSTOMER', 'LIABILITY', 'CURRENT_LIABILITY'], ['VENDOR_DEPOSIT', 'UM-SUPPLIER', 'ASSET', 'CURRENT_ASSET'],
  ] as const) await mapRegisterRole(tx, role, (await leaf(tx, label, rootType, group, 'OPERATING')).id);
  systemAccounts.invalidateCache();
  const number = async (id: string) => (await tx.account.findUniqueOrThrow({ where: { id } })).accountNumber;
  const tag = Date.now().toString(36).toUpperCase();
  const warehouse = async (code: string) => (await tx.warehouse.create({ data: { code: `${code}-${tag}`, name: `Gudang ${code} ${tag}` } })).id;
  const type = async (kind: string) => (await tx.paymentRequestType.create({
    data: { code: `${kind.slice(0, 8)}-${tag}`, name: `Uji ${kind}`, kind, requiresSettlement: kind === 'CASH_ADVANCE', defaultExpenseAccountId: world.accounts.expense.id },
  })).id;
  return {
    ...world,
    accountNumbers: { expense: await number(world.accounts.expense.id), otherIncome: await number((await leaf(tx, 'PENDAPATAN-LAIN', 'REVENUE', 'OTHER_INCOME', 'OPERATING')).id) },
    warehouses: { main: await warehouse('UTAMA'), shop: await warehouse('TOKO') },
    conversion: await createCostStandard(tx, { name: 'Konversi', basis: 'InputQty', rate: 300 }),
    types: { reimburse: await type('REIMBURSEMENT'), advance: await type('CASH_ADVANCE') },
  };
}

/** One line of a daily summary; `amount` holds what is known, `unknown` counts the documents without a value. */
export interface ToldPosting { label: string; count: number; amount: number; unknown: number }

/** The lines of one totals section, for example DIPOSTING. */
export function toldPostings(message: string, title: string): ToldPosting[] {
  const section = message.split('\n\n').find((part) => part.startsWith(`${title} (`));
  return (section?.split('\n').slice(1) ?? []).map((line) => {
    const [, label, count, rest] = /^- [^:]+: (.+) (\d+), (.+)$/.exec(line) ?? [];
    if (!label) throw new Error(`summary line not understood: ${line}`);
    const rupiah = /Rp ([\d.]+)(?:,(\d+))?/.exec(rest);
    const unknown = /(?:(\d+) )?nilai tidak diketahui/.exec(rest);
    return { label, count: Number(count), amount: rupiah ? Number(`${rupiah[1].replace(/\./g, '')}.${rupiah[2] ?? 0}`) : 0, unknown: unknown ? Number(unknown[1] ?? count) : 0 };
  });
}

export type Who = 'Ani' | 'Budi' | 'Citra' | 'Dodi';

/** Ani: super-admin. Budi: accountant without approval.bypass. Both and Dodi, an employee, work at level Langsung; Citra has the rights of Budi at level Standar. */
export class MonthDesk {
  readonly people = {} as Record<Who, Person>;
  /** Every summary that was sent. */
  readonly summaries: { day: string; message: string }[] = [];
  /** Write tools that went through, per person. */
  readonly used = new Map<Who, Set<string>>();
  private readonly agents = {} as Record<Who, McpAgent>;
  private step = 0;

  private constructor(private readonly mcp: McpHarness, private readonly tx: Tx, readonly owner: Person, public day: string) {}

  /** The owner makes one token for the four people in the settings, and only ever works on the screen. */
  static async open(mcp: McpHarness, tx: Tx, firstDay: string, tokenName: string): Promise<MonthDesk> {
    vi.setSystemTime(new Date(`${firstDay}T08:00:00+07:00`));
    await tx.mcpCallLog.deleteMany();
    await tx.notification.deleteMany({ where: { type: AIRA_SUMMARY_TYPE } });
    const desk = new MonthDesk(mcp, tx, await airaAdmin(tx, 'read'), firstDay);
    const employee = async (level: AiraTier) => {
      const person = await createCapUser(tx, []);
      await tx.user.update({ where: { id: person.userId }, data: { airaEnabled: true, airaTier: level, supervisorId: desk.people.Ani.userId } });
      return person;
    };
    desk.people.Ani = await airaAdmin(tx, 'direct');
    desk.people.Budi = await airaAccountant(tx, 'direct');
    desk.people.Citra = await airaAccountant(tx, 'standard');
    desk.people.Dodi = await employee('direct');
    for (const [fullName, { userId }] of Object.entries(desk.people)) await tx.user.update({ where: { id: userId }, data: { fullName } });
    const made = await mcp.api(desk.owner, 'POST', '/ai/mcp/tokens', { name: tokenName, allowedUserIds: Object.values(desk.people).map((p) => p.userId) });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    for (const [name, person] of Object.entries(desk.people)) desk.agents[name as Who] = await McpAgent.connect(mcp, made.body as McpToken, { as: person });
    return desk;
  }

  /** 09:00 of `day`; every day before it ends at 17:00 with its summary. */
  async on(day: string): Promise<void> {
    for (; this.day < day; this.day = addDays(this.day, 1)) await this.close();
    vi.setSystemTime(new Date(`${day}T09:00:00+07:00`));
  }

  private async close(): Promise<void> {
    vi.setSystemTime(new Date(`${this.day}T17:00:30+07:00`));
    const sent = await runAiraDailySummary(new Date());
    if (!sent) return;
    const { message } = await this.tx.notification.findFirstOrThrow({ where: { type: AIRA_SUMMARY_TYPE, userId: this.owner.userId }, orderBy: { createdAt: 'desc' } });
    this.summaries.push({ day: this.day, message });
  }

  /** One call of an agent, a minute after the last; the raw answer. */
  async ask(who: Who, tool: string, args: Args = {}) {
    vi.setSystemTime(Date.now() + 60_000);
    this.step += 1;
    const key = getTool(tool)?.risk === 'read' ? {} : { idempotencyKey: `bulan-${this.step}` };
    return this.agents[who].call(tool, { ...key, ...args });
  }

  /** One step that has to succeed. When it waits, the owner approves on the screen and the agent asks what became of it. */
  async work(who: Who, tool: string, args: Args = {}): Promise<any> { // answer of any route
    const answer = await this.ask(who, tool, args);
    expect(answer.isError, `${this.day} ${who} ${tool}: ${answer.text}`).toBe(false);
    if (getTool(tool)?.risk !== 'read') this.used.set(who, (this.used.get(who) ?? new Set()).add(tool));
    const id = waitsOn(answer);
    if (!id) return answer.body.data;
    const decided = await this.mcp.api(this.owner, 'POST', `/approvals/requests/${id}/approve`, {});
    expect(decided.body, `${this.day} ${tool}`).toMatchObject({ ok: true, status: 'Approved' });
    const [next] = stepsOf(answer);
    const { data } = (await this.agents[who].call(next.tool, next.args)).body;
    expect(data.status, tool).toBe('Approved');
    return { id: data.documentId };
  }

  /** Sends a photo through a signed upload link, as the procedures ask. */
  async attach(who: Who, referenceType: string, referenceId: string, photo: Buffer): Promise<void> {
    const { url } = await this.work(who, 'att_upload_link', { referenceType, referenceId, fileName: 'nota.jpg', mimeType: 'image/jpeg' });
    const sent = await fetch(this.mcp.base + url, { method: 'PUT', body: new Uint8Array(photo) });
    expect(sent.status, await sent.text()).toBe(201);
  }

  /** What `who` asked a person to decide, oldest first. */
  async requests(who: Who): Promise<string[]> {
    const rows = await this.tx.approvalRequest.findMany({ where: { requestedBy: this.people[who].userId }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => r.documentType);
  }
}
