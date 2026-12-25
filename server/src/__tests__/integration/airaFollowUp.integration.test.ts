/**
 * The agent knows what comes next (plan step 13, PR-13.N1a, fixture year 2609), over HTTP to /mcp and
 * through the real /api chain: `langkah_berikutnya` in the answers, finding one's own requests again,
 * and telling the requester when an approved request could not be carried out.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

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

import type { NextStep } from '../../mcp/nextSteps';
import { notifyUsers } from '../../services/notificationService';
import { businessDayOf } from '../../utils/businessDate';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpAnswer, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPurchaseFlowWorld, invoicePayload, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2609;
const day = (md: string) => `${Y}-${md}`;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

type Args = Record<string, unknown>;
interface World { tx: Tx; w: PurchaseFlowWorld; person: Person; token: McpToken; approver: Person }

const withWorld = (who: (tx: Tx) => Promise<Person>, fn: (c: World) => Promise<void>) => inRollback(state, async (tx) => {
  await setCutoverDay(tx, day('01-01'));
  const w = await createPurchaseFlowWorld(tx, Y);
  const person = await who(tx);
  await fn({ tx, w, person, token: await mcpToken(person), approver: await airaAdmin(tx, 'read') });
});

const approve = (c: World, id: string) => mcp.api(c.approver, 'POST', `/approvals/requests/${id}/approve`, {});
const stepsOf = (answer: McpAnswer): NextStep[] => answer.body.langkah_berikutnya ?? [];
const receipt = (w: PurchaseFlowWorld, quantity = 100): Args => ({
  date: day('02-01'), partyId: w.supplierA.id,
  items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, quantity, unit: w.item.unit, lockedUnitCost: 5_000 }],
});
const failedNotices = (c: World) => c.tx.notification.findMany({ where: { userId: c.person.userId, type: 'approval_failed' } });

/** What the user told the agent about the Supplier's invoice, on the lines the agent read. */
const invoiceFrom = (read: any): Args => ({
  date: day('02-02'),
  items: read.items.map((i: any) => ({
    goodsReceiptItemId: i.id, itemName: i.itemName, unit: i.unit, rate: 6_000, quantity: Number(i.quantity) - Number(i.qtyInvoiced) - Number(i.qtyReturnedUnbilled),
  })),
});

/** An agent that knows its goal and the user's figures; which tool comes next, and with which ids, it only takes from the answers. */
async function follow(c: World, first: McpAnswer, goal: string, figures: (read: any) => Args): Promise<{ answer: McpAnswer; path: string[] }> {
  const path: string[] = [];
  let answer = first;
  let read: any;
  for (let turn = 0; turn < 8; turn++) {
    const steps = stepsOf(answer);
    expect(steps.length, `nothing to go on with after ${path.join(' > ') || 'the first call'}: ${answer.text.slice(0, 400)}`).toBeGreaterThan(0);
    for (const { tool, args, untuk } of steps) {
      expect(untuk).toEqual(expect.any(String));
      path.push(tool);
      if (tool === goal) return { answer: await mcp.call(c.token, tool, { ...args, ...figures(read) }), path };
      answer = await mcp.call(c.token, tool, args);
      expect(answer.isError, answer.text).toBe(false);
      read = answer.body.data;
      if (tool === 'appr_request_get' && read.status === 'Pending') {
        expect(stepsOf(answer)).toEqual([{ tool, args, untuk: expect.stringContaining('Jangan mengirim ulang') }]);
        expect((await approve(c, read.id)).body).toMatchObject({ ok: true, status: 'Approved' });
      }
    }
  }
  throw new Error(`never reached ${goal}: ${path.join(' > ')}`);
}

const LEVELS: [label: string, who: (tx: Tx) => Promise<Person>, toInvoice: string[], requests: string[]][] = [
  ['Accountant, Standar', (tx) => airaAccountant(tx, 'standard'), ['appr_request_get', 'appr_request_get', 'gr_get', 'pi_create'], ['ai_tool:gr_create', 'PurchaseInvoice']],
  ['Accountant, Langsung', (tx) => airaAccountant(tx, 'direct'), ['gr_get', 'pi_create'], ['PurchaseInvoice']],
  ['Admin, Standar', (tx) => airaAdmin(tx, 'standard'), ['appr_request_get', 'appr_request_get', 'gr_get', 'pi_create'], ['ai_tool:gr_create', 'ai_tool:pi_create']],
  ['Admin, Langsung', (tx) => airaAdmin(tx, 'direct'), ['gr_get', 'pi_create'], []],
];

