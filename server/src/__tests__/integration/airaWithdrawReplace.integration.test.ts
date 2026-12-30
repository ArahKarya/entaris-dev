/**
 * Taking back, replacing, repeating and expiring requests (plan step 13, PR-13.N2, fixture year 2610),
 * over HTTP to /mcp and through the real /api chain. The races use committed rows on separate
 * connections; every other test runs in one transaction that is rolled back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { expireWaitingRequests } from '../../mcp/requestExpiry';
import { purgeAuditRows } from '../helpers/auditPurge';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPurchaseFlowWorld, invoicePayload, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';
import { COUNT_REASON } from '../helpers/shrinkageFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2610;
const day = (md: string) => `${Y}-${md}`;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

type Args = Record<string, unknown>;
interface World { tx: Tx; w: PurchaseFlowWorld; person: Person; token: McpToken; approver: Person }

const withWorld = (who: (tx: Tx) => Promise<Person>, fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await setCutoverDay(tx, day('01-01'));
  const w = await createPurchaseFlowWorld(tx, Y);
  const person = await who(tx);
  await fn({ tx, w, person, token: await mcpToken(person), approver: await airaAdmin(tx, 'read') });
});
const standard = (tx: Tx) => airaAccountant(tx, 'standard');
const direct = (tx: Tx) => airaAccountant(tx, 'direct');

const decide = (c: World, id: string, action = 'approve', body: Args = {}) => mcp.api(c.approver, 'POST', `/approvals/requests/${id}/${action}`, body);
const statusOf = async (c: World, id: string) => (await c.tx.approvalRequest.findUniqueOrThrow({ where: { id } })).status;
const waiting = (c: World) => c.tx.approvalRequest.count({ where: { requestedBy: c.person.userId, status: 'Pending' } });
const receipts = (c: World) => c.tx.goodsReceipt.count({ where: { partyId: c.w.supplierA.id } });
const receipt = (w: PurchaseFlowWorld, quantity = 100): Args => ({
  date: day('02-01'), partyId: w.supplierA.id,
  items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, quantity, unit: w.item.unit, lockedUnitCost: 5_000 }],
});
const receive = async (c: World, quantity: number, extra: Args = {}) => (await mcp.call(c.token, 'gr_create', { ...receipt(c.w, quantity), ...extra })).body;
const orderLines = (w: PurchaseFlowWorld, quantity = 10): Args => ({
  date: day('02-01'), partyId: w.supplierA.id, items: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity, unit: w.item.unit, estimatedRate: 5_000 }],
});
/** Received goods and the arguments of an Invoice for a part of them. */
async function billable(c: World) {
  const stt = await receiveGoods(c.tx, c.w, { day: day('02-01'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
  return (qty: number): Args => invoicePayload(c.w, { day: day('02-02'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty, rate: 5_000, billingMode: 'partial' }] });
}

d('appr_withdraw', () => {
  it.each([['Standar', standard], ['Langsung', direct]] as const)('takes back an own request at once, once, and nobody can approve it after (%s)', (_l, who) => withWorld(who, async (c) => {
    const bill = await billable(c);
    const { approvalId } = (await mcp.call(c.token, 'pi_create', bill(10))).body;
    expect((await mcp.call(c.token, 'appr_withdraw', { id: approvalId, notes: 'Salah Supplier' })).body).toMatchObject({ ok: true, status: 200, data: { status: 'Withdrawn' } });
    expect(await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: 'Withdrawn', notes: 'Salah Supplier', approvedBy: null, rejectedBy: null });
    expect((await decide(c, approvalId)).body).toMatchObject({ code: 'STALE_STATUS' });
    expect((await mcp.call(c.token, 'appr_withdraw', { id: approvalId })).body).toMatchObject({ ok: false, status: 409, details: { code: 'STALE_STATUS' } });
    expect(await c.tx.purchaseInvoice.count({ where: { partyId: c.w.supplierA.id } })).toBe(0);
    expect(await c.tx.auditLog.findFirstOrThrow({ where: { entityId: approvalId, action: 'APPROVAL_WITHDRAW' } })).toMatchObject({ userId: c.person.userId, via: 'mcp' });
  })(), 90_000);

  it('only the requester does, from the screen as well; not a request already decided', withWorld(standard, async (c) => {
    const { approvalId } = await receive(c, 100);
    const colleague = await airaAdmin(c.tx, 'direct');
    expect((await mcp.call(await mcpToken(colleague), 'appr_withdraw', { id: approvalId })).body).toMatchObject({ ok: false, status: 404 });
    expect((await mcp.api(c.approver, 'POST', `/approvals/requests/${approvalId}/withdraw`)).status).toBe(404);
    expect((await mcp.api(c.person, 'POST', `/approvals/requests/${approvalId}/withdraw`, { notes: 'x'.repeat(501) })).status).toBe(400);
    expect((await mcp.api(c.person, 'POST', `/approvals/requests/${approvalId}/withdraw`)).body).toMatchObject({ ok: true, status: 'Withdrawn' });
    // Without a reason the text of the request stays.
    expect((await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } })).notes).toBeTruthy();

    const other = (await receive(c, 90)).approvalId;
    expect((await decide(c, other)).body).toMatchObject({ ok: true });
    expect((await mcp.api(c.person, 'POST', `/approvals/requests/${other}/withdraw`)).status).toBe(409);
    expect([await statusOf(c, other), await receipts(c)]).toEqual(['Approved', 1]);
  }), 90_000);

  it('gives back what waited: a PO is a plain draft again, a production draft can be changed; a request sent back leaves a later one alone', withWorld(standard, async (c) => {
    await c.tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 0, requiredRole: c.approver.role } });
    const po = (await mcp.call(c.token, 'po_create', { ...orderLines(c.w), saveAs: 'draft' })).body.data;
    const poRow = () => c.tx.purchaseOrder.findUniqueOrThrow({ where: { id: po.id }, select: { status: true, approvalStatus: true, approvalNote: true } });
    const requestOf = async () => {
      expect((await mcp.call(c.token, 'po_submit', { id: po.id })).body).toMatchObject({ ok: true });
      return c.tx.approvalRequest.findFirstOrThrow({ where: { documentId: po.id, status: 'Pending' } });
    };
    const first = await requestOf();
    expect(await poRow()).toMatchObject({ approvalStatus: 'Pending' });
    expect((await mcp.call(c.token, 'appr_withdraw', { id: first.id })).body).toMatchObject({ ok: true });
    expect(await poRow()).toEqual({ status: 'Draft', approvalStatus: null, approvalNote: null });

    const second = await requestOf();
    expect((await decide(c, second.id, 'request-revision', { notes: 'Harga salah' })).body).toMatchObject({ status: 'NeedsRevision' });
    const third = await requestOf();
    expect((await mcp.call(c.token, 'appr_withdraw', { id: second.id })).body).toMatchObject({ ok: true });
    expect([await statusOf(c, third.id), (await poRow()).approvalStatus]).toEqual(['Pending', 'Pending']);

    const request = await c.tx.approvalRequest.create({ data: { documentType: 'ProductionRun', requestedBy: c.person.userId, payload: {} } });
    const draft = await c.tx.productionRunDraft.create({
      data: { draftNumber: 'IT-13N2', date: new Date(day('02-01')), payload: {}, status: 'PendingApproval', createdById: c.person.userId, approvalRequestId: request.id },
    });
    expect((await mcp.call(c.token, 'appr_withdraw', { id: request.id, notes: 'Berat salah' })).body).toMatchObject({ ok: true });
    expect(await c.tx.productionRunDraft.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: 'Draft', approvalRequestId: null, lastError: 'Pengajuan ditarik: Berat salah' });
  }), 90_000);
});

