/**
 * Jalankan in the chat panel and on Telegram (plan step 13 PR-13.C2b, fixture year 2620), for the
 * requests of the option konfirmasi_sendiri. Over HTTP to /mcp and through the real /api chain;
 * api.telegram.org is a local stand-in. The first block is what happens while the option is off:
 * preview, card and Telegram message as before this PR.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { getTool } from '../../ai/registry';
import { translateMessage } from '../../i18n/translateMessage';
import { queueToolCall, type QueuedToolPayload } from '../../mcp/queue';
import { messageLines, type RequestDigest } from '../../mcp/requestSummary';
import { createCashBookDraft } from '../../services/cashBookDraft';
import { invalidatePermissionCache } from '../../services/permissionService';
import { handleApprovalCallback, invalidateTelegramConfigCache } from '../../services/telegramService';
import { purgeAuditRows } from '../helpers/auditPurge';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { createPaymentFlowWorld, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2620;
const DAY = `${Y}-03-10`;
const PAST = new Date('2026-01-05T00:00:00Z');
const mcp = new McpHarness();

interface Button { text: string; callback_data: string }
interface BotCall { method: string; chat_id?: string | number; text?: string; reply_markup?: { inline_keyboard: Button[][] } }
const bot: BotCall[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (!String(url).includes('api.telegram.org')) return realFetch(url, init);
    bot.push({ method: String(url).split('/').pop()!, ...JSON.parse(String(init?.body ?? '{}')) });
    return new Response('{"ok":true}');
  });
  if (hasDb) await mcp.start();
});
afterAll(async () => { if (hasDb) await mcp.stop(); vi.unstubAllGlobals(); });
beforeEach(() => { bot.length = 0; invalidateTelegramConfigCache(); });
afterEach(() => { mcp.fault = null; invalidateTelegramConfigCache(); });

type Args = Record<string, unknown>;
interface World {
  tx: Tx; w: PaymentFlowWorld;
  /** Super-admin on level Langsung with a linked Telegram (`chat`), and the default actor of `token`. */
  admin: Person; chat: number;
  /** Another super-admin, on level Baca saja, not linked. */
  other: Person;
  token: McpToken;
  /** Chat panel sessions of `admin`. */
  sessions: [string, string];
  pay: (amount: number) => Args;
  call: (tool: string, args: Args) => Promise<any>;
  /** The same from the first panel session. */
  panel: (tool: string, args: Args) => Promise<any>;
  run: (method: 'GET' | 'POST', id: string, opts?: { session?: string; as?: Person; via?: 'mcp' }) => ReturnType<McpHarness['api']>;
  set: (key: string, enabled: boolean) => Promise<void>;
  row: (id: string) => ReturnType<Tx['approvalRequest']['findUniqueOrThrow']>;
  payments: () => Promise<number>;
}

let lastChat = Date.now() % 1_000_000_000;
async function link(tx: Tx, person: Person, chatId = String((lastChat += 1))): Promise<number> {
  await tx.user.update({ where: { id: person.userId }, data: { telegramChatId: chatId } });
  return Number(chatId);
}

const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  await setCutoverDay(tx, `${Y}-01-01`);
  await salesInvoice(tx, w, { day: DAY, amount: 1_000_000 }); // what the payments below pay
  const admin = await airaAdmin(tx, 'direct');
  const other = await airaAdmin(tx, 'read');
  const token = await mcpToken(admin);
  const on = { enabled: true, botToken: 'it-token', chatId: '-100', notifyApproval: true, personalEnabled: true };
  await tx.telegramConfig.upsert({ where: { slug: 'default' }, create: { slug: 'default', ...on }, update: on });
  await tx.user.updateMany({ data: { telegramChatId: null } });
  const chat = await link(tx, admin);
  const sessions = [(await tx.chatSession.create({ data: { userId: admin.userId } })).id, (await tx.chatSession.create({ data: { userId: admin.userId } })).id] as [string, string];
  const send = async (tool: string, args: Args, ch: 'telegram' | 'panel', ref?: string) => (await mcp.call(token, tool, args, { uid: admin.userId, ch, ...(ref ? { ref } : {}) })).body;
  await fn({
    tx, w, admin, chat, other, token, sessions,
    pay: (amount) => ({ date: DAY, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount }),
    call: (tool, args) => send(tool, args, 'telegram'),
    panel: (tool, args) => send(tool, args, 'panel', `${sessions[0]}:giliran-1`),
    run: (method, id, { session = sessions[0], as = admin, via } = {}) => mcp.api(as, method, `/ai/chat/sessions/${session}/run/${id}`, method === 'POST' ? {} : undefined, via ? { via } : {}),
    set: async (key, enabled) => { expect((await mcp.api(other, 'PUT', `/ai/mcp/switches/${key}`, { enabled, reason: 'IT-13C2b uji pilihan' })).status).toBe(200); },
    row: (id) => tx.approvalRequest.findUniqueOrThrow({ where: { id } }),
    payments: () => tx.payment.count({ where: { partyId: w.customerA.id } }),
  });
});