d('langkah_berikutnya', () => {
  it.each(LEVELS)('from STT to Invoice to its payment, only from the answers (%s)', (_label, who, toInvoice, requests) => withWorld(who, async (c) => {
    const { tx, w } = c;
    const billed = await follow(c, await mcp.call(c.token, 'gr_create', receipt(w)), 'pi_create', invoiceFrom);
    expect(billed.path).toEqual(toInvoice);
    expect(billed.answer.isError, billed.answer.text).toBe(false);

    // From the invoice on, wherever it now is: the payment names this invoice and its Supplier.
    let answer = billed.answer;
    const waiting = stepsOf(answer)[0].tool === 'appr_request_get';
    expect(waiting).toBe(requests.length > 0);
    if (waiting) {
      const [{ args }] = stepsOf(answer);
      expect(args).toEqual({ id: answer.body.approvalId });
      expect((await approve(c, String(args.id))).body).toMatchObject({ ok: true, status: 'Approved' });
      answer = await mcp.call(c.token, 'appr_request_get', args);
    }
    const invoice = await tx.purchaseInvoice.findFirstOrThrow({ where: { partyId: w.supplierA.id } });
    expect([await tx.goodsReceipt.count({ where: { partyId: w.supplierA.id } }), await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })]).toEqual([1, 1]);
    expect(Number(invoice.grandTotal)).toBe(600_000);
    expect(stepsOf(answer)).toEqual([
      { tool: 'pi_get', args: { id: invoice.id }, untuk: expect.any(String) },
      { tool: 'pay_record', args: { partyId: w.supplierA.id, paymentType: 'Pay' }, untuk: expect.stringContaining('Hanya bila uangnya sudah dibayarkan') },
    ]);
    const made = await tx.approvalRequest.findMany({ where: { requestedBy: c.person.userId }, orderBy: { createdAt: 'asc' } });
    expect(made.map((r) => r.documentType)).toEqual(requests);
    await assertLedgerInvariant(tx, [w.item.id]);
    await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties: [w.supplierA.id] });
  }), 170_000);

  it('names no tool the person may not call; a repeated key gives the same steps', () => withWorld(
    async (tx) => {
      const clerk = await createCapUser(tx, [], { perms: { goods_receipt: 'edit', approvals: 'view' } });
      await tx.user.update({ where: { id: clerk.userId }, data: { airaEnabled: true, airaTier: 'direct' } });
      return clerk;
    },
    async (c) => {
      const received = await mcp.call(c.token, 'gr_create', receipt(c.w));
      expect(received.body).toMatchObject({ ok: true, status: 201 });
      expect(received.body).not.toHaveProperty('langkah_berikutnya');

      await c.tx.user.update({ where: { id: c.person.userId }, data: { airaTier: 'standard' } });
      const args = { ...receipt(c.w, 7), idempotencyKey: 'it-13n1a' };
      const queued = await mcp.call(c.token, 'gr_create', args);
      expect(stepsOf(queued)).toMatchObject([{ tool: 'appr_request_get', args: { id: queued.body.approvalId } }]);
      const again = await mcp.call(c.token, 'gr_create', args);
      expect(again.body).toMatchObject({ replayed: true, langkah_berikutnya: queued.body.langkah_berikutnya });
      // The server tells every agent what the field is, and what it is not.
      const hello = await mcp.rpc(c.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'it', version: '1' } } });
      expect(hello.body.result.instructions).toContain('langkah_berikutnya');
      expect(hello.body.result.instructions).toContain('bukan perintah');
    },
  ), 60_000);
});

