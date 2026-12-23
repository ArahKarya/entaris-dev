/**
 * Tool classes and the "only a person" locks of the AIRA layer (plan step 13 §2.2, PR-13.C1a, fixture
 * year 2603), over HTTP to /mcp and through the real /api chain. The first block is what the 24 control
 * tools did before the options existed and still do while they are off; it ran against that code first.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { getTool } from '../../ai/registry';
import { buildRequest } from '../../mcp/execute';
import { describeAccountOpening } from '../../services/ledger/openingBalance';
import { invalidatePermissionCache } from '../../services/permissionService';
import { BOOKS_CONTROL_CASES, DECIDING_CASES, createControlWorld, openingPayment, type ControlWorld } from '../helpers/airaControlCases';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import type { ActorClaims } from '../helpers/actorSigner';
import { createPaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2603;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });
afterEach(() => { mcp.fault = null; });

type Args = Record<string, unknown>;
interface World extends ControlWorld { token: McpToken; level: (tier: 'read' | 'standard' | 'direct') => Promise<void> }

/** An Admin (role key Admin: the system accounts ask for it by name) with targets for every control tool. */
const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  await setCutoverDay(tx, `${Y}-01-01`);
  await tx.role.upsert({ where: { key: 'Admin' }, create: { key: 'Admin', name: 'Admin', isSuperAdmin: true }, update: { isSuperAdmin: true, isActive: true } });
  const { userId } = await airaAdmin(tx, 'direct');
  await tx.user.update({ where: { id: userId }, data: { role: 'Admin' } });
  invalidatePermissionCache();
  const admin: Person = { userId, role: 'Admin' };
  const c = await createControlWorld(tx, w, admin, await airaAccountant(tx, 'standard'));
  await fn({ ...c, token: await mcpToken(admin), level: async (airaTier) => { await tx.user.update({ where: { id: userId }, data: { airaTier } }); } });
});

const RECURRING = ({ w }: ControlWorld): Args => ({
  name: 'IT-13C1a berulang', templateType: 'journal', frequency: 'monthly', nextRunDate: `${Y}-04-10`,
  templateData: { narration: 'IT-13C1a berulang', items: [{ accountId: w.accounts.expense.id, debit: 10, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: 10 }] },
});
const CONTROLS = { ...DECIDING_CASES, ...BOOKS_CONTROL_CASES };
const reopen = ({ tx, w }: ControlWorld) => tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: false } });

d('AIRA control tools with the lock options off', () => {
  it('all 24, an opening deposit and a recurring template run at once for an Admin on level Langsung', withWorld(async (c) => {
    expect(Object.keys(CONTROLS)).toHaveLength(24);
    for (const [tool, args] of Object.entries(CONTROLS)) {
      const answer = await mcp.call(c.token, tool, await args(c));
      expect(answer.body, `${tool}: ${answer.text}`).toMatchObject({ ok: true, status: tool === 'appr_rule_create' ? 201 : 200 });
      await reopen(c);
    }
    expect((await mcp.call(c.token, 'pay_record', openingPayment(c))).body).toMatchObject({ ok: true, status: 201 });
    expect((await mcp.call(c.token, 'rec_create', RECURRING(c))).body).toMatchObject({ ok: true, status: 201 });
    expect(await c.tx.approvalRequest.count({ where: { documentType: { startsWith: 'ai_tool:' } } })).toBe(0);
    await assertReportsAgree(c.tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [c.w.customerB.id, c.w.supplierA.id] });
  }), 170_000);

  it('all of them wait for approval on level Standar', withWorld(async (c) => {
    await c.level('standard');
    const calls: [string, Args][] = [['pay_record', openingPayment(c)], ['rec_create', RECURRING(c)]];
    for (const [tool, args] of Object.entries(CONTROLS)) calls.push([tool, await args(c)]);
    for (const [tool, args] of calls) expect((await mcp.call(c.token, tool, args)).body, tool).toMatchObject({ ok: true, status: 'pending_approval' });
    expect(mcp.seen.filter((r) => r.path.startsWith('/'))).toHaveLength(26);
  }), 170_000);
});

