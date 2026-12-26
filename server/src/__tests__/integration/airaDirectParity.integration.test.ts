/**
 * Parity of level "Langsung" (plan step 13 §2.11, P1-P11, fixture year 2601): an agent of a person on
 * that level works exactly as before step 13. Written against the code of local/s10-top before any
 * change; rows may be added, an existing expectation only changes with an owner decision.
 *
 * Calls go over HTTP to /mcp and through the real /api chain (helpers/mcpHarness.ts), in one
 * transaction per test that is always rolled back. P12: the whole suite runs again after every guard
 * option (services/airaSwitches.ts) was switched on and off. And once more with an approval rule for
 * requests of AIRA (13.W1a): it decides who decides a request, and level Langsung makes none.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { effectiveTools } from '../../ai/registry';
import { decideCall } from '../../mcp/toolAccess';
import { AIRA_TIERS } from '../../mcp/constants';
import { queueApproval } from '../../services/approvalGate';
import { submitPurchaseOrderInTx } from '../../services/purchaseOrderSubmit';
import { AIRA_SWITCHES } from '../../services/airaSwitches';
import { DOCUMENT_APPROVAL_ONLY, GUARD_PROBES, NOW_DIRECT_ON_STANDARD, PARITY_TOOLS, SUPER_ADMIN_ONLY, decisionBefore, type GuardWorld, type ParityKind, type ParitySetting } from '../helpers/airaParityMatrix';
import { McpHarness, airaAccountant, airaAdmin, answerOf, inRollback, mcpToken, type McpAnswer, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2601;
const DAY = `${Y}-03-10`;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

const aiRequests = (tx: Tx, requestedBy: string) => tx.approvalRequest.count({ where: { documentType: { startsWith: 'ai_tool:' }, requestedBy } });
const journal = (w: PaymentFlowWorld, amount: number, narration = 'IT-13K1 jurnal') => ({
  date: DAY, narration, items: [{ accountId: w.accounts.expense.id, debit: amount, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: amount }],
});
const purchase = (w: PaymentFlowWorld, rate: number) => ({
  date: DAY, partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13K1 jasa', rate, timbanganDiterima: 1 })],
});

function ran(answer: McpAnswer, status: number | string = 201) {
  expect(answer.isError, answer.text).toBe(false);
  expect(answer.body, answer.text).toMatchObject({ ok: true, status });
  return answer.body.data;
}

/** Every journal of the fixture year balances; returns how many there are. */
async function journals(tx: Tx): Promise<number> {
  const rows = await tx.$queryRaw<{ diff: string }[]>`
    SELECT (SUM(i.debit) - SUM(i.credit))::text AS diff FROM journal_entry_accounts i JOIN journal_entries e ON e.id = i.journal_entry_id
     WHERE e.date >= ${`${Y}-01-01`}::date AND e.date <= ${`${Y}-12-31`}::date GROUP BY e.id`;
  expect(rows.filter((r) => Number(r.diff) !== 0)).toEqual([]);
  return rows.length;
}

/** The same call twice in one request: the refusal of the request, else the first answer that failed, else the first. */
async function sendTwice(token: McpToken, name: string, args: Record<string, unknown>): Promise<McpAnswer> {
  const { body } = await mcp.rpc(token, [1, 2].map((id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })));
  if (!Array.isArray(body)) return { isError: true, body: body.error.data, text: body.error.message };
  const answers = body.map((r) => answerOf(r.result));
  return answers.find((a) => a.isError) ?? answers[0];
}

const REASON = 'IT-13C0 uji kesetaraan';
const setOption = async (admin: Person, key: string, enabled: boolean) => {
  const { status, body } = await mcp.api(admin, 'PUT', `/ai/mcp/switches/${key}`, { enabled, reason: REASON });
  expect(status, JSON.stringify(body)).toBe(200);
};
const GUARDS = Object.entries(AIRA_SWITCHES).filter(([, s]) => s.kind === 'pengaman').map(([key]) => key);

/** Set by the suite: an active AiraRequest rule that sends every request of AIRA to a role nobody has. */
let airaRule = false;

/** One rolled back transaction with every guard option off: never set, or (P12) switched on and off again. */
const run = (toggled: boolean, fn: (tx: Tx) => Promise<void>) => inRollback(state, async (tx) => {
  if (toggled) {
    const admin = await airaAdmin(tx, 'read');
    for (const enabled of [true, false]) for (const key of GUARDS) await setOption(admin, key, enabled);
  }
  expect(await tx.airaSwitch.count()).toBe(toggled ? GUARDS.length : 0);
  if (airaRule) await tx.approvalRule.create({ data: { documentType: 'AiraRequest', minAmount: 0, requiredRole: 'peran-lain' } });
  await fn(tx);
});

