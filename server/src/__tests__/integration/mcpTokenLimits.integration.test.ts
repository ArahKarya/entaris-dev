/**
 * Limits of new MCP tokens (plan step 13 §2.4, PR-13.T1, fixture year 2604): tokens made and changed
 * through the settings routes, used over HTTP on /mcp with the real /api chain behind it. A token from
 * before the limits works as it did, on an existing database after the migration and on a new one.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { McpHarness, airaAdmin, inRollback, mcpToken, type McpAnswer, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, customerDeposit, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2604;
const DAY = `${Y}-03-10`;
const DAY_MS = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

const MIGRATION = join(__dirname, '../../../prisma/migrations/20261206660000_mcp_token_limits');
const FOLDER_SQL = readFileSync(join(MIGRATION, 'migration.sql'), 'utf8');
const LOOSE_SQL = readFileSync(`${MIGRATION}_loose.sql`, 'utf8');
const LIMIT_COLUMNS = ['token_kind', 'all_users', 'allow_privileged', 'allowed_user_ids', 'confirmed_user_ids', 'max_tier', 'allowed_toolsets'];

const signed = (person: Person) => ({ uid: person.userId, ch: 'whatsapp' as const });
const journal = (w: PaymentFlowWorld, amount: number) => ({
  date: DAY, narration: 'IT-13T1 jurnal', items: [{ accountId: w.accounts.expense.id, debit: amount, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: amount }],
});
const requests = (tx: Tx) => tx.approvalRequest.count({ where: { documentType: { startsWith: 'ai_tool:' } } });

function ran(answer: McpAnswer, status = 201) {
  expect(answer.body, answer.text).toMatchObject({ ok: true, status });
  return answer.body.data;
}

/** AIRA access on level Langsung for a role with these capabilities and rights. */
async function agentUser(tx: Tx, caps: string[], perms: Record<string, 'view' | 'edit'> = { journal: 'edit' }): Promise<Person> {
  const person = await createCapUser(tx, caps, { perms });
  await tx.user.update({ where: { id: person.userId }, data: { airaEnabled: true, airaTier: 'direct' } });
  return person;
}
/** Manages roles and settings, and so tokens, without being a super-admin. */
const manager = (tx: Tx) => agentUser(tx, ['rbac.manage'], { settings: 'edit', journal: 'edit' });

const post = (by: Person, body: Record<string, unknown>, via?: 'mcp') => mcp.api(by, 'POST', '/ai/mcp/tokens', { name: 'IT-13T1', ...body }, { via });
const patch = (by: Person, id: string, body: Record<string, unknown>) => mcp.api(by, 'PATCH', `/ai/mcp/tokens/${id}`, body);
const rotate = (by: Person, id: string) => mcp.api(by, 'POST', `/ai/mcp/tokens/${id}/rotate-secret`);
async function issue(by: Person, body: Record<string, unknown>): Promise<McpToken & Record<string, any>> {
  const res = await post(by, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
/** What the gate answers to one tools/call it refuses. */
async function refused(token: McpToken, as?: Person) {
  const { status, body } = await mcp.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }, as && signed(as));
  return { status, code: body.error?.data?.code, message: body.error?.message };
}
const actsFor = async (token: McpToken, as: Person) => expect((await mcp.call(token, 'whoami', {}, signed(as))).body.actor.id).toBe(as.userId);

const run = (fn: (tx: Tx) => Promise<void>) => () => inRollback(state, fn);

