/**
 * Agents on a schedule and who hears about a request (plan step 13, PR-13.N1b, fixture year 2622), over
 * HTTP to /mcp and through the real /api chain. A schedule that runs in the name of a person keeps that
 * person's level; a new schedule token acts as the service account "AIRA Otomatis", whose requests its
 * maker does not approve; and everybody who may decide a request is told, a burst of them together.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcrypt';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
const telegram = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('../../services/telegramService', async (orig) => ({
  ...(await orig<typeof import('../../services/telegramService')>()),
  isPersonalTelegramOn: async () => true, pushTelegram: async () => undefined, pushTelegramToUser: telegram.push,
}));
vi.mock('../../middleware/rateLimiter', async (orig) => ({
  ...(await orig<typeof import('../../middleware/rateLimiter')>()), loginRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { MODULE_KEYS } from '../../constants/modules';
import { translateMessage } from '../../i18n/translateMessage';
import { AI_TOOL_EXECUTING } from '../../mcp/constants';
import { markNeedsCheck } from '../../mcp/needsCheck';
import authRouter from '../../routes/auth';
import usersRouter from '../../routes/users';
import { notifyApprovalFailed } from '../../services/approvalFailureNotice';
import { notifyApprovers } from '../../services/approvalNotice';
import { invalidatePermissionCache } from '../../services/permissionService';
import { ensureServiceAccount } from '../../services/serviceAccount';
import type { ActorClaims } from '../helpers/actorSigner';
import { purgeAuditRows } from '../helpers/auditPurge';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpAnswer, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2622;
const DAY = `${Y}-03-10`;
const REASON = 'IT-13N1b alasan pemutus';
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });
beforeEach(() => telegram.push.mockClear());

interface World { tx: Tx; w: PaymentFlowWorld; admin: Person }

/** The role a service account starts with, which the app makes at boot and a test database may lack: every module right, no approval.bypass. */
async function accountantRole(tx: Tx): Promise<void> {
  const { id } = await tx.role.upsert({ where: { key: 'Accountant' }, create: { key: 'Accountant', name: 'Akuntan' }, update: { isActive: true, isSuperAdmin: false } });
  await tx.rolePermission.deleteMany({ where: { roleId: id } });
  await tx.rolePermission.createMany({ data: MODULE_KEYS.map((module) => ({ roleId: id, module, canView: true, canEdit: true })) });
  await tx.roleCapability.deleteMany({ where: { roleId: id } });
}

/** `admin` is the only active person of the database, without a service account: whoever else a test needs, it makes. */
const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  await setCutoverDay(tx, `${Y}-01-01`);
  await tx.user.updateMany({ data: { isActive: false } });
  await tx.$executeRaw`UPDATE users SET is_service_account = false, username = id, email = id WHERE is_service_account`;
  await accountantRole(tx);
  await fn({ tx, w, admin: await airaAdmin(tx, 'direct') });
});

const journal = ({ w }: World, amount: number) => ({
  date: DAY, narration: 'IT-13N1b jurnal', items: [{ accountId: w.accounts.expense.id, debit: amount, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: amount }],
});
const purchase = ({ w }: World, rate: number) => ({
  date: DAY, partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13N1b jasa', rate, timbanganDiterima: 1 })],
});
const reportsAgree = ({ tx, w }: World) => assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id, w.supplierA.id] });

function ran(answer: McpAnswer, status: number | string = 201) {
  expect(answer.body, answer.text).toMatchObject({ ok: true, status });
  return answer.body.data;
}

interface Schedule extends McpToken { uid: string; call: (tool: string, args: Record<string, unknown>) => Promise<McpAnswer> }
const post = (by: Person, body: Record<string, unknown>) => mcp.api(by, 'POST', '/ai/mcp/tokens', { name: 'IT-13N1b', ...body });
/** A schedule token as the settings screen makes it, signed the way the engine signs. */
async function schedule(by: Person, body: Record<string, unknown> = {}): Promise<Schedule & Record<string, any>> {
  const res = await post(by, { tokenKind: 'jadwal', ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const uid = res.body.allowedUserIds[0];
  return { ...res.body, uid, call: (tool, args) => mcp.call(res.body, tool, args, { uid, ch: 'jadwal' }) };
}
/** The gate's answer to a call it refuses. */
async function refused(token: McpToken, as?: ActorClaims): Promise<{ status: number; code: string }> {
  const { status, body } = await mcp.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }, as);
  return { status, code: body.error?.data?.code };
}
const approve = (by: Person, id: string, notes?: string) => mcp.api(by, 'POST', `/approvals/requests/${id}/approve`, { notes });
const requestOf = (tx: Tx, id: string) => tx.approvalRequest.findUniqueOrThrow({ where: { id } });
const notices = (tx: Tx, userId: string) => tx.notification.findMany({ where: { type: 'approval_pending', userId }, orderBy: { createdAt: 'asc' } });
const told = async (tx: Tx, requestId: string) => (await tx.notification.findMany({ where: { type: 'approval_pending', metadata: { path: ['requestId'], equals: requestId } } })).map((n) => n.userId).sort();
const ids = (...people: Person[]) => people.map((p) => p.userId).sort();