const WAITS = { ok: true, status: 'pending_approval', konfirmasi_sendiri: true };
const reportsAgree = ({ tx, w }: World) => assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id, w.supplierA.id] });
const buttonsOf = (m: BotCall): string[] => (m.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);

/** What the bot sent to `chat` about this request, once it is there. */
const messageTo = (chat: number | string, about: string | RegExp): Promise<BotCall> => vi.waitFor(() => {
  const found = bot.find((m) => m.method === 'sendMessage' && String(m.chat_id) === String(chat) && (typeof about === 'string' ? m.text!.includes(about) || buttonsOf(m).some((b) => b.endsWith(about)) : about.test(m.text!)));
  if (!found) throw new Error(`no message to ${chat}: ${JSON.stringify(bot)}`);
  return found;
}, { timeout: 5_000 });

interface Pressed {
  said: string; buttons: string[];
  /** The message as the person reads it afterwards, which Telegram sends along with the next press. */
  text: string;
}

/** Presses a button under the message `text` as the Telegram account `from`; returns what the bot answered with and the buttons it left. */
async function pressBot(data: string, from: number, where: { id: number; type: string } = { id: from, type: 'private' }, text = 'Permintaan'): Promise<Pressed> {
  const start = bot.length;
  await handleApprovalCallback('it-token', { id: 'cb', data, from: { id: from }, message: { chat: where, message_id: 2, text } });
  const answers = bot.slice(start);
  const edited = answers.filter((m) => m.method === 'editMessageText').at(-1)?.text;
  return { said: answers.map((m) => m.text).join('\n'), buttons: answers.flatMap(buttonsOf), text: edited?.replace(/<[^>]+>/g, '') ?? text };
}