d('A new token acts only for the people chosen', () => {
  it('a named Admin on level Langsung posts at once; anyone else and an unsigned call are refused', run(async (tx) => {
    const w = await createPaymentFlowWorld(tx, Y);
    await setCutoverDay(tx, `${Y}-01-01`);
    const [admin, clerk] = [await airaAdmin(tx, 'direct'), await agentUser(tx, [])];
    const token = await issue(admin, { allowedUserIds: [admin.userId] });
    expect(token).toMatchObject({ tokenKind: 'banyak_orang', allUsers: false, allowPrivileged: false, maxTier: null, defaultActorUserId: null, unlimited: false, allowedUsers: [{ id: admin.userId }] });
    const days = (new Date(token.expiresAt).getTime() - Date.now()) / DAY_MS;
    expect(days).toBeGreaterThan(179.9);
    expect(days).toBeLessThan(181);

    await salesInvoice(tx, w, { day: DAY, amount: 50_000 });
    ran(await mcp.call(token, 'pay_record', { date: DAY, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount: 50_000 }, signed(admin)));
    expect(await requests(tx)).toBe(0);
    expect(await tx.payment.count({ where: { partyId: w.customerA.id, status: 'Submitted' } })).toBe(1);

    expect(await refused(token, clerk)).toMatchObject({ status: 403, code: 'actor_not_allowed' });
    expect(await refused(token)).toMatchObject({ status: 401, code: 'actor_required' });
    await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id] });
  }), 120_000);

  it('"all AIRA users" leaves high-right people out until the Admin includes them, own roles too', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const clerk = await agentUser(tx, ['doc.cancel']);
    const high = [admin];
    for (const cap of ['approval.bypass', 'period.lock', 'rbac.manage', 'journal.control']) high.push(await agentUser(tx, [cap]));
    const token = await issue(admin, { allUsers: true });
    await actsFor(token, clerk);
    for (const person of high) {
      const answer = await refused(token, person);
      expect(answer).toMatchObject({ status: 403, code: 'actor_privileged' });
      expect(answer.message).toContain('Sertakan orang berhak tinggi');
    }
    expect((await patch(admin, token.id, { allowPrivileged: true })).status).toBe(200);
    for (const person of [...high, clerk]) await actsFor(token, person);

    const { body } = await mcp.api(admin, 'GET', '/ai/mcp/token-people');
    const people = new Map((body.data as any[]).map((p) => [p.id, p]));
    expect(body.canChooseSuperAdmin).toBe(true);
    expect(high.map((p) => people.get(p.userId)?.privileged)).toEqual(high.map(() => true));
    expect(people.get(admin.userId)).toMatchObject({ superAdmin: true });
    expect(people.get(clerk.userId)).toMatchObject({ superAdmin: false, privileged: false, airaTier: 'direct' });
  }), 120_000);

  it('a one-person token needs no signature, names exactly one person and ends within 90 days', run(async (tx) => {
    const w = await createPaymentFlowWorld(tx, Y);
    const [admin, clerk] = [await airaAdmin(tx, 'direct'), await agentUser(tx, [])];
    const token = await issue(admin, { tokenKind: 'satu_orang', allowedUserIds: [clerk.userId] });
    expect(token).toMatchObject({ defaultActorUserId: clerk.userId, allowedUserIds: [clerk.userId] });
    ran(await mcp.call(token, 'je_create', journal(w, 1_000)));
    expect(await refused(token, admin)).toMatchObject({ status: 403, code: 'actor_not_allowed' });

    const count = await tx.mcpToken.count();
    for (const body of [
      { tokenKind: 'satu_orang', allowedUserIds: [clerk.userId, admin.userId] },
      { tokenKind: 'satu_orang', allUsers: true },
      { tokenKind: 'satu_orang', allowedUserIds: [clerk.userId], expiresAt: null },
      { tokenKind: 'satu_orang', allowedUserIds: [clerk.userId], expiresAt: inDays(92) },
      { tokenKind: 'banyak_orang', allowedUserIds: [clerk.userId], defaultActorUserId: clerk.userId },
      { allUsers: true, allowedUserIds: [clerk.userId] },
    ]) expect((await post(admin, body)).body, JSON.stringify(body)).toMatchObject({ code: 'TOKEN_LIMITS_INVALID' });
    expect((await post(admin, {})).body).toMatchObject({ code: 'TOKEN_PEOPLE_REQUIRED' });
    expect((await patch(admin, token.id, { expiresAt: null })).status).toBe(400);
    expect(await tx.mcpToken.count()).toBe(count);

    // It ends by itself; a new date brings the same token back.
    await tx.mcpToken.update({ where: { id: token.id }, data: { expiresAt: new Date(Date.now() - DAY_MS) } });
    expect(await refused(token)).toMatchObject({ status: 401, code: 'token_expired' });
    expect((await patch(admin, token.id, { expiresAt: inDays(30) })).body).toMatchObject({ status: 'active' });
    ran(await mcp.call(token, 'je_create', journal(w, 1_001)));
  }), 120_000);
});

