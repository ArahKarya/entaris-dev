/**
 * Where an approval request comes from and what its approver is told (plan step 13 §2.2, PR-13.C1b,
 * fixture year 2619), over HTTP to /mcp and through the real /api chain. The first block is what
 * approving did before the origin existed and still does while the two options are off; it ran against
 * that code first.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { translateMessage } from '../../i18n/translateMessage';
import { queueApproval } from '../../services/approvalGate';
import { submitPurchaseOrderInTx } from '../../services/purchaseOrderSubmit';
import { handleApprovalCallback } from '../../services/telegramService';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2619;
const DAY = `${Y}-03-10`;
const REASON = 'IT-13C1b uji asal permintaan';
const REF = 'percakapan-2619';
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

interface World {
  tx: Tx; w: PaymentFlowWorld; accountant: Person; approver: Person; token: McpToken;
  purchase: (rate: number) => Record<string, unknown>;
  journal: (amount: number) => Record<string, unknown>;
  /** A call of the Accountant's agent from a private Telegram chat. */
  agent: (tool: string, args: Record<string, unknown>) => ReturnType<McpHarness['call']>;
  approve: (id: string) => ReturnType<McpHarness['api']>;
  set: (key: string, enabled: boolean) => Promise<void>;
  level: (airaTier: string) => Promise<unknown>;
}

const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  await setCutoverDay(tx, `${Y}-01-01`);
  const accountant = await airaAccountant(tx, 'direct');
  const approver = await airaAdmin(tx, 'read');
  const token = await mcpToken(accountant);
  await fn({
    tx, w, accountant, approver, token,
    purchase: (rate) => ({ date: DAY, partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13C1b jasa', rate, timbanganDiterima: 1 })] }),
    journal: (amount) => ({ date: DAY, narration: 'IT-13C1b jurnal', items: [{ accountId: w.accounts.expense.id, debit: amount, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: amount }] }),
    agent: (tool, args) => mcp.call(token, tool, args, { uid: accountant.userId, ch: 'telegram', ref: REF }),
    approve: (id) => mcp.api(approver, 'POST', `/approvals/requests/${id}/approve`, {}),
    set: async (key, enabled) => { expect((await mcp.api(approver, 'PUT', `/ai/mcp/switches/${key}`, { enabled, reason: REASON })).status).toBe(200); },
    level: (airaTier) => tx.user.update({ where: { id: accountant.userId }, data: { airaTier } }),
  });
});

/** One document request (Purchase Invoice) and one call that waits (journal), both from the agent. */
async function twoRequests(c: World, amount: number): Promise<[document: string, tool: string]> {
  const queued = await c.agent('pi_create', c.purchase(amount));
  expect(queued.body, queued.text).toMatchObject({ ok: true, status: 202 });
  await c.level('standard');
  const waiting = await c.agent('je_create', c.journal(amount));
  expect(waiting.body, waiting.text).toMatchObject({ ok: true, status: 'pending_approval' });
  await c.level('direct');
  return [queued.body.data.request.id, waiting.body.approvalId];
}

type Change = (c: World) => Promise<unknown>;
/** What may change while a request waits, by the code of its warning. */
const CHANGES: Record<string, Change> = {
  aira_mati: ({ tx }) => tx.aiSetting.updateMany({ data: { agenticEnabled: false } }),
  token_dicabut: ({ tx, token }) => tx.mcpToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } }),
  tool_mati: ({ tx }) => tx.aiToolConfig.createMany({ data: ['pi_create', 'je_create'].map((toolName) => ({ toolName, enabled: false })) }),
  baca_saja: ({ level }) => level('read'),
};
const expire: Change = ({ tx, token }) => tx.mcpToken.update({ where: { id: token.id }, data: { expiresAt: new Date('2026-01-05T00:00:00Z') } });

const codes = (row: { originWarnings?: { code: string }[] }) => (row.originWarnings ?? []).map((o) => o.code);
const statusOf = async (tx: Tx, id: string) => (await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).status;
const reportsAgree = ({ tx, w }: World) => assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.supplierA.id] });

