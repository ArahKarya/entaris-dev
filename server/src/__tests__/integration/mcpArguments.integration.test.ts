/**
 * Arguments of a tool call (plan step 13 §2.6, 13.V1, fixture year 2607): empty values and unknown
 * names never change data or stop a call, but the answer names them; `kosongkan` is the only way to
 * clear a field; a queued request whose tool changed is not run. Over HTTP to /mcp and through the real
 * /api chain, in one transaction per test that is always rolled back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpAnswer, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2607;
const DAY = `${Y}-03-10`;
const DUE = `${Y}-04-10`;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

interface World { tx: Tx; w: PaymentFlowWorld; admin: Person; token: McpToken }

const run = (fn: (world: World) => Promise<void>) => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  const admin = await airaAdmin(tx, 'direct');
  await fn({ tx, w, admin, token: await mcpToken(admin) });
});

function ran(answer: McpAnswer, status: number | string = 200) {
  expect(answer.isError, answer.text).toBe(false);
  expect(answer.body, answer.text).toMatchObject({ ok: true, status });
  return answer.body;
}

const ignored = (answer: McpAnswer): Record<string, string> =>
  Object.fromEntries((answer.body.argumen_diabaikan ?? []).map((a: { nama: string; keterangan: string }) => [a.nama, a.keterangan]));
const setStrict = async (admin: Person, enabled: boolean) => {
  const { status, body } = await mcp.api(admin, 'PUT', '/ai/mcp/switches/argumen_ketat', { enabled, reason: 'IT-13V1 uji argumen' });
  expect(status, JSON.stringify(body)).toBe(200);
};

async function dueInvoice(tx: Tx, w: PaymentFlowWorld) {
  const { id } = (await salesInvoice(tx, w, { day: DAY, amount: 40_000 }))!;
  await tx.salesInvoice.update({ where: { id }, data: { dueDate: new Date(`${DUE}T00:00:00.000Z`), notes: 'IT-13V1', terms: 'Net 30' } });
  return id;
}

d('Empty values and kosongkan', () => {
  it('party_update with six nulls clears nothing, and the answer names them and how to clear', async () => {
    await run(async ({ tx, token }) => {
      const contact = { phone: '0711', email: 'it-13v1@test.invalid', address: 'Palembang', taxId: '01.234' };
      const { id } = await tx.party.create({ data: { name: 'IT-13V1 Customer', partyType: 'Customer', ...contact } });
      const answer = await mcp.call(token, 'party_update', { id, name: 'IT-13V1 baru', phone: null, email: null, address: '', taxId: null, isWapu: null, isActive: null });
      ran(answer);
      expect(await tx.party.findUniqueOrThrow({ where: { id } })).toMatchObject({ name: 'IT-13V1 baru', isActive: true, ...contact });
      expect(Object.keys(ignored(answer)).sort()).toEqual(['address', 'email', 'isActive', 'isWapu', 'phone', 'taxId']);
      expect(ignored(answer).email).toContain('kosongkan: ["email"]');
      expect(ignored(answer).isActive).not.toContain('kosongkan');
      expect(JSON.parse(answer.text)).toEqual(answer.body);

      ran(await mcp.call(token, 'party_update', { id, kosongkan: ['email', 'taxId'] }));
      expect(await tx.party.findUniqueOrThrow({ where: { id } })).toMatchObject({ phone: '0711', email: null, address: 'Palembang', taxId: null });
      expect(mcp.seen.at(-1)?.body).toEqual({ email: null, taxId: null });
    });
  }, 60_000);

  it('si_update clears the due date and nothing else; a name it cannot clear, or also fills, stops the call', async () => {
    await run(async ({ tx, w, token }) => {
      const id = await dueInvoice(tx, w);
      const stored = () => tx.salesInvoice.findUniqueOrThrow({ where: { id }, select: { dueDate: true, notes: true, terms: true } });
      for (const args of [{ kosongkan: ['grandTotal'] }, { kosongkan: 'dueDate' }, { kosongkan: ['dueDate'], dueDate: DUE }]) {
        const answer = await mcp.call(token, 'si_update', { id, notes: 'tidak boleh tersimpan', ...args });
        expect(answer.isError).toBe(true);
        expect(answer.body.error).toContain('kosongkan');
        expect(await stored()).toMatchObject({ dueDate: expect.any(Date), notes: 'IT-13V1' });
      }
      const preview = await mcp.call(token, 'pratinjau_tool', { tool: 'si_update', args: { id, kosongkan: ['dueDate'] } });
      expect(preview.body.konfirmasi).toContain('dikosongkan: jatuh tempo');
      expect(preview.body.rincian).toContainEqual({ label: 'dueDate', value: '(dikosongkan)' });

      ran(await mcp.call(token, 'si_update', { id, dueDate: null, kosongkan: ['dueDate'] }));
      expect(await stored()).toEqual({ dueDate: null, notes: 'IT-13V1', terms: 'Net 30' });
    });
  }, 60_000);
});

d('Names the tool does not know', () => {
  it('run as before with the right name in the answer; argumen_ketat refuses them, also in panggil_tool, a preview and a read', async () => {
    await run(async ({ tx, w, admin, token }) => {
      const id = await dueInvoice(tx, w);
      const typo = (notes: string) => ({ id, notes, jatuhTempo: DUE, due_date: DUE });
      const answer = await mcp.call(token, 'si_update', typo('satu'));
      ran(answer);
      expect(ignored(answer)).toEqual({ jatuhTempo: expect.stringContaining('dueDate'), due_date: expect.stringContaining('dueDate') });
      const nested = await mcp.call(token, 'je_create', {
        date: DAY, narration: 'IT-13V1 jurnal',
        items: [{ accountId: w.accounts.expense.id, debit: 500, credit: 0, keterangan: 'x' }, { accountId: w.accounts.rounding.id, debit: 0, credit: 500 }],
      });
      ran(nested, 201);
      expect(nested.body.petunjuk_argumen).toContain('Jangan mengirimnya ulang');
      expect(ignored(nested)).toEqual({ 'items[].keterangan': expect.stringContaining('description') });
      const list = await mcp.call(token, 'si_list', { customerId: w.customerA.id, limit: 1, status: null });
      ran(list);
      expect(ignored(list)).toEqual({ customerId: expect.stringContaining('partyId') });
      expect(list.body).not.toHaveProperty('petunjuk_argumen');
      const failed = await mcp.call(token, 'je_create', { date: DAY, naration: 'x', items: [] });
      expect(failed).toMatchObject({ isError: true, body: { ok: false, error: expect.stringContaining('narration'), argumen_diabaikan: [{ nama: 'naration', keterangan: expect.stringContaining('narration') }] } });
      expect(failed.text).toContain('naration');

      await setStrict(admin, true);
      const refused = { ok: false, code: 'UNKNOWN_ARGUMENT', error: expect.stringContaining('Tolak nama argumen yang salah') };
      for (const call of [
        mcp.call(token, 'si_update', typo('dua')),
        mcp.call(token, 'panggil_tool', { tool: 'si_update', args: typo('tiga') }),
        mcp.call(token, 'pratinjau_tool', { tool: 'si_update', args: typo('empat') }),
        mcp.call(token, 'si_list', { customerId: w.customerA.id }),
      ]) expect((await call).body).toMatchObject(refused);
      expect((await tx.salesInvoice.findUniqueOrThrow({ where: { id } })).notes).toBe('satu');
      // A right name, a null and the arguments of the server itself are no mistake.
      ran(await mcp.call(token, 'si_update', { id, notes: 'lima', terms: null, idempotencyKey: 'IT-13V1', sudahDicek: false }));
      ran(await mcp.call(token, 'si_list', { partyId: w.customerA.id, idempotencyKey: 'IT-13V1' }));

      await setStrict(admin, false);
      ran(await mcp.call(token, 'si_update', typo('enam')));
      expect(await tx.approvalRequest.count({ where: { requestedBy: admin.userId } })).toBe(0);
    });
  }, 120_000);

  it('a list tool sends its filters in the query, also when the registry says body', async () => {
    await run(async ({ token }) => {
      const answer = await mcp.call(token, 'gm_wo_list', { status: 'OPEN' });
      expect(ran(answer).data.every((wo: { status: string }) => wo.status === 'OPEN')).toBe(true);
      expect(answer.body).not.toHaveProperty('argumen_diabaikan');
    });
  }, 60_000);
});

d('Queued requests', () => {
  it('keep what they clear; one whose tool changed waits for a new request, one from before the update runs', async () => {
    await run(async ({ tx, w }) => {
      const id = await dueInvoice(tx, w);
      const requester = await airaAccountant(tx, 'standard');
      const token = await mcpToken(requester);
      const approver = await airaAdmin(tx, 'read');
      const ask = async (args: Record<string, unknown>, tool = 'si_update') => {
        const { body } = await mcp.call(token, tool, args);
        expect(body, JSON.stringify(body)).toMatchObject({ ok: true, status: 'pending_approval' });
        return body as { approvalId: string; confirm: string; argumen_diabaikan?: unknown };
      };
      const approve = (request: string) => mcp.api(approver, 'POST', `/approvals/requests/${request}/approve`, {});
      const change = async (request: string, edit: (payload: Record<string, unknown>) => Record<string, unknown>) => {
        const { payload } = await tx.approvalRequest.findUniqueOrThrow({ where: { id: request } });
        await tx.approvalRequest.update({ where: { id: request }, data: { payload: edit(payload as Record<string, unknown>) as never } });
      };

      const clear = await ask({ id, notes: null, kosongkan: ['dueDate'] });
      expect(clear.confirm).toContain('dikosongkan: jatuh tempo');
      expect(clear.argumen_diabaikan).toEqual([{ nama: 'notes', keterangan: expect.stringContaining('kosongkan') }]);
      expect((await approve(clear.approvalId)).body).toMatchObject({ ok: true, status: 'Approved' });
      expect(await tx.salesInvoice.findUniqueOrThrow({ where: { id } })).toMatchObject({ dueDate: null, notes: 'IT-13V1' });

      for (const edit of [(p: Record<string, unknown>) => ({ ...p, handler: 'PUT /api/sales/invoices/:id/lama' }), (p: Record<string, unknown>) => ({ ...p, toolShape: 'lain' })]) {
        const { approvalId } = await ask({ id, notes: 'dari definisi lama' });
        await change(approvalId, edit);
        expect(await approve(approvalId)).toMatchObject({ status: 400, body: { code: 'AIRA_TOOL_CHANGED', error: expect.stringContaining('ajukan ulang') } });
        expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } })).status).toBe('Pending');
        expect((await tx.salesInvoice.findUniqueOrThrow({ where: { id } })).notes).toBe('IT-13V1');
      }

      const before = ({ toolShape: _shape, ...payload }: Record<string, unknown>) => payload;
      const old = await ask({ id, notes: 'dari sebelum pemasangan' });
      await change(old.approvalId, before);
      expect((await approve(old.approvalId)).body).toMatchObject({ ok: true, status: 'Approved' });
      expect((await tx.salesInvoice.findUniqueOrThrow({ where: { id } })).notes).toBe('dari sebelum pemasangan');

      // Before the shape, a null here was dropped by one version and cleared the end date in the next. The
      // approver was told by neither, so it clears nothing and the answer says so.
      const template = await tx.recurringTemplate.create({
        data: { name: 'IT-13V1', templateType: 'journal', frequency: 'monthly', dayOfMonth: 10, nextRunDate: new Date(`${DUE}T00:00:00.000Z`), endDate: new Date(`${Y}-12-10T00:00:00.000Z`), templateData: {}, isActive: false, createdBy: requester.userId },
      });
      const approveUpdate = async (name: string, edit?: typeof before) => {
        const { approvalId } = await ask({ id: template.id, name, endDate: null }, 'rec_update');
        if (edit) await change(approvalId, edit);
        const { body } = await approve(approvalId);
        expect(body).toMatchObject({ ok: true, status: 'Approved' });
        expect(await tx.recurringTemplate.findUniqueOrThrow({ where: { id: template.id } })).toMatchObject({ name, endDate: expect.any(Date) });
        const told = await tx.notification.findFirstOrThrow({ where: { userId: requester.userId, type: 'approval_approved', metadata: { path: ['requestId'], equals: approvalId } } });
        return [body.message ?? '', told.message];
      };
      for (const text of await approveUpdate('IT-13V1 a')) expect(text).not.toContain('Tanggal akhir');
      for (const text of await approveUpdate('IT-13V1 b', before)) expect(text).toContain('Tanggal akhir template tidak diubah');
    });
  }, 120_000);

  it('one that was already recorded is approved with its document after its tool changed, never refused or posted again', async () => {
    await run(async ({ tx, w }) => {
      await setCutoverDay(tx, `${Y}-01-01`);
      const requester = await airaAccountant(tx, 'standard');
      const token = await mcpToken(requester);
      const approver = await airaAdmin(tx, 'read');
      const deposit = { date: DAY, partyId: w.customerA.id, paymentType: 'CustomerDeposit', accountId: w.accounts.cash.id, amount: 25_000 };
      const ask = async () => (await mcp.call(token, 'pay_record', deposit)).body.approvalId as string;
      const decide = (id: string, action: string, body = {}) => mcp.api(approver, 'POST', `/approvals/requests/${id}/${action}`, body);
      const changeTool = async (id: string) => {
        const { payload } = await tx.approvalRequest.findUniqueOrThrow({ where: { id } });
        await tx.approvalRequest.update({ where: { id }, data: { payload: { ...(payload as object), toolShape: 'lain' } } });
      };
      const payments = () => tx.payment.findMany({ where: { partyId: w.customerA.id } });

      // The route posts, its answer never arrives, and the approver does not find the payment.
      const posted = await ask();
      mcp.fault = { kind: 'lost', path: '/payments' };
      expect(await decide(posted, 'approve')).toMatchObject({ status: 409, body: { code: 'AIRA_NEEDS_CHECK' } });
      const [payment] = await payments();
      expect((await decide(posted, 'resolve-check', { outcome: 'belum_tercatat' })).body).toMatchObject({ status: 'Pending' });
      await changeTool(posted);
      expect(await decide(posted, 'approve')).toMatchObject({ status: 200, body: { ok: true, status: 'Approved' } });
      expect(await tx.approvalRequest.findUniqueOrThrow({ where: { id: posted } })).toMatchObject({ status: 'Approved', documentId: payment.id });
      expect(await payments()).toHaveLength(1);

      // Cut off by a restart: nobody knows, so a person checks first. Not recorded = the changed tool is refused.
      const cut = await ask();
      await changeTool(cut);
      await tx.idempotencyKey.create({ data: { userId: requester.userId, key: `approval:${cut}`, method: 'POST', path: '/payments', requestHash: '-', status: 'abandoned' } });
      expect(await decide(cut, 'approve')).toMatchObject({ status: 409, body: { code: 'AIRA_NEEDS_CHECK' } });
      expect((await decide(cut, 'resolve-check', { outcome: 'belum_tercatat' })).body).toMatchObject({ status: 'Pending' });
      expect(await decide(cut, 'approve')).toMatchObject({ status: 400, body: { code: 'AIRA_TOOL_CHANGED' } });
      expect(await payments()).toHaveLength(1);
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id] });
    });
  }, 120_000);
});

d('pay_record.proformaInvoiceId', () => {
  it('a deposit made by an agent counts on the proforma it was billed with', async () => {
    await run(async ({ tx, w, token }) => {
      await setCutoverDay(tx, `${Y}-01-01`);
      const proforma = ran(await mcp.call(token, 'proforma_create', {
        date: DAY, validUntil: DUE, partyId: w.customerA.id, requestedAmount: 30_000, items: [{ itemName: 'IT-13V1 jasa', itemType: 'service', quantity: 1, rate: 100_000 }],
      }), 201).data;
      const paid = await mcp.call(token, 'pay_record', {
        date: DAY, partyId: w.customerA.id, paymentType: 'CustomerDeposit', accountId: w.accounts.cash.id, amount: 30_000, proformaInvoiceId: proforma.id,
      });
      expect(ran(paid, 201)).not.toHaveProperty('argumen_diabaikan');
      expect(await tx.payment.findUniqueOrThrow({ where: { id: paid.body.data.id } })).toMatchObject({ proformaInvoiceId: proforma.id });
      expect(Number(ran(await mcp.call(token, 'proforma_get', { id: proforma.id })).data.payment.paid)).toBe(30_000);
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id] });
    });
  }, 120_000);
});