d('Level and toolsets of a token', () => {
  it('Standar on the token turns a Langsung person into Standar; Baca saja only reads; the person keeps their level', run(async (tx) => {
    const w = await createPaymentFlowWorld(tx, Y);
    const admin = await airaAdmin(tx, 'direct');
    const token = await issue(admin, { allowedUserIds: [admin.userId], maxTier: 'standard' });
    const call = (name: string, args: Record<string, unknown> = {}) => mcp.call(token, name, args, signed(admin));
    expect((await call('je_create', journal(w, 1_000))).body).toMatchObject({ ok: true, status: 'pending_approval' });
    expect((await call('pratinjau_tool', { tool: 'je_create', args: journal(w, 1_000) })).body.tindakan).toBe('persetujuan');
    const me = (await call('whoami')).body;
    expect(me.aira).toMatchObject({ level: 'direct', level_efektif: 'standard' });
    expect(me.identity_prompt).toContain('Level AIRA: Standar');

    expect((await patch(admin, token.id, { maxTier: 'read' })).status).toBe(200);
    for (const [name, args] of [['je_create', journal(w, 1_000)], ['panggil_tool', { tool: 'je_create', args: journal(w, 1_000) }]] as const) {
      expect((await call(name, args)).text).toContain('dibatasi oleh token ini');
    }
    ran(await call('je_list'), 200);

    expect((await patch(admin, token.id, { maxTier: null })).status).toBe(200);
    ran(await call('je_create', journal(w, 1_000)));
  }), 120_000);

  it('a PDF and the search over everything stay inside the toolsets too', run(async (tx) => {
    const w = await createPaymentFlowWorld(tx, Y);
    const admin = await airaAdmin(tx, 'direct');
    const invoice = await salesInvoice(tx, w, { day: DAY, amount: 50_000 });
    const { invoiceNumber } = await tx.salesInvoice.findUniqueOrThrow({ where: { id: invoice.id } });
    const pdf = async (token: McpToken, docType: string, docId: string) => (await mcp.call(token, 'doc_pdf_get', { docType, docId }, signed(admin))).body;
    const find = async (token: McpToken, q: string) => (await mcp.call(token, 'search_global', { q }, signed(admin))).body;
    const issued = (allowedToolsets: string[]) => issue(admin, { allowedUserIds: [admin.userId], allowedToolsets });

    const sales = await issued(['penjualan', 'sistem']);
    expect(await pdf(sales, 'sales_invoice', invoice.id)).toMatchObject({ ok: true, data: { url: expect.any(String) } });
    for (const [docType, toolset] of [['report_balance_sheet', 'laporan'], ['purchase_invoice', 'pembelian'], ['payment_request', 'pengajuan-pembayaran']]) {
      expect(await pdf(sales, docType, docType.startsWith('report') ? DAY : invoice.id)).toMatchObject({ ok: false, status: 403, error: expect.stringContaining(`toolset ${toolset}`), details: { code: 'TOKEN_TOOLSET' } });
    }
    const types = (body: { data: { type: string }[] }) => [...new Set(body.data.map((r) => r.type))];
    expect(types(await find(sales, invoiceNumber))).toEqual(['sales']);
    const { name } = await tx.party.findUniqueOrThrow({ where: { id: w.customerA.id } });
    expect(types(await find(sales, name))).not.toContain('party');
    expect(types(await find(await issued(['master-data', 'sistem']), name))).toEqual(['party']);
    // Nothing to search is said, not shown as "no such document".
    expect(await find(await issued(['sistem']), invoiceNumber)).toMatchObject({ ok: false, status: 403, details: { code: 'TOKEN_TOOLSET' } });

    // A token without toolsets, and the person on the screen, get what their role gets.
    const free = await issued([]);
    expect(await pdf(free, 'report_balance_sheet', DAY)).toMatchObject({ ok: true });
    expect(types(await find(free, name))).toContain('party');
    expect((await mcp.api(admin, 'POST', '/attachments/pdf-link', { docType: 'report_balance_sheet', docId: DAY })).status).toBe(200);
  }), 120_000);

  it('attachments stay inside the toolsets of the token as their document does', run(async (tx) => {
    const w = await createPaymentFlowWorld(tx, Y);
    const admin = await airaAdmin(tx, 'direct');
    const invoice = await salesInvoice(tx, w, { day: DAY, amount: 50_000 });
    const { payment: deposit } = await customerDeposit(tx, w, { day: DAY, amount: 10_000 });
    const purchase = randomUUID(); // attachments have no foreign key to their document
    const otherPayment = randomUUID();
    const attach = async (referenceType: string, referenceId: string) => (await tx.transactionAttachment.create({
      data: { referenceType, referenceId, fileName: 'nota.pdf', storedName: `${referenceId}.pdf`, filePath: `it/${referenceId}.pdf`, mimeType: 'application/pdf', fileSize: 10, uploadedBy: admin.userId },
    })).id;
    const issued = (allowedToolsets: string[]) => issue(admin, { allowedUserIds: [admin.userId], allowedToolsets });
    const read = async (token: McpToken, name: string, args: Record<string, unknown>) => (await mcp.call(token, name, args, signed(admin))).body;
    const reads = async (token: McpToken, referenceType: string, referenceId: string, attachmentId: string) => [
      await read(token, 'att_list', { referenceType, referenceId }),
      await read(token, 'att_counts', { referenceType, referenceIds: [referenceId] }),
      await read(token, 'att_download_link', { attachmentId }),
    ];
    const opens = async (...args: Parameters<typeof reads>) => { for (const body of await reads(...args)) expect(body).toMatchObject({ ok: true }); };
    const refuses = async (toolset: string, ...args: Parameters<typeof reads>) => {
      for (const body of await reads(...args)) expect(body).toMatchObject({ ok: false, status: 403, error: expect.stringContaining(`toolset ${toolset}`), details: { code: 'TOKEN_TOOLSET' } });
    };

    const onSale = await attach('sales_invoice', invoice.id);
    const onPurchase = await attach('purchase_invoice', purchase);
    const sales = await issued(['penjualan', 'sistem']);
    await opens(sales, 'sales_invoice', invoice.id, onSale);
    expect(await read(sales, 'att_invoice_related', { type: 'sales', id: invoice.id })).toMatchObject({ ok: true, data: { invoice: [{ id: onSale }] } });
    await refuses('pembelian', sales, 'purchase_invoice', purchase, onPurchase);
    expect(await read(sales, 'att_invoice_related', { type: 'purchase', id: purchase })).toMatchObject({ ok: false, status: 403, details: { code: 'TOKEN_TOOLSET' } });

    // A customer deposit is a payment that belongs to sales as well; another payment does not.
    await opens(sales, 'payment', deposit.id, await attach('payment', deposit.id));
    const onPayment = await attach('payment', otherPayment);
    expect(await read(sales, 'att_list', { referenceType: 'payment', referenceId: otherPayment })).toMatchObject({ ok: false, details: { code: 'TOKEN_TOOLSET' } });
    expect(await read(sales, 'att_download_link', { attachmentId: onPayment })).toMatchObject({ ok: false, details: { code: 'TOKEN_TOOLSET' } });

    // What a token of these toolsets asked for itself, but no request about something else.
    const request = async (tool: string) => (await tx.approvalRequest.create({ data: { documentType: `ai_tool:${tool}`, requestedBy: admin.userId, payload: {} } })).id;
    const own = await request('si_create');
    const onOwn = await attach('approval_request', own);
    expect(await read(sales, 'att_list', { referenceType: 'approval_request', referenceId: own })).toMatchObject({ ok: true, data: [{ id: onOwn }] });
    expect(await read(sales, 'att_download_link', { attachmentId: onOwn })).toMatchObject({ ok: true });
    expect(await read(sales, 'att_list', { referenceType: 'approval_request', referenceId: await request('pi_create') })).toMatchObject({ ok: false, details: { code: 'TOKEN_TOOLSET' } });

    // A token without toolsets, and the person on the screen, get what their role gets.
    await opens(await issued([]), 'purchase_invoice', purchase, onPurchase);
    expect((await mcp.api(admin, 'GET', `/attachments/purchase_invoice/${purchase}`)).status).toBe(200);
    expect((await mcp.api(admin, 'POST', '/attachments/download-link', { attachmentId: onPurchase })).status).toBe(200);
  }), 120_000);

  it('tools outside the chosen toolsets are refused on every path and not listed, reads included', run(async (tx) => {
    const w = await createPaymentFlowWorld(tx, Y);
    const admin = await airaAdmin(tx, 'direct');
    const token = await issue(admin, { allowedUserIds: [admin.userId], allowedToolsets: ['akuntansi'] });
    ran(await mcp.call(token, 'je_create', journal(w, 1_000), signed(admin)));
    const party = { name: 'IT-13T1 luar', partyType: 'Customer' };
    for (const [name, args] of [
      ['party_create', party], ['panggil_tool', { tool: 'party_create', args: party }], ['pratinjau_tool', { tool: 'party_create', args: party }], ['party_search', {}],
    ] as const) {
      const answer = await mcp.call(token, name, args, signed(admin));
      expect(answer.isError, name).toBe(true);
      expect(answer.text).toContain('hanya boleh memakai toolset akuntansi');
    }
    const { body } = await mcp.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, signed(admin));
    const listed = (body.result.tools as { name: string }[]).map((t) => t.name);
    expect(listed).toEqual(expect.arrayContaining(['whoami', 'je_create', 'je_list']));
    expect(listed).not.toContain('party_search');
    expect((await mcp.call(token, 'whoami', {}, signed(admin))).body).toMatchObject({ toolset: [{ toolset: 'akuntansi' }], batas_token: { level: null, toolset: ['akuntansi'] } });
  }), 120_000);
});