d('Approving a request of an agent with the options off, as before', () => {
  it.each([...Object.entries(CHANGES), ['kedaluwarsa', expire] as const])('%s: a person still approves both kinds, and they post', async (_code, change) => {
    await withWorld(async (c) => {
      const ids = await twoRequests(c, 10_000);
      await change(c);
      for (const id of ids) expect((await c.approve(id)).body).toMatchObject({ ok: true, status: 'Approved' });
      expect(await c.tx.purchaseInvoice.count({ where: { partyId: c.w.supplierA.id } })).toBe(1);
      expect(await c.tx.journalEntry.count({ where: { narration: 'IT-13C1b jurnal' } })).toBe(1);
      await reportsAgree(c);
    })();
  }, 120_000);

  it('25 requests of one person in a row are all accepted, and so is one from the screen', withWorld(async (c) => {
    for (let i = 1; i <= 25; i++) expect((await c.agent('pi_create', c.purchase(1_000 + i))).body).toMatchObject({ ok: true, status: 202 });
    expect((await mcp.api(c.accountant, 'POST', '/purchase/invoices', c.purchase(2_000))).status).toBe(202);
  }), 120_000);
});

d('Origin of an approval request', () => {
  const ORIGIN = { via: 'mcp', channel: 'telegram', ref: REF };
  const NO_ORIGIN = { via: null, mcpTokenId: null, mcpTool: null, channel: null, ref: null };
  const FORGED = { via: 'demo', mcpTokenId: 'palsu', mcp_token_id: 'palsu', mcpTool: 'palsu', channel: 'palsu', ref: 'palsu' };
  const latest = ({ tx, accountant }: World) => tx.approvalRequest.findFirstOrThrow({ where: { requestedBy: accountant.userId }, orderBy: { createdAt: 'desc' } });

  it('is recorded by all five creators from the session, never from the body', withWorld(async (c) => {
    const { tx, accountant, approver, token } = c;
    await tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 1_000_000, requiredRole: approver.role } });
    const draft = () => submitPurchaseOrderInTx(tx, { date: DAY, saveAs: 'draft', items: [{ itemName: 'IT-13C1b', quantity: 5, unit: 'pcs', estimatedRate: 1_000_000 }] }, accountant.userId);
    const posted = await mcp.api(approver, 'POST', '/purchase/invoices', c.purchase(4_000));
    expect(posted.status).toBe(201);
    const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: posted.body.id } });
    const [submitted, generic] = [await draft(), await draft()];
    const calls: [tool: string, args: Record<string, unknown>][] = [
      ['pi_create', c.purchase(5_000)],
      ['pi_revise_price', { id: posted.body.id, lines: [{ itemId: line.id, newRate: 4_500 }], reason: REASON }],
      ['po_submit', { id: submitted.id }],
      ['appr_request_create', { documentType: 'PurchaseOrder', documentId: generic.id, documentNumber: 'PALSU-1', amount: 1_000_000 }],
    ];
    for (const [tool, args] of calls) {
      const answer = await c.agent(tool, { ...args, ...FORGED });
      expect(answer.isError, `${tool}: ${answer.text}`).toBe(false);
      expect(await latest(c), tool).toMatchObject({ ...ORIGIN, mcpTokenId: token.id, mcpTool: tool });
    }
    expect(await latest(c)).toMatchObject({ documentNumber: generic.poNumber });
    expect(Number((await latest(c)).amount)).toBe(5_000_000);
    await c.level('standard');
    await c.agent('je_create', { ...c.journal(5_000), ...FORGED });
    expect(await latest(c)).toMatchObject({ ...ORIGIN, mcpTokenId: token.id, mcpTool: 'je_create', documentType: 'ai_tool:je_create' });

    expect((await mcp.api(accountant, 'POST', '/purchase/invoices', { ...c.purchase(5_001), ...FORGED })).status).toBe(202);
    expect(await latest(c)).toMatchObject(NO_ORIGIN);
  }), 120_000);

  it('the notification of a document says it was submitted through AIRA; one from the screen does not', withWorld(async (c) => {
    const reader = await airaAdmin(c.tx, 'read');
    await c.tx.role.upsert({ where: { key: 'Admin' }, create: { key: 'Admin', name: 'Admin', isSuperAdmin: true }, update: {} });
    await c.tx.user.update({ where: { id: reader.userId }, data: { role: 'Admin' } });
    const notice = async (id: string) => (await c.tx.notification.findFirstOrThrow({ where: { userId: reader.userId, metadata: { path: ['requestId'], equals: id } } })).message;
    const fromAgent = (await c.agent('pi_create', c.purchase(5_000))).body.data.request.id;
    const fromScreen = (await mcp.api(c.accountant, 'POST', '/purchase/invoices', c.purchase(5_001))).body.request.id;
    expect(await notice(fromAgent)).toContain('(diajukan lewat AIRA) menunggu persetujuan Anda');
    expect(translateMessage(await notice(fromAgent), 'en')).toMatch(/^Purchase Invoice of Rp .* \(submitted through AIRA\) is waiting for your approval/);
    expect(await notice(fromScreen)).not.toContain('AIRA');
  }), 60_000);

  it('follows whoever sent the content last: a resubmit from the screen or by the agent', withWorld(async (c) => {
    const revise = async (id: string) => expect((await mcp.api(c.approver, 'POST', `/approvals/requests/${id}/request-revision`, { notes: 'Perbaiki harganya' })).status).toBe(200);
    const { id } = (await c.agent('pi_create', c.purchase(5_000))).body.data.request;
    const row = () => c.tx.approvalRequest.findUniqueOrThrow({ where: { id } });
    await revise(id);
    expect((await mcp.api(c.accountant, 'PUT', `/approvals/requests/${id}/resubmit`, { payload: c.purchase(5_100), ...FORGED })).status).toBe(200);
    expect(await row()).toMatchObject({ status: 'Pending', ...NO_ORIGIN });
    await revise(id);
    expect((await c.agent('appr_resubmit', { id, payload: c.purchase(5_200) })).body).toMatchObject({ ok: true, status: 200 });
    expect(await row()).toMatchObject({ status: 'Pending', ...ORIGIN, mcpTokenId: c.token.id });
  }), 60_000);

  it('POST /approvals/requests takes number and amount from the document and refuses ai_tool:*', withWorld(async (c) => {
    const { tx, accountant, approver } = c;
    const post = (body: unknown) => mcp.api(accountant, 'POST', '/approvals/requests', body);
    const po = await submitPurchaseOrderInTx(tx, { date: DAY, saveAs: 'draft', items: [{ itemName: 'IT-13C1b', quantity: 2, unit: 'pcs', estimatedRate: 1_000_000 }] }, accountant.userId);
    const asPo = { documentType: 'PurchaseOrder', documentId: po.id, documentNumber: 'PALSU-2' };
    const count = () => tx.approvalRequest.count({ where: { requestedBy: accountant.userId } });

    expect(await post({ ...asPo, amount: 1 })).toMatchObject({ status: 200, body: { required: false } });
    await tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 1_500_000, requiredRole: approver.role } });
    // Without a document that exists the figures sent are kept, as before.
    expect(await post({ documentType: 'PurchaseOrder', documentNumber: 'PALSU-3', amount: 1 })).toMatchObject({ status: 200, body: { required: false } });
    expect(await post({ documentType: { startsWith: 'Purchase' }, amount: 9_000_000 })).toMatchObject({ status: 400 });
    expect(await post({ documentType: 'ai_tool:je_create', documentId: 'x', amount: 1 })).toMatchObject({ status: 400, body: { code: 'APPROVAL_TYPE_NOT_ALLOWED' } });
    expect((await c.agent('appr_request_create', { documentType: 'ai_tool:je_create', amount: 1 })).body).toMatchObject({ ok: false, status: 400 });
    expect(await count()).toBe(0);

    const made = await post({ ...asPo, amount: 1 });
    expect(made).toMatchObject({ status: 201, body: { required: true, request: { documentNumber: po.poNumber, requiredRole: approver.role } } });
    expect(Number(made.body.request.amount)).toBe(2_000_000);
    expect((await post({ ...asPo, amount: 1 })).status).toBe(400);
    const typed = { documentNumber: 'KETIK-1', amount: 9_000_000 };
    const unknown = await post({ documentType: 'PurchaseOrder', documentId: 'tidak-ada', ...typed });
    expect(unknown).toMatchObject({ status: 201, body: { request: { documentNumber: 'KETIK-1' } } });
    expect(Number(unknown.body.request.amount)).toBe(9_000_000);
    expect(await count()).toBe(2);
  }), 60_000);

  it('a requester who may not open the document makes the request without learning its figures; the approver sees them', withWorld(async (c) => {
    const { tx, accountant, approver } = c;
    const staff = await createCapUser(tx, [], { perms: { approvals: 'edit' } });
    const po = await submitPurchaseOrderInTx(tx, { date: DAY, saveAs: 'draft', items: [{ itemName: 'IT-13C1b', quantity: 3, unit: 'pcs', estimatedRate: 1_000_000 }] }, accountant.userId);
    const type = await tx.paymentRequestType.create({ data: { code: `C1b-${Date.now()}`, name: 'IT-13C1b', kind: 'OTHER' } });
    const payment = (n: number, over: { requesterId: string; supervisorId?: string }) => tx.paymentRequest.create({
      data: { number: `C1b-${n}-${Date.now()}`, typeId: type.id, payeeName: 'IT', purpose: 'IT-13C1b', totalAmount: 5_000_000, ...over },
    });
    for (const documentType of ['PurchaseOrder', 'PaymentRequest']) {
      await tx.approvalRule.create({ data: { documentType, minAmount: 1, requiredRole: 'peran-lain' } });
      await tx.approvalRule.create({ data: { documentType, minAmount: 2_000_000, requiredRole: approver.role } });
    }
    const read = async (as: Person, id: string) => {
      const row = (await mcp.api(as, 'GET', `/approvals/requests/${id}`)).body;
      const listed = ((await mcp.api(as, 'GET', '/approvals/requests?status=Pending')).body as { id: string; amount: unknown }[]).find((r) => r.id === id);
      expect(listed).toMatchObject({ documentNumber: row.documentNumber, amount: row.amount });
      return [row.documentNumber, row.amount === null ? null : Number(row.amount)];
    };
    const requestFor = async (documentType: string, documentId: string) => {
      const { status, body } = await mcp.api(staff, 'POST', '/approvals/requests', { documentType, documentId, documentNumber: 'PALSU', amount: 1 });
      expect(status, JSON.stringify(body)).toBe(201);
      expect(body.request.requiredRole).toBe(approver.role); // from the real amount, not the 1 sent
      return body.request;
    };

    const hidden = await requestFor('PurchaseOrder', po.id);
    expect(hidden).toMatchObject({ documentNumber: null, amount: null });
    expect(await read(staff, hidden.id)).toEqual([null, null]);
    expect(await read(approver, hidden.id)).toEqual([po.poNumber, 3_000_000]);

    // A payment request is open to its requester and its supervisor without the module right, and to no other colleague.
    const mine = await payment(1, { requesterId: staff.userId });
    const supervised = await payment(2, { requesterId: accountant.userId, supervisorId: staff.userId });
    const theirs = await payment(3, { requesterId: accountant.userId });
    for (const pr of [mine, supervised]) {
      const { id, documentNumber } = await requestFor('PaymentRequest', pr.id);
      expect(documentNumber).toBe(pr.number);
      expect(await read(staff, id)).toEqual([pr.number, 5_000_000]);
    }
    const colleague = await requestFor('PaymentRequest', theirs.id);
    expect(colleague).toMatchObject({ documentNumber: null, amount: null });
    expect((await c.approve(colleague.id)).body).toMatchObject({ ok: true, status: 'Approved' });
  }), 60_000);
});

