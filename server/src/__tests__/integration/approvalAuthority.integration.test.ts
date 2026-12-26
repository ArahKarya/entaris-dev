/**
 * Integration test (E7-R2, PR-8.C1): who may decide an approval request.
 * - Acceptance: a rule PurchaseOrder >= 50 jt needs the director role. A super-admin makes an 80 jt
 *   PO and approves it himself without a reason: 403 APPROVAL_SELF_DECISION; another role with
 *   approval.decide: 403 APPROVAL_ROLE_REQUIRED; a Telegram button by a user without the approvals
 *   module right: refused; the director: the PO is ordered (Submitted). With a reason the
 *   super-admin may approve his own PO, and the reason is in the audit trail.
 * - A purchase invoice of 40 jt (no rule) sent back for revision and resubmitted at 100 jt + PPN
 *   11% = 111 jt takes the director role from the rule PurchaseInvoice >= 100 jt; only the
 *   requester may resubmit (approval.view_all is not enough).
 * - A decision checked against the request before it was sent back and resubmitted cannot claim
 *   the resubmitted one (the claim matches amount, role and payload), on the web and AIRA paths.
 * - An AIRA request snapshots its role in mcp/queue.ts and its owner may not approve it.
 * - An edit request (price revision) snapshots its role.
 * - An old request with required_role NULL is decided by the active rule.
 * - Rules: approval.manage_rules, not approval.decide; the body is validated.
 *
 * Fixture year 2325 (unique per file, plan §6.3). Route handlers run through the route harness;
 * everything runs in a rollback transaction.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { createPurchaseLineAccount, piServiceLine } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(async () => undefined), notifyUsers: vi.fn(async () => undefined) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { decideApproval } from '../../services/approvalDecision';
import { handleApprovalCallback } from '../../services/telegramService';
import { submitPurchaseOrderInTx } from '../../services/purchaseOrderSubmit';
import { queueToolCall } from '../../mcp/queue';
import { approveQueuedToolCall } from '../../mcp/approve';
import { claimApprovalDecision } from '../../services/approvalClaim';
import { CreatePurchaseOrderSchema } from '../../utils/schemas';
import { SELF_DECISION_AUDIT_ACTION } from '../../services/approvalAuthority';
import approvalsRouter from '../../routes/approvals';
import purchaseRouter from '../../routes/purchase';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2325;
const DECIDE = ['approval.decide'] as const;
const APPROVALS_EDIT = { perms: { approvals: 'edit' as const } };

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const tag = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
type Actor = { userId: string; role: string };

/** A super-admin role of its own (the built-in roles come from the boot seed, not the CI seed). */
async function createSuperAdmin(tx: Tx): Promise<Actor> {
  const key = `it-super-${tag()}`;
  const role = await tx.role.create({ data: { key, name: `Uji ${key}`, isSuperAdmin: true } });
  const user = await tx.user.create({
    data: { username: key, fullName: `Uji ${key}`, email: `${key}@test.invalid`, passwordHash: '-', role: role.key },
  });
  invalidatePermissionCache();
  return { userId: user.id, role: role.key };
}

async function world(tx: Tx) {
  await createFiscalYear(tx, { year: YEAR });
  // Rules on the database would change who decides: start from none.
  await tx.approvalRule.updateMany({ where: { isActive: true }, data: { isActive: false } });
  const admin = await createSuperAdmin(tx);
  const director = await createCapUser(tx, [...DECIDE, 'approval.view_all'], APPROVALS_EDIT);
  const accountant = await createCapUser(tx, [...DECIDE, 'approval.view_all'], APPROVALS_EDIT);
  const supplier = await tx.party.create({ data: { name: `IT-E7R2 ${tag()}`, partyType: 'Supplier', isActive: true } });
  return { admin, director, accountant, supplier };
}

const statusOf = async (tx: Tx, id: string) => (await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).status;
const approve = (id: string, actor: Actor, notes?: string) =>
  callRoute(approvalsRouter, 'post', '/requests/:id/approve', { params: { id }, body: notes ? { notes } : {}, ...actor });

async function orderPo(tx: Tx, supplierId: string, actor: Actor) {
  const body = CreatePurchaseOrderSchema.parse({
    date: `${YEAR}-02-10`, partyId: supplierId,
    items: [{ itemName: 'Mesin pengering (uji)', quantity: 1, unit: 'Unit', estimatedRate: 80_000_000 }],
  });
  const po = await submitPurchaseOrderInTx(tx, body, actor.userId);
  expect(po.approvalRequestId).toBeTruthy();
  return { poId: po.id, requestId: po.approvalRequestId! };
}