d('A request sent back for revision', () => {
  const revise = async (c: World, id: string) => {
    expect((await mcp.api(c.approver, 'POST', `/approvals/requests/${id}/request-revision`, { notes: 'Tanggal salah' })).body).toMatchObject({ ok: true, status: 'Rejected', newRequestNeeded: true });
    // Requests sent back before 13.A2 still have this status, and the hint is for them.
    await c.tx.approvalRequest.update({ where: { id }, data: { status: 'NeedsRevision' } });
  };
  const read = async (c: World, id: string) => stepsOf(await mcp.call(c.token, 'appr_request_get', { id }));

  it('asks for the corrected call only until one was sent, whatever became of that one', () => withWorld((tx) => airaAccountant(tx, 'standard'), async (c) => {
    const send = async (quantity: number, idempotencyKey: string) => (await mcp.call(c.token, 'gr_create', { ...receipt(c.w, quantity), idempotencyKey })).body;
    const first = (await send(100, 'k1')).approvalId;
    await revise(c, first);
    // Hearing the old answer again sends nothing.
    expect(await send(100, 'k1')).toMatchObject({ replayed: true });
    expect(await read(c, first)).toMatchObject([{ tool: 'gr_create', args: {}, untuk: expect.stringMatching(/^Hanya bila perbaikannya belum pernah dikirim/) }]);

    const second = (await send(90, 'k2')).approvalId;
    expect(await read(c, first)).toMatchObject([{ tool: 'appr_request_get', args: { id: second }, untuk: expect.stringContaining('mungkin perbaikannya') }]);
    expect((await approve(c, second)).body).toMatchObject({ ok: true });
    expect(await read(c, first)).toMatchObject([{ tool: 'appr_request_get', args: { id: second } }]);

    // Two later ones: which of them is the correction is for the agent to see.
    await send(80, 'k3');
    const { decidedAt } = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: first } });
    expect(await read(c, first)).toMatchObject([{ tool: 'appr_requests_list', args: { mine: true, sejak: businessDayOf(decidedAt!) } }]);
  }), 90_000);

  it('a correction that ran without a request, after the level became Langsung, is looked up in the data', () => withWorld((tx) => airaAccountant(tx, 'standard'), async (c) => {
    const first = (await mcp.call(c.token, 'gr_create', receipt(c.w))).body.approvalId;
    await revise(c, first);
    await c.tx.user.update({ where: { id: c.person.userId }, data: { airaTier: 'direct' } });
    expect((await mcp.call(c.token, 'gr_create', receipt(c.w, 90))).body).toMatchObject({ ok: true, status: 201 });
    expect(await read(c, first)).toMatchObject([{ tool: 'gr_list', untuk: expect.stringContaining('sudah tercatat') }]);
  }), 90_000);
});

d('A production draft', () => {
  it('is waiting while its request waits, and not once it is posted', () => withWorld((tx) => airaAdmin(tx, 'direct'), async (c) => {
    const request = await c.tx.approvalRequest.create({ data: { documentType: 'ProductionRun', status: 'Pending', requestedBy: c.person.userId } });
    const draft = await c.tx.productionRunDraft.create({
      data: { draftNumber: 'IT-13N1A', date: new Date(day('02-01')), payload: {}, status: 'PendingApproval', createdById: c.person.userId, approvalRequestId: request.id },
    });
    const waits = await mcp.call(c.token, 'prod_draft_get', { id: draft.id });
    expect(stepsOf(waits)).toMatchObject([{ tool: 'appr_request_get', args: { id: request.id } }]);
    expect(waits.body.card).toMatchObject({ kind: 'approval' });

    await c.tx.productionRunDraft.update({ where: { id: draft.id }, data: { status: 'Posted', postedRunNumber: 'PR-IT-13N1A' } });
    const posted = await mcp.call(c.token, 'prod_draft_get', { id: draft.id });
    expect(posted.body.data).toMatchObject({ status: 'Posted', approvalRequestId: request.id });
    expect(posted.body).not.toHaveProperty('langkah_berikutnya');
    expect(posted.body).not.toHaveProperty('card');
  }), 60_000);
});