d('Warnings to the approver', () => {
  it.each(Object.entries(CHANGES))('%s: shown in the list, on the request and in the answer; approving goes on', async (code, change) => {
    await withWorld(async (c) => {
      const ids = await twoRequests(c, 10_000);
      const screen = (await mcp.api(c.accountant, 'POST', '/purchase/invoices', c.purchase(10_001))).body.request.id;
      const list = async () => (await mcp.api(c.approver, 'GET', '/approvals/requests?status=Pending')).body as { id: string; originWarnings: { code: string }[] }[];
      const rowsOf = async () => (await list()).filter((r) => [...ids, screen].includes(r.id));
      for (const row of await rowsOf()) expect(codes(row)).toEqual([]);

      await change(c);
      const rows = await rowsOf();
      expect(rows).toHaveLength(3);
      for (const row of rows) expect(row, row.id).toMatchObject(row.id === screen ? { via: null, originWarnings: [], originHeld: false } : { via: 'mcp', originHeld: false, originWarnings: [{ code, message: expect.any(String) }] });
      for (const id of ids) {
        expect(codes((await mcp.api(c.approver, 'GET', `/approvals/requests/${id}`)).body)).toEqual([code]);
        const { body } = await c.approve(id);
        expect(body).toMatchObject({ ok: true, status: 'Approved' });
        expect(codes(body)).toEqual([code]);
      }
      expect((await c.approve(screen)).body).not.toHaveProperty('originWarnings');
    })();
  }, 120_000);

  it('AIRA access taken away: a document can still be approved, with a warning', withWorld(async (c) => {
    const { id } = (await c.agent('pi_create', c.purchase(5_000))).body.data.request;
    await c.tx.user.update({ where: { id: c.accountant.userId }, data: { airaEnabled: false } });
    const { body } = await c.approve(id);
    expect(body).toMatchObject({ ok: true, status: 'Approved' });
    expect(codes(body)).toEqual(['akses_dicabut']);
  }), 60_000);

  it('requester deactivated: a document can still be approved, with a warning; the option holds it', withWorld(async (c) => {
    const [first, second] = [(await c.agent('pi_create', c.purchase(5_000))).body.data.request.id, (await c.agent('pi_create', c.purchase(5_001))).body.data.request.id];
    await c.tx.user.update({ where: { id: c.accountant.userId }, data: { isActive: false } });
    const { body } = await c.approve(first);
    expect(body).toMatchObject({ ok: true, status: 'Approved' });
    expect(codes(body)).toEqual(['pengaju_nonaktif']);

    await c.set('tahan_antrean_dicabut', true);
    expect((await mcp.api(c.approver, 'GET', `/approvals/requests/${second}`)).body).toMatchObject({ originHeld: true, originWarnings: [{ code: 'pengaju_nonaktif' }] });
    expect(await c.approve(second)).toMatchObject({ status: 409, body: { code: 'AIRA_REQUEST_HELD', error: expect.stringContaining('Akun pengaju sudah dinonaktifkan') } });
    expect(await statusOf(c.tx, second)).toBe('Pending');
  }), 60_000);

  it('Telegram: the first press shows the warnings and decides nothing; the second approves', withWorld(async (c) => {
    const make = async (rate: number): Promise<string> => (await c.agent('pi_create', c.purchase(rate))).body.data.request.id;
    const [warned, refused, clear] = [await make(5_000), await make(5_001), await make(5_002)];
    expect(await pressTelegram(c.tx, c.approver, 'approve', clear)).toContain('Disetujui');
    expect(await statusOf(c.tx, clear)).toBe('Approved');

    await CHANGES.token_dicabut(c);
    for (const id of [warned, refused]) {
      const shown = await pressTelegram(c.tx, c.approver, 'approve', id);
      expect(shown).toContain('Token AIRA yang mengajukan ini sudah dicabut.');
      for (const action of ['approve2', 'reject', 'revise']) expect(shown).toContain(`apv:${action}:${id}`);
      expect(shown).not.toContain(`apv:approve:${id}`);
      expect(await statusOf(c.tx, id)).toBe('Pending');
    }
    expect(await c.tx.purchaseInvoice.count({ where: { partyId: c.w.supplierA.id } })).toBe(1);
    expect(await pressTelegram(c.tx, c.approver, 'approve2', warned)).toMatch(/Disetujui.*⚠️/s);
    expect(await statusOf(c.tx, warned)).toBe('Approved');
    expect(await pressTelegram(c.tx, c.approver, 'reject', refused)).toContain('Ditolak');
    expect(await statusOf(c.tx, refused)).toBe('Rejected');
  }), 60_000);

  it('an ai_tool request from before the update (no origin columns) is still approved, with the warnings that can be known', withWorld(async (c) => {
    const [, id] = await twoRequests(c, 10_000);
    await c.tx.approvalRequest.update({ where: { id }, data: { via: null, mcpTokenId: null, mcpTool: null, channel: null, ref: null } });
    await CHANGES.token_dicabut(c);
    expect(codes((await mcp.api(c.approver, 'GET', `/approvals/requests/${id}`)).body)).toEqual([]);
    await CHANGES.tool_mati(c);
    const { body } = await c.approve(id);
    expect(body).toMatchObject({ ok: true, status: 'Approved' });
    expect(codes(body)).toEqual(['tool_mati']);
  }), 60_000);
});