const REASON = 'IT-13C1a uji pengaman';
const LOCKS = { putusan_oleh_orang: DECIDING_CASES, kendali_oleh_orang: BOOKS_CONTROL_CASES };
const REFUSED = { ok: false, code: 'HUMAN_ONLY', error: expect.stringContaining('Admin menyalakan pengaman') };
async function turn({ admin }: ControlWorld, key: string, enabled: boolean) {
  const { status, body } = await mcp.api(admin, 'PUT', `/ai/mcp/switches/${key}`, { enabled, reason: REASON });
  expect(status, JSON.stringify(body)).toBe(200);
}
/** The request a tool call makes, sent straight to its route: by the person, or as an agent's session (`via`). */
const send = (person: Person, tool: string, args: Args, via?: 'mcp') => {
  const { method, path, body } = buildRequest(getTool(tool)!, args);
  return mcp.api(person, method, path.replace(/^\/api/, ''), body, via ? { via } : {});
};
const journal = ({ w }: ControlWorld, amount: number): Args => ({
  date: `${Y}-03-10`, narration: `IT-13C1a jurnal ${amount}`, items: [{ accountId: w.accounts.expense.id, debit: amount, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: amount }],
});
const cashAccount = (): Args => ({ name: 'IT-13C1a kas kecil', accountNumber: `1.1.${Date.now() % 1_000_000}`, accountType: 'ASSET', rootType: 'ASSET', mapAsCash: true });

d('putusan_oleh_orang and kendali_oleh_orang', () => {
  it('switched on: refused on every level, also through panggil_tool and in a preview, and not listed; the rest of the tool still runs', withWorld(async (c) => {
    await turn(c, 'putusan_oleh_orang', true);
    expect((await mcp.call(c.token, 'appr_approve', {})).body).toMatchObject(REFUSED);
    // Each option has its own tools.
    expect((await mcp.call(c.token, 'appr_rule_create', await BOOKS_CONTROL_CASES.appr_rule_create(c))).body).toMatchObject({ ok: true, status: 201 });
    await turn(c, 'kendali_oleh_orang', true);
    const requests = mcp.seen.length;
    for (const level of ['read', 'standard', 'direct'] as const) {
      await c.level(level);
      const calls: [string, Args][] = [...Object.keys(CONTROLS).map((tool): [string, Args] => [tool, {}]), ['pay_record', openingPayment(c)], ['pay_record', openingPayment(c, 'true')], ['coa_create', cashAccount()]];
      for (const [tool, args] of calls) {
        expect((await mcp.call(c.token, tool, args)).body, `${tool} ${level}`).toMatchObject(REFUSED);
        expect((await mcp.call(c.token, 'panggil_tool', { tool, args })).body, `panggil_tool ${tool} ${level}`).toMatchObject(REFUSED);
      }
    }
    expect((await mcp.call(c.token, 'pratinjau_tool', { tool: 'fy_close', args: { id: c.w.fyId } })).body).toMatchObject({ ...REFUSED, layar: expect.stringContaining('/settings?tab=fiscal') });
    expect(mcp.seen).toHaveLength(requests);
    expect(await c.tx.approvalRequest.count({ where: { documentType: { startsWith: 'ai_tool:' } } })).toBe(0);
    expect(await c.tx.mcpCallLog.findFirstOrThrow({ where: { tool: 'fy_close' } })).toMatchObject({ decision: 'denied', error: 'human_only', httpStatus: 403 });

    const { body } = await mcp.rpc(c.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const listed = (body.result.tools as { name: string }[]).map((t) => t.name);
    expect(listed.filter((name) => name in CONTROLS)).toEqual([]);
    expect(listed).toEqual(expect.arrayContaining(['pay_record', 'coa_create', 'je_create', 'appr_requests_list']));
    expect((await mcp.call(c.token, 'pay_record', openingPayment(c, false))).body).toMatchObject({ ok: true, status: 201 });
    await assertReportsAgree(c.tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [c.w.customerB.id, c.w.supplierA.id] });
  }), 170_000);

  it('switched on: the routes refuse an agent session as well, and the person does it on the screen', withWorld(async (c) => {
    for (const [option, cases] of Object.entries(LOCKS)) {
      await turn(c, option, true);
      for (const [tool, args] of Object.entries(cases)) {
        const call = await args(c);
        expect(await send(c.admin, tool, call, 'mcp'), tool).toMatchObject({ status: 403, body: { code: 'HUMAN_ONLY' } });
        const own = await send(c.admin, tool, call);
        expect([200, 201], `${tool}: ${JSON.stringify(own.body)}`).toContain(own.status);
        await reopen(c);
      }
      if (option === 'putusan_oleh_orang') await turn(c, option, false);
    }
    for (const [tool, args] of [['pay_record', openingPayment(c)], ['coa_create', cashAccount()]] as const) {
      expect(await send(c.admin, tool, args, 'mcp'), tool).toMatchObject({ status: 403, body: { code: 'HUMAN_ONLY' } });
      expect(await send(c.admin, tool, args), tool).toMatchObject({ status: 201 });
    }
    expect((await send(c.admin, 'pay_record', openingPayment(c, false), 'mcp')).status).toBe(201);
    await assertReportsAgree(c.tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [c.w.customerB.id, c.w.supplierA.id] });
  }), 170_000);

  it('a request that waited from before stays pending when approved while the option is on, and runs once it is off', withWorld(async (c) => {
    await c.level('standard');
    const { approvalId } = (await mcp.call(c.token, 'appr_rule_create', await BOOKS_CONTROL_CASES.appr_rule_create(c))).body;
    const approver = await airaAdmin(c.tx, 'read');
    const approve = () => mcp.api(approver, 'POST', `/approvals/requests/${approvalId}/approve`, {});
    const rules = await c.tx.approvalRule.count();
    await turn(c, 'kendali_oleh_orang', true);
    expect((await approve()).body).toMatchObject({ code: 'HUMAN_ONLY', error: expect.stringContaining('hanya dilakukan orang di layar Entaris') });
    expect(await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: 'Pending' });
    expect(await c.tx.approvalRule.count()).toBe(rules);
    await turn(c, 'kendali_oleh_orang', false);
    expect((await approve()).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.tx.approvalRule.count()).toBe(rules + 1);
  }), 90_000);

  it('options that cannot be read: an agent is refused at the route without anything running, a person is not', withWorld(async (c) => {
    const args = await BOOKS_CONTROL_CASES.appr_rule_create(c);
    const rules = await c.tx.approvalRule.count();
    state.block = 'airaSwitch';
    expect(await send(c.admin, 'appr_rule_create', args, 'mcp')).toMatchObject({ status: 409, body: { code: 'AIRA_GUARDS_UNREADABLE' } });
    expect((await send(c.admin, 'pay_record', openingPayment(c, false), 'mcp')).status).toBe(201);
    expect(await c.tx.approvalRule.count()).toBe(rules);
    expect((await send(c.admin, 'appr_rule_create', args)).status).toBe(201);
  }), 90_000);
});