d('A PO with an earlier request made by hand', () => {
  const rules = async (c: World, director: string) => {
    await c.tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 0, requiredRole: c.approver.role } });
    await c.tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 100_000_000, requiredRole: director } });
  };
  const draftPo = async (c: World) => (await mcp.call(c.token, 'po_create', { ...orderLines(c.w), saveAs: 'draft' })).body.data.id as string;
  const byHand = async (c: World, token: McpToken, id: string) => (await mcp.call(token, 'appr_request_create', { documentType: 'PurchaseOrder', documentId: id, amount: 50_000 })).body.data.request.id as string;
  const submit = async (c: World, id: string) => {
    expect((await mcp.call(c.token, 'po_submit', { id })).body).toMatchObject({ ok: true });
    const open = await c.tx.approvalRequest.findMany({ where: { documentId: id, status: 'Pending' } });
    expect(open).toHaveLength(1);
    return open[0];
  };
  const poOf = (c: World, id: string) => c.tx.purchaseOrder.findUniqueOrThrow({ where: { id }, select: { status: true, approvalStatus: true } });

  it('submitting closes it; withdrawing it never unlocks a PO that waits, and a larger PO needs its own approver', withWorld(standard, async (c) => {
    const director = await airaAdmin(c.tx, 'read');
    await rules(c, director.role);
    const id = await draftPo(c);
    const [mine, theirs] = [await byHand(c, c.token, id), await c.tx.approvalRequest.create({ data: { documentType: 'PurchaseOrder', documentId: id, amount: 50_000, requestedBy: director.userId } })];
    const request = await submit(c, id);
    expect([await statusOf(c, mine), await statusOf(c, theirs.id)]).toEqual(['Withdrawn', 'Withdrawn']);
    expect((await mcp.call(c.token, 'appr_withdraw', { id: mine })).body).toMatchObject({ ok: false, status: 409 });
    expect(await poOf(c, id)).toEqual({ status: 'Draft', approvalStatus: 'Pending' });
    // A second submit is refused and closes nothing.
    expect((await mcp.call(c.token, 'po_submit', { id })).body).toMatchObject({ ok: false });

    // One that got in beside it (from before this rule): the PO keeps waiting for the other.
    const beside = await c.tx.approvalRequest.create({ data: { documentType: 'PurchaseOrder', documentId: id, amount: 50_000, requestedBy: c.person.userId } });
    expect((await mcp.call(c.token, 'appr_withdraw', { id: beside.id })).body).toMatchObject({ ok: true });
    expect(await poOf(c, id)).toEqual({ status: 'Draft', approvalStatus: 'Pending' });
    expect((await mcp.call(c.token, 'po_update', { id, ...orderLines(c.w, 100_000) })).body).toMatchObject({ ok: false });

    // The last one gives it back, and the larger PO asks for the director.
    expect((await mcp.call(c.token, 'appr_withdraw', { id: request.id })).body).toMatchObject({ ok: true });
    expect(await poOf(c, id)).toEqual({ status: 'Draft', approvalStatus: null });
    expect((await mcp.call(c.token, 'po_update', { id, ...orderLines(c.w, 100_000) })).body).toMatchObject({ ok: true });
    expect(await submit(c, id)).toMatchObject({ requiredRole: director.role });
    expect((await decide(c, request.id)).body).toMatchObject({ code: 'STALE_STATUS' });
    expect(await poOf(c, id)).toEqual({ status: 'Draft', approvalStatus: 'Pending' });
  }), 90_000);

  it('can be withdrawn while the PO is a plain draft', withWorld(standard, async (c) => {
    await rules(c, c.approver.role);
    const id = await draftPo(c);
    expect((await mcp.call(c.token, 'appr_withdraw', { id: await byHand(c, c.token, id) })).body).toMatchObject({ ok: true });
    expect(await poOf(c, id)).toEqual({ status: 'Draft', approvalStatus: null });
  }), 60_000);
});