d('A schedule that runs in the name of a person', () => {
  // The two channels an engine may name: the one it uses today, and the new one.
  it.each(['cli', 'jadwal'] as const)('P2 for its calls (channel %s): an Admin on Langsung posts, cancels, sets controls and approves at once', async (ch) => {
    await withWorld(async (c) => {
      const { tx, w, admin } = c;
      const token = await mcpToken(admin);
      const call = (tool: string, args: Record<string, unknown>) => mcp.call(token, tool, args, { uid: admin.userId, ch });
      const requests = await tx.approvalRequest.count();
      await salesInvoice(tx, w, { day: DAY, amount: 50_000 });
      const deposit = await tx.account.create({ data: { name: 'IT-13N1b deposito', accountNumber: `IT-13N1b-${Date.now()}`, accountType: 'ASSET', rootType: 'ASSET' } });

      ran(await call('je_create', journal(c, 1_000)));
      const paid = ran(await call('pay_record', { date: DAY, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount: 50_000 }));
      ran(await call('pay_cancel', { id: paid.id, reason: 'IT-13N1b salah catat' }), 200);
      ran(await call('pi_create', purchase(c, 9_000)));
      ran(await call('coa_set_balance', { id: deposit.id, balance: 7_000 }), 200);
      ran(await call('period_lock_set', { lockDate: '2001-01-31', reason: 'IT-13N1b uji kunci periode' }), 200);
      expect(await tx.approvalRequest.count()).toBe(requests);

      const other = await airaAccountant(tx, 'standard');
      const queued = (await mcp.api(other, 'POST', '/purchase/invoices', purchase(c, 8_000))).body.request;
      ran(await call('appr_approve', { id: queued.id }), 200);
      expect(await tx.approvalRequest.count({ where: { documentType: { startsWith: 'ai_tool:' } } })).toBe(0);
      expect(await tx.mcpCallLog.findMany({ where: { tokenId: token.id }, distinct: ['channel'], select: { channel: true } })).toEqual([{ channel: ch }]);
      await reportsAgree(c);
    })();
  }, 170_000);
});