/** Presses a decision button in Telegram as `person`; returns every text the bot sent. */
async function pressTelegram(tx: Tx, person: Person, action: 'approve' | 'approve2' | 'reject', id: string): Promise<string> {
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

d('Option tahan_antrean_dicabut', () => {
  it.each(Object.entries(CHANGES))('%s: stays Pending with the reason, in Entaris and in Telegram; rejecting works; off again: approved', async (_code, change) => {
    await withWorld(async (c) => {
      const ids = await twoRequests(c, 10_000);
      const [refused] = await twoRequests(c, 10_500);
      await c.set('tahan_antrean_dicabut', true);
      await change(c);
      for (const id of ids) {
        expect((await mcp.api(c.approver, 'GET', `/approvals/requests/${id}`)).body).toMatchObject({ originHeld: true });
        expect(await c.approve(id)).toMatchObject({ status: 409, body: { code: 'AIRA_REQUEST_HELD', error: expect.stringContaining('Tahan permintaan bila AIRA mati atau tokennya dicabut') } });
        expect(await pressTelegram(c.tx, c.approver, 'approve', id)).toContain('Tahan permintaan bila AIRA mati');
        expect(await statusOf(c.tx, id)).toBe('Pending');
      }
      expect(await c.tx.purchaseInvoice.count({ where: { partyId: c.w.supplierA.id } })).toBe(0);
      expect((await mcp.api(c.approver, 'POST', `/approvals/requests/${refused}/reject`, { notes: 'Tidak jadi' })).body).toMatchObject({ ok: true, status: 'Rejected' });

      await c.set('tahan_antrean_dicabut', false);
      expect(await pressTelegram(c.tx, c.approver, 'approve2', ids[0])).toMatch(/Disetujui.*⚠️/s);
      expect((await c.approve(ids[1])).body).toMatchObject({ ok: true, status: 'Approved' });
      await reportsAgree(c);
    })();
  }, 120_000);

  it('holds nothing while AIRA works, for an expired token, or for a request from the screen', withWorld(async (c) => {
    await c.set('tahan_antrean_dicabut', true);
    const [before, tool] = await twoRequests(c, 10_000);
    expect((await c.approve(before)).body).toMatchObject({ ok: true, status: 'Approved' });
    await expire(c);
    const { body } = await c.approve(tool);
    expect(body).toMatchObject({ ok: true, status: 'Approved' });
    expect(body).not.toHaveProperty('originWarnings');
    const screen = (await mcp.api(c.accountant, 'POST', '/purchase/invoices', c.purchase(10_001))).body.request.id;
    for (const change of Object.values(CHANGES)) await change(c);
    expect((await c.approve(screen)).body).toMatchObject({ ok: true, status: 'Approved' });
  }), 60_000);

  it('options unreadable: an agent request is not approved, one from the screen is', withWorld(async (c) => {
    const [id] = await twoRequests(c, 10_000);
    const screen = (await mcp.api(c.accountant, 'POST', '/purchase/invoices', c.purchase(10_001))).body.request.id;
    await CHANGES.token_dicabut(c);
    state.block = 'airaSwitch';
    expect(await c.approve(id)).toMatchObject({ status: 409, body: { code: 'AIRA_GUARDS_UNREADABLE' } });
    expect((await c.approve(screen)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect((await mcp.api(c.approver, 'GET', '/approvals/requests')).status).toBe(200);
    state.block = null;
    expect((await c.approve(id)).body).toMatchObject({ ok: true, status: 'Approved' });
  }), 60_000);
});

d('Option batas_pending', () => {
  it('refuses the 21st waiting request of one person through AIRA, for documents and for calls that wait', withWorld(async (c) => {
    await c.set('batas_pending', true);
    // Those of the screen do not count and are never refused.
    for (let i = 0; i < 3; i++) expect((await mcp.api(c.accountant, 'POST', '/purchase/invoices', c.purchase(900 + i))).status).toBe(202);
    const ids: string[] = [];
    for (let i = 1; i <= 19; i++) ids.push((await c.agent('pi_create', c.purchase(1_000 + i))).body.data.request.id);
    await c.level('standard');
    expect((await c.agent('je_create', c.journal(1_020))).body).toMatchObject({ ok: true, status: 'pending_approval' });

    const waiting = () => c.tx.approvalRequest.count({ where: { requestedBy: c.accountant.userId, status: 'Pending' } });
    expect(await waiting()).toBe(23);
    const call = { ...c.journal(1_021), idempotencyKey: 'j-21' };
    const refused = await c.agent('je_create', call);
    expect(refused.body).toMatchObject({ ok: false, code: 'AIRA_PENDING_LIMIT', error: expect.stringContaining('Paling banyak 20 permintaan menunggu per orang') });
    expect(refused.body).not.toHaveProperty('needs_check');
    await c.level('direct');
    expect((await c.agent('pi_create', c.purchase(1_022))).body).toMatchObject({ ok: false, status: 409, details: { code: 'AIRA_PENDING_LIMIT' } });
    expect(await waiting()).toBe(23);
    expect((await mcp.api(c.accountant, 'POST', '/purchase/invoices', c.purchase(903))).status).toBe(202);
    const colleague = await airaAccountant(c.tx, 'direct');
    expect((await mcp.call(c.token, 'pi_create', c.purchase(1_023), { uid: colleague.userId, ch: 'telegram' })).body).toMatchObject({ ok: true, status: 202 });

    // Approving a call that waited, whose route asks for approval of its document, takes no extra place.
    const session = { userId: c.accountant.userId, role: c.accountant.role, via: 'mcp' as const, mcpTool: 'do_create' };
    const document = { documentType: 'DeliveryOrder' as const, payload: {}, amount: 0, requestedBy: c.accountant.userId };
    await expect(queueApproval(c.tx, { ...document, session })).rejects.toMatchObject({ code: 'AIRA_PENDING_LIMIT' });
    const { id: followUp } = await queueApproval(c.tx, { ...document, session: { ...session, mcpApprovalId: ids[0] } });
    await c.tx.approvalRequest.delete({ where: { id: followUp } });

    // One is decided: the same call with the same key goes through.
    expect((await mcp.api(c.approver, 'POST', `/approvals/requests/${ids[0]}/reject`, { notes: 'Tidak jadi' })).status).toBe(200);
    await c.level('standard');
    expect((await c.agent('je_create', call)).body).toMatchObject({ ok: true, status: 'pending_approval' });
    await c.set('batas_pending', false);
    expect((await c.agent('je_create', c.journal(1_024))).body).toMatchObject({ ok: true, status: 'pending_approval' });
  }), 120_000);

  it('counts calls that waited before the origin was recorded', withWorld(async (c) => {
    await c.tx.approvalRequest.createMany({ data: Array.from({ length: 20 }, () => ({ documentType: 'ai_tool:je_create', requestedBy: c.accountant.userId })) });
    await c.level('standard');
    expect((await c.agent('je_create', c.journal(1_000))).body).toMatchObject({ ok: true, status: 'pending_approval' });
    await c.set('batas_pending', true);
    expect((await c.agent('je_create', c.journal(1_001))).body).toMatchObject({ ok: false, code: 'AIRA_PENDING_LIMIT', error: expect.stringContaining('21 permintaan lewat AIRA') });
  }), 60_000);

  it('two requests at once at 19 waiting: one is accepted (separate connections)', async () => {
    const db = state.real!;
    const session = (userId: string) => ({ userId, role: 'Admin', via: 'mcp' as const, mcpTool: 'pi_create' });
    const key = `it-13c1b-${Date.now()}`;
    const user = await db.user.create({ data: { username: key, fullName: key, email: `${key}@test.invalid`, passwordHash: '-', role: 'Admin' } });
    const mine = { requestedBy: user.id };
    try {
      await db.approvalRequest.createMany({ data: Array.from({ length: 19 }, () => ({ documentType: 'PurchaseInvoice', via: 'mcp', status: 'Pending', ...mine })) });
      // The option counts as on for these two transactions only; nothing is written to aira_switches.
      const submit = () => db.$transaction(async (tx) => {
        const on = new Proxy(tx, { get: (t, k) => (k === 'airaSwitch' ? { findMany: async () => [{ key: 'batas_pending', enabled: true }] } : Reflect.get(t, k)) });
        await queueApproval(on, { documentType: 'PurchaseInvoice', payload: {}, amount: 1, ...mine, session: session(user.id) });
        await new Promise((r) => setTimeout(r, 200));
      });
      const results = await Promise.allSettled([submit(), submit()]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'AIRA_PENDING_LIMIT' } });
      expect(await db.approvalRequest.count({ where: mine })).toBe(20);
    } finally {
      await db.approvalRequest.deleteMany({ where: mine });
      await db.user.delete({ where: { id: user.id } });
    }
  }, 60_000);
});