d('With the option off, as before', () => {
  it('level Langsung: the preview asks for Ya/Batal, the call runs at once, no request and no Telegram message', withWorld(async (c) => {
    const preview = await c.panel('pratinjau_tool', { tool: 'pay_record', args: c.pay(1_000) });
    expect(Object.keys(preview).sort()).toEqual(['efek', 'judul', 'konfirmasi', 'ok', 'perlu_konfirmasi', 'rincian', 'risk', 'tindakan', 'tool']);
    expect(preview).toMatchObject({ tindakan: 'langsung', perlu_konfirmasi: true });
    const paid = await c.panel('pay_record', c.pay(1_000));
    expect(paid).toMatchObject({ ok: true, status: 201 });
    expect(paid).not.toHaveProperty('card');
    expect(await c.tx.approvalRequest.count({ where: { requestedBy: c.admin.userId } })).toBe(0);

    // A request of level Standar: the same card and the same message with the approver's three buttons.
    await c.tx.user.update({ where: { id: c.admin.userId }, data: { airaTier: 'standard' } });
    const approver = await airaAdmin(c.tx, 'read');
    // Approvers are found by this role, which a database that was only seeded does not have yet.
    await c.tx.role.upsert({ where: { key: 'Admin' }, create: { key: 'Admin', name: 'Admin', isSuperAdmin: true }, update: {} });
    invalidatePermissionCache();
    await c.tx.user.update({ where: { id: approver.userId }, data: { role: 'Admin' } });
    const chat = await link(c.tx, approver);
    expect(await c.panel('pratinjau_tool', { tool: 'pay_record', args: c.pay(1_001) })).toMatchObject({ tindakan: 'persetujuan', perlu_konfirmasi: true });
    const queued = await c.panel('pay_record', c.pay(1_001));
    expect(queued.card).toEqual({ kind: 'approval', title: 'Menunggu persetujuan', summary: queued.confirm, href: '/approvals', status: 'Pending', entityId: queued.approvalId });
    const message = await messageTo(chat, queued.approvalId);
    expect(message.text).toMatch(/^<b>🔔 Persetujuan: Permintaan AIRA<\/b>\n.* \(via AIRA\/panel\) meminta: /);
    expect(message.reply_markup).toEqual({
      inline_keyboard: [
        [{ text: '✅ Setuju', callback_data: `apv:approve:${queued.approvalId}` }, { text: '❌ Tolak', callback_data: `apv:reject:${queued.approvalId}` }],
        [{ text: '✍️ Minta Revisi', callback_data: `apv:revise:${queued.approvalId}` }],
      ],
    });
    expect(bot.filter((m) => String(m.chat_id) === String(c.chat))).toEqual([]);
    expect(await c.payments()).toBe(1);
  }), 90_000);

  it('neither the panel nor Telegram runs a request that waits for somebody else', withWorld(async (c) => {
    await c.tx.user.update({ where: { id: c.admin.userId }, data: { airaTier: 'standard' } });
    const { approvalId } = await c.panel('pay_record', c.pay(1_100));
    expect((await c.run('GET', approvalId)).status).toBe(404);
    expect((await c.run('POST', approvalId)).status).toBe(404);
    await pressBot(`apv:run:${approvalId}`, c.chat);
    expect([(await c.row(approvalId)).status, await c.payments()]).toEqual(['Pending', 0]);
  }), 60_000);
});