d('menggantikan', () => {
  it('closes the old request and makes the new one together; the chain never leaves two', withWorld(standard, async (c) => {
    const first = (await receive(c, 100)).approvalId;
    const answer = await receive(c, 90, { menggantikan: first });
    expect(answer).toMatchObject({ ok: true, status: 'pending_approval', menggantikan: first });
    expect(answer.approvalId).not.toBe(first);
    expect([await statusOf(c, first), await waiting(c)]).toEqual(['Withdrawn', 1]);
    const { payload } = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: answer.approvalId } });
    expect((payload as any).args).toEqual(receipt(c.w, 90));

    // Sent again without its key: the replacement answers. Other figures for the same old one: refused.
    expect(await receive(c, 90, { menggantikan: first })).toMatchObject({ ok: true, approvalId: answer.approvalId, sudah_diajukan: true });
    expect(await receive(c, 80, { menggantikan: first })).toMatchObject({ ok: false, code: 'APPROVAL_NOT_REPLACEABLE' });
    expect(await waiting(c)).toBe(1);
    // The unwrapped form of the compact mode.
    const third = (await mcp.call(c.token, 'panggil_tool', { tool: 'gr_create', args: receipt(c.w, 80), menggantikan: answer.approvalId })).body;
    expect([await waiting(c), await statusOf(c, answer.approvalId)]).toEqual([1, 'Withdrawn']);

    expect((await decide(c, third.approvalId)).body).toMatchObject({ ok: true });
    expect(await receive(c, 70, { menggantikan: third.approvalId })).toMatchObject({ ok: false, code: 'APPROVAL_NOT_REPLACEABLE' });
    expect([await receipts(c), await waiting(c)]).toEqual([1, 0]);
    await assertLedgerInvariant(c.tx, [c.w.item.id]);
    await assertReportsAgree(c.tx, { day: day('12-31'), fyStart: day('01-01'), agingParties: [c.w.supplierA.id] });
  }), 120_000);

  it('the key of a replaced request sends the agent to the replacement, not to a third request; one plainly withdrawn may be made again', withWorld(standard, async (c) => {
    const first = (await receive(c, 100, { idempotencyKey: 'r1' })).approvalId;
    const second = (await receive(c, 90, { idempotencyKey: 'r2', menggantikan: first })).approvalId;
    const old = await receive(c, 100, { idempotencyKey: 'r1' });
    expect(old).toMatchObject({ replayed: true, approvalId: first, status_pengajuan: 'Withdrawn', message: expect.stringMatching(/digantikan.*appr_requests_list.*mine: true.*[Jj]angan mengirim/) });
    expect(old.message).not.toMatch(/idempotencyKey baru|tidak ada yang dijalankan/);

    expect((await mcp.call(c.token, 'appr_withdraw', { id: second, notes: 'Batal' })).body).toMatchObject({ ok: true });
    expect(await receive(c, 90, { idempotencyKey: 'r2' })).toMatchObject({ replayed: true, status_pengajuan: 'Withdrawn', alasan: 'Batal', message: expect.stringContaining('idempotencyKey baru') });
    expect(await waiting(c)).toBe(0);
  }), 90_000);

  it('a request of someone else or an unusable id: nothing is made; null counts as left out', withWorld(standard, async (c) => {
    const colleague = await airaAccountant(c.tx, 'standard');
    const theirs = (await mcp.call(await mcpToken(colleague), 'gr_create', receipt(c.w, 50))).body.approvalId;
    expect(await receive(c, 100, { menggantikan: theirs })).toMatchObject({ ok: false, error: 'Pengajuan tidak ditemukan.' });
    expect(await receive(c, 100, { menggantikan: 'STT-0001' })).toMatchObject({ ok: false, error: expect.stringContaining('approvalId') });
    expect([await statusOf(c, theirs), await waiting(c)]).toEqual(['Pending', 0]);
    expect(await receive(c, 100, { menggantikan: null })).toMatchObject({ ok: true, status: 'pending_approval' });
  }), 60_000);

  it.each([['Standar', standard], ['Langsung', direct]] as const)('an approval of a document is replaced in the transaction of its route; a refused call leaves the old one (%s)', (_l, who) => withWorld(who, async (c) => {
    const bill = await billable(c);
    const first = (await mcp.call(c.token, 'pi_create', bill(10))).body.approvalId;
    const refused = await mcp.call(c.token, 'pi_create', { ...bill(10), items: [], menggantikan: first });
    expect(refused.body.ok).toBe(false);
    expect(await statusOf(c, first)).toBe('Pending');
    const second = (await mcp.call(c.token, 'pi_create', { ...bill(20), menggantikan: first })).body;
    expect(second).toMatchObject({ ok: true, status: 202, diteruskan_ke_persetujuan: true, menggantikan: first });
    expect([await statusOf(c, first), await waiting(c)]).toEqual(['Withdrawn', 1]);

    // A document takes one waiting change at a time; its replacement does not run into the old one.
    expect((await decide(c, second.approvalId)).body).toMatchObject({ ok: true });
    const invoice = await c.tx.purchaseInvoice.findFirstOrThrow({ where: { partyId: c.w.supplierA.id }, include: { items: true } });
    const revise = (newRate: number, extra: Args = {}) => mcp.call(c.token, 'pi_revise_price', { id: invoice.id, reason: 'IT harga berubah', lines: [{ itemId: invoice.items[0].id, newRate }], ...extra });
    const change = (await revise(5_100)).body;
    expect(change, JSON.stringify(change)).toMatchObject({ ok: true, status: 202 });
    expect((await revise(5_200)).body).toMatchObject({ ok: false, status: 409 });
    expect((await revise(5_200, { menggantikan: change.approvalId })).body).toMatchObject({ ok: true, status: 202 });
    expect([await statusOf(c, change.approvalId), await waiting(c)]).toEqual(['Withdrawn', 1]);
  })(), 120_000);

  it('level Langsung without a request: the old one closes before the call runs, and a refusal says so', withWorld((tx) => airaAdmin(tx, 'standard'), async (c) => {
    const first = (await receive(c, 100)).approvalId;
    await c.tx.user.update({ where: { id: c.person.userId }, data: { airaTier: 'direct' } });
    await c.tx.party.update({ where: { id: c.w.supplierA.id }, data: { isActive: false } });
    const refused = await mcp.call(c.token, 'gr_create', { ...receipt(c.w, 90), menggantikan: first });
    expect(refused.body).toMatchObject({ ok: false, status: 400, menggantikan: first, petunjuk: expect.stringContaining('sudah ditarik') });
    expect(refused.text).toContain('sudah ditarik');
    expect(await statusOf(c, first)).toBe('Withdrawn');
    await c.tx.party.update({ where: { id: c.w.supplierA.id }, data: { isActive: true } });
    expect(await receive(c, 90, { menggantikan: first })).toMatchObject({ ok: true, status: 201, menggantikan: first });
    expect([await receipts(c), await waiting(c)]).toEqual([1, 0]);
    // Its replacement was recorded: a second one would record it twice.
    expect(await receive(c, 91, { menggantikan: first })).toMatchObject({ ok: false, code: 'APPROVAL_NOT_REPLACEABLE' });
    await c.tx.user.update({ where: { id: c.person.userId }, data: { airaTier: 'standard' } });
    expect(await receive(c, 92, { menggantikan: first })).toMatchObject({ ok: false, code: 'APPROVAL_NOT_REPLACEABLE' });
    expect([await receipts(c), await waiting(c)]).toEqual([1, 0]);
  }), 90_000);

  it('level Langsung, outcome unknown: the old request counts as replaced; the same call again finds its result', withWorld((tx) => airaAdmin(tx, 'standard'), async (c) => {
    const first = (await receive(c, 100)).approvalId;
    await c.tx.user.update({ where: { id: c.person.userId }, data: { airaTier: 'direct' } });
    mcp.fault = { kind: 'lost', path: '/goods-receipts' };
    expect(await receive(c, 90, { menggantikan: first, idempotencyKey: 'u1' })).toMatchObject({ ok: false, needs_check: true });
    expect(await receive(c, 91, { menggantikan: first, idempotencyKey: 'u2' })).toMatchObject({ ok: false, code: 'APPROVAL_NOT_REPLACEABLE' });
    for (let i = 0; i < 2; i++) expect(await receive(c, 90, { menggantikan: first, idempotencyKey: 'u1' })).toMatchObject({ ok: true, replayed: true, menggantikan: first });
    expect([await receipts(c), await statusOf(c, first)]).toEqual([1, 'Withdrawn']);
  }), 90_000);

  it('added to a key that was used before: the first call takes the place, or nothing changes and the answer says so', withWorld(standard, async (c) => {
    const wrong = (await receive(c, 100)).approvalId;
    const right = (await receive(c, 90, { idempotencyKey: 'k2' })).approvalId;
    for (let i = 0; i < 2; i++) {
      expect(await receive(c, 90, { idempotencyKey: 'k2', menggantikan: wrong })).toMatchObject({ ok: true, replayed: true, approvalId: right, menggantikan: wrong });
      expect([await statusOf(c, wrong), await statusOf(c, right), await waiting(c)]).toEqual(['Withdrawn', 'Pending', 1]);
    }
    expect(await receive(c, 90, { idempotencyKey: 'k2' })).toMatchObject({ ok: true, replayed: true, approvalId: right });

    // Itself, and one that was approved meanwhile.
    const alone = (await receive(c, 80, { idempotencyKey: 'k3' })).approvalId;
    expect(await receive(c, 80, { idempotencyKey: 'k3', menggantikan: alone })).toMatchObject({ ok: false, code: 'APPROVAL_NOT_REPLACEABLE', approvalId: alone });
    expect((await decide(c, right)).body).toMatchObject({ ok: true });
    expect(await receive(c, 80, { idempotencyKey: 'k3', menggantikan: right })).toMatchObject({ ok: false, code: 'APPROVAL_NOT_REPLACEABLE', error: expect.stringContaining(alone) });
    expect(await statusOf(c, alone)).toBe('Pending');
    // The first call was withdrawn: it replaces nothing.
    const other = (await receive(c, 70)).approvalId;
    expect((await mcp.call(c.token, 'appr_withdraw', { id: alone })).body).toMatchObject({ ok: true });
    expect(await receive(c, 80, { idempotencyKey: 'k3', menggantikan: other })).toMatchObject({ ok: false, code: 'APPROVAL_NOT_REPLACEABLE' });
    expect(await statusOf(c, other)).toBe('Pending');
  }), 120_000);

  it.each([['Standar', standard], ['Langsung', direct]] as const)('not on a tool about requests: the one sent back can still be submitted again (%s)', (_l, who) => withWorld(who, async (c) => {
    const bill = await billable(c);
    const { approvalId } = (await mcp.call(c.token, 'pi_create', bill(10))).body;
    expect((await decide(c, approvalId, 'request-revision', { notes: 'Jumlah salah' })).body).toMatchObject({ status: 'NeedsRevision' });
    const again = (extra: Args) => mcp.call(c.token, 'appr_resubmit', { id: approvalId, payload: bill(20), ...extra });
    expect((await again({ menggantikan: approvalId })).body).toMatchObject({ ok: false, error: expect.stringContaining('tidak menerima menggantikan') });
    expect(await statusOf(c, approvalId)).toBe('NeedsRevision');
    expect((await again({ menggantikan: null })).body).toMatchObject({ ok: true });
    expect(await statusOf(c, approvalId)).toBe('Pending');
  })(), 90_000);
});

