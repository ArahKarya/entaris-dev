/**
 * Approval rules of the type AiraRequest (plan step 13 §2.8, PR-13.W1a, fixture year 2623): who decides
 * a request of AIRA follows from its value. Over HTTP to /mcp and through the real /api chain. That such
 * a rule changes nothing for level Langsung is in airaDirectParity.integration.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { approveQueuedToolCall } from '../../mcp/approve';
import { runControlsAudit } from '../../services/audit/controlsAudit';
import { handleApprovalCallback } from '../../services/telegramService';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, customerDeposit, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2623;
const DAY = `${Y}-03-10`;
const LIMIT = 50_000_000;
const NOTE = 'IT-13W1a alasan uji';
const ROLE_REQUIRED = { status: 403, body: { code: 'APPROVAL_ROLE_REQUIRED' } };
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

type Args = Record<string, unknown>;
type Decision = 'approve' | 'reject';
interface World {
  tx: Tx; w: PaymentFlowWorld;
  /** Whose agent asks: every right except approval.bypass, on level Standar. */
  staff: Person;
  /** The deciders, each with a role of their own. */
  accountant: Person; director: Person;
  admin: Person;
  token: McpToken;
  journal: (amount: number) => Args;
  /** A call that waits for a decision; its request id. */
  ask: (tool: string, args: Args, as?: Person) => Promise<string>;
  decide: (as: Person, id: string, action?: Decision, via?: 'mcp') => ReturnType<McpHarness['api']>;
  /** Its id. */
  rule: (minAmount: number, role: string, documentType?: string) => Promise<string>;
  row: (id: string) => ReturnType<Tx['approvalRequest']['findUniqueOrThrow']>;
  journals: () => Promise<number>;
}

const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  await setCutoverDay(tx, `${Y}-01-01`);
  const staff = await airaAccountant(tx, 'standard');
  const admin = await airaAdmin(tx, 'standard');
  const decider = () => createCapUser(tx, ['approval.decide', 'approval.view_all'], { perms: { approvals: 'edit' } });
  const [accountant, director] = [await decider(), await decider()];
  const token = await mcpToken(staff);
  await fn({
    tx, w, staff, accountant, director, admin, token,
    journal: (amount) => ({ date: DAY, narration: NOTE, items: [{ accountId: w.accounts.expense.id, debit: amount, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: amount }] }),
    ask: async (tool, args, as = staff) => {
      const { body, text } = await mcp.call(token, tool, args, { uid: as.userId, ch: 'telegram' });
      expect(body, text).toMatchObject({ ok: true, status: 'pending_approval' });
      return body.approvalId;
    },
    decide: (as, id, action = 'approve', via) => mcp.api(as, 'POST', `/approvals/requests/${id}/${action}`, { notes: NOTE }, via ? { via } : {}),
    rule: async (minAmount, requiredRole, documentType = 'AiraRequest') => {
      const made = await mcp.api(admin, 'POST', '/approvals/rules', { documentType, minAmount, requiredRole });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body.id;
    },
    row: (id) => tx.approvalRequest.findUniqueOrThrow({ where: { id } }),
    journals: () => tx.journalEntry.count({ where: { narration: NOTE } }),
  });
});

/** Rules of the acceptance test: from 0 the accountant, from 50 million the director. */
async function twoRules(c: World): Promise<void> {
  await c.rule(0, c.accountant.role);
  await c.rule(LIMIT, c.director.role);
}
const reportsAgree = ({ tx, w }: World) => assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id, w.supplierA.id] });

/** A date that can be read as another day: `tidak_diketahui`. */
async function unknownValue(c: World): Promise<string> {
  const invoice = await salesInvoice(c.tx, c.w, { day: DAY, amount: 50_000 });
  const { payment } = await customerDeposit(c.tx, c.w, { day: DAY, amount: 20_000 });
  return c.ask('cdep_apply', { depositPaymentId: payment.id, salesInvoiceId: invoice!.id, amount: 1, date: `${DAY} Jan` });
}

