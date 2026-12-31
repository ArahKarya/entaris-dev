/**
 * One document, one approval (plan step 13 §2.2 row 7, PR-13.K2, fixture year 2602), over HTTP to /mcp
 * and through the real /api chain. The route of seven tools asks for approval of the document itself
 * from a role without approval.bypass; an agent's call to one of them goes straight there, and a 202
 * is never reported as a document that was made.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { CAPABILITY_KEYS, MODULE_KEYS } from '../../constants/modules';
import { queueToolCall } from '../../mcp/queue';
import { getTool } from '../../ai/registry';
import { invalidatePermissionCache } from '../../services/permissionService';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpAnswer, type McpToken, type Person } from '../helpers/mcpHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createPaymentFlowWorld, salesInvoice } from '../helpers/paymentFlowFixture';
import { createProductionWorld, seedWorldStock, worldDate } from '../helpers/productionFixture';
import { createPurchaseFlowWorld, invoicePayload, piServiceLine, receiveGoods } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';
import { bookOf, createSalesFlowWorld, deliver, invoiceDelivery, receiveStock } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2602;
const day = (md: string) => `${Y}-${md}`;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterEach(() => { vi.useRealTimers(); mcp.fault = null; });
afterAll(async () => { if (hasDb) await mcp.stop(); });

type Args = Record<string, unknown>;
interface World { tx: Tx; person: Person; token: McpToken; approver: Person }

/** An Accountant (no approval.bypass) on level Standar with a token, and an Admin who decides. */
const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await setCutoverDay(tx, day('01-01'));
  const person = await airaAccountant(tx, 'standard');
  await fn({ tx, person, token: await mcpToken(person), approver: await airaAdmin(tx, 'read') });
});

const approve = (c: World, id: string) => mcp.api(c.approver, 'POST', `/approvals/requests/${id}/approve`, {});
const requestsOf = (c: World) => c.tx.approvalRequest.findMany({ where: { requestedBy: c.person.userId }, orderBy: { createdAt: 'asc' } });
const reports = (tx: Tx, agingParties: string[] = []) => assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties });

/** The answer to a call whose route made a request for its document. */
function passedOn(answer: McpAnswer, documentType: string): string {
  expect(answer.isError, answer.text).toBe(false);
  const { approvalId } = answer.body;
  expect(answer.body, answer.text).toMatchObject({
    ok: true, status: 202, data: { pendingApproval: true, request: { id: approvalId, documentType, status: 'Pending' } }, diteruskan_ke_persetujuan: true,
  });
  return approvalId;
}

/** The call makes exactly one request, of the document; approving that one makes the document. Returns its id. */
async function oneApproval(c: World, tool: string, args: Args, documentType: string): Promise<string> {
  const before = (await requestsOf(c)).length;
  const id = passedOn(await mcp.call(c.token, tool, args), documentType);
  const after = await requestsOf(c);
  expect(after, tool).toHaveLength(before + 1);
  expect(after.filter((r) => r.documentType.startsWith('ai_tool:')), tool).toEqual([]);
  expect(await c.tx.mcpCallLog.findFirstOrThrow({ where: { tool, actorUserId: c.person.userId }, orderBy: { createdAt: 'desc' } })).toMatchObject({ decision: 'allowed', httpStatus: 202, approvalId: id });
  const decided = await approve(c, id);
  expect(decided.body, tool).toMatchObject({ ok: true, status: 'Approved', documentType });
  const request = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id } });
  expect(request.documentId, tool).toEqual(expect.any(String));
  expect(await requestsOf(c), tool).toHaveLength(before + 1);
  return request.documentId!;
}

const askedNotice = (c: World, requestId: string) => c.tx.notification.findFirstOrThrow({ where: { type: 'approval_pending', metadata: { path: ['requestId'], equals: requestId } } });
const requesterNotice = (c: World, type: string) => c.tx.notification.findFirstOrThrow({ where: { userId: c.person.userId, type }, orderBy: { createdAt: 'desc' } });