d('Tokens that act as a super-admin', () => {
  it('only a super-admin in person makes one', run(async (tx) => {
    const [admin, boss, clerk] = [await airaAdmin(tx, 'direct'), await manager(tx), await agentUser(tx, [])];
    const count = await tx.mcpToken.count();
    for (const body of [
      { defaultActorUserId: admin.userId },
      { tokenKind: 'satu_orang', allowedUserIds: [admin.userId] },
      { allowedUserIds: [clerk.userId, admin.userId] },
      { allUsers: true, allowPrivileged: true },
    ]) {
      expect(await post(boss, body), JSON.stringify(body)).toMatchObject({ status: 403, body: { code: 'TOKEN_SUPER_ADMIN_ONLY' } });
      expect((await post(admin, body, 'mcp')).status).toBe(403);
    }
    // A demoted Admin whose session still says super-admin.
    const former = await airaAdmin(tx, 'direct');
    await tx.user.update({ where: { id: former.userId }, data: { role: boss.role } });
    expect((await post(former, { allowedUserIds: [admin.userId] })).status).toBe(403);
    expect(await tx.mcpToken.count()).toBe(count);

    await issue(boss, { allowedUserIds: [clerk.userId, boss.userId] });
    await issue(boss, { allUsers: true });
    expect((await mcp.api(boss, 'GET', '/ai/mcp/token-people')).body.canChooseSuperAdmin).toBe(false);
  }), 120_000);

  it('someone else cannot widen one, but may rename, shorten and narrow it, and it keeps working', run(async (tx) => {
    const [admin, boss, clerk] = [await airaAdmin(tx, 'direct'), await manager(tx), await agentUser(tx, [])];
    const denied = async (id: string, body: Record<string, unknown>) => {
      const before = await tx.mcpToken.findUniqueOrThrow({ where: { id } });
      expect(await patch(boss, id, body), JSON.stringify(body)).toMatchObject({ status: 403, body: { code: 'TOKEN_SUPER_ADMIN_ONLY' } });
      expect(await tx.mcpToken.findUniqueOrThrow({ where: { id } })).toEqual(before);
    };
    const ok = async (id: string, body: Record<string, unknown>) => expect(await patch(boss, id, body), JSON.stringify(body)).toMatchObject({ status: 200 });

    // An old token whose default actor is the Admin.
    const old = await mcpToken(admin);
    await ok(old.id, { name: 'IT-13T1 nama baru', defaultActorUserId: admin.userId });
    expect((await mcp.call(old, 'whoami')).body).toMatchObject({ actor: { id: admin.userId }, aira: { level_efektif: 'direct' } });
    // Rotating works as before on an old token; a new token of a super-admin asks for a super-admin.
    const rotated = await rotate(boss, old.id);
    expect(rotated.status).toBe(200);
    old.signingSecret = rotated.body.signingSecret;
    expect(await rotate(boss, (await issue(admin, { allowedUserIds: [admin.userId] })).id)).toMatchObject({ status: 403, body: { code: 'TOKEN_SUPER_ADMIN_ONLY' } });
    await ok(old.id, { expiresAt: inDays(30) });
    await denied(old.id, { expiresAt: inDays(60) });
    await denied(old.id, { expiresAt: null });
    await ok(old.id, { maxTier: 'standard', allowedToolsets: ['akuntansi'] });
    await denied(old.id, { maxTier: null });
    await denied(old.id, { allowedToolsets: ['akuntansi', 'penjualan'] });
    await denied(old.id, { allowedToolsets: [] });
    await actsFor(old, admin);

    // An old token of the clerk: the Admin cannot be added, whether as default actor or by name.
    const clerks = await mcpToken(clerk);
    await denied(clerks.id, { defaultActorUserId: admin.userId });
    await ok(clerks.id, { allowedUserIds: [clerk.userId] });
    await denied(clerks.id, { allowedUserIds: [clerk.userId, admin.userId] });
    await denied(clerks.id, { allUsers: true, allowPrivileged: true });
    await ok(clerks.id, { allowedUserIds: [clerk.userId, boss.userId], expiresAt: inDays(300) });
    expect((await rotate(boss, clerks.id)).status).toBe(200);
    expect((await patch(admin, clerks.id, { allowedUserIds: [clerk.userId, admin.userId] })).status).toBe(200);
  }), 120_000);
});