d('approval authority (E7-R2)', () => {
  it('acceptance: PO 80 jt under a director rule; self, other role and Telegram without approvals are refused; the director orders it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      await tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 50_000_000, requiredRole: w.director.role } });
      const { poId, requestId } = await orderPo(tx, w.supplier.id, w.admin);
      const request = await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
      expect(request).toMatchObject({ requestedBy: w.admin.userId, requiredRole: w.director.role, status: 'Pending' });
      expect(Number(request.amount)).toBe(80_000_000);

      const self = await approve(requestId, w.admin);
      expect(self.status).toBe(403);
      expect(self.body).toEqual({ error: 'Memutus pengajuan sendiri wajib disertai alasan minimal 10 karakter.', code: 'APPROVAL_SELF_DECISION' });
      const shortReason = await approve(requestId, w.admin, 'ok saja');
      expect(shortReason).toMatchObject({ status: 403, body: { code: 'APPROVAL_SELF_DECISION' } });

      const other = await approve(requestId, w.accountant);
      expect(other.status).toBe(403);
      expect(other.body).toEqual({ error: `Pengajuan ini harus diputus oleh peran ${w.director.role}.`, code: 'APPROVAL_ROLE_REQUIRED' });
      // Reject and revise need the same authority.
      const reject = await callRoute(approvalsRouter, 'post', '/requests/:id/reject', { params: { id: requestId }, body: { notes: 'Terlalu mahal' }, ...w.accountant });
      expect(reject).toMatchObject({ status: 403, body: { code: 'APPROVAL_ROLE_REQUIRED' } });

      // Telegram: approval.decide without the approvals module right.
      const chatId = String(Date.now() % 1_000_000_000);
      const telegramUser = await createCapUser(tx, DECIDE);
      await tx.user.update({ where: { id: telegramUser.userId }, data: { telegramChatId: chatId } });
      const fetchMock = vi.fn(async () => new Response('{}'));
      vi.stubGlobal('fetch', fetchMock);
      try {
        await handleApprovalCallback('it-token', {
          id: 'cb-1', data: `apv:approve:${requestId}`, from: { id: Number(chatId) }, message: { chat: { id: 1 }, message_id: 2, text: 'PO' },
        });
      } finally {
        vi.unstubAllGlobals();
      }
      const answered = fetchMock.mock.calls.map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)));
      expect(answered).toContainEqual(expect.objectContaining({ callback_query_id: 'cb-1', text: 'Anda tidak berwenang menyetujui pengajuan.' }));
      expect(await statusOf(tx, requestId)).toBe('Pending');
      // The same user reaching decideApproval (any channel) is refused by the authority check.
      expect(await decideApproval({ requestId, action: 'approve', actorUserId: telegramUser.userId }))
        .toMatchObject({ ok: false, code: 'APPROVAL_NOT_PERMITTED' });
      expect((await tx.purchaseOrder.findUniqueOrThrow({ where: { id: poId } })).status).toBe('Draft');

      const ordered = await approve(requestId, w.director);
      expect(ordered.status).toBe(200);
      expect(await statusOf(tx, requestId)).toBe('Approved');
      expect((await tx.purchaseOrder.findUniqueOrThrow({ where: { id: poId } })).status).toBe('Submitted');
      expect(await tx.auditLog.count({ where: { action: SELF_DECISION_AUDIT_ACTION, entityId: requestId } })).toBe(0);
    });
  });

  it('a super-admin approves his own PO with a reason of at least 10 characters; the reason is audited', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      await tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 50_000_000, requiredRole: w.director.role } });
      const { poId, requestId } = await orderPo(tx, w.supplier.id, w.admin);

      const reason = 'Penyetuju kedua belum ada';
      const approved = await approve(requestId, w.admin, reason);
      expect(approved.status).toBe(200);
      expect((await tx.purchaseOrder.findUniqueOrThrow({ where: { id: poId } })).status).toBe('Submitted');
      const audit = await tx.auditLog.findMany({ where: { action: SELF_DECISION_AUDIT_ACTION, entityId: requestId } });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ userId: w.admin.userId, entityType: 'approvals' });
      expect(audit[0].newValues).toMatchObject({ decision: 'approve', status: 'Approved', reason, documentType: 'PurchaseOrder', amount: '80000000' });
    });
  });

  it('a purchase invoice resubmitted from 40 jt to 100 jt + PPN 11% = 111 jt takes the director role; only the requester resubmits', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      await tx.approvalRule.create({ data: { documentType: 'PurchaseInvoice', minAmount: 100_000_000, requiredRole: w.director.role } });
      const requester = await createCapUser(tx, []);
      const expense = await createPurchaseLineAccount(tx);
      const pi = (rate: number, taxPct: number) => ({
        date: `${YEAR}-03-10`, partyId: w.supplier.id,
        items: [piServiceLine(expense.id, { itemName: 'Jasa konsultan (uji)', rate, taxPct })],
      });

      const created = await callRoute(purchaseRouter, 'post', '/', { body: pi(40_000_000, 0), ...requester });
      expect(created.status).toBe(202);
      const requestId: string = created.body.request.id;
      const queued = await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
      expect([Number(queued.amount), queued.requiredRole]).toEqual([40_000_000, null]);

      // 40 jt matches no rule: any decider may ask for a revision.
      const revise = await callRoute(approvalsRouter, 'post', '/requests/:id/request-revision', {
        params: { id: requestId }, body: { notes: 'Nilai kontrak berubah' }, ...w.accountant,
      });
      expect(revise.status).toBe(200);

      const notMine = await callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', {
        params: { id: requestId }, body: { payload: pi(100_000_000, 11) }, ...w.accountant,
      });
      expect(notMine).toMatchObject({ status: 403, body: { error: 'Bukan pengajuan Anda.' } });
      expect(await statusOf(tx, requestId)).toBe('NeedsRevision');

      const resubmitted = await callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', {
        params: { id: requestId }, body: { payload: pi(100_000_000, 11) }, ...requester,
      });
      expect(resubmitted.status).toBe(200);
      const pending = await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
      expect([pending.status, Number(pending.amount), pending.requiredRole]).toEqual(['Pending', 111_000_000, w.director.role]);

      expect(await approve(requestId, w.accountant)).toMatchObject({ status: 403, body: { code: 'APPROVAL_ROLE_REQUIRED' } });
      const approved = await approve(requestId, w.director);
      expect(approved.status).toBe(200);
      const invoice = await tx.purchaseInvoice.findFirstOrThrow({ where: { partyId: w.supplier.id } });
      expect(Number(invoice.grandTotal)).toBe(111_000_000);
    });
  });

  it('a decision checked before a revision and resubmit cannot claim the resubmitted request (web and AIRA)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      await tx.approvalRule.create({ data: { documentType: 'PurchaseInvoice', minAmount: 0, requiredRole: w.accountant.role } });
      await tx.approvalRule.create({ data: { documentType: 'PurchaseInvoice', minAmount: 50_000_000, requiredRole: w.director.role } });
      const requester = await createCapUser(tx, []);
      const expense = await createPurchaseLineAccount(tx);
      const pi = (rate: number, taxPct: number) => ({
        date: `${YEAR}-03-12`, partyId: w.supplier.id,
        items: [piServiceLine(expense.id, { itemName: 'Jasa konsultan ABA (uji)', rate, taxPct })],
      });
      const created = await callRoute(purchaseRouter, 'post', '/', { body: pi(40_000_000, 0), ...requester });
      expect(created.status).toBe(202);
      const requestId: string = created.body.request.id;
      // The accountant's approval read this row and passed assertCanDecide, then waited.
      const stale = await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
      expect(stale.requiredRole).toBe(w.accountant.role);
      const second = `it-e7r2-acc-${tag()}`;
      const accountant2 = await tx.user.create({
        data: { username: second, fullName: `Uji ${second}`, email: `${second}@test.invalid`, passwordHash: '-', role: w.accountant.role },
      });

      // Another accountant asks for a revision meanwhile.
      const revise = await callRoute(approvalsRouter, 'post', '/requests/:id/request-revision', {
        params: { id: requestId }, body: { notes: 'Nilai kontrak berubah' }, userId: accountant2.id, role: w.accountant.role,
      });
      expect(revise.status).toBe(200);
      const resubmitted = await callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', {
        params: { id: requestId }, body: { payload: pi(100_000_000, 11) }, ...requester,
      });
      expect(resubmitted.status).toBe(200);

      // Pending again, but with another amount, role and payload: the stale claim fails.
      await expect(claimApprovalDecision(tx, stale, { status: 'Approved', approvedBy: w.accountant.userId, decidedAt: new Date() }))
        .rejects.toMatchObject({ code: 'STALE_STATUS' });
      const pending = await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
      expect([pending.status, Number(pending.amount), pending.requiredRole, pending.approvedBy]).toEqual(['Pending', 111_000_000, w.director.role, null]);
      expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplier.id } })).toBe(0);

      // The AIRA claim (Pending -> Executing) carries the same snapshot.
      await tx.approvalRule.create({ data: { documentType: 'AiraRequest', minAmount: 0, requiredRole: w.director.role } });
      const owner = await tx.user.findUniqueOrThrow({ where: { id: requester.userId } });
      const { approvalId } = await queueToolCall({
        tool: { name: 'party_create', handler: 'POST /api/parties', risk: 'write' },
        args: { name: 'Customer AIRA ABA (uji)', partyType: 'Customer' },
        actor: { id: owner.id, fullName: owner.fullName, role: owner.role, airaJabatan: null },
        tokenName: 'it-token', channel: null,
      });
      const staleAira = await tx.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } });
      await tx.approvalRequest.update({ where: { id: approvalId }, data: { requiredRole: w.accountant.role } });
      const outcome = await approveQueuedToolCall(staleAira, w.director.userId, '');
      expect(outcome).toMatchObject({ ok: false, error: 'Pengajuan sudah diproses.' });
      expect(await statusOf(tx, approvalId)).toBe('Pending');
      expect(await tx.party.count({ where: { name: 'Customer AIRA ABA (uji)' } })).toBe(0);
    });
  });

  it('an AIRA request snapshots its role and its owner may not approve it (decision #25)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      await tx.approvalRule.create({ data: { documentType: 'AiraRequest', minAmount: 0, requiredRole: w.director.role } });
      const owner = await tx.user.findUniqueOrThrow({ where: { id: w.accountant.userId } });
      const { approvalId } = await queueToolCall({
        tool: { name: 'party_create', handler: 'POST /api/parties', risk: 'write' },
        args: { name: 'Customer AIRA (uji)', partyType: 'Customer' },
        actor: { id: owner.id, fullName: owner.fullName, role: owner.role, airaJabatan: null },
        tokenName: 'it-token', channel: null,
      });
      const queued = await tx.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } });
      expect(queued).toMatchObject({ documentType: 'ai_tool:party_create', requestedBy: owner.id, requiredRole: w.director.role, status: 'Pending' });

      const self = await approve(approvalId, w.accountant);
      expect(self).toMatchObject({ status: 403, body: { code: 'APPROVAL_SELF_DECISION', error: 'Pengajuan Anda sendiri harus diputus orang lain.' } });
      // Refused before the AIRA claim: never Executing, nothing run.
      expect(await statusOf(tx, approvalId)).toBe('Pending');
      expect(await tx.party.count({ where: { name: 'Customer AIRA (uji)' } })).toBe(0);
      const rejected = await callRoute(approvalsRouter, 'post', '/requests/:id/reject', { params: { id: approvalId }, body: { notes: 'Tidak jadi' }, ...w.director });
      expect(rejected.status).toBe(200);
    });
  });

  it('an edit request (price revision) snapshots its role', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      await tx.approvalRule.create({ data: { documentType: 'PurchaseInvoiceRevisePrice', minAmount: 0, requiredRole: w.director.role } });
      const expense = await createPurchaseLineAccount(tx);
      const posted = await callRoute(purchaseRouter, 'post', '/', {
        body: { date: `${YEAR}-04-10`, partyId: w.supplier.id, items: [piServiceLine(expense.id, { itemName: 'Jasa angkut (uji)', rate: 5_000_000 })] },
        ...w.admin,
      });
      expect(posted.status).toBe(201);
      const invoice = await tx.purchaseInvoice.findFirstOrThrow({ where: { partyId: w.supplier.id }, include: { items: true } });
      const requester = await createCapUser(tx, []);
      const queued = await callRoute(purchaseRouter, 'post', '/:id/revise-price', {
        params: { id: invoice.id },
        body: { lines: [{ itemId: invoice.items[0].id, newRate: 5_500_000 }], reason: 'Supplier mengoreksi tarif angkut' },
        ...requester,
      });
      expect(queued.status).toBe(202);
      const request = await tx.approvalRequest.findFirstOrThrow({ where: { documentType: 'PurchaseInvoiceRevisePrice', documentId: invoice.id } });
      expect([request.requestedBy, request.requiredRole]).toEqual([requester.userId, w.director.role]);
      expect(await approve(request.id, w.accountant)).toMatchObject({ status: 403, body: { code: 'APPROVAL_ROLE_REQUIRED' } });
    });
  });

  it('an old request with required_role NULL is decided by the active rule', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const staff = await createCapUser(tx, []);
      const old = await tx.approvalRequest.create({
        data: { documentType: 'PurchaseOrder', documentNumber: 'PO-LAMA', amount: 80_000_000, requestedBy: staff.userId, status: 'Pending' },
      });
      expect(old.requiredRole).toBeNull();
      await tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 50_000_000, requiredRole: w.director.role } });

      expect(await approve(old.id, w.accountant)).toMatchObject({ status: 403, body: { code: 'APPROVAL_ROLE_REQUIRED' } });
      expect(await approve(old.id, w.director)).toMatchObject({ status: 200, body: { ok: true, status: 'Approved' } });
    });
  });

  it('rules need approval.manage_rules, and the body is validated', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const manager = await createCapUser(tx, ['approval.manage_rules'], APPROVALS_EDIT);
      const body = { documentType: 'PurchaseOrder', minAmount: 50_000_000, requiredRole: w.director.role };

      expect((await callRoute(approvalsRouter, 'post', '/rules', { body, ...w.director })).status).toBe(403);
      expect((await callRoute(approvalsRouter, 'get', '/rules', w.director)).status).toBe(403);

      for (const [bad, error] of [
        [{ ...body, documentType: 'JournalEntry' }, expect.stringContaining('Tipe dokumen aturan harus salah satu dari: PurchaseOrder, PaymentRequest, PurchaseInvoice')],
        [{ ...body, minAmount: -1 }, 'Nilai minimum tidak boleh negatif.'],
        [{ ...body, minAmount: 'abc' }, 'Nilai minimum harus berupa angka.'],
        [{ ...body, requiredRole: '' }, 'Peran penyetuju wajib diisi.'],
        [{ ...body, requiredRole: 'Direktur-tidak-ada' }, 'Peran Direktur-tidak-ada tidak ditemukan.'],
      ] as const) {
        const r = await callRoute(approvalsRouter, 'post', '/rules', { body: bad, ...manager });
        expect(r, JSON.stringify(bad)).toMatchObject({ status: 400, body: { error } });
      }
      // A role that may not decide would leave requests nobody can decide (104); a payment request is decided by the role itself.
      const bystander = await createCapUser(tx, []);
      const cannot = { status: 400, body: { error: expect.stringContaining(`Peran ${bystander.role} tidak berhak memutus pengajuan`) } };
      expect(await callRoute(approvalsRouter, 'post', '/rules', { body: { ...body, requiredRole: bystander.role }, ...manager })).toMatchObject(cannot);
      expect(await tx.approvalRule.count({ where: { isActive: true } })).toBe(0);
      const payment = await callRoute(approvalsRouter, 'post', '/rules', { body: { ...body, documentType: 'PaymentRequest', requiredRole: bystander.role }, ...manager });
      expect(payment.status).toBe(201);
      const change = (data: object) => callRoute(approvalsRouter, 'put', '/rules/:id', { params: { id: payment.body.id }, body: data, ...manager });
      expect(await change({ documentType: 'PurchaseOrder' })).toMatchObject(cannot);
      // An older rule with such a role: switching it off works, switching it on again does not.
      await tx.approvalRule.update({ where: { id: payment.body.id }, data: { documentType: 'PurchaseOrder' } });
      expect((await change({ isActive: false })).status).toBe(200);
      expect(await change({ isActive: true })).toMatchObject(cannot);

      const created = await callRoute(approvalsRouter, 'post', '/rules', { body, ...manager });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ documentType: 'PurchaseOrder', requiredRole: w.director.role, isActive: true });
      // Only the fields sent change.
      const off = await callRoute(approvalsRouter, 'put', '/rules/:id', { params: { id: created.body.id }, body: { isActive: false }, ...manager });
      expect(off.status).toBe(200);
      expect(off.body).toMatchObject({ documentType: 'PurchaseOrder', requiredRole: w.director.role, isActive: false });
      expect(Number(off.body.minAmount)).toBe(50_000_000);
      const missing = await callRoute(approvalsRouter, 'put', '/rules/:id', { params: { id: '00000000-0000-0000-0000-000000000000' }, body: { isActive: true }, ...manager });
      expect(missing).toMatchObject({ status: 404, body: { error: 'Aturan persetujuan tidak ditemukan.' } });
      expect((await callRoute(approvalsRouter, 'get', '/rules', manager)).status).toBe(200);
    });
  });
});