d('An Accountant on level Standar: one request per document', () => {
  it('pi_create, pi_revise_price and pret_create', withWorld(async (c) => {
    const w = await createPurchaseFlowWorld(c.tx, Y);
    const stt = await receiveGoods(c.tx, w, { day: day('02-01'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });

    const piId = await oneApproval(c, 'pi_create', invoicePayload(w, { day: day('02-02'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 100, rate: 6_000 }] }), 'PurchaseInvoice');
    const invoice = await c.tx.purchaseInvoice.findUniqueOrThrow({ where: { id: piId }, include: { items: true } });
    expect([invoice.partyId, Number(invoice.grandTotal), invoice.createdBy]).toEqual([w.supplierA.id, 600_000, c.person.userId]);

    // A revision posts on today, so today is in the fixture year.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day('02-03')}T05:00:00Z`) });
    expect(await oneApproval(c, 'pi_revise_price', { id: piId, lines: [{ itemId: invoice.items[0].id, newRate: 6_100 }], reason: 'IT-13K2 harga dikoreksi Supplier' }, 'PurchaseInvoiceRevisePrice')).toBe(piId);
    expect(Number((await c.tx.purchaseInvoice.findUniqueOrThrow({ where: { id: piId } })).grandTotal)).toBe(610_000);

    const returnId = await oneApproval(c, 'pret_create', { date: day('02-05'), purchaseInvoiceId: piId, items: [{ purchaseInvoiceItemId: invoice.items[0].id, quantity: 10 }] }, 'PurchaseReturn');
    expect(await c.tx.purchaseReturn.findUniqueOrThrow({ where: { id: returnId } })).toMatchObject({ purchaseInvoiceId: piId });
    expect((await bookOf(c.tx, w.item.id)).stock).toBe('90.000');
    // The one message about it, with a button to approve on Telegram, says what is approved.
    const { id: requestId } = await c.tx.approvalRequest.findFirstOrThrow({ where: { documentType: 'PurchaseReturn', documentId: returnId } });
    expect((await askedNotice(c, requestId)).message).toContain(`Retur Pembelian ${invoice.invoiceNumber} senilai Rp 61.000 dari `);
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.supplierA.id]);
  }), 170_000);

  it('sret_create and si_close_remainder', withWorld(async (c) => {
    // A remainder is closed on a day up to today, so today is in the fixture year.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day('06-30')}T05:00:00Z`) });
    const w = await createPaymentFlowWorld(c.tx, Y);
    const invoice = await salesInvoice(c.tx, w, { day: day('02-01'), amount: 40_000 });
    const [line] = await c.tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice!.id } });
    const returnId = await oneApproval(c, 'sret_create', { salesInvoiceId: invoice!.id, date: day('02-03'), items: [{ salesInvoiceItemId: line.id, quantity: 0.25 }] }, 'SalesReturn');
    expect(Number((await c.tx.salesReturn.findUniqueOrThrow({ where: { id: returnId } })).totalReturn)).toBe(10_000);

    const small = await salesInvoice(c.tx, w, { day: day('02-01'), amount: 700 });
    expect(await oneApproval(c, 'si_close_remainder', { id: small!.id, date: day('02-04'), reason: 'IT-13K2 pembulatan' }, 'SalesInvoiceCloseRemainder')).toBe(small!.id);
    expect(await c.tx.salesInvoice.findUniqueOrThrow({ where: { id: small!.id } })).toMatchObject({ status: 'Paid' });
    await reports(c.tx, [w.customerA.id]);
  }), 170_000);

  it('prod_draft_post and prod_run_update; a failed approval leaves its reason on the draft', withWorld(async (c) => {
    const w = await createProductionWorld(c.tx, Y);
    const body = (input: number, output: number) => ({
      date: worldDate(w), warehouseId: w.warehouseA.id, inputs: [{ itemId: w.items.gkp.id, quantity: input }], outputs: [{ itemId: w.items.beras.id, quantity: output }], costs: [w.standards.konversi],
    });
    const drafted = await mcp.call(c.token, 'prod_draft_create', body(1_000, 650));
    const draftId: string = drafted.body.data.draft.id;
    const draft = () => c.tx.productionRunDraft.findUniqueOrThrow({ where: { id: draftId } });

    // No stock yet: approving is refused, the request keeps waiting and the draft says why.
    const requestId = passedOn(await mcp.call(c.token, 'prod_draft_post', { id: draftId }), 'ProductionRun');
    const refused = await approve(c, requestId);
    expect(refused.status).toBe(400);
    expect(await draft()).toMatchObject({ status: 'PendingApproval', approvalRequestId: requestId, lastError: refused.body.error });
    // Who may not decide says nothing about the draft.
    expect((await mcp.api(c.person, 'POST', `/approvals/requests/${requestId}/approve`, {})).status).toBe(403);
    expect((await draft()).lastError).toBe(refused.body.error);

    await seedWorldStock(c.tx, w, 'gkp', 2_000, 5_000);
    expect((await approve(c, requestId)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect((await requestsOf(c)).map((r) => r.documentType)).toEqual(['ProductionRun']);
    const { postedRunId, status, lastError } = await draft();
    expect({ status, lastError }).toEqual({ status: 'Posted', lastError: null });
    expect((await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).documentId).toBe(postedRunId);

    expect(await oneApproval(c, 'prod_run_update', { id: postedRunId, ...body(1_000, 700) }, 'ProductionRunEdit')).toBe(postedRunId);
    expect((await bookOf(c.tx, w.items.beras.id)).stock).toBe('700.000');
    await assertLedgerInvariant(c.tx, [w.items.gkp.id, w.items.beras.id]);
  }), 170_000);

  it('must_approve on such a tool is met by the document approval, on level Standar and Langsung; a group chat stays as it was', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const purchase = (rate: number) => ({ date: day('03-10'), partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13K2 jasa', rate, timbanganDiterima: 1 })] });
    await c.tx.aiToolConfig.create({ data: { toolName: 'pi_create', tier: 'must_approve' } });
    passedOn(await mcp.call(c.token, 'pi_create', purchase(1_000)), 'PurchaseInvoice');
    await c.tx.user.update({ where: { id: c.person.userId }, data: { airaTier: 'direct' } });
    passedOn(await mcp.call(c.token, 'pi_create', purchase(1_001)), 'PurchaseInvoice');
    expect((await requestsOf(c)).map((r) => r.documentType)).toEqual(['PurchaseInvoice', 'PurchaseInvoice']);
    // Langsung with the setting: the call waits for a person, and is announced so.
    expect((await mcp.call(c.token, 'cari_tool', { query: 'pi_create' })).body.tools[0]).toMatchObject({ name: 'pi_create', tier: 'persetujuan' });
    expect((await mcp.call(c.token, 'pratinjau_tool', { tool: 'pi_create', args: purchase(1_003) })).body).toMatchObject({ tindakan: 'persetujuan', perlu_konfirmasi: true });
    // The settings say so.
    const { body: tools } = await mcp.api(c.approver, 'GET', '/ai/config/tools');
    expect((tools as { name: string; documentApproval: boolean }[]).filter((t) => t.documentApproval).map((t) => t.name).sort())
      .toEqual(['do_close_remainder', 'do_reopen_remainder', 'pi_create', 'pi_revise_price', 'pret_create', 'prod_draft_post', 'prod_run_update', 'si_close_remainder', 'sret_create']);

    await c.tx.aiToolConfig.deleteMany();
    const group = await mcp.call(c.token, 'pi_create', purchase(1_002), { uid: c.person.userId, ch: 'telegram', gf: true });
    expect(group.body).toMatchObject({ ok: true, status: 'pending_approval' });
  }), 120_000);

  it('the same key gives the first answer again and makes no second request; tier and preview still say that it waits', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const args = { date: day('03-10'), partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13K2 jasa', rate: 1_000, timbanganDiterima: 1 })] };
    const first = await mcp.call(c.token, 'pi_create', { ...args, idempotencyKey: 'it-13k2' });
    const id = passedOn(first, 'PurchaseInvoice');
    const again = await mcp.call(c.token, 'pi_create', { ...args, idempotencyKey: 'it-13k2' });
    expect(passedOn(again, 'PurchaseInvoice')).toBe(id);
    expect(again.body.replayed).toBe(true);
    expect(await requestsOf(c)).toHaveLength(1);

    // The answer got lost after the route made its request: the agent is sent to the requests, on every level.
    for (const [i, airaTier] of (['standard', 'direct'] as const).entries()) {
      await c.tx.user.update({ where: { id: c.person.userId }, data: { airaTier } });
      const lost = { ...args, notes: airaTier, idempotencyKey: `it-13k2-${airaTier}` };
      mcp.fault = { kind: 'lost', path: '/purchase/invoices' };
      expect((await mcp.call(c.token, 'pi_create', lost)).body).toMatchObject({ ok: false, needs_check: true, periksa_dengan: 'appr_requests_list' });
      const found = passedOn(await mcp.call(c.token, 'pi_create', lost), 'PurchaseInvoice');
      expect(await requestsOf(c)).toHaveLength(2 + i);
      expect(await c.tx.mcpCallLog.count({ where: { tool: 'pi_create', httpStatus: 202, approvalId: found } })).toBe(1);
    }
    await c.tx.user.update({ where: { id: c.person.userId }, data: { airaTier: 'standard' } });

    expect((await mcp.call(c.token, 'cari_tool', { query: 'pi_create' })).body.tools[0]).toMatchObject({ name: 'pi_create', tier: 'persetujuan' });
    expect((await mcp.call(c.token, 'pratinjau_tool', { tool: 'pi_create', args })).body).toMatchObject({ tindakan: 'persetujuan', perlu_konfirmasi: true });
    await c.tx.user.update({ where: { id: c.person.userId }, data: { airaTier: 'direct' } });
    expect((await mcp.call(c.token, 'cari_tool', { query: 'pi_create' })).body.tools[0]).toMatchObject({ name: 'pi_create', tier: 'langsung' });
    expect((await mcp.call(c.token, 'pratinjau_tool', { tool: 'pi_create', args })).body).toMatchObject({ tindakan: 'langsung', perlu_konfirmasi: true });
  }), 120_000);

  it('a lost answer that a person closes as recorded links the request, like one the agent repeats', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const args = { date: day('03-10'), partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13K2 jasa', rate: 1_000, timbanganDiterima: 1 })] };
    mcp.fault = { kind: 'lost', path: '/purchase/invoices' };
    expect((await mcp.call(c.token, 'pi_create', args)).body).toMatchObject({ ok: false, needs_check: true });
    const [request] = await requestsOf(c);
    const call = () => c.tx.mcpCallLog.findFirstOrThrow({ where: { tool: 'pi_create', actorUserId: c.person.userId } });
    const { id } = await call();
    expect((await mcp.api(c.approver, 'POST', `/ai/mcp/calls/${id}/resolve`, { outcome: 'sudah_tercatat' })).status).toBe(200);
    expect(await call()).toMatchObject({ decision: 'allowed', httpStatus: 202, approvalId: request.id });
  }), 60_000);

  it('an answer too long to send whole still gives the card and the id of the request', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const args = { date: day('03-10'), partyId: w.supplierA.id, notes: 'x'.repeat(61_000), items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13K2 jasa', rate: 1_000, timbanganDiterima: 1 })] };
    const { body } = await mcp.call(c.token, 'pi_create', args);
    expect(body).toMatchObject({ ok: true, status: 202, data: expect.any(String), diteruskan_ke_persetujuan: true, card: { kind: 'approval', entityId: body.approvalId } });

    const lost = { ...args, date: day('03-11') };
    mcp.fault = { kind: 'lost', path: '/purchase/invoices' };
    await mcp.call(c.token, 'pi_create', lost);
    const [, second] = await requestsOf(c);
    expect((await mcp.call(c.token, 'pi_create', lost)).body).toMatchObject({ ok: false, needs_check: true, sebelumnya: { status: 'diajukan', approvalId: second.id } });
  }), 60_000);
});