d('Who manages tokens', () => {
  it('a session that outlives the account or the role neither makes, changes nor rotates a token', run(async (tx) => {
    const [admin, clerk] = [await airaAdmin(tx, 'direct'), await agentUser(tx, [])];
    const [disabled, demoted] = [await manager(tx), await manager(tx)];
    const { id } = await issue(admin, { allowedUserIds: [clerk.userId] });
    await tx.user.update({ where: { id: disabled.userId }, data: { isActive: false } });
    await tx.user.update({ where: { id: demoted.userId }, data: { role: clerk.role } });
    const state = async () => [await tx.mcpToken.count(), await tx.mcpToken.findUniqueOrThrow({ where: { id } })];
    const before = await state();
    for (const former of [disabled, demoted]) {
      for (const answer of [
        await post(former, { tokenKind: 'satu_orang', allowedUserIds: [clerk.userId] }), await post(former, { allUsers: true, expiresAt: null }),
        await patch(former, id, { expiresAt: null }), await patch(former, id, { name: 'IT-13T1 lain' }), await rotate(former, id),
      ]) expect(answer).toMatchObject({ status: 403, body: { code: 'TOKEN_MANAGER_ONLY' } });
    }
    expect(await post(admin, { allowedUserIds: [clerk.userId] }, 'mcp')).toMatchObject({ status: 403, body: { code: 'TOKEN_MANAGER_ONLY' } });
    expect(await state()).toEqual(before);
  }), 120_000);

  it('someone promoted to super-admin after they were named waits until a super-admin confirms the token', run(async (tx) => {
    const [admin, boss, clerk] = [await airaAdmin(tx, 'direct'), await manager(tx), await agentUser(tx, [])];
    const token = await issue(boss, { tokenKind: 'satu_orang', allowedUserIds: [clerk.userId] });
    // Named by a super-admin; and an old token, unlimited or limited by the manager.
    const byAdmin = await issue(admin, { allowedUserIds: [clerk.userId] });
    const [old, oldLimited] = [await mcpToken(clerk), await mcpToken(clerk)];
    await patch(boss, oldLimited.id, { allowedUserIds: [clerk.userId] });
    const listed = async (id: string) => ((await mcp.api(admin, 'GET', '/ai/mcp/tokens')).body as any[]).find((t) => t.id === id);
    const { fullName } = await tx.user.findUniqueOrThrow({ where: { id: boss.userId } });
    expect(await listed(token.id)).toMatchObject({ actsAsSuperAdmin: false, unconfirmedSuperAdmins: [], createdByName: fullName });
    expect((await mcp.call(token, 'whoami')).body.actor.id).toBe(clerk.userId);
    expect(await listed((await issue(admin, { allUsers: true, allowPrivileged: true })).id)).toMatchObject({ actsAsSuperAdmin: true });

    await tx.user.update({ where: { id: clerk.userId }, data: { role: admin.role } });
    const { fullName: promoted } = await tx.user.findUniqueOrThrow({ where: { id: clerk.userId } });
    const waits = async () => {
      expect(await listed(token.id)).toMatchObject({ actsAsSuperAdmin: false, unconfirmedSuperAdmins: [promoted] });
      const answer = await refused(token);
      expect(answer).toMatchObject({ status: 403, code: 'actor_not_confirmed' });
      expect(answer.message).toContain('Super-admin perlu mengonfirmasinya');
    };
    await waits();
    for (const other of [old, oldLimited, byAdmin]) await actsFor(other, clerk);
    expect((await mcp.call(old, 'whoami')).body.aira.level_efektif).toBe('direct');

    // Neither the manager who made it nor a mere rename by a super-admin confirms.
    expect((await patch(boss, token.id, { allowedUserIds: [clerk.userId] })).status).toBe(200);
    expect((await patch(admin, token.id, { name: 'IT-13T1 nama' })).status).toBe(200);
    await waits();
    expect((await patch(admin, token.id, { allowedUserIds: [clerk.userId] })).body).toMatchObject({ actsAsSuperAdmin: true, unconfirmedSuperAdmins: [] });
    expect((await mcp.call(token, 'whoami')).body).toMatchObject({ actor: { id: clerk.userId }, aira: { level_efektif: 'direct' } });
    // The manager renaming it leaves the confirmation in place.
    expect((await patch(boss, token.id, { name: 'IT-13T1 nama lain' })).status).toBe(200);
    expect((await mcp.call(token, 'whoami')).body.actor.id).toBe(clerk.userId);
  }), 120_000);

  it('a confirmation does not outlive what it was given for: widened or given a new secret by the manager, the token waits again after the promotion', run(async (tx) => {
    const [admin, boss, clerk] = [await airaAdmin(tx, 'direct'), await manager(tx), await agentUser(tx, [])];
    const narrow = { allowedUserIds: [clerk.userId], maxTier: 'read', allowedToolsets: ['laporan'] };
    const changed = async (by: Person, body: Record<string, unknown>) => {
      const token = await issue(admin, narrow);
      expect((await patch(by, token.id, body)).status, JSON.stringify(body)).toBe(200);
      return token;
    };
    const waiting: McpToken[] = [];
    for (const body of [{ maxTier: null }, { allowedToolsets: [] }, { expiresAt: null }]) waiting.push(await changed(boss, body));
    const rotated = await issue(admin, narrow);
    const secret = await rotate(boss, rotated.id);
    expect(secret.status).toBe(200);
    waiting.push({ ...rotated, signingSecret: secret.body.signingSecret });
    // An old token a super-admin limited for everybody: narrowed to the clerk and widened in one request.
    const old = await mcpToken(admin);
    expect((await patch(admin, old.id, { maxTier: 'read' })).status).toBe(200);
    expect((await patch(boss, old.id, { allowedUserIds: [clerk.userId], defaultActorUserId: null, maxTier: null })).status).toBe(200);
    waiting.push(old);

    // Narrowed by the manager, or widened and rotated by a super-admin: still confirmed.
    const kept: McpToken[] = [await changed(boss, { name: 'IT-13T1 pendek', expiresAt: inDays(30) }), await changed(admin, { maxTier: null })];
    kept.push({ ...kept[1], signingSecret: (await rotate(admin, kept[1].id)).body.signingSecret });
    for (const token of [...waiting, kept[0], kept[2]]) await actsFor(token, clerk);

    await tx.user.update({ where: { id: clerk.userId }, data: { role: admin.role } });
    for (const token of [kept[0], kept[2]]) await actsFor(token, clerk);
    for (const token of waiting) {
      expect(await refused(token, clerk)).toMatchObject({ status: 403, code: 'actor_not_confirmed' });
      expect((await patch(admin, token.id, { allowedUserIds: [clerk.userId] })).status).toBe(200);
      await actsFor(token, clerk);
    }
  }), 120_000);
});

