/**
 * Option "konfirmasi_sendiri" (plan step 13 §2.2, PR-13.C2a, fixture year 2605): the calls of a person
 * on level Langsung wait for that person's own press on Jalankan. Over HTTP to /mcp and through the
 * real /api chain. The first block is what happens while the option is off, as before it existed.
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
import { translateMessage } from '../../i18n/translateMessage';
import { queueToolCall } from '../../mcp/queue';
import { queueApproval } from '../../services/approvalGate';
import { purgeAuditRows } from '../helpers/auditPurge';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2605;
const DAY = `${Y}-03-10`;
const PAST = new Date('2026-01-05T00:00:00Z');
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });
afterEach(() => { mcp.fault = null; });

type Args = Record<string, unknown>;
interface World {
  tx: Tx; w: PaymentFlowWorld;
  /** Super-admin on level Langsung, and the default actor of `token`. */
  admin: Person;
  /** Another super-admin, on level Baca saja. */
  other: Person;
  token: McpToken;
  pay: (amount: number) => Args;
  call: (tool: string, args: Args) => Promise<any>;
  press: (id: string, as?: Person, via?: 'mcp') => ReturnType<McpHarness['api']>;
  set: (key: string, enabled: boolean) => Promise<void>;
  row: (id: string) => ReturnType<Tx['approvalRequest']['findUniqueOrThrow']>;
  payments: () => Promise<number>;
  journals: () => Promise<number>;
}

const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  await setCutoverDay(tx, `${Y}-01-01`);
  await salesInvoice(tx, w, { day: DAY, amount: 1_000_000 }); // what the payments below pay
  const admin = await airaAdmin(tx, 'direct');
  const other = await airaAdmin(tx, 'read');
  const token = await mcpToken(admin);
  await fn({
    tx, w, admin, other, token,
    pay: (amount) => ({ date: DAY, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount }),
    call: async (tool, args) => (await mcp.call(token, tool, args)).body,
    press: (id, as = admin, via) => mcp.api(as, 'POST', `/approvals/requests/${id}/confirm`, { confirm_mode: 'self' }, via ? { via } : {}),
    set: async (key, enabled) => { expect((await mcp.api(other, 'PUT', `/ai/mcp/switches/${key}`, { enabled, reason: 'IT-13C2a uji pilihan' })).status).toBe(200); },
    row: (id) => tx.approvalRequest.findUniqueOrThrow({ where: { id } }),
    payments: () => tx.payment.count({ where: { partyId: w.customerA.id } }),
    journals: () => tx.journalEntry.count({ where: { date: { gte: new Date(`${Y}-01-01`), lte: new Date(`${Y}-12-31`) } } }),
  });
});

const WAITS = { ok: true, status: 'pending_approval', konfirmasi_sendiri: true };
const reportsAgree = ({ tx, w }: World) => assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id, w.supplierA.id] });
/** A payment that waits for the Admin's own press. */
async function waiting(c: World, amount: number): Promise<string> {
  const body = await c.call('pay_record', c.pay(amount));
  expect(body, JSON.stringify(body)).toMatchObject(WAITS);
  return body.approvalId;
}
const RECURRING = ({ w }: World): Args => ({
  name: 'IT-13C2a berulang', templateType: 'journal', frequency: 'monthly', nextRunDate: `${Y}-04-10`,
  templateData: { narration: 'IT-13C2a berulang', items: [{ accountId: w.accounts.expense.id, debit: 10, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: 10 }] },
});

d('With the option off, as before', () => {
  it('level Langsung posts at once, level Standar waits for somebody else; no argument sets confirm_mode', withWorld(async (c) => {
    expect(await c.call('pay_record', { ...c.pay(1_000), confirm_mode: 'self', confirmMode: 'self' })).toMatchObject({ ok: true, status: 201 });
    await c.tx.user.update({ where: { id: c.admin.userId }, data: { airaTier: 'standard' } });
    const queued = await c.call('pay_record', { ...c.pay(1_001), confirm_mode: 'self', confirmMode: 'self', expires_at: DAY, expiresAt: DAY });
    expect(queued).toMatchObject({ ok: true, status: 'pending_approval' });
    expect(queued).not.toHaveProperty('konfirmasi_sendiri');
    const made = await mcp.api(c.admin, 'POST', '/approvals/requests', { documentType: 'PurchaseOrder', documentNumber: 'X', amount: 1, confirmMode: 'self', expiresAt: DAY });
    expect(made.status).toBe(200);
    expect(await c.tx.approvalRequest.count({ where: { requestedBy: c.admin.userId, OR: [{ confirmMode: { not: null } }, { expiresAt: { not: null } }] } })).toBe(0);

    const approved = await mcp.api(c.other, 'POST', `/approvals/requests/${queued.approvalId}/approve`, {});
    expect(approved.body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.payments()).toBe(2);
  }), 90_000);
});