d('Jalankan in the chat panel', () => {
  it('one payment is one press: no Ya/Batal card before it, and the card shows what is posted', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const args = { ...c.pay(50_000), notes: 'sudah disetujui Direktur' };
    expect(await c.panel('pratinjau_tool', { tool: 'pay_record', args })).toMatchObject({ ok: true, tindakan: 'konfirmasi_sendiri', perlu_konfirmasi: false });
    expect(await c.panel('pratinjau_tool', { tool: 'po_update', args: { id: c.w.customerA.id } })).not.toMatchObject({ tindakan: 'konfirmasi_sendiri' });
    const { approvalId, card, berlaku_sampai, confirm } = await c.panel('pay_record', args);
    expect(card).toEqual({
      kind: 'approval', title: 'Menunggu Anda menekan Jalankan', summary: confirm, href: `/approvals?request=${approvalId}`, status: 'Pending', entityId: approvalId, run: true,
    });

    const shown = await c.run('GET', approvalId);
    expect(shown).toMatchObject({
      status: 200,
      body: {
        id: approvalId, status: 'Pending', confirmMode: 'self', requestedBy: c.admin.userId, amountState: 'rupiah', amount: '50000', expiresAt: berlaku_sampai,
        payload: { confirm, summary: { pihak: c.w.customerA.name, total: '50000.00', teksAgen: [{ kolom: 'notes', isi: 'sudah disetujui Direktur' }] } }, originWarnings: [],
      },
    });
    expect(shown.body.payload).not.toHaveProperty('args');
    expect(await c.payments()).toBe(0);

    expect(await c.run('POST', approvalId)).toMatchObject({ status: 200, body: { ok: true, status: 'Approved' } });
    expect(await c.payments()).toBe(1);
    const payment = await c.tx.payment.findFirstOrThrow({ where: { partyId: c.w.customerA.id } });
    expect((await c.run('GET', approvalId)).body).toMatchObject({ status: 'Approved', documentNumber: payment.paymentNumber });
    expect(await c.run('POST', approvalId)).toMatchObject({ status: 409, body: { code: 'STALE_STATUS' } });
    expect(await c.payments()).toBe(1);
    await reportsAgree(c);
  }), 120_000);

  it('a card of another session, of another channel or of somebody else is refused; so is an agent', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const { approvalId } = await c.panel('pay_record', c.pay(2_000));
    const fromTelegram = (await c.call('pay_record', c.pay(2_001))).approvalId;
    const theirs = (await c.tx.chatSession.create({ data: { userId: c.other.userId } })).id;
    for (const method of ['GET', 'POST'] as const) {
      expect((await c.run(method, approvalId, { session: c.sessions[1] })).status).toBe(404);
      expect((await c.run(method, approvalId, { as: c.other })).status).toBe(404);
      expect((await c.run(method, approvalId, { as: c.other, session: theirs })).status).toBe(404);
      expect((await c.run(method, fromTelegram)).status).toBe(404);
    }
    expect(await c.run('POST', approvalId, { via: 'mcp' })).toMatchObject({ status: 403, body: { code: 'APPROVAL_HUMAN_ONLY' } });
    expect([(await c.row(approvalId)).status, await c.payments()]).toEqual(['Pending', 0]);
  }), 90_000);

  it('expired, or without the approvals right: refused, and nothing is posted', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const { approvalId } = await c.panel('pay_record', c.pay(3_000));
    await c.tx.approvalRequest.update({ where: { id: approvalId }, data: { expiresAt: PAST } });
    expect(await c.run('POST', approvalId)).toMatchObject({ status: 409, body: { code: 'AIRA_CONFIRM_EXPIRED' } });

    const accountant = await airaAccountant(c.tx, 'direct');
    const session = (await c.tx.chatSession.create({ data: { userId: accountant.userId } })).id;
    const { body } = await mcp.call(c.token, 'pay_record', c.pay(3_001), { uid: accountant.userId, ch: 'panel', ref: `${session}:g` });
    await withoutApprovalsRight(c.tx, accountant);
    const refused = await c.run('POST', body.approvalId, { as: accountant, session });
    expect(refused).toMatchObject({ status: 403, body: { code: 'AIRA_CONFIRM_NOT_ALLOWED', error: expect.stringContaining('ubah Approval') } });
    expect(translateMessage(refused.body.error, 'en')).not.toBe(refused.body.error);
    expect(await c.payments()).toBe(0);
  }), 90_000);

  it('a draft that changed since: not posted, and the person is told to have it submitted again', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const { draft: { id } } = await createCashBookDraft(c.tx, {
      source: 'manual', entryDate: DAY, cashAccountId: c.w.accounts.cash.id,
      rows: [{ description: 'IT-13C2b keluar', amount: 40_000, direction: 'keluar', txnType: 'pengeluaran', accountId: c.w.accounts.expense.id }],
    }, { userId: c.admin.userId, via: 'ui' });
    const { approvalId } = await c.panel('kas_draft_posting', { id });
    const [row] = await c.tx.cashBookDraftRow.findMany({ where: { draftId: id } });
    expect(await c.call('kas_draft_ubah_baris', { id, rows: [{ id: row.id, amount: 41_000 }] })).toMatchObject({ ok: true, status: 200 });
    const refused = await c.run('POST', approvalId);
    expect(refused).toMatchObject({ status: 409, body: { code: 'REQUEST_CONTENT_CHANGED', error: expect.stringMatching(/Minta AIRA mengajukannya lagi/) } });
    expect(refused.body.error).not.toMatch(/Tolak permintaan ini/);
    expect(translateMessage(refused.body.error, 'en')).not.toBe(refused.body.error);
    expect(await c.tx.cashBookDraft.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Draft' });
  }), 90_000);

  it('a document with an approval of its own: the card and Telegram say it was passed on, not recorded', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const accountant = await airaAccountant(c.tx, 'direct');
    const chat = await link(c.tx, accountant);
    const session = (await c.tx.chatSession.create({ data: { userId: accountant.userId } })).id;
    const args = { date: DAY, partyId: c.w.supplierA.id, items: [piServiceLine(c.w.accounts.expense.id, { itemName: 'IT-13C2b jasa', rate: 7_000, timbanganDiterima: 1 })] };
    const { approvalId } = (await mcp.call(c.token, 'pi_create', args, { uid: accountant.userId, ch: 'panel', ref: `${session}:g` })).body;
    const { forwardedTo } = (await c.run('POST', approvalId, { as: accountant, session })).body;
    expect(await c.row(forwardedTo)).toMatchObject({ documentType: 'PurchaseInvoice', status: 'Pending', confirmMode: null });
    expect((await c.run('GET', approvalId, { as: accountant, session })).body).toMatchObject({ status: 'Approved', documentNumber: null, payload: { result: { status: 202, approvalId: forwardedTo } } });
    expect((await pressBot(`apv:run:${approvalId}`, chat)).said).toMatch(/diteruskan ke persetujuan dokumen; belum tercatat/);
    expect(await c.tx.purchaseInvoice.count({ where: { partyId: c.w.supplierA.id } })).toBe(0);
  }), 90_000);
});