d('Tokens from before the limits', () => {
  const works = async (tx: Tx, token: McpToken, admin: Person, clerk: Person) => {
    const w = await createPaymentFlowWorld(tx, Y);
    ran(await mcp.call(token, 'je_create', journal(w, 1_000)));
    ran(await mcp.call(token, 'je_create', journal(w, 1_001), signed(admin)));
    ran(await mcp.call(token, 'je_create', journal(w, 1_002), signed(clerk)));
    expect(await requests(tx)).toBe(0);
    expect(await tx.mcpToken.findUniqueOrThrow({ where: { id: token.id } })).toMatchObject({
      tokenKind: null, allUsers: true, allowPrivileged: true, allowedUserIds: [], confirmedUserIds: [], maxTier: null, allowedToolsets: [], expiresAt: null, defaultActorUserId: admin.userId,
    });
    const { body } = await mcp.api(admin, 'GET', '/ai/mcp/tokens');
    expect((body as any[]).find((t) => t.id === token.id)).toMatchObject({ unlimited: true, defaultActorUserId: admin.userId });
  };

  it('P4 on an existing database: a token stored before the migration still posts at once, with and without a signature', run(async (tx) => {
    for (const column of LIMIT_COLUMNS) await tx.$executeRawUnsafe(`ALTER TABLE mcp_tokens DROP COLUMN ${column}`);
    const [admin, clerk] = [await airaAdmin(tx, 'direct'), await agentUser(tx, [])];
    const { encryptSecret, generateMcpToken, generateSigningSecret, sha256Hex } = await import('../../mcp/crypto');
    const old: McpToken = { id: `it-13t1-${Date.now()}`, token: generateMcpToken(), signingSecret: generateSigningSecret() };
    await tx.$executeRaw`INSERT INTO mcp_tokens (id, name, prefix, token_hash, signing_secret_enc, default_actor_user_id, created_by_id, created_at)
      VALUES (${old.id}, 'IT-13T1 lama', 'entmcp_it', ${sha256Hex(old.token)}, ${encryptSecret(old.signingSecret)}, ${admin.userId}, ${admin.userId}, '2026-01-05')`;
    for (const sql of [FOLDER_SQL, FOLDER_SQL, LOOSE_SQL]) await tx.$executeRawUnsafe(sql);
    await works(tx, old, admin, clerk);
  }), 120_000);

  it('P4 on a new database: the same for a token without limits', run(async (tx) => {
    const [admin, clerk] = [await airaAdmin(tx, 'direct'), await agentUser(tx, [])];
    await works(tx, await mcpToken(admin), admin, clerk);
  }), 120_000);

  it('the loose file repeats the block of the folder, and unknown values are refused', run(async (tx) => {
    const block = (sql: string) => sql.slice(sql.indexOf('DO $mcp_token_limits$'));
    expect(block(FOLDER_SQL)).toMatch(/^DO \$mcp_token_limits\$[\s\S]+\$mcp_token_limits\$;\s*$/);
    expect(block(LOOSE_SQL)).toBe(block(FOLDER_SQL));
    const { id } = await mcpToken(await airaAdmin(tx, 'direct'));
    for (const set of ["token_kind = 'lain'", "max_tier = 'direct'"]) {
      await tx.$executeRawUnsafe('SAVEPOINT rule');
      await expect(tx.$executeRawUnsafe(`UPDATE mcp_tokens SET ${set} WHERE id = '${id}'`)).rejects.toThrow(/_check/);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT rule');
    }
  }));

  it('an Admin can limit one: the limits count from the next call, and its default actor must be among the people', run(async (tx) => {
    const [admin, clerk] = [await airaAdmin(tx, 'direct'), await agentUser(tx, [])];
    const token = await mcpToken(admin);
    expect((await patch(admin, token.id, { allowedUserIds: [clerk.userId] })).body).toMatchObject({ code: 'TOKEN_LIMITS_INVALID' });
    await actsFor(token, clerk);

    const limited = (await patch(admin, token.id, { allowedUserIds: [admin.userId] })).body;
    expect(limited).toMatchObject({ unlimited: false, tokenKind: null, allUsers: false, allowPrivileged: false });
    expect(await refused(token, clerk)).toMatchObject({ status: 403, code: 'actor_not_allowed' });
    expect((await mcp.call(token, 'whoami')).body.actor.id).toBe(admin.userId);

    expect((await patch(admin, token.id, { allowedUserIds: [clerk.userId], defaultActorUserId: null })).status).toBe(200);
    expect(await refused(token)).toMatchObject({ status: 401, code: 'actor_required' });
    await actsFor(token, clerk);
  }), 120_000);
});
