/**
 * A request of AIRA that itself approves something (final check of step 13, fixture year 2645), over HTTP to
 * /mcp and through the real /api chain: whoever is behind the inner request does not approve the outer one,
 * and the approval only counts for the content that was there when the agent asked.
 */
import { afterAll, beforeAll, expect, it, vi, describe } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
vi.mock('../../services/telegramService', async (orig) => ({
  ...(await orig<typeof import('../../services/telegramService')>()), isPersonalTelegramOn: async () => false, pushTelegram: async () => undefined, pushTelegramToUser: async () => undefined,
}));

import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2645;
const DAY = `${Y}-03-10`;
const REASON = 'IT-13akhir alasan pemutus';
const mcp = new McpHarness();
beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

/** Ani asks, the agent works for Budi, Citra is somebody else; all may decide, none is a super-admin. */
interface World { tx: Tx; w: PaymentFlowWorld; ani: Person; budi: Person; citra: Person }
const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  await setCutoverDay(tx, `${Y}-01-01`);
  await tx.user.updateMany({ data: { isActive: false } });
  const [ani, budi, citra] = [await airaAccountant(tx, 'standard'), await airaAccountant(tx, 'standard'), await airaAccountant(tx, 'read')];
  await fn({ tx, w, ani, budi, citra });
  await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.supplierA.id] });
});

const purchase = ({ w }: World, rate: number) => ({
  date: DAY, partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13akhir jasa', rate, timbanganDiterima: 1 })],
});
const journal = ({ w }: World, amount: number) => ({
  date: DAY, narration: 'IT-13akhir jurnal', items: [{ accountId: w.accounts.expense.id, debit: amount, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: amount }],
});
/** The agent of `by` asks; the call waits. */
async function queued(by: Person, tool: string, args: Record<string, unknown>): Promise<string> {
  const { body, text } = await mcp.call(await mcpToken(by), tool, args);
  expect(body, `${tool} ${text}`).toMatchObject({ ok: true, status: 'pending_approval' });
  return body.approvalId;
}
const decide = (by: Person, id: string, action = 'approve', notes?: string) => mcp.api(by, 'POST', `/approvals/requests/${id}/${action}`, { notes });
const requestOf = (tx: Tx, id: string) => tx.approvalRequest.findUniqueOrThrow({ where: { id } });
const told = async (tx: Tx, requestId: string) => (await tx.notification.findMany({ where: { type: 'approval_pending', metadata: { path: ['requestId'], equals: requestId } } })).map((n) => n.userId);
const submitted = async (c: World, by: Person, rate: number): Promise<string> => (await mcp.api(by, 'POST', '/purchase/invoices', purchase(c, rate))).body.request.id;

async function paymentRequest(c: World): Promise<{ id: string; body: (amount: number) => Record<string, unknown> }> {
  const type = await c.tx.paymentRequestType.create({ data: { code: `AKHIR-${Date.now()}`, name: 'IT-13akhir', kind: 'OTHER' } });
  const body = (amount: number) => ({
    typeId: type.id, payeeKind: 'EMPLOYEE', payeeName: 'IT', purpose: 'IT-13akhir', lines: [{ description: 'IT-13akhir', amount, expenseDate: DAY, expenseAccountId: c.w.accounts.expense.id }],
  });
  const made = await mcp.api(c.ani, 'POST', '/payment-requests', body(500_000));
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { id: made.body.id, body };
}
const submitPayment = async (c: World, id: string) => expect(await mcp.api(c.ani, 'POST', `/payment-requests/${id}/submit`)).toMatchObject({ status: 200, body: { status: 'PENDING_FINANCE' } });