/** Takes the edit right on approvals from the role of `person`. */
async function withoutApprovalsRight(tx: Tx, person: Person): Promise<void> {
  await tx.rolePermission.deleteMany({ where: { module: 'approvals', role: { key: person.role } } });
  invalidatePermissionCache();
}

d('Jalankan on Telegram', () => {
  it('goes to the private chat of its person with what it does; pressed twice it posts once, and another account cannot press', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const colleague = await link(c.tx, c.other);
    const { approvalId, confirm } = await c.call('pay_record', { ...c.pay(60_000), notes: 'sudah disetujui Direktur' });
    const message = await messageTo(c.chat, approvalId);
    expect(buttonsOf(message)).toEqual([`apv:run:${approvalId}`]);
    expect(message.reply_markup!.inline_keyboard[0][0].text).toContain('Jalankan');
    for (const part of [confirm, c.w.customerA.name, 'Nilai: Rp 60.000', 'Belum ada yang tercatat']) expect(message.text).toContain(part);
    expect(message.text).not.toContain('Direktur');
    expect(bot.filter((m) => m.method === 'sendMessage')).toHaveLength(1); // no approver, no group

    const press = `apv:run:${approvalId}`;
    expect((await pressBot(press, colleague)).said).toContain('Hanya pengajunya');
    expect((await pressBot(press, 1)).said).toContain('Hanya pengajunya');
    expect((await pressBot(press, c.chat, { id: -5, type: 'group' })).said).toContain('chat pribadi');
    expect((await pressBot(`apv:approve:${approvalId}`, colleague)).said).not.toContain('Disetujui');
    expect([(await c.row(approvalId)).status, await c.payments()]).toEqual(['Pending', 0]);

    const { paymentNumber } = await (async () => {
      const ran = await pressBot(press, c.chat);
      expect(ran.buttons).toEqual([]);
      const payment = await c.tx.payment.findFirstOrThrow({ where: { partyId: c.w.customerA.id } });
      expect(ran.said).toMatch(new RegExp(`Sudah dijalankan.*${payment.paymentNumber}`));
      return payment;
    })();
    expect((await pressBot(press, c.chat)).said).toMatch(new RegExp(`Sudah dijalankan.*${paymentNumber}`));
    expect(await c.payments()).toBe(1);
    expect(await c.row(approvalId)).toMatchObject({ status: 'Approved', approvedBy: c.admin.userId });
    await reportsAgree(c);
  }), 120_000);

  it('no button when the value is unknown, the linked chat is a group or the role lacks the approvals right', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const unknown = (await c.call('rec_create', {
      name: 'IT-13C2b berulang', templateType: 'journal', frequency: 'monthly', nextRunDate: `${Y}-04-10`,
      templateData: { narration: 'IT-13C2b berulang', items: [{ accountId: c.w.accounts.expense.id, debit: 10, credit: 0 }, { accountId: c.w.accounts.rounding.id, debit: 0, credit: 10 }] },
    })).approvalId;
    expect((await c.row(unknown)).amountState).toBe('tidak_diketahui');
    const message = await messageTo(c.chat, /rec_create|berulang/i);
    expect(message.reply_markup).toBeUndefined();
    expect(message.text).toMatch(/Tekan Jalankan di menu Persetujuan/);
    // The button cannot be made up either.
    expect((await pressBot(`apv:run:${unknown}`, c.chat)).said).toMatch(/menu Persetujuan/);
    expect((await c.row(unknown)).status).toBe('Pending');

    bot.length = 0;
    await link(c.tx, c.admin, '-777');
    await c.call('pay_record', c.pay(61_000));
    const toGroup = await messageTo('-777', 'AIRA menyiapkan');
    expect(toGroup.reply_markup).toBeUndefined();
    expect(toGroup.text).not.toMatch(/61\.000|Customer/);

    bot.length = 0;
    const accountant = await airaAccountant(c.tx, 'direct');
    const chat = await link(c.tx, accountant);
    await withoutApprovalsRight(c.tx, accountant);
    const { body } = await mcp.call(c.token, 'pay_record', c.pay(62_000), { uid: accountant.userId, ch: 'telegram' });
    expect(body).toMatchObject(WAITS);
    expect((await messageTo(chat, 'AIRA menyiapkan')).reply_markup).toBeUndefined();
    expect((await pressBot(`apv:run:${body.approvalId}`, chat)).said).toContain('ubah Approval');
    expect(await c.payments()).toBe(0);
  }), 120_000);

  it('what changed since, or an identical request, is shown before it runs', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const [first, second] = [(await c.call('pay_record', c.pay(63_000))).approvalId, (await c.call('pay_record', c.pay(63_000))).approvalId];
    const warned = await pressBot(`apv:run:${first}`, c.chat);
    expect(warned.said).toMatch(/Belum dijalankan[\s\S]*sama persis[\s\S]*menunggu/);
    expect(warned.buttons).toEqual([`apv:run2:${first}`]);
    expect(await c.payments()).toBe(0);
    expect((await pressBot(`apv:run2:${first}`, c.chat, undefined, warned.text)).said).toContain('Sudah dijalankan');
    expect((await pressBot(`apv:run:${second}`, c.chat)).said).toMatch(/sama persis[\s\S]*sudah dijalankan/);
    expect(await c.payments()).toBe(1);

    const third = (await c.call('pay_record', c.pay(63_001))).approvalId;
    await c.tx.aiToolConfig.create({ data: { toolName: 'pay_record', enabled: false } });
    expect((await pressBot(`apv:run:${third}`, c.chat)).said).toMatch(/Tool AIRA yang dipakai/);
    expect(await c.payments()).toBe(1);
  }), 120_000);

  it('Tetap jalankan skips only the warnings the message already shows', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const twins = async (amount: number) => [(await c.call('pay_record', c.pay(amount))).approvalId, (await c.call('pay_record', c.pay(amount))).approvalId];
    const press = (action: string, id: string, text?: string) => pressBot(`apv:${action}:${id}`, c.chat, undefined, text);

    // The twin that was waiting is run from somewhere else in the meantime.
    const [a, b] = await twins(65_000);
    const waiting = await press('run', b);
    expect(waiting.text).toMatch(/juga menunggu Anda/);
    expect(await c.tx.approvalRequest.count({ where: { id: { in: [a, b] }, status: 'Pending' } })).toBe(2);
    expect((await mcp.api(c.admin, 'POST', `/approvals/requests/${a}/confirm`, {})).status).toBe(200);
    const twinRan = await press('run2', b, waiting.text);
    expect(twinRan.said).toMatch(/Belum dijalankan[\s\S]*sudah dijalankan \(/);
    expect(twinRan.buttons).toEqual([`apv:run2:${b}`]);
    expect([(await c.row(b)).status, await c.payments()]).toEqual(['Pending', 1]);

    // The token is revoked in the meantime.
    const [, second] = await twins(65_001);
    const warned = await press('run', second);
    expect(warned.text).not.toContain('sudah dicabut');
    await c.tx.mcpToken.update({ where: { id: c.token.id }, data: { revokedAt: new Date(`${DAY}T05:00:00Z`) } });
    const revoked = await press('run2', second, warned.text);
    expect(revoked.said).toContain('Token AIRA yang mengajukan ini sudah dicabut.');
    expect(revoked.text.match(/juga menunggu Anda/g)).toHaveLength(1);
    expect(revoked.buttons).toEqual([`apv:run2:${second}`]);
    expect([(await c.row(second)).status, await c.payments()]).toEqual(['Pending', 1]);

    // Everything is in the message now: this press runs it.
    expect((await press('run2', second, revoked.text)).said).toContain('Sudah dijalankan');
    expect(await c.payments()).toBe(2);
  }), 120_000);

  it('a discount in the header is in the message of whoever runs it; the message to an approver stays as it was', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const { approvalId } = await c.call('si_create', {
      date: DAY, partyId: c.w.customerA.id, potongan: 99_000_000, items: [{ itemName: 'IT-13C2b jasa', itemType: 'service', quantity: 1, rate: 100_000_000 }],
    });
    const { text } = await messageTo(c.chat, approvalId);
    for (const part of ['Nilai: Rp 1.000.000', 'Subtotal: Rp 100.000.000', 'Potongan: Rp 99.000.000']) expect(text).toContain(part);
    const { amountState, payload } = await c.row(approvalId);
    const digest = { amountState, summary: (payload as unknown as QueuedToolPayload).summary } as RequestDigest;
    expect(messageLines(digest)).toContain('Nilai: Rp 1.000.000');
    expect(messageLines(digest)).not.toMatch(/Subtotal|Potongan/);
  }), 90_000);

  it('expired, and an answer that is lost', withWorld(async (c) => {
    await c.set('konfirmasi_sendiri', true);
    const [late, lost] = [(await c.call('pay_record', c.pay(64_000))).approvalId, (await c.call('pay_record', c.pay(64_001))).approvalId];
    await c.tx.approvalRequest.update({ where: { id: late }, data: { expiresAt: PAST } });
    expect((await pressBot(`apv:run:${late}`, c.chat)).said).toContain('kedaluwarsa');
    expect(await c.payments()).toBe(0);
    mcp.fault = { kind: 'lost', path: '/payments' };
    expect((await pressBot(`apv:run:${lost}`, c.chat)).said).toContain('Perlu Cek');
    const again = await pressBot(`apv:run:${lost}`, c.chat);
    expect(again.said).toContain('Perlu Cek');
    expect(again.said).not.toContain('Sudah dijalankan');
    expect([(await c.row(lost)).status, await c.payments()]).toEqual(['NeedsCheck', 1]);
  }), 90_000);
});