d('An AIRA request whose route asks for the approval of the document', () => {
  it('do_create below zero stock waits for AIRA, then says that it was passed on, with the right id', withWorld(async (c) => {
    const w = await createSalesFlowWorld(c.tx, Y);
    const clerk = await createCapUser(c.tx, CAPABILITY_KEYS.filter((k) => !['approval.bypass', 'inventory.negative_stock'].includes(k)), { perms: Object.fromEntries(MODULE_KEYS.map((m) => [m, 'edit' as const])) });
    await c.tx.user.update({ where: { id: clerk.userId }, data: { airaEnabled: true, airaTier: 'standard' } });
    const me: World = { ...c, person: clerk, token: await mcpToken(clerk) };
    await receiveStock(c.tx, w, { warehouseId: w.warehouseA.id, qty: 2, avg: 5_000, day: day('02-01') });
    const args = {
      date: day('03-01'), partyId: w.customer.id, allowNegativeStock: true, negativeStockReason: 'IT-13K2 barang menyusul',
      items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 5, unit: 'kg' }],
    };
    const queued = await mcp.call(me.token, 'do_create', args);
    expect(queued.body).toMatchObject({ ok: true, status: 'pending_approval' });

    const approved = await approve(me, queued.body.approvalId);
    const [own, document, ...rest] = await requestsOf(me);
    expect(rest).toEqual([]);
    expect(approved.body).toMatchObject({ ok: true, status: 'Approved', forwardedTo: document.id });
    expect(own).toMatchObject({ status: 'Approved', documentId: null, documentNumber: null, payload: { result: { status: 202, approvalId: document.id } } });
    expect(document).toMatchObject({ documentType: 'DeliveryOrder', status: 'Pending' });
    const notice = await requesterNotice(me, 'approval_approved');
    expect(notice.message).toContain('diteruskan ke persetujuan dokumen');
    expect(notice.message).not.toContain('dijalankan');
    expect(notice.metadata).toMatchObject({ requestId: document.id });
    expect(await c.tx.deliveryOrder.count({ where: { partyId: w.customer.id } })).toBe(0);

    expect((await approve(me, document.id)).body).toMatchObject({ ok: true, status: 'Approved' });
    const { documentId } = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: document.id } });
    expect(await c.tx.deliveryOrder.findUniqueOrThrow({ where: { id: documentId! } })).toMatchObject({ partyId: w.customer.id });
    expect((await bookOf(c.tx, w.item.id)).stock).toBe('-3.000');
    await reports(c.tx, [w.customer.id, w.supplier.id]);
  }), 120_000);

  it('a pi_create that was queued before this change can still be approved, and is not reported as made', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const args = { date: day('03-10'), partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13K2 jasa', rate: 1_000, timbanganDiterima: 1 })] };
    const { approvalId } = await queueToolCall({
      tool: getTool('pi_create')!, args, actor: { id: c.person.userId, fullName: 'IT-13K2', role: c.person.role, airaJabatan: null }, tokenName: 'it', tokenId: c.token.id, channel: null,
    });
    expect((await approve(c, approvalId)).body).toMatchObject({ ok: true, status: 'Approved', forwardedTo: expect.any(String) });
    const [own, document] = await requestsOf(c);
    expect(own).toMatchObject({ id: approvalId, status: 'Approved', documentId: null });
    expect(document).toMatchObject({ documentType: 'PurchaseInvoice', status: 'Pending', via: 'mcp' });
    expect((await approve(c, document.id)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(1);
    await reports(c.tx, [w.supplierA.id]);
  }), 120_000);

  it('Perlu Cek answered with "sudah tercatat" after a run that ended in a 202: linked to no document', withWorld(async (c) => {
    const request = await c.tx.approvalRequest.create({
      data: { documentType: 'ai_tool:do_create', status: 'NeedsCheck', requestedBy: c.person.userId, via: 'mcp', payload: { tool: 'do_create', args: {}, confirm: 'IT-13K2 surat jalan' } },
    });
    await c.tx.idempotencyKey.create({
      data: {
        userId: c.person.userId, key: `approval:${request.id}`, method: 'POST', path: '/delivery-orders', requestHash: 'x', status: 'done',
        responseStatus: 202, responseBody: { pendingApproval: true, request: { id: 'permintaan-dokumen', documentNumber: '(menunggu approval)' } },
      },
    });
    const { status, body } = await mcp.api(c.approver, 'POST', `/approvals/requests/${request.id}/resolve-check`, { outcome: 'sudah_tercatat' });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ ok: true, status: 'Approved', forwardedTo: 'permintaan-dokumen' });
    expect(await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({
      status: 'Approved', documentId: null, documentNumber: null, payload: { tool: 'do_create', result: { status: 202, approvalId: 'permintaan-dokumen' } },
    });
    const notice = await requesterNotice(c, 'approval_approved');
    expect(notice.message).toContain('diteruskan ke persetujuan dokumen');
    expect(notice.metadata).toMatchObject({ requestId: 'permintaan-dokumen' });
  }), 60_000);

  it('an Admin (bypass) on level Standar still goes through the AIRA queue, once, and the document is linked', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const admin = await airaAdmin(c.tx, 'standard');
    const me: World = { ...c, person: admin, token: await mcpToken(admin) };
    const args = { date: day('03-10'), partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13K2 jasa', rate: 1_000, timbanganDiterima: 1 })] };
    const queued = await mcp.call(me.token, 'pi_create', args);
    expect(queued.body).toMatchObject({ ok: true, status: 'pending_approval' });
    const approved = await approve(me, queued.body.approvalId);
    expect(approved.body).toMatchObject({ ok: true, status: 'Approved' });
    expect(approved.body).not.toHaveProperty('forwardedTo');
    const [request, ...rest] = await requestsOf(me);
    expect(rest).toEqual([]);
    expect(await c.tx.purchaseInvoice.findUniqueOrThrow({ where: { id: request.documentId! } })).toMatchObject({ partyId: w.supplierA.id });
    expect((await requesterNotice(me, 'approval_approved')).message).toContain('dijalankan');
  }), 120_000);
});