async function pressTelegram(tx: Tx, person: Person, action: Decision, id: string): Promise<string> {
  const chat = Date.now() % 1_000_000_000;
  await tx.user.update({ where: { id: person.userId }, data: { telegramChatId: String(chat) } });
  const real = globalThis.fetch;
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (!String(url).includes('api.telegram.org')) return real(url, init);
    sent.push(String(init?.body));
    return new Response('{}');
  });
  try {
    await handleApprovalCallback('it-token', { id: 'cb', data: `apv:${action}:${id}`, from: { id: chat }, message: { chat: { id: 1 }, message_id: 2, text: 'Permintaan' } });
  } finally {
    vi.unstubAllGlobals();
  }
  return sent.join('\n');
}

d('Rules for requests of AIRA: from 0 the accountant, from 50 million the director', () => {
  it('Rp 49.999.999 is decided by the accountant, Rp 50.000.000 only by the director, on the screen and in Telegram', withWorld(async (c) => {
    await twoRules(c);
    const [below, at, telegram] = [await c.ask('je_create', c.journal(LIMIT - 1)), await c.ask('je_create', c.journal(LIMIT)), await c.ask('je_create', c.journal(LIMIT + 1))];
    expect([(await c.row(below)).requiredRole, (await c.row(at)).requiredRole]).toEqual([c.accountant.role, c.director.role]);

    expect(await c.decide(c.director, below)).toMatchObject(ROLE_REQUIRED);
    for (const action of ['approve', 'reject'] as const) expect(await c.decide(c.accountant, at, action), action).toMatchObject(ROLE_REQUIRED);
    expect(await pressTelegram(c.tx, c.accountant, 'approve', telegram)).toContain(`harus diputus oleh peran ${c.director.role}`);
    expect([await c.journals(), (await c.row(below)).status, (await c.row(at)).status, (await c.row(telegram)).status]).toEqual([0, 'Pending', 'Pending', 'Pending']);

    expect((await c.decide(c.accountant, below)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect((await c.decide(c.director, at)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await pressTelegram(c.tx, c.director, 'approve', telegram)).toContain('Disetujui');
    expect(await c.journals()).toBe(3);
    await reportsAgree(c);
  }), 120_000);

  it('a request whose value is not known is for the director only, one that has no value for the accountant', withWorld(async (c) => {
    await twoRules(c);
    const unknown = await unknownValue(c);
    expect(await c.row(unknown)).toMatchObject({ amountState: 'tidak_diketahui', amount: null, requiredRole: c.director.role });
    expect(await c.decide(c.accountant, unknown, 'reject')).toMatchObject(ROLE_REQUIRED);
    expect((await c.decide(c.director, unknown, 'reject')).status).toBe(200);

    const master = await c.ask('party_update', { id: c.w.customerA.id, phone: '0812' });
    expect(await c.row(master)).toMatchObject({ amountState: 'tanpa_nilai', amount: null, requiredRole: c.accountant.role });
    expect(await c.decide(c.director, master)).toMatchObject(ROLE_REQUIRED);
    expect((await c.decide(c.accountant, master)).body).toMatchObject({ ok: true, status: 'Approved' });
  }), 120_000);

  it('requests that waited before there were rules follow them when decided; without a value state only the director', withWorld(async (c) => {
    const [below, at] = [await c.ask('je_create', c.journal(LIMIT - 1)), await c.ask('je_create', c.journal(LIMIT))];
    const [noValue, typed] = [await c.ask('je_create', c.journal(1_000)), await c.ask('je_create', c.journal(2_000))];
    // From before 13.A1a: no value state, and an amount only when the agent sent an argument of that name.
    await c.tx.approvalRequest.update({ where: { id: noValue }, data: { amount: null, amountState: null } });
    await c.tx.approvalRequest.update({ where: { id: typed }, data: { amount: 1, amountState: null } });
    await twoRules(c);
    for (const id of [below, at, noValue, typed]) expect((await c.row(id)).requiredRole).toBeNull();

    // The read-only audit names the same deciders: without an active director nobody can decide those three.
    await c.tx.user.updateMany({ where: { role: { not: c.accountant.role } }, data: { isActive: false } });
    const [queue, rules] = await runControlsAudit(c.tx, { only: ['approval-queue', 'approval-rules'] });
    expect([queue!.failed, rules!.failed]).toEqual([null, null]);
    const forAira = rules!.rows.filter((r) => r.document === 'AiraRequest' && [c.accountant.role, c.director.role].includes(r.who ?? ''));
    expect(forAira.map((r) => r.cause)).toEqual(['rule-in-effect', 'rule-in-effect']);
    const waiting = await c.tx.approvalRequest.count({ where: { documentType: { startsWith: 'ai_tool:' }, status: { in: ['Pending', 'NeedsRevision'] } } });
    for (const r of forAira) expect(r.detail).toContain(`${waiting} open request(s)`);
    const stuck = queue!.rows.filter((r) => [below, at, noValue, typed].includes(r.key)).map((r) => r.key);
    expect(stuck.sort()).toEqual([at, noValue, typed].sort());
    await c.tx.user.updateMany({ where: { id: { in: [c.staff.userId, c.director.userId] } }, data: { isActive: true } });

    expect(await c.decide(c.director, below)).toMatchObject(ROLE_REQUIRED);
    for (const id of [at, noValue, typed]) expect(await c.decide(c.accountant, id)).toMatchObject(ROLE_REQUIRED);
    expect((await c.decide(c.accountant, below)).body).toMatchObject({ ok: true, status: 'Approved' });
    for (const id of [at, noValue, typed]) expect((await c.decide(c.director, id)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.journals()).toBe(4);
    await reportsAgree(c);
  }), 120_000);
});

d('What the rules leave alone', () => {
  it('without a rule for AIRA any decider decides; a rule for Purchase Invoices does not reach ai_tool:pi_create', withWorld(async (c) => {
    await c.rule(0, c.director.role, 'PurchaseInvoice');
    // The Admin's role bypasses the approval of the document, so on level Standar the call itself waits.
    const purchase = { date: DAY, partyId: c.w.supplierA.id, items: [piServiceLine(c.w.accounts.expense.id, { itemName: 'IT-13W1a jasa', rate: LIMIT, timbanganDiterima: 1 })] };
    const ids = [await c.ask('pi_create', purchase, c.admin), await c.ask('je_create', c.journal(LIMIT)), await c.ask('party_update', { id: c.w.customerA.id, phone: '0813' })];
    expect((await c.row(ids[0])).documentType).toBe('ai_tool:pi_create');
    for (const id of ids) {
      expect((await c.row(id)).requiredRole).toBeNull();
      expect((await c.decide(c.accountant, id)).body, id).toMatchObject({ ok: true, status: 'Approved' });
    }
    expect(await c.tx.purchaseInvoice.count({ where: { partyId: c.w.supplierA.id } })).toBe(1);
    await reportsAgree(c);
  }), 120_000);

  // Up to 4.2.x the rules route stored any type, and the role of such a rule was enforced.
  it('a rule of an earlier version for one tool still names its decider, before the rules for AIRA', withWorld(async (c) => {
    const old = (tool: string, minAmount: number) => c.tx.approvalRule.create({ data: { documentType: `ai_tool:${tool}`, minAmount, requiredRole: c.director.role } });
    const early = await c.ask('je_create', c.journal(LIMIT));
    const [forJournals] = [await old('je_create', 10_000), await old('party_update', 1)];
    const phone = (n: number) => c.ask('party_update', { id: c.w.customerA.id, phone: `08${n}` });
    const [small, large, master] = [await c.ask('je_create', c.journal(9_999)), await c.ask('je_create', c.journal(10_000)), await phone(1)];
    expect(await Promise.all([early, small, large, master].map(async (id) => (await c.row(id)).requiredRole))).toEqual([null, null, c.director.role, null]);
    for (const id of [early, large]) expect(await c.decide(c.accountant, id)).toMatchObject(ROLE_REQUIRED);

    // The read-only audit says so as well.
    await c.tx.user.updateMany({ where: { role: { not: c.accountant.role } }, data: { isActive: false } });
    const [queue, rules] = await runControlsAudit(c.tx, { only: ['approval-queue', 'approval-rules'] });
    expect(queue!.rows.map((r) => r.key).filter((key) => [early, small, large, master].includes(key)).sort()).toEqual([early, large].sort());
    expect(rules!.rows.filter((r) => r.key === forJournals.id)).toMatchObject([{ cause: 'rule-in-effect', detail: expect.stringContaining(' open request(s)') }]);
    expect(rules!.rows.find((r) => r.key === forJournals.id)!.detail).not.toContain(' 0 open request(s)');
    await c.tx.user.updateMany({ where: { id: { in: [c.staff.userId, c.director.userId, c.admin.userId] } }, data: { isActive: true } });

    // Below its threshold, and for every other tool, the rules for AIRA hold.
    await c.rule(0, c.accountant.role);
    expect((await c.row(await c.ask('je_create', c.journal(10_001)))).requiredRole).toBe(c.director.role);
    expect((await c.row(await phone(2))).requiredRole).toBe(c.accountant.role);
    expect(await c.decide(c.director, small)).toMatchObject(ROLE_REQUIRED);
    expect((await c.decide(c.accountant, small)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect((await c.decide(c.director, large)).body).toMatchObject({ ok: true, status: 'Approved' });
    await reportsAgree(c);
  }), 120_000);

  it('nobody can make a request of that type by hand, an agent least of all', withWorld(async (c) => {
    await twoRules(c);
    const fake = { documentType: 'AiraRequest', documentNumber: 'JV-PALSU', amount: 1 };
    const requests = () => c.tx.approvalRequest.count();
    const before = await requests();
    const agent = await mcp.call(c.token, 'appr_request_create', fake);
    expect(agent).toMatchObject({ isError: true, body: { status: 400 } });
    for (const documentType of ['AiraRequest', 'ai_tool:je_create']) {
      expect(await mcp.api(c.admin, 'POST', '/approvals/requests', { ...fake, documentType })).toMatchObject({ status: 400, body: { code: 'APPROVAL_TYPE_NOT_ALLOWED' } });
    }
    expect(await requests()).toBe(before);
  }), 60_000);
});

d('With the option konfirmasi_sendiri: the press of the person whose agent asks', () => {
  /** The staff member on level Langsung with the option on: their press, and the row their screen shows. */
  async function ownPress(c: World) {
    await c.tx.user.update({ where: { id: c.staff.userId }, data: { airaTier: 'direct' } });
    await c.tx.airaSwitch.create({ data: { key: 'konfirmasi_sendiri', kind: 'pengaman', enabled: true } });
    return {
      press: (id: string) => mcp.api(c.staff, 'POST', `/approvals/requests/${id}/confirm`, {}),
      shown: async (id: string) => (await mcp.api(c.staff, 'GET', `/approvals/requests/${id}`)).body,
      drop: async (rule: string) => expect((await mcp.api(c.admin, 'DELETE', `/approvals/rules/${rule}`, {})).status).toBe(200),
    };
  }
  const OVER = { status: 409, body: { code: 'AIRA_CONFIRM_EXPIRED' } };

  it('is refused when a rule asks for another role; the next call goes to that role, decided by a person', withWorld(async (c) => {
    const { director } = c;
    const { press, drop } = await ownPress(c);

    const first = { ...c.journal(LIMIT), idempotencyKey: 'jurnal-1' };
    const early = await c.ask('je_create', first);
    const rule = await c.rule(LIMIT, director.role);
    expect((await c.row(early)).confirmMode).toBe('self');
    const refused = await press(early);
    expect(refused).toMatchObject(ROLE_REQUIRED);
    expect(refused.body.error).toContain(`peran ${director.role}. Minta AIRA mengajukannya lagi`);
    expect([(await c.row(early)).status, await c.journals()]).toEqual(['Pending', 0]);
    // The agent that asks again is not told to wait for a press that is refused.
    const again = await mcp.call(c.token, 'je_create', first);
    expect(again).toMatchObject({ isError: true, body: { status: 'other_role', approvalId: early, error: expect.stringContaining(`meminta peran ${director.role}`) } });
    expect(again.text).toContain('idempotencyKey baru');

    const { body } = await mcp.call(c.token, 'je_create', { ...c.journal(LIMIT), idempotencyKey: 'jurnal-2' });
    expect(body).toMatchObject({ ok: true, status: 'pending_approval', ditahan_oleh: 'konfirmasi_sendiri', message: expect.stringContaining('aturan persetujuan') });
    expect(body).not.toHaveProperty('konfirmasi_sendiri');
    expect(await c.row(body.approvalId)).toMatchObject({ confirmMode: null, expiresAt: null, requiredRole: director.role });
    expect((await press(body.approvalId)).status).toBe(403);
    expect(await c.decide(director, body.approvalId, 'approve', 'mcp')).toMatchObject({ status: 403, body: { code: 'APPROVAL_HUMAN_ONLY' } });
    expect((await c.decide(director, body.approvalId)).body).toMatchObject({ ok: true, status: 'Approved' });

    // Told to submit it again, so the first one stays over, also without the rule.
    await drop(rule);
    expect(await press(early)).toMatchObject(OVER);
    expect(await c.journals()).toBe(1);
    await reportsAgree(c);
  }), 120_000);

  it('the answer other_role alone ends the first request, also for a press that was checked just before', withWorld(async (c) => {
    const { press, drop } = await ownPress(c);
    const call = { ...c.journal(LIMIT), idempotencyKey: 'jurnal-3' };
    const early = await c.ask('je_create', call);
    const checked = await c.row(early);
    const rule = await c.rule(LIMIT, c.director.role);
    for (let i = 0; i < 2; i++) expect((await mcp.call(c.token, 'je_create', call)).body).toMatchObject({ ok: false, status: 'other_role', approvalId: early });
    await drop(rule);
    expect(await press(early)).toMatchObject(OVER);
    expect(await approveQueuedToolCall(checked, c.staff.userId, '')).toMatchObject({ ok: false });
    expect([(await c.row(early)).status, await c.journals()]).toEqual(['Pending', 0]);
  }), 120_000);

  it('a request that can still be pressed shows the same call that went to the other role', withWorld(async (c) => {
    const { press, shown, drop } = await ownPress(c);
    const early = await c.ask('je_create', c.journal(LIMIT));
    const rule = await c.rule(LIMIT, c.director.role);
    // Sent once more under a new key, without having heard that the first one can no longer be pressed.
    const other = await c.ask('je_create', { ...c.journal(LIMIT), idempotencyKey: 'jurnal-4' });
    expect((await c.row(other)).confirmMode).toBeNull();
    expect((await shown(early)).sameRequest).toMatchObject({ id: other, status: 'Pending' });
    expect(await shown(other)).not.toHaveProperty('sameRequest');
    expect((await c.decide(c.director, other)).body).toMatchObject({ ok: true, status: 'Approved' });
    await drop(rule);
    expect((await shown(early)).sameRequest).toMatchObject({ id: other, status: 'Approved' });
    // Shown, not refused: it can be meant twice.
    expect((await press(early)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.journals()).toBe(2);
  }), 120_000);

  it('runs it when the rule names their own role, or no rule reaches its value', withWorld(async (c) => {
    const { press } = await ownPress(c);
    await c.rule(1_000, c.staff.role);
    await c.rule(LIMIT, c.director.role);
    for (const [i, amount] of [999, LIMIT - 1].entries()) {
      const id = await c.ask('je_create', c.journal(amount));
      expect((await press(id)).body).toMatchObject({ ok: true, status: 'Approved' });
      expect(await c.journals()).toBe(i + 1);
    }
  }), 120_000);
});
