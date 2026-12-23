/**
 * Tool classes and the "only a person" locks of the AIRA layer (plan step 13 §2.2, PR-13.C1a, fixture
 * year 2603), over HTTP to /mcp and through the real /api chain. The first block is what the 24 control
 * tools did before the options existed and still do while they are off; it ran against that code first.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { invalidatePermissionCache } from '../../services/permissionService';
import { BOOKS_CONTROL_CASES, DECIDING_CASES, createControlWorld, openingPayment, type ControlWorld } from '../helpers/airaControlCases';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2603;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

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