d('With the option on', () => {
  it('and off alike, nobody runs a request themselves that waits for somebody else', withWorld(async (c) => {
    await c.tx.user.update({ where: { id: c.admin.userId }, data: { airaTier: 'standard' } });
    const { approvalId } = await c.call('pay_record', c.pay(1_000));
    for (const enabled of [false, true]) {
      if (enabled) await c.set('konfirmasi_sendiri', true);
      expect(await c.press(approvalId)).toMatchObject({ status: 403, body: { code: 'AIRA_CONFIRM_NOT_ALLOWED' } });
      expect([(await c.row(approvalId)).status, await c.payments()]).toEqual(['Pending', 0]);
    }
  }), 60_000);

  it('a payment has no journal until its person presses Jalankan, then one; nobody else and no agent can press', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const before = await c.journals();
    const call = { ...c.pay(50_000), idempotencyKey: 'bayar-1' };
    const body = await c.call('pay_record', call);
    expect(body).toMatchObject({ ...WAITS, confirm: expect.any(String), jalankan_di: expect.stringContaining(`/approvals?request=${body.approvalId}`), berlaku_sampai: expect.any(String) });
    expect(await c.call('pay_record', call)).toMatchObject({ ...WAITS, approvalId: body.approvalId, replayed: true });
    const id: string = body.approvalId;
    // The same answer once more when the first one was lost.
    await c.tx.mcpCallLog.updateMany({ where: { approvalId: id }, data: { decision: 'uncertain' } });
    expect(await c.call('pay_record', call)).toMatchObject({ ...WAITS, approvalId: id, berlaku_sampai: body.berlaku_sampai });
    const stored = await c.row(id);
    expect(stored).toMatchObject({ status: 'Pending', confirmMode: 'self', via: 'mcp', requestedBy: c.admin.userId });
    expect(stored.expiresAt!.toISOString()).toBe(body.berlaku_sampai);

    const decide = (action: string, as: Person, via?: 'mcp') => mcp.api(as, 'POST', `/approvals/requests/${id}/${action}`, { notes: 'IT-13C2a alasan uji' }, via ? { via } : {});
    expect(await c.press(id, c.other)).toMatchObject({ status: 403, body: { code: 'AIRA_CONFIRM_NOT_ALLOWED' } });
    expect(await c.press(id, c.admin, 'mcp')).toMatchObject({ status: 403, body: { code: 'APPROVAL_HUMAN_ONLY' } });
    for (const as of [c.admin, c.other]) {
      for (const action of ['approve', 'reject', 'request-revision']) expect(await decide(action, as, 'mcp'), action).toMatchObject({ status: 403, body: { code: 'APPROVAL_HUMAN_ONLY' } });
      for (const action of ['approve', 'request-revision']) expect(await decide(action, as), action).toMatchObject({ status: 403, body: { code: 'APPROVAL_OWN_CONFIRM' } });
    }
    // An agent's appr_approve waits for a press as well, and still cannot approve this one.
    const nested = await c.call('appr_approve', { id, notes: 'IT-13C2a alasan uji' });
    expect(nested).toMatchObject(WAITS);
    expect((await c.press(nested.approvalId)).body).toMatchObject({ code: 'APPROVAL_HUMAN_ONLY' });
    expect([await c.journals(), await c.payments(), (await c.row(id)).status]).toEqual([before, 0, 'Pending']);

    expect(await c.press(id)).toMatchObject({ status: 200, body: { ok: true, status: 'Approved' } });
    expect(await c.press(id)).toMatchObject({ status: 409 });
    expect([await c.journals(), await c.payments()]).toEqual([before + 1, 1]);
    const payment = await c.tx.payment.findFirstOrThrow({ where: { partyId: c.w.customerA.id } });
    expect(await c.row(id)).toMatchObject({ status: 'Approved', approvedBy: c.admin.userId, documentId: payment.id });
    await reportsAgree(c);
  }), 120_000);

  it('rec_create makes no template until pressed; drafts, light steps and reads run at once; level Standar, a group chat and must_approve wait for somebody else', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const templates = () => c.tx.recurringTemplate.count({ where: { name: 'IT-13C2a berulang' } });
    const { approvalId } = await c.call('rec_create', RECURRING(c));
    expect(await templates()).toBe(0);
    expect((await c.press(approvalId)).body).toMatchObject({ ok: true });
    expect(await templates()).toBe(1);

    expect(await c.call('party_create', { name: 'IT-13C2a pihak', partyType: 'Customer' })).toMatchObject({ ok: true, status: 201 });
    expect(await c.call('je_list', {})).toMatchObject({ ok: true, status: 200 });
    const inGroup = (await mcp.call(c.token, 'pay_record', c.pay(1_000), { uid: c.admin.userId, ch: 'telegram', gf: true })).body;
    await c.tx.aiToolConfig.create({ data: { toolName: 'pay_record', tier: 'must_approve' } });
    const pinned = await c.call('pay_record', c.pay(1_001));
    await c.tx.aiToolConfig.deleteMany();
    await c.tx.user.update({ where: { id: c.admin.userId }, data: { airaTier: 'standard' } });
    for (const answer of [inGroup, pinned, await c.call('pay_record', c.pay(1_002))]) {
      expect(answer).toMatchObject({ ok: true, status: 'pending_approval' });
      expect(answer).not.toHaveProperty('konfirmasi_sendiri');
      expect(await c.row(answer.approvalId)).toMatchObject({ confirmMode: null, expiresAt: null });
      expect((await c.press(answer.approvalId)).body).toMatchObject({ code: 'AIRA_CONFIRM_NOT_ALLOWED' });
    }
  }), 90_000);

  it('the same key later gets what became of the request, never the first answer again', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const send = (n: number) => c.call('pay_record', { ...c.pay(9_000 + n), idempotencyKey: `nasib-${n}` });
    const about = async (n: number): Promise<string> => { const body = await send(n); expect(body).toMatchObject(WAITS); return body.approvalId; };

    const ran = await about(1);
    await c.press(ran);
    const payment = await c.tx.payment.findFirstOrThrow({ where: { partyId: c.w.customerA.id } });
    const executed = { ok: true, status: 201, replayed: true, konfirmasi_sendiri: true, approvalId: ran, data: { id: payment.id, paymentNumber: payment.paymentNumber } };
    const again = await send(1);
    expect(again).toMatchObject(executed);
    expect(again).not.toHaveProperty('berlaku_sampai');
    expect(again.message).toMatch(/^Sudah dijalankan/);
    await c.tx.mcpCallLog.updateMany({ where: { approvalId: ran }, data: { decision: 'uncertain' } }); // the first answer never arrived
    expect(await send(1)).toMatchObject(executed);

    const refused = await about(2);
    expect((await mcp.api(c.other, 'POST', `/approvals/requests/${refused}/reject`, { notes: 'IT-13C2a salah pihak' })).body).toMatchObject({ ok: true, status: 'Rejected' });
    expect(await send(2)).toMatchObject({ ok: false, status: 'rejected', approvalId: refused, alasan: 'IT-13C2a salah pihak', replayed: true, error: expect.stringContaining('idempotencyKey baru') });

    const late = await about(3);
    const expire = (data: object = {}) => c.tx.approvalRequest.update({ where: { id: late }, data: { expiresAt: PAST, ...data } });
    await expire();
    expect(await send(3)).toMatchObject({ ok: false, status: 'expired', approvalId: late, error: expect.stringMatching(/tidak dijalankan.*idempotencyKey baru/) });
    await expire({ payload: { ...((await c.row(late)).payload as object), lastErrorAt: PAST.toISOString() } });
    expect((await send(3)).error).toMatch(/Periksa dulu.*pay_list/);

    const unsure = await about(4);
    mcp.fault = { kind: 'lost', path: '/payments' };
    await c.press(unsure);
    expect(await send(4)).toMatchObject({ ok: false, needs_check: true, approvalId: unsure, petunjuk: expect.stringMatching(/^Jangan mengajukannya lagi/) });
    expect(await c.payments()).toBe(2);
  }), 120_000);

  it('in a group chat somebody else decides, also a tool the Admin set to auto', withWorld(async (c) => {
    await c.tx.aiToolConfig.create({ data: { toolName: 'pay_record', tier: 'auto' } });
    const inGroup = async (amount: number) => (await mcp.call(c.token, 'pay_record', c.pay(amount), { uid: c.admin.userId, ch: 'telegram', gf: true })).body;
    expect(await inGroup(1_100)).toMatchObject({ ok: true, status: 201 }); // the option is off
    await c.set('konfirmasi_sendiri', true);
    const queued = await inGroup(1_101);
    expect(queued).toMatchObject({ ok: true, status: 'pending_approval' });
    expect(queued).not.toHaveProperty('konfirmasi_sendiri');
    expect(queued).toMatchObject({ ditahan_oleh: 'konfirmasi_sendiri', message: expect.stringContaining('chat grup') });
    // Only the option made it wait, so an agent cannot decide it (plan step 13 §2.11).
    const approve = (via?: 'mcp') => mcp.api(c.other, 'POST', `/approvals/requests/${queued.approvalId}/approve`, {}, via ? { via } : {});
    expect(await approve('mcp')).toMatchObject({ status: 403, body: { code: 'APPROVAL_HUMAN_ONLY' } });
    expect(await c.row(queued.approvalId)).toMatchObject({ status: 'Pending', confirmMode: null });
    expect(await c.payments()).toBe(1);
    expect((await approve()).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.payments()).toBe(2);
  }), 60_000);

  it('a request nobody pressed in time leaves room in the list for one that waits for a decision', withWorld(async (c) => {
    const row = { requestedBy: c.admin.userId, status: 'Pending' };
    const invoice = await c.tx.approvalRequest.create({ data: { ...row, documentType: 'PurchaseInvoice', createdAt: new Date(`${Y}-03-09`) } });
    await c.tx.approvalRequest.createMany({
      data: Array.from({ length: 100 }, () => ({ ...row, documentType: 'ai_tool:pay_record', via: 'mcp', confirmMode: 'self', expiresAt: PAST, createdAt: new Date(`${Y}-03-10`) })),
    });
    for (const query of ['?status=Pending', '']) {
      const { body } = await mcp.api(c.other, 'GET', `/approvals/requests${query}`);
      expect(body).toHaveLength(100);
      const at = body.findIndex((r: { id: string }) => r.id === invoice.id);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(body.slice(0, at).filter((r: { confirmMode: string | null }) => r.confirmMode)).toEqual([]);
    }
  }), 60_000);

  it('switched off while something waits: that can still be pressed, and a new call runs at once', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const id = await waiting(c, 2_000);
    await c.set('konfirmasi_sendiri', false);
    expect(await c.call('pay_record', c.pay(2_001))).toMatchObject({ ok: true, status: 201 });
    expect((await c.press(id)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.payments()).toBe(2);
    await reportsAgree(c);
  }), 90_000);

  type Change = (c: World, id: string) => Promise<unknown>;
  const me = (data: object): Change => ({ tx, admin }) => tx.user.update({ where: { id: admin.userId }, data });
  const REFUSED: Record<string, [Change, status: number, code: string]> = {
    'expired': [({ tx }, id) => tx.approvalRequest.update({ where: { id }, data: { expiresAt: PAST } }), 409, 'AIRA_CONFIRM_EXPIRED'],
    'reserved for another role': [({ tx }, id) => tx.approvalRequest.update({ where: { id }, data: { requiredRole: 'Direktur' } }), 403, 'APPROVAL_ROLE_REQUIRED'],
    'level lowered to Standar': [me({ airaTier: 'standard' }), 403, 'AIRA_CONFIRM_NOT_ALLOWED'],
    'level lowered to Baca saja': [me({ airaTier: 'read' }), 403, 'AIRA_CONFIRM_NOT_ALLOWED'],
    'AIRA access taken away': [me({ airaEnabled: false }), 403, 'AIRA_CONFIRM_NOT_ALLOWED'],
    'tool set to must_approve': [({ tx }) => tx.aiToolConfig.create({ data: { toolName: 'pay_record', tier: 'must_approve' } }), 403, 'AIRA_CONFIRM_NOT_ALLOWED'],
    'options unreadable': [async () => { state.block = 'airaSwitch'; }, 409, 'AIRA_GUARDS_UNREADABLE'],
  };
  it.each(Object.entries(REFUSED))('%s: the press is refused and nothing is posted', async (_label, [change, status, code]) => {
    await withWorld(async (c) => {
      await c.set('konfirmasi_sendiri', true);
      const id = await waiting(c, 3_000);
      await change(c, id);
      const refused = await c.press(id);
      state.block = null;
      expect(refused).toMatchObject({ status, body: { code, error: expect.any(String) } });
      expect(translateMessage(refused.body.error, 'en')).not.toBe(refused.body.error);
      expect([(await c.row(id)).status, await c.payments()]).toEqual(['Pending', 0]);
      expect((await mcp.api(c.admin, 'POST', `/approvals/requests/${id}/reject`, { notes: 'IT-13C2a tidak jadi' })).body).toMatchObject({ ok: true, status: 'Rejected' });
    })();
  }, 90_000);

  it('a role that lost its right on payments cannot press any more', withWorld(async (c) => {
    const accountant = await airaAccountant(c.tx, 'direct');
    await c.set('konfirmasi_sendiri', true);
    const { body } = await mcp.call(c.token, 'pay_record', c.pay(3_500), { uid: accountant.userId, ch: 'telegram' });
    expect(body).toMatchObject(WAITS);
    await c.tx.rolePermission.deleteMany({ where: { module: 'payment', role: { key: accountant.role } } });
    const { invalidatePermissionCache } = await import('../../services/permissionService');
    invalidatePermissionCache();
    expect(await c.press(body.approvalId, accountant)).toMatchObject({ status: 403, body: { code: 'AIRA_CONFIRM_NOT_ALLOWED' } });
    expect(await c.payments()).toBe(0);
  }), 60_000);

  it('AIRA, the token or the tool switched off since: a warning, unless tahan_antrean_dicabut holds it', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const [warned, held] = [await waiting(c, 4_000), await waiting(c, 4_001)];
    await c.tx.aiSetting.updateMany({ data: { agenticEnabled: false } });
    await c.tx.mcpToken.update({ where: { id: c.token.id }, data: { revokedAt: new Date() } });
    await c.tx.aiToolConfig.create({ data: { toolName: 'pay_record', enabled: false } });
    const { body } = await c.press(warned);
    expect(body).toMatchObject({ ok: true, status: 'Approved' });
    expect(body.originWarnings.map((o: { code: string }) => o.code)).toEqual(['aira_mati', 'token_dicabut', 'tool_mati']);
    await c.set('tahan_antrean_dicabut', true);
    expect(await c.press(held)).toMatchObject({ status: 409, body: { code: 'AIRA_REQUEST_HELD' } });
    expect(await c.payments()).toBe(1);
  }), 60_000);

  it('an answer that is lost ends as Perlu Cek, and what turned out recorded cannot be called unrecorded', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const id = await waiting(c, 5_000);
    mcp.fault = { kind: 'lost', path: '/payments' };
    expect(await c.press(id)).toMatchObject({ status: 409, body: { code: 'AIRA_NEEDS_CHECK' } });
    expect([(await c.row(id)).status, await c.payments()]).toEqual(['NeedsCheck', 1]);
    expect((await c.press(id)).status).toBe(409);
    const resolve = (outcome: string) => mcp.api(c.other, 'POST', `/approvals/requests/${id}/resolve-check`, { outcome });
    // Back to waiting it would expire, and be asked for a second time under another key.
    await c.tx.approvalRequest.update({ where: { id }, data: { expiresAt: PAST } });
    const unrecorded = await resolve('belum_tercatat');
    expect(unrecorded).toMatchObject({ status: 409, body: { code: 'AIRA_ALREADY_RECORDED' } });
    expect(translateMessage(unrecorded.body.error, 'en')).not.toBe(unrecorded.body.error);
    expect((await c.row(id)).status).toBe('NeedsCheck');
    expect((await resolve('sudah_tercatat')).body).toMatchObject({ ok: true, status: 'Approved' });
    const payment = await c.tx.payment.findFirstOrThrow({ where: { partyId: c.w.customerA.id } });
    expect(await c.row(id)).toMatchObject({ status: 'Approved', documentId: payment.id });
    expect((await c.press(id)).status).toBe(409);
    expect(await c.payments()).toBe(1);
    await reportsAgree(c);
  }), 60_000);

  it('after a press whose answer was lost, the same call is held under a new key and without one until sudahDicek, as with the option off', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const args = c.pay(5_100);
    const requests = () => c.tx.approvalRequest.count({ where: { requestedBy: c.admin.userId } });
    const id: string = (await c.call('pay_record', { ...args, idempotencyKey: 'bayar-1' })).approvalId;
    mcp.fault = { kind: 'lost', path: '/payments' };
    expect(await c.press(id)).toMatchObject({ status: 409, body: { code: 'AIRA_NEEDS_CHECK' } });
    const payment = await c.tx.payment.findFirstOrThrow({ where: { partyId: c.w.customerA.id } });
    const held = { ok: false, needs_check: true, periksa_dengan: 'pay_list', sebelumnya: { status: 'tercatat', id: payment.id, nomor: payment.paymentNumber } };
    const again = async (n: number) => { for (const key of [{ idempotencyKey: `bayar-${n}` }, {}]) expect(await c.call('pay_record', { ...args, ...key })).toMatchObject(held); };
    await again(2);
    // Other arguments are not held, but come with a warning.
    expect(await c.call('pay_record', c.pay(5_101))).toMatchObject({ ...WAITS, peringatan: expect.stringMatching(/argumen lain, hasilnya belum pasti/) });
    expect(await requests()).toBe(2);
    // The agent has not heard yet that somebody closed it as recorded.
    expect((await mcp.api(c.other, 'POST', `/approvals/requests/${id}/resolve-check`, { outcome: 'sudah_tercatat' })).body).toMatchObject({ ok: true, status: 'Approved' });
    await again(3);
    const checked = await c.call('pay_record', { ...args, sudahDicek: true });
    expect(checked).toMatchObject(WAITS);
    expect([await requests(), await c.payments()]).toEqual([3, 1]);

    // The call that carried sudahDicek is recognised too. A 500 after the commit leaves no answer to find.
    mcp.fault = { kind: 'error', path: '/payments' };
    expect(await c.press(checked.approvalId)).toMatchObject({ status: 409, body: { code: 'AIRA_NEEDS_CHECK' } });
    const unsure = { ok: false, needs_check: true, sebelumnya: { status: 'belum_pasti' } };
    expect(await c.call('pay_record', args)).toMatchObject(unsure);
    expect(await c.call('pay_record', { ...args, idempotencyKey: 'bayar-4' })).toMatchObject(unsure);
    expect([await requests(), await c.payments()]).toEqual([3, 2]);
  }), 120_000);

  it('with tahan_sesudah_tak_pasti, a press of unknown outcome holds the next calls and presses of that tool until somebody closes it', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    await c.set('tahan_sesudah_tak_pasti', true);
    const [lost, waits] = [await waiting(c, 5_200), await waiting(c, 5_201)];
    mcp.fault = { kind: 'lost', path: '/payments' };
    await c.press(lost);
    const next = await c.call('pay_record', c.pay(5_202));
    expect(next).toMatchObject({ ok: true, status: 'pending_approval', ditahan_oleh: 'tahan_sesudah_tak_pasti', message: expect.stringContaining('Perlu Cek') });
    expect(next).not.toHaveProperty('konfirmasi_sendiri');
    expect(await c.press(next.approvalId)).toMatchObject({ status: 403 });
    const refused = await c.press(waits);
    expect(refused).toMatchObject({ status: 403, body: { code: 'AIRA_CONFIRM_NOT_ALLOWED', error: expect.stringContaining('belum pasti') } });
    expect(translateMessage(refused.body.error, 'en')).not.toBe(refused.body.error);
    expect(await c.payments()).toBe(1);
    await mcp.api(c.other, 'POST', `/approvals/requests/${lost}/resolve-check`, { outcome: 'sudah_tercatat' });
    expect((await c.press(waits)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.call('pay_record', c.pay(5_203))).toMatchObject(WAITS);
    expect(await c.payments()).toBe(2);
  }), 90_000);

  it('the same call twice without a key: the agent is warned, and whoever presses sees the other one', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const send = (key: object = {}) => c.call('pay_record', { ...c.pay(5_300), ...key });
    const first = await send();
    expect(first).not.toHaveProperty('peringatan');
    const second = await send();
    expect(second).toMatchObject({ ...WAITS, peringatan: expect.stringContaining(`${first.approvalId}) yang masih menunggu`) });
    const other = await waiting(c, 5_301);
    const same = async (id: string) => {
      const listed = (await mcp.api(c.admin, 'GET', '/approvals/requests?status=Pending')).body.find((r: { id: string }) => r.id === id);
      expect((await mcp.api(c.admin, 'GET', `/approvals/requests/${id}`)).body.sameRequest).toEqual(listed.sameRequest);
      return listed.sameRequest;
    };
    expect(await same(first.approvalId)).toMatchObject({ id: second.approvalId, status: 'Pending' });
    expect(await same(second.approvalId)).toMatchObject({ id: first.approvalId, status: 'Pending' });
    expect(await same(other)).toBeUndefined();

    await c.press(first.approvalId);
    expect(await same(second.approvalId)).toMatchObject({ id: first.approvalId, status: 'Approved' });
    // A new key tells the finished one apart, not the one that still waits.
    await c.tx.approvalRequest.update({ where: { id: second.approvalId }, data: { expiresAt: PAST } });
    expect(await send({ idempotencyKey: 'baru-1' })).not.toHaveProperty('peringatan');
    expect((await send({ idempotencyKey: 'baru-2' })).peringatan).toMatch(/masih menunggu/);
    await c.tx.approvalRequest.updateMany({ where: { requestedBy: c.admin.userId, status: 'Pending' }, data: { expiresAt: PAST } });
    expect((await send()).peringatan).toContain(`${first.approvalId}) yang sudah dijalankan`);
    expect(await c.payments()).toBe(1);
  }), 90_000);

  it('one that was tried before and can no longer be pressed asks to check the data first', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const id = await waiting(c, 5_500);
    await c.tx.fiscalYear.update({ where: { id: c.w.fyId }, data: { isClosed: true } });
    await c.press(id);
    const refusal = async () => {
      const { error } = (await c.press(id)).body;
      expect(error).not.toContain('tidak dijalankan');
      expect(translateMessage(error, 'en')).not.toBe(error);
      return error;
    };
    await c.tx.user.update({ where: { id: c.admin.userId }, data: { airaTier: 'standard' } });
    expect(await refusal()).toMatch(/^Tidak bisa Anda jalankan sendiri lagi.*pastikan datanya belum tercatat/);
    await c.tx.approvalRequest.update({ where: { id }, data: { expiresAt: PAST } });
    expect(await refusal()).toMatch(/kedaluwarsa.*pastikan datanya belum tercatat/);
  }), 60_000);

  it('a refusal of the route leaves it waiting, and it can be pressed again', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const id = await waiting(c, 6_000);
    await c.tx.fiscalYear.update({ where: { id: c.w.fyId }, data: { isClosed: true } });
    expect((await c.press(id)).body).toMatchObject({ error: expect.stringContaining('Eksekusi gagal') });
    expect([(await c.row(id)).status, await c.payments()]).toEqual(['Pending', 0]);
    await c.tx.fiscalYear.update({ where: { id: c.w.fyId }, data: { isClosed: false } });
    expect((await c.press(id)).body).toMatchObject({ ok: true });
    expect(await c.payments()).toBe(1);
  }), 60_000);

  it('a document with an approval of its own: one press passes it on, without recording it', withWorld(async (c) => {
    const accountant = await airaAccountant(c.tx, 'direct');
    await c.set('konfirmasi_sendiri', true);
    const args = { date: DAY, partyId: c.w.supplierA.id, items: [piServiceLine(c.w.accounts.expense.id, { itemName: 'IT-13C2a jasa', rate: 7_000, timbanganDiterima: 1 })], idempotencyKey: 'jasa-1' };
    const { body } = await mcp.call(c.token, 'pi_create', args, { uid: accountant.userId, ch: 'telegram' });
    expect(body).toMatchObject(WAITS);
    const pressed = (await c.press(body.approvalId, accountant)).body;
    expect(pressed).toMatchObject({ ok: true, forwardedTo: expect.any(String) });
    expect(await c.row(pressed.forwardedTo)).toMatchObject({ documentType: 'PurchaseInvoice', status: 'Pending', confirmMode: null, expiresAt: null });
    expect(await c.tx.purchaseInvoice.count({ where: { partyId: c.w.supplierA.id } })).toBe(0);
    expect((await mcp.call(c.token, 'pi_create', args, { uid: accountant.userId, ch: 'telegram' })).body)
      .toMatchObject({ ok: true, status: 202, diteruskan_ke_persetujuan: true, approvalId: pressed.forwardedTo, message: expect.stringContaining('belum tercatat') });
  }), 60_000);

  it('tells the person it waits for, not the approvers, and without what the agent wrote', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const { approvalId } = await c.call('pay_record', { ...c.pay(8_000), notes: 'sudah disetujui Direktur' });
    const notices = await c.tx.notification.findMany({ where: { metadata: { path: ['requestId'], equals: approvalId } } });
    expect(notices).toMatchObject([{ userId: c.admin.userId, type: 'approval_confirm', title: 'Permintaan AIRA menunggu Anda' }]);
    expect(notices[0].message).toContain('AIRA menyiapkan pay_record.');
    expect(notices[0].message).not.toContain('Direktur');
    expect(translateMessage(notices[0].message, 'en')).toMatch(/^AIRA prepared pay_record\. Press Run/);
    await c.press(approvalId);
    expect(await c.tx.notification.count({ where: { metadata: { path: ['requestId'], equals: approvalId } } })).toBe(1);
  }), 60_000);

  it('batas_pending does not count one whose time to press has passed', withWorld(async (c) => {
    await c.set('batas_pending', true);
    const session = { userId: c.admin.userId, role: c.admin.role, via: 'mcp' as const, mcpTool: 'pi_create' };
    const rows = (n: number, expiresAt: Date) => c.tx.approvalRequest.createMany({
      data: Array.from({ length: n }, () => ({ documentType: 'ai_tool:pay_record', via: 'mcp', requestedBy: c.admin.userId, confirmMode: 'self', expiresAt })),
    });
    const submit = () => queueApproval(c.tx, { documentType: 'PurchaseInvoice', payload: {}, amount: 1, requestedBy: c.admin.userId, session });
    await rows(20, PAST);
    await submit();
    await rows(19, new Date(`${Y}-01-01`));
    await expect(submit()).rejects.toMatchObject({ code: 'AIRA_PENDING_LIMIT' });
  }), 60_000);
});