d('Approving a request to approve something', () => {
  it('is not for the person whose own request it is: they may refuse it, somebody else approves', withWorld(async (c) => {
    const { tx, ani, budi, citra } = c;
    const inner = await queued(ani, 'je_create', journal(c, 700_000));
    const outer = await queued(budi, 'appr_approve', { id: inner });
    expect(await requestOf(tx, outer)).toMatchObject({ amountState: 'tidak_diketahui', payload: { summary: { rujukan: [{ jenis: 'Permintaan AIRA', jumlah: '700000.00' }] } } });
    await vi.waitFor(async () => expect(await told(tx, outer)).toEqual([citra.userId]));
    expect(await decide(ani, outer, 'approve', REASON)).toMatchObject({ status: 403, body: { code: 'APPROVAL_SELF_DECISION' } });
    expect([(await requestOf(tx, inner)).status, (await requestOf(tx, outer)).status]).toEqual(['Pending', 'Pending']);
    expect((await decide(citra, outer)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await requestOf(tx, inner)).toMatchObject({ status: 'Approved', approvedBy: budi.userId });

    const second = await queued(budi, 'appr_approve', { id: await queued(ani, 'je_create', journal(c, 1_000)) });
    expect(await decide(ani, second, 'reject', REASON)).toMatchObject({ status: 200, body: { status: 'Rejected' } });
  }), 170_000);

  it('nor for whoever made the schedule behind it, or the payment request', withWorld(async (c) => {
    const { tx, ani, budi, citra } = c;
    const scheduled = await submitted(c, budi, 4_000);
    await tx.approvalRequest.update({ where: { id: scheduled }, data: { requestedBy: citra.userId, scheduledBy: ani.userId } });
    const outer = await queued(budi, 'appr_approve', { id: scheduled });
    expect(await decide(ani, outer, 'approve', REASON)).toMatchObject({ status: 403, body: { code: 'APPROVAL_SCHEDULE_OWNER' } });

    const { id } = await paymentRequest(c);
    await submitPayment(c, id);
    const payment = await queued(budi, 'payreq_approve', { id });
    expect(await decide(ani, payment, 'approve', REASON)).toMatchObject({ status: 403, body: { code: 'APPROVAL_SELF_DECISION' } });
    expect((await decide(citra, payment)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'APPROVED' });
  }), 170_000);

  it('a super-admin may for their own request, with the reason, which is kept', withWorld(async (c) => {
    const admin = await airaAdmin(c.tx, 'standard');
    const outer = await queued(c.budi, 'appr_approve', { id: await queued(admin, 'je_create', journal(c, 2_000)) });
    expect(await decide(admin, outer)).toMatchObject({ status: 403, body: { code: 'APPROVAL_SELF_DECISION' } });
    expect((await decide(admin, outer, 'approve', REASON)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.tx.auditLog.count({ where: { action: 'APPROVAL_SELF_DECISION', entityId: outer, userId: admin.userId } })).toBe(1);
  }), 120_000);

  it('level Langsung: appr_approve of a request of somebody else still runs at once', withWorld(async (c) => {
    const admin = await airaAdmin(c.tx, 'direct');
    const inner = await submitted(c, c.ani, 9_000);
    const { body, text } = await mcp.call(await mcpToken(admin), 'appr_approve', { id: inner });
    expect(body, text).toMatchObject({ ok: true, status: 200 });
    expect(await requestOf(c.tx, inner)).toMatchObject({ status: 'Approved', approvedBy: admin.userId });
    expect(await c.tx.approvalRequest.count({ where: { requestedBy: admin.userId } })).toBe(0);
  }), 120_000);
});

d('What was asked to approve changes while the request waits', () => {
  const changed = { status: 409, body: { code: 'REQUEST_CONTENT_CHANGED' } };

  it('a payment request: still a draft, or sent back and raised', withWorld(async (c) => {
    const { tx, ani, budi, citra } = c;
    const { id, body } = await paymentRequest(c);
    const early = await queued(budi, 'payreq_approve', { id });
    expect((await decide(citra, early)).body.ok).not.toBe(true);
    expect((await mcp.api(ani, 'PUT', `/payment-requests/${id}`, body(50_000_000))).status).toBe(200);
    await submitPayment(c, id);
    expect(await decide(citra, early)).toMatchObject(changed);

    const seen = await queued(budi, 'payreq_approve', { id });
    expect(await requestOf(tx, seen)).toMatchObject({ payload: { summary: { rujukan: [{ jenis: 'Pengajuan Pembayaran', jumlah: '50000000.00' }] } } });
    expect((await mcp.api(citra, 'POST', `/payment-requests/${id}/return`, { reason: REASON })).status).toBe(200);
    expect((await mcp.api(ani, 'PUT', `/payment-requests/${id}`, body(90_000_000))).status).toBe(200);
    await submitPayment(c, id);
    expect(await decide(citra, seen)).toMatchObject(changed);
    expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'PENDING_FINANCE' });

    expect((await decide(citra, await queued(budi, 'payreq_approve', { id }))).body).toMatchObject({ ok: true });
    expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'APPROVED' });
  }), 170_000);

  it('a document request that was revised and sent in again', withWorld(async (c) => {
    const { tx, ani, budi, citra } = c;
    const inner = await submitted(c, ani, 5_000);
    const outer = await queued(budi, 'appr_approve', { id: inner });
    expect((await decide(citra, inner, 'request-revision', REASON)).body).toMatchObject({ status: 'NeedsRevision' });
    expect((await mcp.api(ani, 'PUT', `/approvals/requests/${inner}/resubmit`, { payload: purchase(c, 5_000_000) })).status).toBe(200);
    expect(await decide(citra, outer)).toMatchObject(changed);
    expect(await requestOf(tx, inner)).toMatchObject({ status: 'Pending' });
    expect((await decide(citra, await queued(budi, 'appr_approve', { id: inner }))).body).toMatchObject({ ok: true, status: 'Approved' });
  }), 170_000);

  it('a settlement whose lines changed', withWorld(async (c) => {
    const { tx, budi, citra } = c;
    const { id } = await paymentRequest(c);
    await tx.paymentRequest.update({ where: { id }, data: { status: 'PAID', settlementStatus: 'SUBMITTED', settlementSupervisorId: budi.userId } });
    const line = await tx.paymentRequestSettlementLine.create({ data: { paymentRequestId: id, description: 'IT-13akhir', amount: 400_000, expenseDate: new Date(DAY) } });
    const outer = await queued(budi, 'payreq_settlement_approve', { id });
    await tx.paymentRequestSettlementLine.update({ where: { id: line.id }, data: { amount: 499_000 } });
    expect(await decide(citra, outer)).toMatchObject(changed);
    expect((await decide(citra, await queued(budi, 'payreq_settlement_approve', { id }))).body).toMatchObject({ ok: true });
    expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ settlementStatus: 'PENDING_FINANCE' });
  }), 120_000);
});
