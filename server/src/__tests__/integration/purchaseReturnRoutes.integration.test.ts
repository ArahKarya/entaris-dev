/**
 * Integration test: the purchase return routes, approval, RBAC and the permission copy of PR-7.12c
 * (Retur Pembelian, E5-R15; routes/purchaseReturns.ts, owner decision #19), fiscal year 2209.
 * Through the route harness on fixtures made here inside a rollback transaction
 * (helpers/purchaseFlowFixture.ts, roles from helpers/rbacFixture.ts):
 * - a role with approval.bypass: eligible lines of an invoice, POST posts the return (201), list and
 *   detail with JV-<RB>, eligible shows what is left; cancel needs doc.cancel (403 without), then
 *   gives everything back;
 * - an STT source: eligible lists the unbilled remainder; a return from it posts against 2.2.3;
 * - a role without approval.bypass: POST queues PurchaseReturn (202, nothing posted, amount = the
 *   payable value), approve posts it; a queue over the remainder is refused at once (400, no request);
 *   a resubmit is priced and checked the same way;
 * - the module gate: a role without purchase_return -> 403, view-only -> GET passes, POST 403;
 * - the loose SQL copies purchase_invoice rights to purchase_return for every role (custom roles too),
 *   keeps an existing row, and run twice adds nothing.
 * Every scenario ends with assertLedgerInvariant and clean AP / Hutang Belum Ditagih / Uang Muka checks.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createCapUser } from '../helpers/rbacFixture';
import { bookOf } from '../helpers/salesFlowFixture';
import { assertApClean, createPurchaseFlowWorld, invoiceReceipt, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/notificationService')>()),
  notifyAdmins: vi.fn().mockResolvedValue(0),
  notifyUsers: vi.fn().mockResolvedValue(0),
}));

import router from '../../routes/purchaseReturns';
import purchaseRouter from '../../routes/purchase';
import { prisma as appPrisma } from '../../lib/prisma';
import { requirePerm } from '../../middleware/auth';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { decideApproval } from '../../services/approvalDecision';
import { resubmitAmount } from '../../services/approvalResubmit';
import { DEFAULT_MATRIX } from '../../constants/modules';
import { findAccruedPayableDiffs, findVendorDepositCounterDiffs, findVendorDepositDiffs } from '../../services/purchasing/purchaseSubledgerCheck';
import { PURCHASE_RETURN_OVER_INVOICE, PURCHASE_RETURN_OVER_UNBILLED } from '../../services/purchaseReturnSubmit';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
/** Unique fixture year of this file (plan step 7 §6.3). */
const YEAR = 2209;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const PERMISSIONS_SQL = path.resolve(__dirname, '../../../prisma/migrations/20261130900000_purchase_return_permissions.sql');

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
        await assertApClean(tx, [w.supplierA.id]);
        const scope = { partyIds: [w.supplierA.id] };
        expect(await findAccruedPayableDiffs(tx, scope)).toEqual([]);
        expect(await findVendorDepositDiffs(tx, scope)).toEqual([]);
        expect(await findVendorDepositCounterDiffs(tx, scope)).toEqual([]);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const MODULES = { purchase_return: 'edit' as const };
const poster = (tx: Tx) => createCapUser(tx, ['approval.bypass', 'doc.cancel'], { perms: MODULES });
const staff = (tx: Tx) => createCapUser(tx, [], { perms: MODULES });

/** STT 1.000 kg @5.000 billed in full by one PI @5.000. */
async function billed(tx: Tx, w: PurchaseFlowWorld) {
  const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000 }] });
  const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_000 }] });
  const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
  return { stt, pi, line };
}

const invoiceBody = (invoiceId: string, lineId: string, quantity: number) => ({
  date: day('03-10'), purchaseInvoiceId: invoiceId, items: [{ purchaseInvoiceItemId: lineId, quantity }], reason: 'Gabah basah',
});

/** Runs a module gate the way index.ts mounts it, outside the router. */
async function moduleGate(method: 'GET' | 'POST', role: string, userId: string): Promise<number> {
  let status = 200;
  const res = { status(code: number) { status = code; return res; }, json() { return res; } };
  await requirePerm('purchase_return')({ method, user: { userId, role } } as never, res as never, () => {});
  return status;
}