d('The same request twice', () => {
  it('is answered with the first one; twins on purpose, other figures and later ones are their own', withWorld(standard, async (c) => {
    const first = await receive(c, 100, { idempotencyKey: 'a' });
    expect(first).not.toHaveProperty('sudah_diajukan');
    expect(first.berlaku_sampai).toEqual(expect.any(String));
    for (const extra of [{}, { idempotencyKey: 'b' }]) {
      expect(await receive(c, 100, extra)).toMatchObject({
        ok: true, status: 'pending_approval', approvalId: first.approvalId, sudah_diajukan: true, message: expect.stringContaining('memangKembar'),
        langkah_berikutnya: [{ tool: 'appr_request_get', args: { id: first.approvalId } }],
      });
    }
    expect(await waiting(c)).toBe(1);
    expect((await receive(c, 100, { memangKembar: true })).approvalId).not.toBe(first.approvalId);
    expect(await receive(c, 101)).not.toHaveProperty('sudah_diajukan');
    expect(await waiting(c)).toBe(3);

    const { createdAt } = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: first.approvalId } });
    await c.tx.approvalRequest.updateMany({ where: { requestedBy: c.person.userId }, data: { createdAt: new Date(createdAt.getTime() - 11 * 60_000) } });
    const later = await receive(c, 100);
    expect(later).not.toHaveProperty('sudah_diajukan');
    // Both twins on purpose can be approved.
    for (const id of [first.approvalId, later.approvalId]) expect((await decide(c, id)).body).toMatchObject({ ok: true });
    expect(await receipts(c)).toBe(2);
  }), 120_000);

  it('after an approval a new one waits, with a warning; a rejected or withdrawn one never answers', withWorld(standard, async (c) => {
    const ids = [(await receive(c, 100)).approvalId];
    expect((await decide(c, ids[0], 'reject', { notes: 'Tidak' })).body).toMatchObject({ ok: true });
    const again = await receive(c, 100);
    expect(again.approvalId).not.toBe(ids[0]);
    expect(again).not.toHaveProperty('peringatan');
    expect((await decide(c, again.approvalId)).body).toMatchObject({ ok: true });
    const third = await receive(c, 100);
    expect(third).toMatchObject({ status: 'pending_approval', peringatan: expect.stringContaining('sudah disetujui') });
    expect(third.approvalId).not.toBe(again.approvalId);
  }), 90_000);

  it('an unmarked request does not answer for one an option of the Admin leaves to people', withWorld(standard, async (c) => {
    const first = (await receive(c, 100)).approvalId;
    await c.tx.airaSwitch.create({ data: { key: 'tahan_sesudah_tak_pasti', kind: 'pengaman', enabled: true } });
    await c.tx.mcpCallLog.create({ data: { tokenId: c.token.id, actorUserId: c.person.userId, tool: 'gr_create', risk: 'critical', argsHash: 'panggilan lain', decision: 'uncertain' } });
    const held = await receive(c, 100);
    expect(held).toMatchObject({ status: 'pending_approval', ditahan_oleh: 'tahan_sesudah_tak_pasti' });
    expect(held.approvalId).not.toBe(first);
    expect(await receive(c, 100)).toMatchObject({ approvalId: held.approvalId, ditahan_oleh: 'tahan_sesudah_tak_pasti' });
  }), 60_000);
});