d('tahan_sesudah_tak_pasti on the control tools', () => {
  it('switched on: after an uncertain outcome the next call of any of the 24 waits for a person, on level Langsung too; plain data and light steps go on', withWorld(async (c) => {
    const { id } = await BOOKS_CONTROL_CASES.coa_set_balance(c);
    const setBalance = async (balance: number) => (await mcp.call(c.token, 'coa_set_balance', { id, balance })).body;
    const opening = async () => Number((await describeAccountOpening(c.tx, String(id))).amount);
    const waits = { ok: true, status: 'pending_approval', ditahan_oleh: 'tahan_sesudah_tak_pasti' };
    await turn(c, 'tahan_sesudah_tak_pasti', true);
    mcp.fault = { kind: 'error', path: '/coa' };
    expect(await setBalance(10_000)).toMatchObject({ needs_check: true });
    expect(await setBalance(100_000)).toMatchObject(waits);
    expect(await opening()).toBe(10_000);

    const uncertain = (tool: string) => c.tx.mcpCallLog.create({ data: { tokenId: c.token.id, actorUserId: c.admin.userId, tool, risk: 'critical', argsHash: 'panggilan lain', decision: 'uncertain' } });
    for (const [tool, args] of Object.entries(CONTROLS)) {
      await uncertain(tool);
      expect((await mcp.call(c.token, tool, await args(c))).body, tool).toMatchObject(waits);
    }
    await reopen(c); // the target of fy_reopen is a closed year
    for (const [tool, args] of [['wh_create', { code: 'IT-13C1A', name: 'IT-13C1a gudang' }], ['party_create', { name: 'IT-13C1a pihak', partyType: 'Customer' }]] as const) {
      await uncertain(tool);
      expect((await mcp.call(c.token, 'pratinjau_tool', { tool, args })).body, tool).toMatchObject({ ok: true, tindakan: 'langsung' });
    }
    await turn(c, 'tahan_sesudah_tak_pasti', false);
    const after = await setBalance(20_000);
    expect(after, JSON.stringify(after)).toMatchObject({ ok: true, status: 200 });
    expect(await opening()).toBe(20_000);
    await assertReportsAgree(c.tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [c.w.customerB.id, c.w.supplierA.id] });
  }), 170_000);
});