d('purchase return routes (E5-R15, PR-7.12c)', () => {
  it('the invoice detail lists its returns with the part that settled it (UI audit finding 6)', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await billed(tx, w);
      const actor = await poster(tx);
      const made = await callRoute(router, 'post', '/', { body: invoiceBody(pi.id, line.id, 100), ...actor });
      expect(made.status).toBe(201);
      const detail = await callRoute(purchaseRouter, 'get', '/:id', { params: { id: pi.id }, ...actor });
      expect(detail.body.purchaseReturns).toHaveLength(1);
      const [ret] = detail.body.purchaseReturns;
      expect(ret).toMatchObject({ returnNumber: made.body.returnNumber, status: 'Submitted' });
      expect(money(ret.apReducedAmount)).toBe(money(new Decimal(pi.grandTotal.toString()).minus(detail.body.outstanding.toString())));
      const list = await callRoute(purchaseRouter, 'get', '/', { query: { search: pi.invoiceNumber }, ...actor });
      expect(list.body.data).toHaveLength(1);
      expect(money(list.body.data[0].returnedAmount)).toBe(money(ret.apReducedAmount));
    });
  });

  it('a bypass role: eligible, POST posts, list and detail with JV-<RB>; cancel needs doc.cancel and gives it all back', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await billed(tx, w);
      const actor = await poster(tx);

      const before = await callRoute(router, 'get', '/eligible/:sourceId', { ...actor, params: { sourceId: pi.id } });
      expect(before.status).toBe(200);
      expect(before.body.source).toMatchObject({ kind: 'invoice', number: pi.invoiceNumber, blockedCode: null, earliestReturnDate: day('03-05') });
      expect(before.body.lines).toEqual([expect.objectContaining({ purchaseInvoiceItemId: line.id, quantity: 1000, remaining: 1000, apUnitValue: 5000, blockedCode: null })]);

      const posted = await callRoute(router, 'post', '/', { ...actor, body: invoiceBody(pi.id, line.id, 200) });
      expect(posted.status).toBe(201);
      expect(posted.body.returnNumber).toMatch(/^RB-/);
      expect(money(posted.body.apReducedAmount)).toBe('1000000.00');
      expect((await bookOf(tx, w.item.id)).stock).toBe('800.000');
      expect(money((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } })).outstanding.toString())).toBe('4000000.00');

      const list = await callRoute(router, 'get', '/', { ...actor, query: { purchaseInvoiceId: pi.id } });
      expect(list.body.total).toBe(1);
      expect(list.body.data[0]).toMatchObject({ returnNumber: posted.body.returnNumber, purchaseInvoice: { invoiceNumber: pi.invoiceNumber } });
      const detail = await callRoute(router, 'get', '/:id', { ...actor, params: { id: posted.body.id } });
      expect(detail.body.journal.entryNumber).toBe(`JV-${posted.body.returnNumber}`);
      expect(detail.body.items).toHaveLength(1);
      expect((await callRoute(router, 'get', '/:id', { ...actor, params: { id: pi.id } })).status).toBe(404);
      const after = await callRoute(router, 'get', '/eligible/:sourceId', { ...actor, params: { sourceId: pi.id } });
      expect(after.body.lines[0]).toMatchObject({ alreadyReturned: 200, remaining: 800 });

      const noCap = await createCapUser(tx, ['approval.bypass'], { perms: MODULES });
      expect((await callRoute(router, 'post', '/:id/cancel', { ...noCap, params: { id: posted.body.id } })).status).toBe(403);
      const cancelled = await callRoute(router, 'post', '/:id/cancel', { ...actor, params: { id: posted.body.id }, body: { reason: 'Salah input retur' } });
      expect([cancelled.status, cancelled.body.status]).toEqual([200, 'Cancelled']);
      expect((await bookOf(tx, w.item.id)).stock).toBe('1000.000');
      expect(money((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } })).outstanding.toString())).toBe('5000000.00');
      expect((await callRoute(router, 'post', '/:id/cancel', { ...actor, params: { id: pi.id } })).status).toBe(404);
    });
  });

  it('an STT source: eligible lists the unbilled remainder; the return posts against Hutang Belum Ditagih', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('04-02'), lines: [{ qty: 600, lockedUnitCost: 5_000 }] });
      const actor = await poster(tx);
      const eligible = await callRoute(router, 'get', '/eligible/:sourceId', { ...actor, params: { sourceId: stt.id } });
      expect(eligible.body.source).toMatchObject({ kind: 'receipt', blockedCode: null });
      expect(eligible.body.lines[0]).toMatchObject({ goodsReceiptItemId: stt.lines[0].id, remaining: 600, billedQty: 0, apUnitValue: 5000 });
      expect((await callRoute(router, 'get', '/eligible/:sourceId', { ...actor, params: { sourceId: w.item.id } })).status).toBe(404);

      const over = await callRoute(router, 'post', '/', {
        ...actor, body: { date: day('04-05'), goodsReceiptId: stt.id, items: [{ goodsReceiptItemId: stt.lines[0].id, quantity: 601 }] },
      });
      expect([over.status, over.body.code]).toEqual([400, PURCHASE_RETURN_OVER_UNBILLED]);
      const posted = await callRoute(router, 'post', '/', {
        ...actor, body: { date: day('04-05'), goodsReceiptId: stt.id, items: [{ goodsReceiptItemId: stt.lines[0].id, quantity: 100 }] },
      });
      expect(posted.status).toBe(201);
      expect(money(posted.body.accrualReducedAmount)).toBe('500000.00');
      const left = await callRoute(router, 'get', '/eligible/:sourceId', { ...actor, params: { sourceId: stt.id } });
      expect(left.body.lines[0]).toMatchObject({ alreadyReturned: 100, remaining: 500 });
    });
  });

  it('a role without approval.bypass queues PurchaseReturn (202, nothing posted); approve posts it', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await billed(tx, w);
      const requester = await staff(tx);

      const over = await callRoute(router, 'post', '/', { ...requester, body: invoiceBody(pi.id, line.id, 1_001) });
      expect([over.status, over.body.code]).toEqual([400, PURCHASE_RETURN_OVER_INVOICE]);
      expect(await tx.approvalRequest.count({ where: { documentType: 'PurchaseReturn', requestedBy: requester.userId } })).toBe(0);

      const queued = await callRoute(router, 'post', '/', { ...requester, body: invoiceBody(pi.id, line.id, 300) });
      expect(queued.status).toBe(202);
      expect(queued.body).toMatchObject({ pendingApproval: true, request: { documentType: 'PurchaseReturn', status: 'Pending' } });
      expect(money(queued.body.request.amount.toString())).toBe('1500000.00');
      expect(await tx.purchaseReturn.count({ where: { purchaseInvoiceId: pi.id } })).toBe(0);
      expect((await bookOf(tx, w.item.id)).stock).toBe('1000.000');

      // A decider of its own: the request's role check reads the roles table (E7-R2).
      const decider = await createCapUser(tx, ['approval.decide'], { perms: { approvals: 'edit' } });
      const decided = await decideApproval({ requestId: queued.body.request.id, action: 'approve', actorUserId: decider.userId });
      expect(decided).toMatchObject({ ok: true, status: 'Approved', documentType: 'PurchaseReturn' });
      const ret = await tx.purchaseReturn.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      expect([ret.createdBy, decided.docNumber]).toEqual([requester.userId, ret.returnNumber]);
      expect((await bookOf(tx, w.item.id)).stock).toBe('700.000');
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${ret.returnNumber}` } })).status).toBe('Submitted');
    });
  });

  it('a resubmitted return is checked and priced like a queued one', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await billed(tx, w);
      expect(await resubmitAmount(appPrisma, 'PurchaseReturn', invoiceBody(pi.id, line.id, 100))).toEqual({ ok: true, amount: 500000 });
      expect(await resubmitAmount(appPrisma, 'PurchaseReturn', invoiceBody(pi.id, line.id, 2_000)))
        .toMatchObject({ ok: false, code: PURCHASE_RETURN_OVER_INVOICE });
      expect(await resubmitAmount(appPrisma, 'PurchaseReturn', { date: day('03-10'), items: [] })).toMatchObject({ ok: false });
    });
  });

  it('the module gate: no purchase_return -> 403; view only -> GET passes, POST 403', async () => {
    await inWorld(async (tx) => {
      const none = await createCapUser(tx, ['approval.bypass'], { perms: { purchase_invoice: 'edit' } });
      const viewer = await createCapUser(tx, [], { perms: { purchase_return: 'view' } });
      expect(await moduleGate('GET', none.role, none.userId)).toBe(403);
      expect(await moduleGate('POST', none.role, none.userId)).toBe(403);
      expect(await moduleGate('GET', viewer.role, viewer.userId)).toBe(200);
      expect(await moduleGate('POST', viewer.role, viewer.userId)).toBe(403);
    });
  });

  it('the loose SQL gives every role with purchase_invoice the same purchase_return rights, once', async () => {
    await inWorld(async (tx) => {
      const editor = await createCapUser(tx, [], { perms: { purchase_invoice: 'edit' } });
      const viewer = await createCapUser(tx, [], { perms: { purchase_invoice: 'view' } });
      const kept = await createCapUser(tx, [], { perms: { purchase_invoice: 'edit', purchase_return: 'view' } });
      const other = await createCapUser(tx, [], { perms: { sales_return: 'edit' } });
      const sql = readFileSync(PERMISSIONS_SQL, 'utf8');
      await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe(sql);

      const rights = async (roleKey: string) => {
        const rows = await tx.rolePermission.findMany({ where: { role: { key: roleKey }, module: 'purchase_return' } });
        return rows.map((r) => [r.canView, r.canEdit]);
      };
      expect(await rights(editor.role)).toEqual([[true, true]]);
      expect(await rights(viewer.role)).toEqual([[true, false]]);
      expect(await rights(kept.role)).toEqual([[true, false]]);
      expect(await rights(other.role)).toEqual([]);
      const dupes = await tx.$queryRaw<Array<{ n: bigint }>>`
        SELECT COUNT(*) AS n FROM (SELECT role_id FROM role_permissions WHERE module = 'purchase_return' GROUP BY role_id HAVING COUNT(*) > 1) x`;
      expect(Number(dupes[0].n)).toBe(0);

      invalidatePermissionCache();
      expect(await moduleGate('POST', editor.role, editor.userId)).toBe(200);
      expect(await moduleGate('POST', viewer.role, viewer.userId)).toBe(403);
    });
  });

  it('the default matrix gives purchase_return exactly the purchase_invoice level of each built-in role', () => {
    for (const [role, matrix] of Object.entries(DEFAULT_MATRIX)) {
      expect(matrix.purchase_return, role).toBe(matrix.purchase_invoice);
    }
  });
});