d('An identical request that nobody can approve any more', () => {
  const guard = (c: World) => c.tx.airaSwitch.create({ data: { key: 'tahan_antrean_dicabut', kind: 'pengaman', enabled: true } });
  const revoke = async (c: World) => expect((await mcp.api(c.approver, 'POST', `/ai/mcp/tokens/${c.token.id}/revoke`)).status).toBe(200);

  it('does not answer for a call through a new token, which waits on its own with a warning', withWorld(standard, async (c) => {
    await guard(c);
    const held = (await receive(c, 100)).approvalId;
    await revoke(c);
    expect((await decide(c, held)).body).toMatchObject({ code: 'AIRA_REQUEST_HELD' });
    const renewed = { ...c, token: await mcpToken(c.person) };
    const mine = await receive(renewed, 100);
    expect(mine).toMatchObject({ ok: true, status: 'pending_approval', peringatan: expect.stringContaining(held) });
    expect(mine).not.toHaveProperty('sudah_diajukan');
    expect(mine.approvalId).not.toBe(held);
    // The new one answers for the next repeat, and is the one that can be approved.
    expect(await receive(renewed, 100)).toMatchObject({ approvalId: mine.approvalId, sudah_diajukan: true });
    expect((await decide(c, mine.approvalId)).body).toMatchObject({ ok: true });
    expect(await receipts(c)).toBe(1);
  }), 90_000);

  it('still answers when it already ran, and says so: the same goods are not received twice', withWorld(standard, async (c) => {
    await guard(c);
    const ranOnce = (await receive(c, 100)).approvalId;
    mcp.fault = { kind: 'lost', path: '/goods-receipts' };
    expect((await decide(c, ranOnce)).body).toMatchObject({ code: 'AIRA_NEEDS_CHECK' });
    expect((await decide(c, ranOnce, 'resolve-check', { outcome: 'belum_tercatat' })).body).toMatchObject({ status: 'Pending' });
    await revoke(c);
    const renewed = { ...c, token: await mcpToken(c.person) };
    const mine = await receive(renewed, 100);
    expect(mine).toMatchObject({ approvalId: ranOnce, sudah_diajukan: true, message: expect.stringContaining('sudah dijalankan dan tercatat') });
    expect(mine.message).not.toContain('belum selesai');
    expect(mine).not.toHaveProperty('peringatan');
    expect([await waiting(c), await receipts(c)]).toEqual([1, 1]);
    // A second receipt on purpose is still possible.
    expect((await receive(renewed, 100, { memangKembar: true })).approvalId).not.toBe(ranOnce);
  }), 90_000);

  it('still answers when it already ran and its value moved since; one that never ran does not', withWorld(standard, async (c) => {
    const { tx, w } = c;
    await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 100, avg: 5_000, date: day('01-05'), userId: w.userId });
    const ask = async (quantity: number) => (await mcp.call(c.token, 'inv_mov_create', { itemId: w.item.id, warehouseId: w.warehouse.id, movementType: 'AdjustmentOut', quantity, date: day('02-01') })).body;
    const [ran, neverRan] = [await ask(10), await ask(20)];
    mcp.fault = { kind: 'lost', path: '/inventory/movements' };
    expect((await decide(c, ran.approvalId)).body).toMatchObject({ code: 'AIRA_NEEDS_CHECK' });
    expect((await decide(c, ran.approvalId, 'resolve-check', { outcome: 'belum_tercatat' })).body).toMatchObject({ status: 'Pending' });
    await receiveGoods(tx, w, { day: day('01-20'), lines: [{ qty: 100, lockedUnitCost: 9_000 }] });

    expect(await ask(10)).toMatchObject({ approvalId: ran.approvalId, sudah_diajukan: true, message: expect.stringContaining('sudah dijalankan') });
    const again = await ask(20);
    expect(again).not.toHaveProperty('sudah_diajukan');
    expect(again.approvalId).not.toBe(neverRan.approvalId);
    expect(await tx.stockMovement.count({ where: { itemId: w.item.id, movementType: 'AdjustmentOut' } })).toBe(1);
  }), 90_000);

  it('still answers while it can be approved: with the option off a revoked token is only a warning', withWorld(standard, async (c) => {
    const first = (await receive(c, 100)).approvalId;
    await revoke(c);
    expect(await receive({ ...c, token: await mcpToken(c.person) }, 100)).toMatchObject({ approvalId: first, sudah_diajukan: true });
  }), 60_000);
});