d('The approval screen of a sales return', () => {
  /** 40 kg from warehouse A, billed: the invoice and the arguments of a return of `quantity`. */
  async function soldGoods(c: World) {
    const w = await createSalesFlowWorld(c.tx, Y);
    await receiveStock(c.tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 5_000, day: day('02-01') });
    const note = await deliver(c.tx, w, day('02-02'), [{ qty: 40 }]);
    const invoice = await invoiceDelivery(c.tx, w, day('02-03'), note!, { rate: 9_000, taxPct: 11, potongan: 10_000 });
    const [line] = await c.tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice!.id } });
    const back = (quantity: number, more: Args = {}) => ({ salesInvoiceId: invoice!.id, date: day('02-10'), items: [{ salesInvoiceItemId: line.id, quantity, ...more }], reason: 'IT-13K2 rusak' });
    const nameOf = async (id: string) => (await c.tx.warehouse.findUniqueOrThrow({ where: { id } })).name;
    return { w, invoice: invoice!, back, warehouseA: await nameOf(w.warehouseA.id), warehouseB: await nameOf(w.warehouseB.id) };
  }
  const viewAs = async (c: World, person: Person, id: string) => (await mcp.api(person, 'GET', `/approvals/requests/${id}/context`)).body.salesReturn;

  it('shows the goods, quantities, warehouse, Customer and the figures of the preview; the notification names the value', withWorld(async (c) => {
    const { w, invoice, back, warehouseA } = await soldGoods(c);
    const args = back(8);
    const preview = (await mcp.api(c.approver, 'POST', '/sales-returns/preview', args)).body;
    const id = passedOn(await mcp.call(c.token, 'sret_create', args), 'SalesReturn');
    const view = () => viewAs(c, c.approver, id);

    const { grossAmount, adjustment, subtotal, taxAmount, pphAmount, totalReturn, arReduce, credit } = preview;
    const customer = await c.tx.party.findUniqueOrThrow({ where: { id: w.customer.id } });
    // Without the balances of the invoice, which the preview also has.
    expect(await view()).toEqual({
      invoiceNumber: invoice.invoiceNumber, customerName: customer.name, reason: 'IT-13K2 rusak', problem: null,
      values: { grossAmount, adjustment, subtotal, taxAmount, pphAmount, totalReturn, arReduce, credit },
      lines: [{ itemName: w.item.name, quantity: 8, unit: 'kg', restock: true, warehouse: warehouseA, deliveredFrom: null, total: preview.lines[0].total }],
    });
    const request = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id } });
    expect(Number(request.amount)).toBe(Number(totalReturn));
    expect((await askedNotice(c, id)).message).toContain(`senilai Rp ${Number(totalReturn).toLocaleString('id-ID')}`);

    // Approving would be refused now: the goods still show, with the reason instead of figures.
    await c.tx.salesInvoice.update({ where: { id: invoice.id }, data: { status: 'Cancelled' } });
    expect(await view()).toMatchObject({ values: null, problem: expect.stringContaining('sudah dibatalkan'), lines: [{ itemName: w.item.name, quantity: 8, unit: 'kg', warehouse: warehouseA, total: null }] });
    await c.tx.salesInvoice.update({ where: { id: invoice.id }, data: { status: 'Submitted' } });

    expect((await approve(c, id)).body).toMatchObject({ ok: true, status: 'Approved' });
    // Decided: what was returned, not what returning it once more would come to.
    expect(await view()).toMatchObject({ values: null, problem: null, lines: [{ itemName: w.item.name, quantity: 8 }] });
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.customer.id]);
  }), 120_000);

  it('names a warehouse the agent chose, and the one the goods came from; none for goods that are not restocked', withWorld(async (c) => {
    const { w, invoice, back, warehouseA, warehouseB } = await soldGoods(c);
    const id = passedOn(await mcp.call(c.token, 'sret_create', back(8, { restock: true, warehouseId: w.warehouseB.id })), 'SalesReturn');
    const chosen = { restock: true, warehouse: warehouseB, deliveredFrom: warehouseA };
    expect(await viewAs(c, c.approver, id)).toMatchObject({ problem: null, lines: [chosen] });
    // Also while approving would be refused.
    await c.tx.salesInvoice.update({ where: { id: invoice.id }, data: { status: 'Cancelled' } });
    expect(await viewAs(c, c.approver, id)).toMatchObject({ values: null, lines: [chosen] });
    await c.tx.salesInvoice.update({ where: { id: invoice.id }, data: { status: 'Submitted' } });
    expect((await approve(c, id)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.tx.stockMovement.findFirstOrThrow({ where: { itemId: w.item.id, movementType: 'In', warehouseId: w.warehouseB.id } })).toMatchObject({ isCancelled: false });

    const lostGoods = passedOn(await mcp.call(c.token, 'sret_create', back(2, { restock: false, warehouseId: w.warehouseB.id })), 'SalesReturn');
    expect(await viewAs(c, c.approver, lostGoods)).toMatchObject({ lines: [{ restock: false, warehouse: null, deliveredFrom: null }] });
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.customer.id]);
  }), 120_000);

  it('gives no figures to who may neither open sales returns nor decide', withWorld(async (c) => {
    const { w, invoice, back } = await soldGoods(c);
    const id = passedOn(await mcp.call(c.token, 'sret_create', back(8)), 'SalesReturn');
    const own = async () => (await mcp.call(c.token, 'appr_request_context', { id })).body.data.salesReturn;
    expect(await own()).toMatchObject({ values: { totalReturn: expect.any(String) } });

    await c.tx.rolePermission.deleteMany({ where: { role: { key: c.person.role }, module: 'sales_return' } });
    const bystander = await createCapUser(c.tx, ['approval.view_all'], { perms: { approvals: 'view' } });
    const decider = await createCapUser(c.tx, ['approval.view_all', 'approval.decide'], { perms: { approvals: 'edit' } });
    invalidatePermissionCache();
    const bare = { values: null, problem: null, lines: [{ itemName: w.item.name, quantity: 8, total: null }] };
    expect((await mcp.api(c.person, 'GET', '/sales-returns')).status).toBe(403);
    expect(await own()).toMatchObject(bare);
    expect(await viewAs(c, bystander, id)).toMatchObject(bare);
    // The one who decides sees what approving would post.
    expect(await viewAs(c, decider, id)).toMatchObject({ values: { totalReturn: expect.any(String) }, problem: null });

    // The reason of a refusal can quote the balances of the invoice.
    await c.tx.salesInvoice.update({ where: { id: invoice.id }, data: { status: 'Cancelled' } });
    expect(await own()).toMatchObject(bare);
    expect(await viewAs(c, decider, id)).toMatchObject({ values: null, problem: expect.stringContaining('sudah dibatalkan') });
  }), 120_000);
});
