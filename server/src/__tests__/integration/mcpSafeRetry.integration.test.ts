/**
 * Safe retries of agent calls (plan step 13 §2.1, PR-13.K1, fixture year 2601), over HTTP to /mcp and
 * through the real /api chain: a repeated call never posts twice and never gets another call's answer,
 * and an agent on level Langsung always gets on by itself. The race uses committed rows on separate
 * connections; every other test runs in one transaction that is rolled back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { getTool } from '../../ai/registry';
import { hashArgs, sweepStaleCalls } from '../../mcp/callLog';
import { queueToolCall } from '../../mcp/queue';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpAnswer, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, salesInvoice } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { assertReportsAgree } from '../helpers/reportFixture';
import { purgeAuditRows } from '../helpers/auditPurge';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2601;
const DAY = `${Y}-05-10`;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

const party = (label: string) => ({ name: `IT-13K1 ${label} ${Date.now()}${Math.random().toString(36).slice(2, 6)}`, partyType: 'Customer' });
type Party = ReturnType<typeof party>;
const madeOf = (db: Pick<Tx, 'party'>, p: Party) => db.party.count({ where: { name: p.name } });

interface Setup { tx: Tx; admin: Person; token: McpToken; create: (args: Record<string, unknown>) => Promise<McpAnswer>; made: (p: Party) => Promise<number> }

/** An Admin on level Langsung; at the end not one request waits for a person. */
const asAdmin = (fn: (s: Setup) => Promise<void>) => () => inRollback(state, async (tx) => {
  const admin = await airaAdmin(tx, 'direct');
  const token = await mcpToken(admin);
  mcp.fault = null;
  mcp.seen.length = 0;
  await fn({ tx, admin, token, create: (args) => mcp.call(token, 'party_create', args), made: (p) => madeOf(tx, p) });
  expect(await tx.approvalRequest.count({ where: { requestedBy: admin.userId } })).toBe(0);
});

const NEEDS_CHECK = { ok: false, needs_check: true, code: 'OUTCOME_UNCERTAIN', periksa_dengan: 'party_search' };
const breakNext = (kind: 'lost' | 'cut' | 'error', path = '/parties') => { mcp.fault = { kind, path }; return mcp.fault; };
const lastRow = (tx: Tx, tool = 'party_create') => tx.mcpCallLog.findFirstOrThrow({ where: { tool }, orderBy: { createdAt: 'desc' } });