d('Expiry after 7 days', () => {
  const later = (iso: string, hours: number) => new Date(new Date(iso).getTime() + hours * 3_600_000);
  const endOf = async (c: World, id: string) => ((await c.tx.approvalRequest.findUniqueOrThrow({ where: { id } })).payload as { expiresAt: string }).expiresAt;
  const notices = (c: World) => c.tx.notification.findMany({ where: { userId: c.person.userId, type: 'approval_expired' } });

  it('closes what nobody decided and tells the requester; not an approval of a document, nor a request from before the rule', withWorld(standard, async (c) => {
    const bill = await billable(c);
    const { approvalId, berlaku_sampai } = await receive(c, 100);
    const { createdAt } = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } });
    expect(Math.abs(new Date(berlaku_sampai).getTime() - later(createdAt.toISOString(), 7 * 24).getTime())).toBeLessThan(60_000);
    const document = (await mcp.call(c.token, 'pi_create', bill(10))).body.approvalId;
    const old = await c.tx.approvalRequest.create({
      data: { documentType: 'ai_tool:gr_create', requestedBy: c.person.userId, createdAt: new Date('2026-01-01'), payload: { tool: 'gr_create', args: receipt(c.w, 5), tokenName: 'token lama' } as never },
    });

    await expireWaitingRequests(later(berlaku_sampai, -1));
    expect(await statusOf(c, approvalId)).toBe('Pending');
    for (let i = 0; i < 2; i++) await expireWaitingRequests(later(berlaku_sampai, 1));
    expect([await statusOf(c, approvalId), await statusOf(c, document), await statusOf(c, old.id)]).toEqual(['Expired', 'Pending', 'Pending']);
    expect(await notices(c)).toMatchObject([{ title: 'Permintaan AIRA kedaluwarsa', message: expect.stringContaining('gr_create'), metadata: { requestId: approvalId } }]);

    expect((await decide(c, approvalId)).body).toMatchObject({ code: 'STALE_STATUS' });
    expect((await decide(c, old.id)).body).toMatchObject({ ok: true });
    // Nothing waits any more, so it can be asked for again in its place.
    expect(await receive(c, 100, { menggantikan: approvalId })).toMatchObject({ ok: true, status: 'pending_approval' });
  }), 90_000);

  it('nobody approves it after its time, also before the job came by', withWorld(standard, async (c) => {
    const { approvalId } = await receive(c, 100);
    const request = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } });
    await c.tx.approvalRequest.update({ where: { id: approvalId }, data: { payload: { ...(request.payload as object), expiresAt: later(new Date().toISOString(), -1).toISOString() } } });
    expect(await decide(c, approvalId)).toMatchObject({ status: 409, body: { code: 'STALE_STATUS', error: expect.stringContaining('kedaluwarsa') } });
    expect([await statusOf(c, approvalId), await receipts(c)]).toEqual(['Expired', 0]);
    expect(await notices(c)).toHaveLength(1);
  }), 60_000);

  it('an approval that failed starts the 7 days again', withWorld(standard, async (c) => {
    const { approvalId } = await receive(c, 100);
    const request = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } });
    const soon = later(new Date().toISOString(), 1).toISOString();
    await c.tx.approvalRequest.update({ where: { id: approvalId }, data: { payload: { ...(request.payload as object), expiresAt: soon } } });
    await c.tx.party.update({ where: { id: c.w.supplierA.id }, data: { isActive: false } });
    expect((await decide(c, approvalId)).status).toBe(400);
    const end = await endOf(c, approvalId);
    await expireWaitingRequests(later(end, -1));
    expect(await statusOf(c, approvalId)).toBe('Pending');
    expect(later(end, 0).getTime()).toBeGreaterThan(later(soon, 6 * 24).getTime());
    await expireWaitingRequests(later(end, 1));
    expect(await statusOf(c, approvalId)).toBe('Expired');
  }), 60_000);
});