d('A schedule token', () => {
  it('acts only as AIRA Otomatis, which no other token may be and nobody logs in as', withWorld(async (c) => {
    const { tx, admin } = c;
    const everybody = await mcpToken(admin);
    const token = await schedule(admin);
    expect(token).toMatchObject({ tokenKind: 'jadwal', allUsers: false, maxTier: 'standard', defaultActorUserId: null, allowedUsers: [{ id: token.uid, fullName: 'AIRA Otomatis' }] });
    const account = await tx.user.findUniqueOrThrow({ where: { id: token.uid } });
    expect(account).toMatchObject({ isServiceAccount: true, role: 'Accountant', airaTier: 'standard', airaEnabled: true, isActive: true });
    expect((await schedule(admin, { name: 'IT-13N1b kedua', maxTier: 'read' })).uid).toBe(token.uid);
    expect(await tx.user.count({ where: { isServiceAccount: true } })).toBe(1);

    const who = (await token.call('whoami', {})).body;
    expect(who).toMatchObject({ actor: { id: token.uid }, aira: { level: 'standard' } });
    // The token says which channel it is, whatever the call claims.
    ran(await mcp.call(token, 'je_list', {}, { uid: token.uid, ch: 'telegram' }), 200);
    expect(await tx.mcpCallLog.findFirstOrThrow({ where: { tokenId: token.id, tool: 'je_list' } })).toMatchObject({ channel: 'jadwal', actorUserId: token.uid });

    expect(await refused(token)).toEqual({ status: 401, code: 'actor_required' });
    expect(await refused(token, { uid: admin.userId, ch: 'jadwal' })).toEqual({ status: 403, code: 'actor_not_allowed' });
    const all = (await post(admin, { allUsers: true, allowPrivileged: true })).body;
    for (const other of [everybody, all]) expect(await refused(other, { uid: token.uid, ch: 'jadwal' })).toEqual({ status: 403, code: 'actor_service_account' });
    expect((await mcp.api(admin, 'GET', '/ai/mcp/token-people')).body.data.map((p: { id: string }) => p.id)).not.toContain(token.uid);
    for (const body of [
      { allowedUserIds: [token.uid] }, { tokenKind: 'satu_orang', allowedUserIds: [token.uid] },
      { tokenKind: 'jadwal', allowedUserIds: [admin.userId] }, { tokenKind: 'jadwal', allUsers: true }, { tokenKind: 'jadwal', defaultActorUserId: token.uid },
    ]) expect((await post(admin, body)).status, JSON.stringify(body)).toBe(400);
    const patch = (body: Record<string, unknown>) => mcp.api(admin, 'PATCH', `/ai/mcp/tokens/${token.id}`, body);
    for (const body of [{ allUsers: true }, { allowedUserIds: [admin.userId] }, { defaultActorUserId: token.uid }]) expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
    expect((await patch({ name: 'IT-13N1b ganti nama', maxTier: null })).body).toMatchObject({ name: 'IT-13N1b ganti nama', maxTier: 'standard' });

    // Also with a password somebody put into the database.
    await tx.user.update({ where: { id: token.uid }, data: { passwordHash: await bcrypt.hash('rahasia-uji', 4) } });
    expect(await callRoute(authRouter, 'post', '/login', { body: { username: account.username, password: 'rahasia-uji' } })).toMatchObject({ status: 401 });
  }), 120_000);

  it('stays a Standar account without the rights of an Admin, whoever edits it', withWorld(async ({ tx, admin }) => {
    const token = await schedule(admin);
    const as = { userId: admin.userId, role: admin.role, params: { id: token.uid } };
    const put = (body: Record<string, unknown>) => callRoute(usersRouter, 'put', '/:id', { ...as, body });
    for (const body of [{ airaTier: 'direct' }, { password: 'Rahasia-uji-1' }, { role: admin.role }]) {
      expect(await put(body), JSON.stringify(body)).toMatchObject({ status: 400, body: { code: 'SERVICE_ACCOUNT_FIXED' } });
    }
    expect(await callRoute(usersRouter, 'post', '/:id/telegram-link', as)).toMatchObject({ status: 400, body: { code: 'SERVICE_ACCOUNT_FIXED' } });
    const narrow = await createCapUser(tx, []);
    expect(await put({ role: narrow.role, fullName: 'AIRA Terjadwal', airaTier: 'read' })).toMatchObject({ status: 200, body: { role: narrow.role, airaTier: 'read' } });
    expect(await callRoute(usersRouter, 'put', '/:id', { ...as, params: { id: narrow.userId }, body: { supervisorId: token.uid } })).toMatchObject({ status: 400 });

    // Neither does a role that became an Admin role since, nor an edit in the database itself.
    await tx.role.update({ where: { key: narrow.role }, data: { isSuperAdmin: true } });
    expect(await refused(token, { uid: token.uid, ch: 'jadwal' })).toEqual({ status: 403, code: 'actor_service_account' });
    await expect(tx.$executeRaw`UPDATE users SET aira_tier = 'direct' WHERE id = ${token.uid}`).rejects.toThrow('users_service_account_level_check');
  }), 60_000);

  it('gives a new signing secret to its maker only, whose name its requests carry', withWorld(async ({ tx, admin }) => {
    const second = await airaAdmin(tx, 'read');
    const rotate = (by: Person, { id }: McpToken) => mcp.api(by, 'POST', `/ai/mcp/tokens/${id}/rotate-secret`);
    const token = await schedule(admin);
    const refusal = await rotate(second, token);
    expect([refusal.status, refusal.body.code, 'signingSecret' in refusal.body]).toEqual([409, 'SCHEDULE_OTHER_MAKER', false]);
    expect(translateMessage(refusal.body.error, 'en')).toContain('make a schedule token of your own');
    ran(await token.call('je_list', {}), 200);

    const { status, body } = await rotate(admin, token);
    expect(status).toBe(200);
    expect((await refused(token, { uid: token.uid, ch: 'jadwal' })).status).toBe(401);
    ran(await mcp.call({ ...token, signingSecret: body.signingSecret }, 'je_list', {}, { uid: token.uid, ch: 'jadwal' }), 200);
    // A token of people says who acts in every call, so anyone who may manage it still can.
    expect((await rotate(second, await mcpToken(admin))).status).toBe(200);
  }), 60_000);

  it('the level limit and the maker of a draft are in the folder and in its loose pair, since a fresh database only has their tables after the folder ran', () => inRollback(state, async (tx) => {
    const folder = join(__dirname, '../../../prisma/migrations/20261206850000_user_service_account');
    const block = (file: string) => { const sql = readFileSync(file, 'utf8'); return sql.slice(sql.indexOf('DO $')); };
    const limit = block(`${folder}_loose.sql`);
    expect(limit).toBe(block(join(folder, 'migration.sql')));
    const present = () => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'users_service_account_level_check'`;
    // The column also comes where the limit is there already.
    await tx.$executeRaw`ALTER TABLE production_run_drafts DROP COLUMN scheduled_by`;
    await tx.$executeRawUnsafe(limit);
    expect(await present()).toEqual([{ n: 1 }]);
    expect(await tx.productionRunDraft.count({ where: { scheduledBy: 'IT-13N1b' } })).toBe(0);
    await tx.$executeRaw`ALTER TABLE users DROP CONSTRAINT users_service_account_level_check`;
    await tx.$executeRawUnsafe(limit);
    expect(await present()).toEqual([{ n: 1 }]);
  }), 60_000);

  it('two first schedules at once share one account (separate connections)', async () => {
    const db = state.real!;
    const existing = await db.user.findFirst({ where: { isServiceAccount: true }, select: { id: true } });
    const maker = await db.user.findFirstOrThrow({ select: { id: true } });
    const made = await Promise.all([1, 2, 3].map(() => ensureServiceAccount(maker.id)));
    try {
      expect(new Set(made).size).toBe(1);
      expect(await db.user.count({ where: { isServiceAccount: true } })).toBe(1);
    } finally {
      if (!existing) {
        await purgeAuditRows(db, { entityType: 'users', entityId: { in: made } });
        await db.user.deleteMany({ where: { id: { in: made } } });
      }
    }
  }, 60_000);
});

d('A request of a schedule', () => {
  it('waits, names who made the schedule, and is approved by anyone who may decide but that person', withWorld(async (c) => {
    const { tx, w, admin } = c;
    const second = await airaAdmin(tx, 'read');
    const token = await schedule(admin);
    const call = await token.call('je_create', { ...journal(c, 3_000), scheduledBy: second.userId, scheduled_by: second.userId });
    ran(call, 'pending_approval');
    const document = ran(await token.call('pi_create', purchase(c, 4_000)), 202).request.id;
    const waiting = [call.body.approvalId, document];
    for (const id of waiting) {
      expect(await requestOf(tx, id)).toMatchObject({ requestedBy: token.uid, scheduledBy: admin.userId, via: 'mcp', channel: 'jadwal', mcpTokenId: token.id });
      // On the screen with the reason that lets an Admin decide a request of their own, and through their agent.
      expect(await approve(admin, id, REASON)).toMatchObject({ status: 403, body: { code: 'APPROVAL_SCHEDULE_OWNER' } });
      const agent = await mcp.call(await mcpToken(admin), 'appr_approve', { id, notes: REASON });
      expect(agent.body).toMatchObject({ ok: false, status: 403, details: { code: 'APPROVAL_SCHEDULE_OWNER' } });
      expect(await requestOf(tx, id)).toMatchObject({ status: 'Pending' });
      expect(await told(tx, id)).toEqual(ids(second));
    }
    const [first] = await notices(tx, second.userId);
    expect(first.message).toContain('AIRA Otomatis');
    expect(first.message).toContain('Diajukan jadwal buatan Uji it-aira-');
    expect(translateMessage(first.message, 'en')).toMatch(/requests: [\s\S]*Submitted by a schedule made by Uji it-aira-/);

    for (const id of waiting) expect((await approve(second, id)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await tx.journalEntry.findFirstOrThrow({ where: { narration: 'IT-13N1b jurnal' } })).toMatchObject({ createdBy: token.uid });
    expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(1);
    // Nobody reads the inbox of the account: its maker hears what became of the requests.
    const outcome = await tx.notification.findMany({ where: { type: 'approval_approved', userId: { in: [admin.userId, second.userId, token.uid] } }, select: { userId: true } });
    expect(outcome).toEqual([{ userId: admin.userId }, { userId: admin.userId }]);
    expect(await tx.notification.count({ where: { userId: token.uid } })).toBe(0);
    await reportsAgree(c);
  }), 170_000);

  it('may be refused by its maker, who does not settle an uncertain one either', withWorld(async (c) => {
    const token = await schedule(c.admin);
    const wait = async (amount: number): Promise<string> => (await token.call('je_create', journal(c, amount))).body.approvalId;
    const [unwanted, uncertain] = [await wait(1_000), await wait(1_001)];
    expect(await mcp.api(c.admin, 'POST', `/approvals/requests/${unwanted}/reject`, { notes: 'Tidak jadi' })).toMatchObject({ status: 200, body: { status: 'Rejected' } });
    await c.tx.approvalRequest.update({ where: { id: uncertain }, data: { status: 'NeedsCheck' } });
    for (const outcome of ['sudah_tercatat', 'belum_tercatat']) {
      expect(await mcp.api(c.admin, 'POST', `/approvals/requests/${uncertain}/resolve-check`, { outcome, notes: REASON })).toMatchObject({ status: 403, body: { code: 'APPROVAL_SCHEDULE_OWNER' } });
    }
    // The account itself decides nothing, whatever its role may do.
    const other = await airaAccountant(c.tx, 'standard');
    const { request } = (await mcp.api(other, 'POST', '/purchase/invoices', purchase(c, 5_000))).body;
    await c.tx.user.update({ where: { id: token.uid }, data: { role: other.role } });
    expect(await approve({ userId: token.uid, role: other.role }, request.id)).toMatchObject({ status: 403, body: { code: 'APPROVAL_NOT_PERMITTED' } });
  }), 90_000);

  it('is not cleared for its maker by a schedule of somebody else: only the same maker corrects it, and posts a production draft', withWorld(async (c) => {
    const { tx, admin } = c;
    const second = await airaAdmin(tx, 'read');
    const [own, others] = [await schedule(admin), await schedule(second, { name: 'IT-13N1b lain' })];
    expect(others.uid).toBe(own.uid);
    const id: string = ran(await own.call('pi_create', purchase(c, 4_000)), 202).request.id;
    expect(await mcp.api(admin, 'POST', `/approvals/requests/${id}/request-revision`, { notes: 'cek lagi' })).toMatchObject({ status: 200, body: { status: 'NeedsRevision' } });

    const corrected = { id, payload: purchase(c, 4_100) };
    const elsewhere = { ok: false, status: 409, details: { code: 'SCHEDULE_OTHER_MAKER' } };
    expect((await others.call('appr_resubmit', corrected)).body).toMatchObject(elsewhere);
    expect(await requestOf(tx, id)).toMatchObject({ status: 'NeedsRevision', scheduledBy: admin.userId, mcpTokenId: own.id });
    // Another token of the same maker may.
    ran(await (await schedule(admin, { name: 'IT-13N1b pengganti' })).call('appr_resubmit', corrected), 200);
    expect(await requestOf(tx, id)).toMatchObject({ status: 'Pending', scheduledBy: admin.userId });
    expect(await approve(admin, id, REASON)).toMatchObject({ status: 403, body: { code: 'APPROVAL_SCHEDULE_OWNER' } });
    expect((await approve(second, id)).body).toMatchObject({ ok: true, status: 'Approved' });

    const [padi, beras] = await Promise.all(['A', 'B'].map((n) => tx.inventoryItem.create({ data: { code: `IT-13N1b-${n}-${Date.now()}`, name: `IT-13N1b ${n}`, unit: 'kg' } })));
    const body = { date: DAY, inputs: [{ itemId: padi.id, quantity: 100 }], outputs: [{ itemId: beras.id, quantity: 60 }] };
    const draftId: string = ran(await own.call('prod_draft_create', body)).draft.id;
    for (const [tool, args] of [['prod_draft_update', { ...body, notes: 'ubah' }], ['prod_draft_post', {}], ['prod_draft_delete', {}]] as const) {
      expect((await others.call(tool, { id: draftId, ...args })).body, tool).toMatchObject(elsewhere);
    }
    expect(await tx.productionRunDraft.findUniqueOrThrow({ where: { id: draftId } })).toMatchObject({ status: 'Draft', notes: null, lastError: null });
    const posted: string = ran(await own.call('prod_draft_post', { id: draftId }), 202).request.id;
    expect(await requestOf(tx, posted)).toMatchObject({ requestedBy: own.uid, scheduledBy: admin.userId });
    await reportsAgree(c);
  }), 170_000);

  it('cannot ask for money: a payment request needs a person who answers for it', withWorld(async ({ tx, w, admin }) => {
    const type = await tx.paymentRequestType.create({ data: { code: `N1B-${Date.now()}`, name: 'IT-13N1b', kind: 'OTHER' } });
    const args = { typeId: type.id, payeeKind: 'EMPLOYEE', payeeName: 'IT', purpose: 'IT-13N1b', lines: [{ description: 'IT-13N1b', amount: 10_000, expenseAccountId: w.accounts.expense.id }] };
    expect((await (await schedule(admin)).call('payreq_create', args)).body).toMatchObject({ ok: false, status: 403, details: { code: 'SERVICE_ACCOUNT_FIXED' } });
    expect(await tx.paymentRequest.count({ where: { purpose: 'IT-13N1b' } })).toBe(0);
    ran(await mcp.call(await mcpToken(admin), 'payreq_create', args));
  }), 60_000);

  it('does not decide or pay a payment request, which could be the one of its maker', withWorld(async (c) => {
    const { tx, w, admin } = c;
    const type = await tx.paymentRequestType.create({ data: { code: `N1B-${Date.now()}`, name: 'IT-13N1b', kind: 'OTHER' } });
    const created = await mcp.api(admin, 'POST', '/payment-requests', {
      typeId: type.id, payeeKind: 'EMPLOYEE', payeeName: 'IT', purpose: 'IT-13N1b', lines: [{ description: 'IT-13N1b', amount: 10_000, expenseDate: DAY, expenseAccountId: w.accounts.expense.id }],
    });
    const { id } = created.body;
    expect((await mcp.api(admin, 'POST', `/payment-requests/${id}/submit`)).body, JSON.stringify(created.body)).toMatchObject({ status: 'PENDING_FINANCE' });
    const line = await tx.paymentRequestLine.findFirstOrThrow({ where: { paymentRequestId: id } });
    const token = await schedule(admin);

    // Also when a person lets the call through that waited for them.
    const second = await airaAdmin(tx, 'read');
    const { approvalId } = (await token.call('payreq_approve', { id })).body;
    expect((await approve(second, approvalId)).body).toMatchObject({ code: 'SERVICE_ACCOUNT_FIXED' });

    const reason = 'IT-13N1b alasan';
    const pay = { cashAccountId: w.accounts.cash.id, paymentDate: DAY };
    const steps: [state: Record<string, unknown>, calls: Record<string, Record<string, unknown>>][] = [
      [{ status: 'PENDING_FINANCE' }, {
        payreq_approve: {}, payreq_reject: { reason }, payreq_return: { reason }, payreq_set_accounts: { lineAccounts: [{ id: line.id, expenseAccountId: w.accounts.expense.id }] },
      }],
      [{ status: 'APPROVED' }, { payreq_pay: pay }],
      [{ status: 'PAID', settlementStatus: 'SUBMITTED' }, { payreq_settlement_approve: {} }],
      [{ status: 'PAID', settlementStatus: 'PENDING_FINANCE' }, { payreq_settlement_return: { reason }, payreq_settlement_post: { settlementDate: DAY } }],
    ];
    await tx.aiToolConfig.createMany({ data: steps.flatMap(([, calls]) => Object.keys(calls)).map((toolName) => ({ toolName, tier: 'auto' })) });
    for (const [state, calls] of steps) {
      await tx.paymentRequest.update({ where: { id }, data: state });
      for (const [tool, args] of Object.entries(calls)) {
        expect((await token.call(tool, { id, ...args })).body, tool).toMatchObject({ ok: false, status: 403, details: { code: 'SERVICE_ACCOUNT_FIXED' } });
        expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } }), tool).toMatchObject(state);
      }
    }

    // A person of the same role still does.
    await tx.paymentRequest.update({ where: { id }, data: { status: 'PENDING_FINANCE', settlementStatus: null } });
    expect(await mcp.api(second, 'POST', `/payment-requests/${id}/approve`, {})).toMatchObject({ status: 200 });
    expect(await mcp.api(second, 'POST', `/payment-requests/${id}/pay`, pay)).toMatchObject({ status: 200 });
    expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'PAID', paidById: second.userId });
    await reportsAgree(c);
  }), 90_000);

  it('makes an inquiry without a sales owner, so that its follow-up reaches people', withWorld(async ({ tx, admin }) => {
    const token = await schedule(admin);
    const inquiry = { date: DAY, prospectName: 'IT-13N1b prospek', itemsText: 'IT-13N1b', followUpDate: `${Y}-03-11` };
    const ownerOf = async (answer: McpAnswer) => (await tx.inquiry.findUniqueOrThrow({ where: { id: ran(answer).id } })).salesOwnerId;
    expect(await ownerOf(await token.call('inq_create', inquiry))).toBeNull();
    expect(await ownerOf(await token.call('inq_create', { ...inquiry, salesOwnerId: admin.userId }))).toBe(admin.userId);
    expect((await token.call('inq_create', { ...inquiry, salesOwnerId: token.uid })).body).toMatchObject({ ok: false, status: 400 });
    // Made by a person it is theirs, as before.
    expect(await ownerOf(await mcp.call(await mcpToken(admin), 'inq_create', inquiry))).toBe(admin.userId);
  }), 60_000);
});

d('Who hears about a request', () => {
  const DECIDE = { perms: { approvals: 'edit' as const } };
  const DECIDER = ['approval.decide', 'approval.view_all'];
  const submit = async (c: World, by: Person, rate: number): Promise<string> => {
    const { status, body } = await mcp.api(by, 'POST', '/purchase/invoices', purchase(c, rate));
    expect(status, JSON.stringify(body)).toBe(202);
    return body.request.id;
  };

  it('everybody who may decide it, own roles too, and nobody else', withWorld(async (c) => {
    const { tx, admin } = c;
    const staff = await airaAccountant(tx, 'standard');
    const decider = await createCapUser(tx, DECIDER, DECIDE);
    await createCapUser(tx, DECIDER, { perms: { approvals: 'view' } });
    await createCapUser(tx, ['approval.view_all'], DECIDE);
    const left = await createCapUser(tx, DECIDER, DECIDE);
    await tx.user.update({ where: { id: left.userId }, data: { isActive: false } });
    expect(await told(tx, await submit(c, staff, 1_000))).toEqual(ids(admin, decider));

    // A rule that names a role: that role, and the super-admins.
    const director = await createCapUser(tx, DECIDER, DECIDE);
    await tx.approvalRule.create({ data: { documentType: 'PurchaseInvoice', minAmount: 1_000_000, requiredRole: director.role } });
    const large = await submit(c, staff, 2_000_000);
    expect(await told(tx, large)).toEqual(ids(admin, director));
    expect(await approve(decider, large)).toMatchObject({ status: 403, body: { code: 'APPROVAL_ROLE_REQUIRED' } });
    expect((await approve(director, large)).body).toMatchObject({ ok: true, status: 'Approved' });
  }), 90_000);

  it('someone who may decide but not see requests of others only that they lack that right', withWorld(async (c) => {
    const { tx, admin } = c;
    const blind = await createCapUser(tx, ['approval.decide'], DECIDE);
    await tx.user.update({ where: { id: blind.userId }, data: { telegramChatId: '2624' } });
    await tx.user.update({ where: { id: admin.userId }, data: { airaTier: 'standard' } });
    const token = await mcpToken(admin);
    const journalOf = async (amount: number): Promise<string> => (await mcp.call(token, 'je_create', journal(c, amount))).body.approvalId;
    const id = await journalOf(85_000_000);
    expect(await mcp.api(blind, 'GET', `/approvals/requests/${id}`)).toMatchObject({ status: 404 });
    // Nobody else can open it, so the Admin who asked is told as well.
    expect(await told(tx, id)).toEqual(ids(admin));
    await journalOf(85_000_001);
    const got = await notices(tx, blind.userId);
    expect(got).toHaveLength(1);
    expect(got[0].message).toContain('Lihat semua pengajuan');
    expect(translateMessage(got[0].message, 'en')).toContain('see all requests');
    expect(JSON.stringify([got[0].title, got[0].message, got[0].metadata])).not.toMatch(/85|jurnal|Uji|\/approvals|requestId/i);
    await vi.waitFor(() => expect(telegram.push).toHaveBeenCalledTimes(1));
    expect(telegram.push.mock.calls[0][0]).toMatchObject({ chatId: '2624', withApprovalButtons: false });

    // With the right to see it, the same person gets the request itself.
    await tx.roleCapability.create({ data: { role: { connect: { key: blind.role } }, capability: 'approval.view_all' } });
    invalidatePermissionCache();
    const open = await journalOf(85_000_002);
    expect(await told(tx, open)).toEqual(ids(blind));
    expect(await mcp.api(blind, 'GET', `/approvals/requests/${open}`)).toMatchObject({ status: 200, body: { id: open } });
  }), 90_000);

  it('the only Admin about a request of their own, without Telegram buttons that cannot work', withWorld(async (c) => {
    const { tx, admin } = c;
    await tx.user.update({ where: { id: admin.userId }, data: { airaTier: 'standard', telegramChatId: '2622' } });
    const token = await mcpToken(admin);
    const wait = async (amount: number): Promise<string> => (await mcp.call(token, 'je_create', journal(c, amount))).body.approvalId;
    const own = await wait(1_000);
    expect(await told(tx, own)).toEqual(ids(admin));
    expect((await notices(tx, admin.userId))[0].message).toContain('alasan tertulis');
    await vi.waitFor(() => expect(telegram.push).toHaveBeenCalledTimes(1));
    expect(telegram.push.mock.calls[0][0]).toMatchObject({ chatId: '2622', withApprovalButtons: false });
    expect((await approve(admin, own, REASON)).body).toMatchObject({ ok: true, status: 'Approved' });

    // With a colleague who may decide, only the colleague is asked, and has the buttons.
    const second = await airaAdmin(tx, 'read');
    await tx.user.update({ where: { id: second.userId }, data: { telegramChatId: '2623' } });
    telegram.push.mockClear();
    expect(await told(tx, await wait(1_001))).toEqual(ids(second));
    await vi.waitFor(() => expect(telegram.push).toHaveBeenCalledTimes(1));
    expect(telegram.push.mock.calls[0][0]).toMatchObject({ chatId: '2623', withApprovalButtons: true });
  }), 90_000);

  it('the maker of a schedule when nobody else could approve it, with what to do about it', withWorld(async (c) => {
    const { body } = await (await schedule(c.admin)).call('je_create', journal(c, 1_000));
    expect(await told(c.tx, body.approvalId)).toEqual(ids(c.admin));
    expect((await notices(c.tx, c.admin.userId))[0].message).toContain('belum ada orang lain yang bisa membuka dan memutusnya');
  }), 60_000);

  it('a maker who may no longer see requests of others nothing of what is in theirs: the super-admins hear the outcome', withWorld(async (c) => {
    const { tx, admin } = c;
    const maker = await airaAdmin(tx, 'read');
    const token = await schedule(maker);
    const journalOf = async (amount: number): Promise<string> => (await token.call('je_create', journal(c, amount))).body.approvalId;
    const waiting = [await journalOf(85_000_000), await journalOf(85_000_001), await journalOf(85_000_002), await journalOf(85_000_003)];
    await tx.notification.deleteMany({ where: { userId: { in: [maker.userId, admin.userId] } } });
    const narrow = await createCapUser(tx, [], DECIDE);
    await tx.user.update({ where: { id: maker.userId }, data: { role: narrow.role } });
    expect(await mcp.api({ ...maker, role: narrow.role }, 'GET', `/approvals/requests/${waiting[0]}`)).toMatchObject({ status: 404 });

    expect((await approve(admin, waiting[0])).body).toMatchObject({ ok: true });
    expect(await mcp.api(admin, 'POST', `/approvals/requests/${waiting[1]}/reject`, { notes: 'IT-13N1b tidak jadi' })).toMatchObject({ status: 200 });
    const failed = await requestOf(tx, waiting[2]);
    for (let i = 0; i < 2; i++) await notifyApprovalFailed(failed, 'IT-13N1b jurnal', 'Periode terkunci');
    await tx.approvalRequest.update({ where: { id: waiting[3] }, data: { status: AI_TOOL_EXECUTING } });
    await markNeedsCheck(await requestOf(tx, waiting[3]), 'terputus');
    const heard = await tx.notification.findMany({ where: { userId: { in: [maker.userId, admin.userId, token.uid] } }, orderBy: { createdAt: 'asc' } });
    // Once each: whoever settles the uncertain one was already told to check it.
    expect(heard.map((n) => [n.userId === admin.userId, n.type])).toEqual(['approval_approved', 'approval_rejected', 'approval_failed', 'approval_pending'].map((type) => [true, type]));
    for (const n of heard) expect(n.message).toContain('Diajukan jadwal buatan Uji it-aira-');

    // Nobody can open and decide the next ones: the maker hears that, not what they are.
    const blind = await createCapUser(tx, ['approval.decide'], DECIDE);
    await tx.user.update({ where: { id: admin.userId }, data: { isActive: false } });
    const next = await journalOf(85_000_004);
    await journalOf(85_000_005);
    expect(await told(tx, next)).toEqual([]);
    expect(await notices(tx, blind.userId)).toHaveLength(1);
    const got = await notices(tx, maker.userId);
    expect(got).toHaveLength(1);
    expect(got[0].message).toContain('jadwal yang Anda buat');
    expect(translateMessage(got[0].message, 'en')).toContain('a schedule you made');
    expect(JSON.stringify([got[0].title, got[0].message, got[0].metadata])).not.toMatch(/85|jurnal|Uji|\/approvals|requestId/i);

    // Nothing at all once they left.
    await tx.notification.deleteMany({ where: { userId: maker.userId } });
    await tx.user.update({ where: { id: maker.userId }, data: { isActive: false } });
    await journalOf(85_000_006);
    expect(await notices(tx, maker.userId)).toEqual([]);
  }), 120_000);

  it('three requests in a row one by one, the rest of the burst in one notice', withWorld(async (c) => {
    const { tx, admin } = c;
    await tx.user.update({ where: { id: admin.userId }, data: { telegramChatId: '2622' } });
    const staff = await airaAccountant(tx, 'standard');
    const made: string[] = [];
    for (let i = 1; i <= 7; i++) made.push(await submit(c, staff, 1_000 + i));
    const got = await notices(tx, admin.userId);
    expect(got).toHaveLength(4);
    expect(got.map((n) => (n.metadata as { requestId?: string }).requestId).filter(Boolean).sort()).toEqual(made.slice(0, 3).sort());
    const together = got.find((n) => !(n.metadata as { requestId?: string }).requestId)!;
    expect(together.message).toContain('lebih dari 3 permintaan dalam 10 menit');
    expect(translateMessage(together.message, 'en')).toContain('more than 3 requests within 10 minutes');
    await vi.waitFor(() => expect(telegram.push).toHaveBeenCalledTimes(4));
    expect(telegram.push.mock.calls.map(([m]) => m.withApprovalButtons).sort()).toEqual([false, true, true, true]);

    // Another person's request is still told by itself; the next one after the notice was read makes a new notice.
    const other = await airaAccountant(tx, 'standard');
    await tx.user.update({ where: { id: other.userId }, data: { role: staff.role } });
    expect(await told(tx, await submit(c, other, 2_000))).toContain(admin.userId);
    await tx.notification.update({ where: { id: together.id }, data: { isRead: true } });
    await submit(c, staff, 3_000);
    expect(await notices(tx, admin.userId)).toHaveLength(6);
    expect(await tx.approvalRequest.count({ where: { requestedBy: staff.userId, status: 'Pending' } })).toBe(8);
  }), 120_000);

  it('a request by itself after others nobody was told of, or that were decided since', withWorld(async (c) => {
    const { tx, admin } = c;
    const staff = await airaAccountant(tx, 'standard');
    // Purchase orders wait without a notice.
    await tx.approvalRequest.createMany({ data: [1, 2, 3, 4].map((amount) => ({ documentType: 'PurchaseOrder', requestedBy: staff.userId, amount })) });
    for (let i = 1; i <= 4; i++) {
      const id = await submit(c, staff, 1_000 + i);
      expect(await told(tx, id)).toEqual(ids(admin));
      expect(await mcp.api(admin, 'POST', `/approvals/requests/${id}/reject`, { notes: 'IT-13N1b' })).toMatchObject({ status: 200 });
    }
  }), 90_000);

  it('three of five requests made at once one by one, and the other two in one notice (separate connections)', async () => {
    const db = state.real!;
    const staff = await createCapUser(db, []);
    const decider = await createCapUser(db, DECIDER, DECIDE);
    try {
      const requests = await Promise.all([1, 2, 3, 4, 5].map((amount) => db.approvalRequest.create({
        data: { documentType: 'IT-13N1b', requestedBy: staff.userId, amount, requiredRole: decider.role },
      })));
      await Promise.all(requests.map((r) => notifyApprovers(r, { title: 'IT-13N1b', message: 'IT-13N1b' })));
      const got = (await notices(db, decider.userId)).map((n) => (n.metadata as { requestId?: string }).requestId);
      expect(got).toHaveLength(4);
      expect(new Set(got.filter(Boolean)).size).toBe(3);
    } finally {
      // Super-admins of this database were told as well.
      await db.notification.deleteMany({ where: { type: 'approval_pending', OR: ['requestedBy', 'burstOf'].map((key) => ({ metadata: { path: [key], equals: staff.userId } })) } });
      await db.notification.deleteMany({ where: { title: 'IT-13N1b' } });
      await db.approvalRequest.deleteMany({ where: { requestedBy: staff.userId } });
      await db.user.deleteMany({ where: { id: { in: [staff.userId, decider.userId] } } });
      await db.role.deleteMany({ where: { key: { in: [staff.role, decider.role] } } });
      invalidatePermissionCache();
    }
  }, 60_000);
});