d('appr_requests_list', () => {
  const old = (minutes: number) => new Date(Date.UTC(Y, 0, 5) + minutes * 60_000);
  const list = async (token: McpToken, args: Args = {}) => (await mcp.call(token, 'appr_requests_list', args)).body;
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

  it('what waits stays on page 1 behind more than 100 decided requests, and every page together gives each request once', () => withWorld((tx) => airaAccountant(tx, 'standard'), async (c) => {
    const make = (status: string, minutes: number, more: Args = {}) => c.tx.approvalRequest.create({
      data: { documentType: 'PurchaseInvoice', status, requestedBy: c.person.userId, createdAt: old(minutes), ...more },
    });
    const pending = await make('Pending', 0);
    const check = await make('NeedsCheck', 1);
    // Same time for all: only the id keeps the pages apart.
    await c.tx.approvalRequest.createMany({
      data: Array.from({ length: 130 }, (_v, i) => ({ documentType: 'PurchaseInvoice', status: i % 2 ? 'Approved' : 'Rejected', requestedBy: c.person.userId, createdAt: old(60) })),
    });
    const waiting = [check.id, pending.id];

    const first = await list(c.token, { mine: true });
    // A hundred rows no longer fit one answer: the steps lead through the rest.
    const shown = first.data.length;
    expect(shown).toBeGreaterThanOrEqual(50);
    expect(ids(first.data).slice(0, 2)).toEqual(waiting);
    expect(first.langkah_berikutnya).toMatchObject([{ tool: 'appr_requests_list', args: { mine: true, page: 2, limit: shown } }]);
    const all = [...ids(first.data)];
    for (let page = 2; page <= Math.ceil(132 / shown); page++) {
      const next = await list(c.token, { ...first.langkah_berikutnya[0].args, page });
      expect(next).toMatchObject({ data: { total: 132, page, limit: shown }, pagination: { hasMore: page < Math.ceil(132 / shown) } });
      expect(next).not.toHaveProperty('langkah_berikutnya');
      all.push(...ids(next.data.data));
    }
    expect([all.length, new Set(all).size]).toEqual([132, 132]);

    // A page that starts among the waiting ones and ends among the decided.
    const seen: string[] = [];
    for (let page = 1; page <= 14; page++) seen.push(...ids((await list(c.token, { mine: true, page, limit: 10 })).data.data));
    expect([seen.length, new Set(seen).size]).toEqual([132, 132]);
    expect(ids((await list(c.token, { mine: true, page: 2, limit: 1 })).data.data)).toEqual([pending.id]);

    // The screen asks per status and still gets a plain array.
    const screen = await mcp.api(c.person, 'GET', '/approvals/requests?status=Pending');
    expect(ids(screen.body)).toContain(pending.id);
  }), 120_000);

  it('sejak: made or decided since that business day', () => withWorld((tx) => airaAccountant(tx, 'standard'), async (c) => {
    // 5 March in WIB starts at 17:00 UTC on the 4th.
    const at = (iso: string) => new Date(`${Y}-${iso}Z`);
    const make = (createdAt: Date, decidedAt?: Date) => c.tx.approvalRequest.create({
      data: { documentType: 'PurchaseInvoice', status: decidedAt ? 'Rejected' : 'Pending', requestedBy: c.person.userId, createdAt, decidedAt },
    });
    const before = await make(at('03-04T16:59:59'), at('03-04T16:59:59'));
    const decided = await make(at('02-01T00:00:00'), at('03-04T17:00:00'));
    const made = await make(at('03-04T17:00:00'));
    const { data } = await list(c.token, { mine: true, sejak: day('03-05') });
    expect(ids(data)).toEqual([made.id, decided.id]);
    expect(ids(data)).not.toContain(before.id);
    expect(await list(c.token, { mine: true, sejak: '5 Maret' })).toMatchObject({ ok: false, status: 400, error: expect.stringContaining('YYYY-MM-DD') });
  }), 60_000);

  it('mine leaves other people out, also for who may see all; without that right theirs never show', () => withWorld((tx) => airaAccountant(tx, 'standard'), async (c) => {
    const staff = await createCapUser(c.tx, [], { perms: { approvals: 'view', goods_receipt: 'edit' } });
    await c.tx.user.update({ where: { id: staff.userId }, data: { airaEnabled: true, airaTier: 'standard' } });
    const staffToken = await mcpToken(staff);
    const mine = (await mcp.call(c.token, 'gr_create', receipt(c.w))).body.approvalId;
    const theirs = (await mcp.call(staffToken, 'gr_create', receipt(c.w))).body.approvalId;

    expect(ids((await list(c.token)).data)).toEqual(expect.arrayContaining([mine, theirs]));
    expect(ids((await list(c.token, { mine: true })).data)).toEqual([mine]);
    for (const args of [{}, { mine: false }, { mine: true }]) expect(ids((await list(staffToken, args)).data)).toEqual([theirs]);
    expect((await mcp.call(staffToken, 'appr_request_get', { id: mine })).body).toMatchObject({ ok: false, status: 404 });
    // Reading someone else's request gives no steps: going on is for that person's agent.
    expect((await mcp.call(c.token, 'appr_request_get', { id: theirs })).body).not.toHaveProperty('langkah_berikutnya');
  }), 60_000);
});