d('Revoking a token', () => {
  it('leaves its requests waiting, or rejects all of them, of every type, and only those', withWorld(standard, async (c) => {
    const bill = await billable(c);
    const other = await mcpToken(c.person);
    const queued = (await receive(c, 100)).approvalId;
    const document = (await mcp.call(c.token, 'pi_create', bill(10))).body.approvalId;
    const elsewhere = (await mcp.call(other, 'gr_create', receipt(c.w, 70))).body.approvalId;
    const listed = async () => (await mcp.api(c.approver, 'GET', '/ai/mcp/tokens')).body.find((t: { id: string }) => t.id === c.token.id);
    expect(await listed()).toMatchObject({ waitingRequests: 2 });

    const plain = await mcp.api(c.approver, 'POST', `/ai/mcp/tokens/${other.id}/revoke`);
    expect(plain).toMatchObject({ status: 200, body: { status: 'revoked' } });
    expect(plain.body).not.toHaveProperty('requests');
    const revoked = await mcp.api(c.approver, 'POST', `/ai/mcp/tokens/${c.token.id}/revoke`, { rejectRequests: true });
    expect(revoked).toMatchObject({ status: 200, body: { status: 'revoked', requests: { rejected: 2, failed: [] } } });
    expect([await statusOf(c, queued), await statusOf(c, document), await statusOf(c, elsewhere)]).toEqual(['Rejected', 'Rejected', 'Pending']);
    expect(await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: document } })).toMatchObject({ rejectedBy: c.approver.userId, notes: expect.stringContaining('dicabut') });
    expect(await listed()).toMatchObject({ waitingRequests: 0 });
  }), 90_000);

  it('by someone who may not reject them: revoked all the same, and the answer names what still waits', withWorld(standard, async (c) => {
    const id = (await receive(c, 100)).approvalId;
    // The requester is no super-admin, so may not decide their own request.
    const res = await mcp.api(c.person, 'POST', `/ai/mcp/tokens/${c.token.id}/revoke`, { rejectRequests: true });
    expect(res.body).toMatchObject({ status: 'revoked', requests: { rejected: 0, failed: [{ id }] } });
    expect(await statusOf(c, id)).toBe('Pending');
  }), 60_000);
});

d('A stock count that went stale while it waited', () => {
  it('says which line, from what to what, to the approver and to the agent', withWorld(standard, async (c) => {
    const { tx, w } = c;
    await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 100, avg: 5_000, date: day('01-05'), userId: w.userId });
    const { approvalId } = (await mcp.call(c.token, 'opn_create', { date: day('02-10'), warehouseId: w.warehouse.id, items: [{ itemId: w.item.id, actualStock: 95, expectedSystemStock: 100, reason: COUNT_REASON }] })).body;
    await receiveGoods(tx, w, { day: day('02-05'), lines: [{ qty: 20, lockedUnitCost: 5_000 }] });
    const res = await decide(c, approvalId);
    expect(res.body.error).toContain(`${w.item.name}: 100 menjadi 120`);
    const read = await mcp.call(c.token, 'appr_request_get', { id: approvalId });
    expect(read.body.data).toMatchObject({ status: 'Pending', payload: { lastError: expect.stringContaining(`${w.item.name}: 100 menjadi 120`) } });
    expect(read.body.langkah_berikutnya).toMatchObject([{ untuk: expect.stringContaining('menggantikan') }]);
  }), 60_000);
});