d.each([
  ['guard options never set', false, false],
  ['P12: every guard option on, then off again', true, false],
  ['an approval rule for requests of AIRA is active', false, true],
])('Level Langsung works as before step 13 (%s)', (_label, toggled, withRule) => {
  beforeAll(() => { airaRule = withRule; });
  afterAll(() => { airaRule = false; });

  it('P1: every tool x level x group x tool setting x role with/without bypass decides as before', async () => {
    await run(toggled, async (tx) => {
      const people = [await airaAdmin(tx, 'direct'), await airaAccountant(tx, 'direct')];
      const token = await mcpToken(people[0]);
      // Every tool has an uncertain call: only an option that is on may act on it.
      await tx.mcpCallLog.createMany({ data: people.flatMap(({ userId }) => Object.values(PARITY_TOOLS).flat().map((tool) => ({
        tokenId: token.id, actorUserId: userId, tool, risk: 'critical', argsHash: 'x', decision: 'uncertain',
      }))) });
      const wrong: string[] = [];
      let checked = 0;
      for (const setting of [null, 'auto', 'must_approve'] as ParitySetting[]) {
        const all = Object.values(PARITY_TOOLS).flat();
        const byName = new Map(effectiveTools(new Map(setting ? all.map((n) => [n, { tier: setting }]) : [])).map((t) => [t.name, t]));
        for (const kind of Object.keys(PARITY_TOOLS) as ParityKind[]) {
          for (const name of PARITY_TOOLS[kind]) {
            const tool = byName.get(name);
            for (const airaTier of AIRA_TIERS) for (const groupFloor of [false, true]) for (const person of people) {
              const got: { decision: string; keyRequired?: boolean; heldBy?: string } = tool
                ? await decideCall({ tool, pinned: setting !== null }, { id: person.userId, role: person.role, airaTier, groupFloor }, {}) : { decision: 'missing' };
              const nowDirect = NOW_DIRECT_ON_STANDARD.has(name) && airaTier === 'standard' && !groupFloor && setting === null;
              // people[1] is the Accountant: no approval.bypass.
              const ownApproval = DOCUMENT_APPROVAL_ONLY.has(name) && person === people[1] && airaTier !== 'read' && !groupFloor;
              const importRefused = SUPER_ADMIN_ONLY.has(name) && person === people[1];
              const want = importRefused ? 'deny' : nowDirect || ownApproval ? 'execute' : decisionBefore(kind, airaTier, groupFloor, setting);
              checked += 1;
              if (got.decision !== want || got.keyRequired || got.heldBy) wrong.push(`${name} ${airaTier} group=${groupFloor} setting=${setting} ${person.role}: ${JSON.stringify(got)}, was ${want}`);
            }
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(checked).toBe(541 * 3 * 3 * 2 * 2);
    });
  }, 120_000);

  it('P2: an Admin posts, cancels, sets controls and approves in the same call, without a request from AIRA', async () => {
    await run(toggled, async (tx) => {
      const w = await createPaymentFlowWorld(tx, Y);
      await setCutoverDay(tx, `${Y}-01-01`);
      const warehouse = await tx.warehouse.create({ data: { code: `K1-${Date.now()}`, name: 'IT-13K1 gudang' } });
      const asset = (name: string) => tx.account.create({ data: { name: `IT-13K1 ${name}`, accountNumber: `IT-13K1-${name}-${Date.now()}`, accountType: 'ASSET', rootType: 'ASSET' } });
      const [stock, deposit] = [await asset('stok'), await asset('deposito')];
      const item = await tx.inventoryItem.create({ data: { code: `K1-${Date.now()}`, name: 'IT-13K1 barang', unit: 'Kg', isActive: true, accountId: stock.id } });
      const admin = await airaAdmin(tx, 'direct');
      const token = await mcpToken(admin);
      const requests = await tx.approvalRequest.count();
      const before = await journals(tx);

      ran(await mcp.call(token, 'je_create', journal(w, 1_000)));
      ran(await mcp.call(token, 'si_create', { date: DAY, partyId: w.customerA.id, items: [{ itemName: 'IT-13K1 jasa', itemType: 'service', quantity: 1, rate: 50_000 }] }));
      const paid = ran(await mcp.call(token, 'pay_record', { date: DAY, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount: 50_000 }));
      ran(await mcp.call(token, 'gr_create', {
        date: DAY, partyId: w.supplierA.id,
        items: [{ inventoryItemId: item.id, warehouseId: warehouse.id, itemName: item.name, quantity: 10, unit: 'Kg', lockedUnitCost: 1_000 }],
      }));
      expect(await journals(tx)).toBe(before + 4);
      const template = journal(w, 2_000);
      ran(await mcp.call(token, 'rec_create', {
        name: 'IT-13K1 berulang', templateType: 'journal', frequency: 'monthly', nextRunDate: `${Y}-04-10`, templateData: { narration: template.narration, items: template.items },
      }));
      ran(await mcp.call(token, 'coa_set_balance', { id: deposit.id, balance: 7_000 }), 200);
      ran(await mcp.call(token, 'pay_cancel', { id: paid.id, reason: 'IT-13K1 salah catat' }), 200);
      expect(await tx.payment.findUniqueOrThrow({ where: { id: paid.id } })).toMatchObject({ status: 'Cancelled' });
      expect(await tx.approvalRequest.count()).toBe(requests);

      const other = await airaAccountant(tx, 'standard');
      const request = (requestedBy: string) => queueApproval(tx, { documentType: 'PurchaseInvoice', payload: purchase(w, 9_000), amount: 9_000, requestedBy });
      ran(await mcp.call(token, 'appr_approve', { id: (await request(other.userId)).id }), 200);
      ran(await mcp.call(token, 'appr_approve', { id: (await request(admin.userId)).id, notes: 'Disetujui sendiri untuk uji' }), 200);
      expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(2);
      ran(await mcp.call(token, 'period_lock_set', { lockDate: '2001-01-31', reason: 'IT-13K1 uji kunci periode' }), 200);
      expect(await aiRequests(tx, admin.userId)).toBe(0);

      await journals(tx);
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id, w.supplierA.id] });
    });
  }, 170_000);

  it('P2: appr_request_create makes the request without a document id, and for a document the role has no right to', async () => {
    await run(toggled, async (tx) => {
      await createPaymentFlowWorld(tx, Y);
      const { userId, role } = await createCapUser(tx, [], { perms: { approvals: 'edit' } });
      await tx.user.update({ where: { id: userId }, data: { airaEnabled: true, airaTier: 'direct' } });
      const token = await mcpToken({ userId, role });
      const type = await tx.paymentRequestType.create({ data: { code: `P2-${Date.now()}`, name: 'IT-13C1b', kind: 'OTHER' } });
      const own = await tx.paymentRequest.create({ data: { number: `P2-${Date.now()}`, requesterId: userId, typeId: type.id, payeeName: 'IT', purpose: 'IT-13C1b', totalAmount: 5_000_000 } });
      const po = await submitPurchaseOrderInTx(tx, { date: DAY, saveAs: 'draft', items: [{ itemName: 'IT-13C1b', quantity: 9, unit: 'pcs', estimatedRate: 1_000_000 }] }, userId);
      await tx.approvalRequest.updateMany({ where: { status: 'Pending' }, data: { status: 'Rejected' } });
      for (const documentType of ['PaymentRequest', 'PurchaseOrder']) await tx.approvalRule.create({ data: { documentType, minAmount: 1_000_000, requiredRole: role } });

      for (const args of [
        { documentType: 'PurchaseOrder', documentNumber: 'IT-13C1b', amount: 9_000_000 },
        { documentType: 'PurchaseOrder', documentId: po.id, amount: 9_000_000 },
        { documentType: 'PaymentRequest', documentId: own.id, amount: 5_000_000 },
      ]) expect(ran(await mcp.call(token, 'appr_request_create', args))).toMatchObject({ required: true, request: { status: 'Pending', requestedBy: userId } });
    });
  }, 60_000);

  it('P3, P8, P9: an Accountant gets the document request of the route (202), 25 in a row, approvable without the token or AIRA', async () => {
    await run(toggled, async (tx) => {
      const w = await createPaymentFlowWorld(tx, Y);
      const accountant = await airaAccountant(tx, 'direct');
      const token = await mcpToken(accountant);
      const invoice = await salesInvoice(tx, w, { day: DAY, amount: 40_000 });
      const [line] = await tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice!.id } });
      const mine = (documentType: string) => tx.approvalRequest.count({ where: { documentType, requestedBy: accountant.userId } });

      const returned = ran(await mcp.call(token, 'sret_create', { salesInvoiceId: invoice!.id, date: DAY, items: [{ salesInvoiceItemId: line.id, quantity: 1 }] }), 202);
      expect(returned).toMatchObject({ pendingApproval: true, request: { documentType: 'SalesReturn', status: 'Pending' } });
      const ids: string[] = [];
      for (let i = 1; i <= 25; i++) ids.push(ran(await mcp.call(token, 'pi_create', purchase(w, 1_000 + i)), 202).request.id);
      expect([await mine('SalesReturn'), await mine('PurchaseInvoice')]).toEqual([1, 25]);
      expect(await tx.approvalRequest.count({ where: { requestedBy: accountant.userId } })).toBe(26);

      const approver = await airaAdmin(tx, 'read');
      const approve = (id: string) => mcp.api(approver, 'POST', `/approvals/requests/${id}/approve`, {});
      const warnedOf = async (id: string) => (await mcp.api(approver, 'GET', `/approvals/requests/${id}`)).body.originWarnings.map((o: { code: string }) => o.code);
      await tx.mcpToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } });
      expect(await warnedOf(ids[0])).toEqual(['token_dicabut']);
      expect((await approve(ids[0])).body).toMatchObject({ ok: true, status: 'Approved' });
      await tx.aiSetting.updateMany({ data: { agenticEnabled: false } });
      expect(await warnedOf(ids[1])).toEqual(['aira_mati', 'token_dicabut']);
      expect((await approve(ids[1])).body).toMatchObject({ ok: true, status: 'Approved' });
      expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(2);
    });
  }, 170_000);

  it('P4, P5: an old token without a signature runs directly; in a group reads and drafts run, the rest waits', async () => {
    await run(toggled, async (tx) => {
      const w = await createPaymentFlowWorld(tx, Y);
      const admin = await airaAdmin(tx, 'direct');
      const token = await mcpToken(admin);
      await tx.mcpToken.update({ where: { id: token.id }, data: { createdAt: new Date('2026-01-05T00:00:00Z') } });
      ran(await mcp.call(token, 'party_create', { name: 'IT-13K1 token lama', partyType: 'Customer' }));
      ran(await mcp.call(token, 'je_create', journal(w, 1_000)));
      const signed = { uid: admin.userId, ch: 'telegram' as const };
      ran(await mcp.call(token, 'je_create', journal(w, 1_001), signed));

      const group = { ...signed, gf: true };
      ran(await mcp.call(token, 'je_list', {}, group), 200);
      ran(await mcp.call(token, 'appr_request_create', { documentType: 'PurchaseOrder', documentNumber: 'IT-13K1', amount: 1 }, group), 200);
      for (const [name, args] of [['je_create', journal(w, 1_002)], ['party_create', { name: 'IT-13K1 grup', partyType: 'Customer' }]] as const) {
        expect((await mcp.call(token, name, args, group)).body).toMatchObject({ ok: true, status: 'pending_approval', approvalId: expect.any(String), confirm: expect.any(String), message: expect.any(String) });
      }
      expect(await aiRequests(tx, admin.userId)).toBe(2);
      expect(await journals(tx)).toBe(2);
    });
  }, 120_000);

  it('P6, P7: unknown arguments, null, several calls in one request and identical calls all run', async () => {
    await run(toggled, async (tx) => {
      const w = await createPaymentFlowWorld(tx, Y);
      const token = await mcpToken(await airaAdmin(tx, 'direct'));
      ran(await mcp.call(token, 'party_create', { name: 'IT-13K1 bebas', partyType: 'Customer', email: null, tidakDikenal: 'x' }));

      const calls = [1, 2, 3].map((id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'je_create', arguments: journal(w, 1_000 + id) } }));
      const { body } = await mcp.rpc(token, calls);
      expect(body).toHaveLength(3);
      for (const r of body) ran(answerOf(r.result));
      expect(await journals(tx)).toBe(3);

      const [first, second] = [await mcp.call(token, 'je_create', journal(w, 5_000)), await mcp.call(token, 'je_create', journal(w, 5_000))];
      expect(ran(first).id).not.toBe(ran(second).id);
      expect(first.body).not.toHaveProperty('peringatan');
      expect(second.body.peringatan).toContain('Sama persis dengan panggilan pukul');
      expect(await journals(tx)).toBe(5);
    });
  }, 120_000);

  it('P6: compact mode: a key beside `args` that cannot be used is ignored, as before', async () => {
    await run(toggled, async (tx) => {
      const w = await createPaymentFlowWorld(tx, Y);
      const token = await mcpToken(await airaAdmin(tx, 'direct'));
      for (const [i, idempotencyKey] of [null, '', 17, 'k'.repeat(120)].entries()) {
        ran(await mcp.call(token, 'panggil_tool', { tool: 'je_create', args: journal(w, 2_000 + i), idempotencyKey }));
        ran(await mcp.call(token, 'panggil_tool', { tool: 'je_list', args: {}, idempotencyKey }), 200);
      }
      expect(await journals(tx)).toBe(4);
    });
  }, 120_000);

  it('P10, P11: answers keep their shape and no tool is missing from the list', async () => {
    await run(toggled, async (tx) => {
      const w = await createPaymentFlowWorld(tx, Y);
      const admin = await airaAdmin(tx, 'direct');
      const token = await mcpToken(admin);

      const ok = await mcp.call(token, 'je_create', journal(w, 1_000));
      ran(ok);
      expect(JSON.parse(ok.text)).toEqual(ok.body);
      const refused = await mcp.call(token, 'je_create', { ...journal(w, 1_000), items: [{ accountId: w.accounts.expense.id, debit: 5, credit: 0 }] });
      expect(refused.isError).toBe(true);
      expect(refused.body).toMatchObject({ ok: false, status: 400, error: expect.any(String), details: { error: refused.body.error } });
      expect(refused.text).toBe(`Gagal (HTTP 400): ${refused.body.error}`);
      expect((await mcp.call(token, 'je_create', { date: DAY })).body).toMatchObject({ ok: false, error: expect.stringContaining('Argumen wajib belum diisi: narration, items') });

      await tx.party.createMany({ data: Array.from({ length: 210 }, (_v, i) => ({ name: `IT-13K1 daftar ${i}`, partyType: 'Customer' as const, address: 'x'.repeat(600) })) });
      const list = await mcp.call(token, 'party_search', { type: 'Customer', limit: 200 });
      ran(list, 200);
      expect(list.body.truncated).toMatchObject({ shown: expect.any(Number), total: expect.any(Number), notice: expect.stringContaining('Hasil dipotong') });

      expect((await mcp.call(token, 'pratinjau_tool', { tool: 'je_create', args: journal(w, 1_000) })).body).toMatchObject({
        ok: true, tool: 'je_create', judul: expect.any(String), risk: 'critical', tindakan: 'langsung', perlu_konfirmasi: true, konfirmasi: expect.any(String), rincian: expect.any(Array),
      });

      const { body } = await mcp.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const listed = new Set((body.result.tools as { name: string }[]).map((t) => t.name));
      expect(['cari_tool', 'dokumen_tool', 'whoami', 'pratinjau_tool', ...Object.values(PARITY_TOOLS).flat()].filter((n) => !listed.has(n))).toEqual([]);
      const found = (await mcp.call(token, 'cari_tool', { query: 'je_create' })).body;
      expect(found.tools[0]).toMatchObject({ name: 'je_create', risk: 'critical', tier: 'langsung' });
      expect((await mcp.call(token, 'whoami')).body).toMatchObject({
        actor: { id: admin.userId, role: admin.role }, aira: { level: 'direct', level_efektif: 'direct', lantai_grup: false }, identitas_dari: 'aktor_default_token',
      });
    });
  }, 120_000);
});

d('Guard options of the Admin (P12)', () => {
  it('each option works while it is on, and the same call runs before and after', async () => {
    await inRollback(state, async (tx) => {
      const w = await createPaymentFlowWorld(tx, Y);
      const admin = await airaAdmin(tx, 'direct');
      const token = await mcpToken(admin);
      let amount = 6_000;
      const world: GuardWorld = { tx, admin, token, journal: () => journal(w, ++amount) };
      for (const key of GUARDS) {
        const probe = GUARD_PROBES[key];
        await probe.arrange?.(world);
        const send = async () => {
          const { tool, args, group, twice } = await probe.call(world);
          if (twice) return sendTwice(token, tool, args);
          return mcp.call(token, tool, args, group ? { uid: admin.userId, ch: 'telegram', gf: true } : undefined);
        };
        ran(await send(), probe.status);
        await setOption(admin, key, true);
        const posted = await journals(tx);
        expect((await send()).body, key).toMatchObject(probe.on);
        expect(await journals(tx), key).toBe(posted);
        await setOption(admin, key, false);
        ran(await send(), probe.status);
      }
    });
  }, 120_000);
});