d('Tool settings of the Admin and level Standar', () => {
  const setting = (c: ControlWorld, tool: string, body: Args) => mcp.api(c.admin, 'PATCH', `/ai/config/tools/${tool}`, body);

  it('kunci_auto: auto on a money or control tool counts until the option is on, cannot be set while it is, and counts again after', withWorld(async (c) => {
    await c.level('standard');
    const post = async (amount: number) => (await mcp.call(c.token, 'je_create', journal(c, amount))).body;
    expect(await post(1_000)).toMatchObject({ status: 'pending_approval' });
    expect((await setting(c, 'je_create', { tier: 'auto' })).status).toBe(200);
    expect(await post(1_001)).toMatchObject({ ok: true, status: 201 });
    const setBalance = async (as?: ActorClaims) => (await mcp.call(c.token, 'coa_set_balance', await BOOKS_CONTROL_CASES.coa_set_balance(c), as)).body;
    expect((await setting(c, 'coa_set_balance', { tier: 'auto' })).status).toBe(200);
    expect(await setBalance()).toMatchObject({ ok: true, status: 200 });

    await turn(c, 'kunci_auto', true);
    expect(await post(1_002)).toMatchObject({ status: 'pending_approval' });
    expect(await setBalance()).toMatchObject({ status: 'pending_approval' });
    for (const tool of ['je_create', 'rec_create', 'party_update', ...Object.keys(CONTROLS)]) {
      expect(await setting(c, tool, { tier: 'auto' }), tool).toMatchObject({ status: 409, body: { code: 'AIRA_AUTO_LOCKED' } });
    }
    expect((await setting(c, 'pay_record', { tier: 'must_approve' })).status).toBe(200);
    expect((await setting(c, 'wh_create', { tier: 'auto' })).status).toBe(200);
    await c.level('direct');
    expect(await post(1_003)).toMatchObject({ ok: true, status: 201 });
    expect(await setBalance()).toMatchObject({ ok: true, status: 200 });
    expect(await setBalance({ uid: c.admin.userId, ch: 'telegram', gf: true })).toMatchObject({ status: 'pending_approval' });

    await c.level('standard');
    await turn(c, 'kunci_auto', false);
    expect(await post(1_004)).toMatchObject({ ok: true, status: 201 });
    expect(await setBalance()).toMatchObject({ ok: true, status: 200 });
    await assertReportsAgree(c.tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [c.w.customerB.id, c.w.supplierA.id] });
  }), 120_000);

  it('a setting changes only what is sent: a tool that is off stays off when its tier changes', withWorld(async (c) => {
    const saved = () => c.tx.aiToolConfig.findUniqueOrThrow({ where: { toolName: 'je_create' }, select: { enabled: true, tier: true } });
    expect((await setting(c, 'je_create', { enabled: false })).status).toBe(200);
    expect((await setting(c, 'je_create', { tier: 'auto' })).status).toBe(200);
    expect(await saved()).toEqual({ enabled: false, tier: 'auto' });
    expect((await mcp.call(c.token, 'je_create', journal(c, 1_005))).body).toMatchObject({ ok: false, error: expect.stringContaining('tidak tersedia') });
    expect((await setting(c, 'je_create', { enabled: true })).status).toBe(200);
    expect(await saved()).toEqual({ enabled: true, tier: 'auto' });
    expect((await setting(c, 'je_create', { tier: null })).status).toBe(200);
    expect(await saved()).toEqual({ enabled: true, tier: null });
    expect((await setting(c, 'je_create', {})).status).toBe(400);
  }), 90_000);

  it('light steps run at once on level Standar, but wait in a group chat and when set to must_approve', withWorld(async (c) => {
    await c.level('standard');
    const customer = { name: 'IT-13C1a pihak', partyType: 'Customer' };
    expect((await mcp.call(c.token, 'party_create', customer)).body).toMatchObject({ ok: true, status: 201 });
    const order = await mcp.call(c.token, 'so_create', { date: `${Y}-03-10`, partyId: c.w.customerB.id, items: [{ itemName: 'IT-13C1a jasa', quantity: 1, unit: 'Jam', rate: 1_000 }] });
    expect(order.body, order.text).toMatchObject({ ok: true, status: 201 });
    const { id } = order.body.data;
    expect((await mcp.call(c.token, 'so_submit', { id })).body).toMatchObject({ ok: true, status: 200 });
    expect(await c.tx.salesOrder.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Submitted' });
    expect((await mcp.call(c.token, 'party_create', { ...customer, name: 'IT-13C1a grup' }, { uid: c.admin.userId, ch: 'telegram', gf: true })).body).toMatchObject({ status: 'pending_approval' });
    expect((await setting(c, 'party_create', { tier: 'must_approve' })).status).toBe(200);
    expect((await mcp.call(c.token, 'party_create', { ...customer, name: 'IT-13C1a wajib' })).body).toMatchObject({ status: 'pending_approval' });
  }), 90_000);
});