d('Safe retries of agent calls', () => {
  it('payment recorded, answer lost: the same key gets the original answer, also while and after it still runs; one payment each', () => inRollback(state, async (tx) => {
    const w = await createPaymentFlowWorld(tx, Y);
    await salesInvoice(tx, w, { day: DAY, amount: 90_000 });
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const pay = (amount: number) => ({ date: DAY, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount, idempotencyKey: `bayar-${amount}` });
    const payments = (amount: number) => tx.payment.findMany({ where: { partyId: w.customerA.id, amount } });

    breakNext('lost', '/payments');
    expect((await mcp.call(token, 'pay_record', pay(10_000))).body).toMatchObject({ ok: false, needs_check: true, periksa_dengan: 'pay_list' });
    const again = await mcp.call(token, 'pay_record', pay(10_000));
    const [paid, ...more] = await payments(10_000);
    expect(more).toEqual([]);
    expect(again.body).toMatchObject({ ok: true, status: 201, replayed: true, data: { id: paid.id, paymentNumber: paid.paymentNumber } });
    expect((await lastRow(tx, 'pay_record')).decision).toBe('allowed');

    const fault = breakNext('cut', '/payments');
    await mcp.call(token, 'pay_record', pay(20_000));
    expect((await mcp.call(token, 'pay_record', pay(20_000))).body).toMatchObject({ ok: false, error: expect.stringContaining('masih berjalan') });
    fault.release!();
    await vi.waitFor(async () => expect((await mcp.call(token, 'pay_record', pay(20_000))).body).toMatchObject({ ok: true, replayed: true }), { timeout: 10_000 });
    expect(await payments(20_000)).toHaveLength(1);
    await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id] });
  }), 60_000);

  it('5xx after the commit: the same key never runs it again; a refusal (400) frees the key', asAdmin(async ({ create, made }) => {
    const p = { ...party('5xx'), idempotencyKey: 'k-5xx' };
    breakNext('error');
    expect((await create(p)).body).toMatchObject({ ...NEEDS_CHECK, status: 500, error: 'Galat uji sesudah commit.' });
    for (const extra of [{}, { sudahDicek: true }]) expect((await create({ ...p, ...extra })).body).toMatchObject(NEEDS_CHECK);
    expect(await made(p)).toBe(1);

    const q = party('400');
    expect((await create({ ...q, email: 'bukan email', idempotencyKey: 'k-400' })).body).toMatchObject({ ok: false, status: 400 });
    expect((await create({ ...q, idempotencyKey: 'k-400' })).body).toMatchObject({ ok: true, status: 201 });
    expect(await made(q)).toBe(1);
  }), 60_000);

  it('a key belongs to one person, one tool and one set of arguments, on every token', asAdmin(async ({ tx, admin, token, create, made }) => {
    const p = { ...party('kunci'), idempotencyKey: '1' };
    const first = (await create(p)).body.data.id;
    const other = await airaAdmin(tx, 'direct');
    const theirs = await mcp.call(token, 'party_create', p, { uid: other.userId, ch: 'telegram' });
    expect(theirs.body).toMatchObject({ ok: true, status: 201 });
    expect(theirs.body.data.id).not.toBe(first);
    expect(theirs.body).not.toHaveProperty('replayed');

    for (const [name, args] of [['party_create', { ...p, partyType: 'Supplier' }], ['party_update', { id: first, name: 'lain', idempotencyKey: '1' }]] as const) {
      expect((await mcp.call(token, name, args)).body).toMatchObject({ ok: false, code: 'IDEMPOTENCY_KEY_REUSED' });
    }
    const newToken = await mcpToken(admin);
    expect((await mcp.call(newToken, 'party_create', p)).body).toMatchObject({ ok: true, replayed: true, data: { id: first } });
    expect(await made(p)).toBe(2);
  }), 60_000);

  it('keys stored before the update are recognised, on the old and on a new token', asAdmin(async ({ tx, admin, token, made }) => {
    const p = party('lama');
    const stored = (decision: string, idempotencyKey: string, resultJson: object) => tx.mcpCallLog.create({ data: {
      tokenId: token.id, actorUserId: admin.userId, tool: 'party_create', risk: 'write', argsHash: hashArgs(p), decision, idempotencyKey, resultJson, createdAt: new Date(Date.now() - 3 * 86_400_000),
    } });
    await stored('allowed', 'lama', { ok: true, status: 201, data: { id: 'p-lama' } });
    await stored('uncertain', 'lama-hotfix', { ok: false, code: 'OUTCOME_UNCERTAIN' });
    const newToken = await mcpToken(admin);
    // The same raw key on another token, of another transaction.
    await tx.mcpCallLog.create({ data: {
      tokenId: newToken.id, actorUserId: admin.userId, tool: 'party_create', risk: 'write', argsHash: hashArgs(party('lain')), decision: 'allowed', idempotencyKey: 'lama', resultJson: { ok: true, status: 201, data: { id: 'p-lain' } },
    } });
    for (const t of [token, newToken]) {
      expect((await mcp.call(t, 'party_create', { ...p, idempotencyKey: 'lama' })).body).toMatchObject({ replayed: true, data: { id: 'p-lama' } });
      expect((await mcp.call(t, 'party_create', { ...p, idempotencyKey: 'lama-hotfix' })).body).toMatchObject(NEEDS_CHECK);
    }
    expect(await made(p)).toBe(0);
  }), 60_000);

  it('a restart in the middle: the boot sweep makes it uncertain, the key answers needs_check', asAdmin(async ({ tx, admin, token, create, made }) => {
    const p = party('restart');
    const boot = new Date();
    const claim = (key: string, at: number) => tx.mcpCallLog.create({ data: {
      tokenId: token.id, actorUserId: admin.userId, tool: 'party_create', risk: 'write', argsHash: hashArgs(p), decision: 'inflight', idempotencyKey: `${admin.userId}:${key}`, createdAt: new Date(boot.getTime() + at),
    } });
    const [before, since] = [await claim('r-1', -5_000), await claim('r-2', 1_000)];
    await sweepStaleCalls(boot);
    const decision = async (id: string) => (await tx.mcpCallLog.findUniqueOrThrow({ where: { id } })).decision;
    expect([await decision(before.id), await decision(since.id)]).toEqual(['uncertain', 'inflight']);
    expect((await create({ ...p, idempotencyKey: 'r-1' })).body).toMatchObject(NEEDS_CHECK);
    expect((await create({ ...p, idempotencyKey: 'r-2' })).body).toMatchObject({ ok: false, error: expect.stringContaining('sedang diproses') });
    expect(await made(p)).toBe(0);
  }), 60_000);

  it('identical call after an uncertain one is held once: sudahDicek runs it, other arguments run with a warning', asAdmin(async ({ create, made }) => {
    const p = party('tahan');
    breakNext('error');
    await create({ ...p, idempotencyKey: 'a' });
    expect((await create({ ...p, idempotencyKey: 'b' })).body).toMatchObject({ ...NEEDS_CHECK, sebelumnya: { status: 'belum_pasti' } });
    expect((await create(p)).body).toMatchObject(NEEDS_CHECK);
    expect(await made(p)).toBe(1);

    const other = party('beda');
    expect((await create(other)).body).toMatchObject({ ok: true, status: 201, peringatan: expect.stringContaining('belum pasti') });
    const checked = await create({ ...p, idempotencyKey: 'b', sudahDicek: true });
    expect(checked.body).toMatchObject({ ok: true, status: 201 });
    expect(await made(p)).toBe(2);
    expect(mcp.seen.filter((r) => 'sudahDicek' in r.body || 'idempotencyKey' in r.body)).toEqual([]);
    expect((await create({ ...p, idempotencyKey: 'c' })).body).toMatchObject({ ok: true, status: 201 });
    expect((await create(party('sesudah'))).body).not.toHaveProperty('peringatan');
  }), 60_000);

  it('no key: a lost answer names the recorded document on the retry; a failing call log does not stop the call', asAdmin(async ({ tx, admin, token, create, made }) => {
    const w = await createPaymentFlowWorld(tx, Y);
    const entry = { date: DAY, narration: 'IT-13K1 hilang', items: [{ accountId: w.accounts.expense.id, debit: 700, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: 700 }] };
    breakNext('lost', '/journals');
    await mcp.call(token, 'je_create', entry);
    const [je, ...more] = await tx.journalEntry.findMany({ where: { narration: entry.narration } });
    expect(more).toEqual([]);
    const held = await mcp.call(token, 'je_create', entry);
    expect(held.body).toMatchObject({ ok: false, needs_check: true, sebelumnya: { status: 'tercatat', id: je.id, nomor: je.entryNumber } });
    expect(held.text).toContain(je.entryNumber);
    expect(await tx.journalEntry.count({ where: { narration: entry.narration } })).toBe(1);

    // Sent again while the first still runs: it runs, as before, and says so.
    const twin = party('kembar');
    await tx.mcpCallLog.create({ data: { tokenId: token.id, actorUserId: admin.userId, tool: 'party_create', risk: 'write', argsHash: hashArgs(twin), decision: 'inflight' } });
    expect((await create(twin)).body).toMatchObject({ ok: true, status: 201, peringatan: expect.stringContaining('belum selesai') });

    // `mcpCallLog` alone blocks every method of the table: reading the history fails as well.
    const p = party('tanpa riwayat');
    for (const [i, block] of ['mcpCallLog.create', 'mcpCallLog', 'mcpCallLog.findFirst'].entries()) {
      state.block = block;
      expect((await create({ ...p, ...(i ? { sudahDicek: true } : {}) })).body, block).toMatchObject({ ok: true, status: 201 });
      expect(await made(p)).toBe(i + 1);
    }
    expect((await create({ ...p, idempotencyKey: 'riwayat' })).isError).toBe(true);
    state.block = null;
    expect(await made(p)).toBe(3);
  }), 60_000);

  it('the first call still runs: the retry is told to wait; sudahDicek runs with a warning, as does a new key', asAdmin(async ({ tx, admin, token, create, made }) => {
    const p = party('masih jalan');
    const fault = breakNext('cut');
    expect((await create({ ...p, idempotencyKey: 'j-1' })).body).toMatchObject({ ...NEEDS_CHECK, petunjuk: expect.stringContaining('masih berjalan') });
    const first = await lastRow(tx);
    const held = await create({ ...p, idempotencyKey: 'j-2' });
    expect(held.body).toMatchObject({ ...NEEDS_CHECK, sebelumnya: { status: 'masih_berjalan' }, petunjuk: expect.stringContaining('Tunggu') });
    expect(held.text).not.toContain('sudahDicek');
    // A route that never settled its key does not keep the way out hidden.
    await tx.mcpCallLog.update({ where: { id: first.id }, data: { createdAt: new Date(first.createdAt.getTime() - 6 * 60_000) } });
    expect((await create(p)).body).toMatchObject({ sebelumnya: { status: 'masih_berjalan' }, petunjuk: expect.stringContaining('sudahDicek: true') });
    expect(await made(p)).toBe(1);

    // Level Langsung is never blocked beyond the hold: it runs, and the answer says what may be double.
    expect((await create({ ...p, idempotencyKey: 'j-2', sudahDicek: true })).body).toMatchObject({ ok: true, status: 201, peringatan: expect.stringContaining('masih berjalan') });
    expect(await made(p)).toBe(2);
    fault.release!();

    // Recorded between the check and the repeat.
    const q = party('baru tercatat');
    breakNext('lost');
    await create({ ...q, idempotencyKey: 'j-3' });
    expect((await create({ ...q, idempotencyKey: 'j-4', sudahDicek: true })).body).toMatchObject({ ok: true, status: 201, peringatan: expect.stringContaining('sudah tercatat') });

    // The client gave up before the server did, and sends a fresh key.
    const r = party('kunci segar');
    const inflight = await tx.mcpCallLog.create({ data: { tokenId: token.id, actorUserId: admin.userId, tool: 'party_create', risk: 'write', argsHash: hashArgs(r), decision: 'inflight', idempotencyKey: `${admin.userId}:s-1` } });
    expect((await create({ ...r, idempotencyKey: 's-2' })).body).toMatchObject({ ok: true, status: 201, peringatan: expect.stringContaining('belum selesai') });
    await tx.mcpCallLog.delete({ where: { id: inflight.id } });
    expect((await create({ ...r, idempotencyKey: 's-3' })).body).not.toHaveProperty('peringatan');
  }), 60_000);

  it('a lost answer that only asked for approval is not reported as recorded', () => inRollback(state, async (tx) => {
    const w = await createPaymentFlowWorld(tx, Y);
    const accountant = await airaAccountant(tx, 'direct');
    const token = await mcpToken(accountant);
    const bill = { date: DAY, partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13K1 jasa', rate: 9_000_000, timbanganDiterima: 1 })] };
    const submitted = (approvalId: string) => ({ ok: false, needs_check: true, periksa_dengan: 'appr_requests_list', sebelumnya: { waktu: expect.any(String), status: 'diajukan', approvalId } });
    breakNext('lost', '/purchase/invoices');
    await mcp.call(token, 'pi_create', bill);
    const [request, ...more] = await tx.approvalRequest.findMany({ where: { requestedBy: accountant.userId } });
    expect(more).toEqual([]);
    // Twice: the first answer looks the outcome up, the second reads the closed row.
    for (let i = 0; i < 2; i++) {
      const held = await mcp.call(token, 'pi_create', bill);
      expect(held.body).toMatchObject(submitted(request.id));
      expect(held.body.sebelumnya).toEqual(submitted(request.id).sebelumnya);
      expect(held.text).not.toContain('sudah tercatat');
    }
    expect((await mcp.call(token, 'pi_create', { ...bill, sudahDicek: true })).body).toMatchObject({ ok: true, status: 202 });

    // Level Standar: cut off between storing the AIRA request and finishing the log row.
    const clerk = await airaAccountant(tx, 'standard');
    const clerkToken = await mcpToken(clerk);
    const p = party('antre');
    await tx.mcpCallLog.create({ data: { tokenId: clerkToken.id, actorUserId: clerk.userId, tool: 'party_create', risk: 'write', argsHash: hashArgs(p), decision: 'uncertain', idempotencyKey: `${clerk.userId}:q-1` } });
    const { approvalId } = await queueToolCall({
      tool: getTool('party_create')!, args: p, actor: { id: clerk.userId, fullName: 'Uji', role: clerk.role, airaJabatan: null }, tokenName: 'it', channel: null, idempotencyKey: 'q-1',
    });
    expect((await mcp.call(clerkToken, 'party_create', { ...p, idempotencyKey: 'q-2' })).body).toMatchObject(submitted(approvalId));
  }), 60_000);

  it('a person closes an uncertain call: recorded = replayed, not recorded = the key runs; not while it runs, not by an agent', asAdmin(async ({ tx, admin, create, made }) => {
    const close = (id: string, outcome: string, as: Person = admin, via?: 'mcp') => mcp.api(as, 'POST', `/ai/mcp/calls/${id}/resolve`, { outcome, notes: 'sudah dilihat' }, { via });
    const p = { ...party('tutup'), idempotencyKey: 't-1' };
    breakNext('error');
    await create(p);
    const row = await lastRow(tx);
    expect((await close(row.id, 'sudah_tercatat', admin, 'mcp')).status).toBe(403);
    expect((await close(row.id, 'sudah_tercatat', await createCapUser(tx, ['rbac.manage'], { perms: { settings: 'edit' } }))).status).toBe(403);
    expect((await close(row.id, 'sudah_tercatat')).body).toMatchObject({ ok: true, decision: 'allowed' });
    expect((await close(row.id, 'belum_tercatat')).status).toBe(409);
    expect((await create(p)).body).toMatchObject({ ok: true, replayed: true });
    expect((await create({ ...p, idempotencyKey: undefined })).body).toMatchObject({ ok: false, needs_check: true, sebelumnya: { status: 'tercatat' } });
    expect(await made(p)).toBe(1);
    expect(await tx.auditLog.findFirstOrThrow({ where: { action: 'MCP_CALL_RESOLVE', entityId: row.id } })).toMatchObject({ userId: admin.userId, newValues: { outcome: 'sudah_tercatat', note: 'sudah dilihat' } });

    const q = { ...party('jalan'), idempotencyKey: 't-2' };
    const fault = breakNext('cut');
    await create(q);
    const running = await lastRow(tx);
    expect((await close(running.id, 'belum_tercatat')).status).toBe(409);
    fault.release!();

    const r = { ...party('belum'), idempotencyKey: 't-3' };
    breakNext('error');
    await create(r);
    await tx.party.deleteMany({ where: { name: r.name } });
    expect((await close((await lastRow(tx)).id, 'belum_tercatat')).body).toMatchObject({ ok: true, decision: 'error' });
    expect((await create(r)).body).toMatchObject({ ok: true, status: 201 });
    expect(await made(r)).toBe(1);
  }), 60_000);

  it('approving a request of the earlier versions: a 2xx audit row counts as executed, a 400 or a row without status does not', () => inRollback(state, async (tx) => {
    const accountant = await airaAccountant(tx, 'standard');
    const approver = await airaAdmin(tx, 'read');
    for (const [viaMeta, made] of [[{ status: 400 }, 1], [{}, 1], [{ status: 201 }, 0]] as const) {
      const p = party('v4.2.5');
      const { approvalId } = await queueToolCall({
        tool: getTool('party_create')!, args: p, actor: { id: accountant.userId, fullName: 'Uji', role: accountant.role, airaJabatan: null }, tokenName: 'it', channel: null,
      });
      await tx.auditLog.create({ data: { userId: accountant.userId, action: 'CREATE', entityType: 'parties', entityId: 'x', via: 'mcp', viaMeta: { approvalId, ...viaMeta }, newValues: { id: 'party-lama' } } });
      const res = await mcp.api(approver, 'POST', `/approvals/requests/${approvalId}/approve`, {});
      expect(res.body, JSON.stringify(viaMeta)).toMatchObject({ ok: true, status: 'Approved' });
      expect(await madeOf(tx, p), JSON.stringify(viaMeta)).toBe(made);
    }
  }), 60_000);

  it('race on separate connections: one key sent four times at once through two tokens runs once', async () => {
    const db = state.real!;
    const setting = await db.aiSetting.findFirst();
    if (!setting) await db.aiSetting.create({ data: { agenticEnabled: true } });
    else await db.aiSetting.update({ where: { id: setting.id }, data: { agenticEnabled: true } });
    const admin = await airaAdmin(db as unknown as Tx, 'direct');
    const tokens = [await mcpToken(admin), await mcpToken(admin)];
    const p = party('balapan');
    try {
      const send = (i: number) => mcp.call(tokens[i % 2], 'party_create', { ...p, idempotencyKey: 'balapan' });
      const answers = await Promise.all([0, 1, 2, 3].map(send));
      expect(answers.filter((a) => a.body.ok && !a.body.replayed)).toHaveLength(1);
      expect((await send(1)).body).toMatchObject({ ok: true, replayed: true });
      expect(await madeOf(db, p)).toBe(1);
    } finally {
      await db.party.deleteMany({ where: { name: p.name } });
      await db.mcpToken.deleteMany({ where: { id: { in: tokens.map((t) => t.id) } } });
      await purgeAuditRows(db, { userId: admin.userId });
      await db.user.delete({ where: { id: admin.userId } });
      await db.role.delete({ where: { key: admin.role } });
      if (setting) await db.aiSetting.update({ where: { id: setting.id }, data: { agenticEnabled: setting.agenticEnabled } });
      else await db.aiSetting.deleteMany();
    }
  }, 60_000);
});