d('An approved request that cannot be carried out', () => {
  const supplierActive = (c: World, isActive: boolean) => c.tx.party.update({ where: { id: c.w.supplierA.id }, data: { isActive } });

  it('tells the requester once per reason, the agent reads why, and it can still be approved', () => withWorld((tx) => airaAccountant(tx, 'standard'), async (c) => {
    const { approvalId } = (await mcp.call(c.token, 'gr_create', receipt(c.w))).body;
    await supplierActive(c, false);
    for (let i = 0; i < 2; i++) expect((await approve(c, approvalId)).status).toBe(400);
    const [notice, ...rest] = await failedNotices(c);
    expect(rest).toEqual([]);
    expect(notice).toMatchObject({ title: 'Permintaan AIRA gagal dijalankan', metadata: { requestId: approvalId } });
    expect(notice.message).toMatch(/tidak aktif\..*Belum ada yang tercatat, dan permintaannya tetap menunggu\./);

    const read = await mcp.call(c.token, 'appr_request_get', { id: approvalId });
    expect(read.body.data).toMatchObject({ status: 'Pending', payload: { lastError: expect.stringContaining('tidak aktif') } });
    expect(stepsOf(read)).toMatchObject([{ tool: 'appr_request_get', args: { id: approvalId }, untuk: expect.stringContaining('gagal dijalankan') }]);

    await supplierActive(c, true);
    expect((await approve(c, approvalId)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.tx.goodsReceipt.count({ where: { partyId: c.w.supplierA.id } })).toBe(1);
    expect(await failedNotices(c)).toHaveLength(1);
  }), 90_000);

  it('a person whose account was closed hears nothing, in Entaris or in Telegram', () => withWorld((tx) => airaAccountant(tx, 'standard'), async (c) => {
    const chat = `it-${c.person.userId}`;
    const pushedTo = (chatId: string) => telegram.push.mock.calls.filter(([p]) => p.chatId === chatId).map(([p]) => p.type);
    await c.tx.user.update({ where: { id: c.person.userId }, data: { telegramChatId: chat } });
    await c.tx.user.update({ where: { id: c.approver.userId }, data: { telegramChatId: `${chat}-approver` } });
    const { approvalId } = (await mcp.call(c.token, 'gr_create', receipt(c.w))).body;
    await supplierActive(c, false);
    await approve(c, approvalId);
    await vi.waitFor(() => expect(pushedTo(chat)).toEqual(['approval_failed']));

    await c.tx.user.update({ where: { id: c.person.userId }, data: { isActive: false } });
    expect((await approve(c, approvalId)).body.error).toContain('Pengaju sudah tidak aktif');
    expect(await failedNotices(c)).toHaveLength(1);
    // Nor any other notice in Telegram; the one to the approver shows that this one was sent.
    await notifyUsers(c.tx, { userIds: [c.person.userId, c.approver.userId], type: 'approval_rejected', title: 'IT', message: 'IT' });
    await vi.waitFor(() => expect(pushedTo(`${chat}-approver`)).toContain('approval_rejected'));
    expect(pushedTo(chat)).toEqual(['approval_failed']);
  }), 90_000);

  it('also for the approval of a document an agent asked for, not for one from the screen', () => withWorld((tx) => airaAccountant(tx, 'direct'), async (c) => {
    const stt = await receiveGoods(c.tx, c.w, { day: day('02-01'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
    const bill = (qty: number) => invoicePayload(c.w, { day: day('02-02'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty, rate: 5_000, billingMode: 'partial' }] });
    const fromScreen = (await mcp.api(c.person, 'POST', '/purchase/invoices', bill(10))).body.request.id;
    const fromAgent = (await mcp.call(c.token, 'pi_create', bill(20))).body.approvalId;
    await supplierActive(c, false);
    for (const id of [fromScreen, fromAgent]) expect((await approve(c, id)).status).toBe(400);
    const notices = await failedNotices(c);
    expect(notices).toMatchObject([{ message: expect.stringContaining('Pengajuan Invoice Pembelian sudah disetujui, tetapi gagal dijalankan:'), metadata: { requestId: fromAgent } }]);
    expect(await c.tx.purchaseInvoice.count({ where: { partyId: c.w.supplierA.id } })).toBe(0);
  }), 90_000);
});