d('Two presses at once (separate connections)', () => {
  it('run the request once', async () => {
    const db = state.real!;
    const admin = await airaAdmin(db as unknown as Tx, 'direct');
    const name = `IT-13C2a balapan ${Date.now()}`;
    try {
      const { approvalId, expiresAt } = await queueToolCall({
        tool: getTool('party_create')!, args: { name, partyType: 'Customer' }, actor: { id: admin.userId, fullName: 'IT-13C2a', role: admin.role, airaJabatan: null },
        tokenName: 'it-13c2a', channel: null, confirmSelf: true, now: new Date(`${Y}-03-10T03:00:00Z`),
      });
      expect(expiresAt).toEqual(new Date(`${Y}-03-11T03:00:00Z`));
      const answers = await Promise.all([1, 2, 3, 4].map(() => mcp.api(admin, 'POST', `/approvals/requests/${approvalId}/confirm`, {})));
      expect(answers.filter((a) => a.status === 200), JSON.stringify(answers)).toHaveLength(1);
      expect(await db.party.count({ where: { name } })).toBe(1);
      expect(await db.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: 'Approved' });
    } finally {
      await db.party.deleteMany({ where: { name } });
      await db.approvalRequest.deleteMany({ where: { requestedBy: admin.userId } });
      await db.notification.deleteMany({ where: { userId: admin.userId } });
      await purgeAuditRows(db, { userId: admin.userId });
      await db.user.delete({ where: { id: admin.userId } });
      await db.role.delete({ where: { key: admin.role } });
    }
  }, 60_000);
});