d('Races on separate connections', () => {
  /** Committed people, tokens and a party; everything is deleted after. */
  async function committed(fn: (c: { db: PrismaClient; person: Person; token: McpToken; approver: Person; partyId: string }) => Promise<void>) {
    const db = state.real!;
    const setting = await db.aiSetting.findFirst();
    if (!setting) await db.aiSetting.create({ data: { agenticEnabled: true } });
    else await db.aiSetting.update({ where: { id: setting.id }, data: { agenticEnabled: true } });
    const person = await airaAdmin(db as unknown as Tx, 'standard');
    const approver = await airaAdmin(db as unknown as Tx, 'read');
    const token = await mcpToken(person);
    const party = await db.party.create({ data: { name: `IT-13N2 ${Date.now()}`, partyType: 'Customer', phone: '0' } });
    const users = [person.userId, approver.userId];
    try {
      await fn({ db, person, token, approver, partyId: party.id });
    } finally {
      await db.approvalRequest.deleteMany({ where: { requestedBy: { in: users } } });
      await db.idempotencyKey.deleteMany({ where: { userId: { in: users } } });
      await db.mcpToken.deleteMany({ where: { id: token.id } });
      // Every active super-admin of the database was told about these requests.
      await db.notification.deleteMany({ where: { metadata: { path: ['requestedBy'], equals: person.userId } } });
      await db.notification.deleteMany({ where: { OR: [{ userId: { in: users } }, { metadata: { path: ['burstOf'], equals: person.userId } }] } });
      for (const userId of users) await purgeAuditRows(db, { userId });
      await db.party.delete({ where: { id: party.id } });
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.role.deleteMany({ where: { key: { in: [person.role, approver.role] } } });
      if (setting) await db.aiSetting.update({ where: { id: setting.id }, data: { agenticEnabled: setting.agenticEnabled } });
      else await db.aiSetting.deleteMany();
    }
  }

  it('withdraw against approve: exactly one wins, for the AIRA queue and for an approval of a document', () => committed(async ({ db, person, token, approver, partyId }) => {
    const won: string[] = [];
    for (let round = 1; round <= 6; round++) {
      const phone = `08${round}`;
      const queued = (await mcp.call(token, 'party_update', { id: partyId, phone })).body.approvalId;
      const document = (await db.approvalRequest.create({ data: { documentType: 'PurchaseInvoice', requestedBy: person.userId } })).id;
      for (const id of [queued, document]) {
        const approve = () => mcp.api(approver, 'POST', `/approvals/requests/${id}/approve`, {});
        const withdraw = () => mcp.api(person, 'POST', `/approvals/requests/${id}/withdraw`);
        const [a, w] = round % 2 ? await Promise.all([approve(), withdraw()]) : (await Promise.all([withdraw(), approve()])).reverse();
        expect([a.body.ok === true, w.body.ok === true].filter(Boolean), JSON.stringify([a.body, w.body])).toHaveLength(1);
        const { status } = await db.approvalRequest.findUniqueOrThrow({ where: { id } });
        expect(status).toBe(a.body.ok ? 'Approved' : 'Withdrawn');
        won.push(status);
        if (id === queued) expect((await db.party.findUniqueOrThrow({ where: { id: partyId } })).phone === phone).toBe(a.body.ok === true);
      }
    }
    expect(won).toHaveLength(12);
  }), 120_000);

  it('two replacements of one request, and a replacement against an approval, leave at most one that can take effect', () => committed(async ({ db, person, token, approver, partyId }) => {
    const ask = async (phone: string, extra: Args = {}) => (await mcp.call(token, 'party_update', { id: partyId, phone, ...extra })).body;
    const pending = () => db.approvalRequest.findMany({ where: { requestedBy: person.userId, status: 'Pending' } });
    let current = (await ask('1')).approvalId;
    for (const round of [1, 2, 3]) {
      const answers = await Promise.all(['a', 'b', 'c'].map((x) => ask(`${round}${x}`, { menggantikan: current })));
      expect(answers.filter((x) => x.ok), JSON.stringify(answers)).toHaveLength(1);
      const left = await pending();
      expect(left).toHaveLength(1);
      current = left[0].id;
    }
    const [replaced, approved] = await Promise.all([ask('9', { menggantikan: current }), mcp.api(approver, 'POST', `/approvals/requests/${current}/approve`, {})]);
    expect([replaced.ok === true, approved.body.ok === true].filter(Boolean)).toHaveLength(1);
    expect(await pending()).toHaveLength(replaced.ok ? 1 : 0);
  }), 120_000);

  it('the same request four times at once is one request', () => committed(async ({ db, person, token, partyId }) => {
    const answers = await Promise.all([1, 2, 3, 4].map(() => mcp.call(token, 'party_update', { id: partyId, phone: '7' })));
    expect(new Set(answers.map((a) => a.body.approvalId)).size, JSON.stringify(answers.map((a) => a.body))).toBe(1);
    expect(await db.approvalRequest.count({ where: { requestedBy: person.userId } })).toBe(1);
  }), 60_000);
});