d('Panel, Telegram and the Approvals screen pressed at once (separate connections)', () => {
  it('run the request once', async () => {
    const db = state.real!;
    const admin = await airaAdmin(db as unknown as Tx, 'direct');
    const name = `IT-13C2b balapan ${Date.now()}`;
    try {
      const chat = await link(db as unknown as Tx, admin);
      const session = await db.chatSession.create({ data: { userId: admin.userId } });
      const { approvalId } = await queueToolCall({
        tool: getTool('party_create')!, args: { name, partyType: 'Customer' }, actor: { id: admin.userId, fullName: 'IT-13C2b', role: admin.role, airaJabatan: null },
        tokenName: 'it-13c2b', channel: 'panel', ref: `${session.id}:g`, confirmSelf: true, now: new Date(`${Y}-03-10T03:00:00Z`),
      });
      const telegram = () => pressBot(`apv:run:${approvalId}`, chat);
      const [web, panel] = await Promise.all([
        mcp.api(admin, 'POST', `/approvals/requests/${approvalId}/confirm`, {}), mcp.api(admin, 'POST', `/ai/chat/sessions/${session.id}/run/${approvalId}`, {}), telegram(), telegram(),
      ]);
      expect([web.status, panel.status].filter((s) => s === 200).length).toBeLessThanOrEqual(1);
      expect(await db.party.count({ where: { name } })).toBe(1);
      expect(await db.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: 'Approved' });
    } finally {
      await db.party.deleteMany({ where: { name } });
      await db.approvalRequest.deleteMany({ where: { requestedBy: admin.userId } });
      await db.notification.deleteMany({ where: { userId: admin.userId } });
      await db.chatSession.deleteMany({ where: { userId: admin.userId } });
      await purgeAuditRows(db, { userId: admin.userId });
      await db.user.delete({ where: { id: admin.userId } });
      await db.role.delete({ where: { key: admin.role } });
    }
  }, 60_000);
});
