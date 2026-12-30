/**
 * Integration test: soft match rules of a purchase invoice against its PO (E5-R11, PR-7.8b),
 * through the real PO / STT / PI services and the purchase and approval routes, on a fixture made
 * inside a rollback transaction (helpers/purchaseFlowFixture.ts):
 * - PO 6.000/kg, PI 6.300/kg (above the 2% tolerance): an approval.bypass holder without a reason or
 *   with a short one -> 400 PI_MATCH_OVERRIDE_REQUIRED; with a reason it posts, the reason, poster
 *   and match snapshot are on the invoice and one audit_trail row is written;
 * - a role without approval.bypass queues it; the approval context says a note is required;
 *   approving without a note -> 400 PI_MATCH_APPROVAL_NOTE_REQUIRED and the request stays Pending;
 *   with a note it posts and the note is the reason, the approver the one who gave it;
 * - a price below the PO (5.700) or within tolerance (5.900) posts without a reason;
 * - the invoice price is the DPP per paid kg: 6.300 with a potonganItem of Rp 3.000.000 on 10.000 kg
 *   is 6.000 and posts without a reason; a PO line priced 0 has no price to compare (as on the STT);
 * - a second invoice on a PO line already billed in full (a second STT received past the PO with a
 *   reason) is held without a reason; the preview counts the other invoice, and the invoice detail
 *   does not count itself twice;
 * - a line sent without taxPct is posted at 0%, so against a PO line with 11% the approval dialog, the
 *   stored snapshot and the detail all say 'variance'.
 * Every posting scenario ends with assertLedgerInvariant (warehouses included). Fiscal year 2136.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import {
  assertApClean, createPurchaseFlowWorld, invoicePayload, invoiceReceipt, orderPurchase, receiveGoods, type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import {
  PI_MATCH_APPROVAL_NOTE_REQUIRED, PI_MATCH_OVERRIDE_AUDIT_ACTION, PI_MATCH_OVERRIDE_REQUIRED, type MatchSnapshot,
} from '../../services/purchaseInvoiceMatch';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';

const state = vi.hoisted(() => ({ tx: null as Tx | null, today: null as string | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});

import { invalidatePermissionCache } from '../../services/permissionService';
import purchaseRouter from '../../routes/purchase';
import approvalsRouter from '../../routes/approvals';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2136;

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

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = day('03-31');
      invalidatePermissionCache();
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
      } finally {
        state.tx = null;
        state.today = null;
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const day = (md: string) => `${YEAR}-${md}`;
const REASON = 'Harga naik sesuai surat Supplier 3 Maret';

/** PO 10.000 kg @6.000 and an STT of all of it at the PO price (6.000). */
async function orderAndReceive(tx: Tx, w: PurchaseFlowWorld, taxPct = 0) {
  const po = await orderPurchase(tx, w, { day: day('03-01'), lines: [{ qty: 10_000, rate: 6_000, taxPct }] });
  const stt = await receiveGoods(tx, w, {
    day: day('03-02'), purchaseOrderId: po.id, lines: [{ qty: 10_000, purchaseOrderItemId: po.items[0].id }],
  });
  return { po, stt, line: stt.lines[0] };
}

const postPi = (as: { userId: string; role: string }, body: object) => callRoute(purchaseRouter, 'post', '/', { body, ...as });

d('purchase invoice soft match rules (E5-R11)', () => {
  it('PI 6.300 on PO 6.000: bypass holder needs a reason; with one it posts and keeps the snapshot', async () => {
    await inWorld(async (tx, w) => {
      const admin = await createCapUser(tx, ['approval.bypass']);
      const { line } = await orderAndReceive(tx, w);
      expect(line.lockedUnitCost.toString()).toBe('6000');
      const body = invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 6_300 }] });

      const without = await postPi(admin, body);
      expect(without.status).toBe(400);
      expect(without.body.code).toBe(PI_MATCH_OVERRIDE_REQUIRED);
      const short = await postPi(admin, { ...body, matchOverrideReason: 'naik' });
      expect(short.status).toBe(400);
      expect(short.body.code).toBe(PI_MATCH_OVERRIDE_REQUIRED);
      expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(0);

      const posted = await postPi(admin, { ...body, matchOverrideReason: `  ${REASON}  ` });
      expect(posted.status).toBe(201);
      const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: posted.body.id } });
      expect(pi.matchOverrideReason).toBe(REASON);
      expect(pi.matchOverrideBy).toBe(admin.userId);
      const snap = pi.matchStatus as unknown as MatchSnapshot;
      expect(snap.status).toBe('variance');
      expect(snap.variances).toHaveLength(1);
      expect(snap.variances[0]).toMatchObject({ kind: 'price', invoiceUnitPrice: 6300, poUnitPrice: 6000, priceDiffPct: 5 });
      expect(snap.override).toMatchObject({ reason: REASON, by: admin.userId, via: 'reason', requestId: null });
      const audit = await tx.auditLog.findMany({ where: { action: PI_MATCH_OVERRIDE_AUDIT_ACTION, entityId: pi.id } });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ userId: admin.userId, entityType: 'PurchaseInvoice' });
      expect(audit[0].newValues).toMatchObject({ invoiceNumber: pi.invoiceNumber, reason: REASON, via: 'reason' });
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('staff queue PI 6.300; approving needs a note of >= 10 characters, which becomes the reason', async () => {
    await inWorld(async (tx, w) => {
      const staff = await createCapUser(tx, []);
      const approver = await createCapUser(tx, ['approval.decide', 'approval.view_all'], { perms: { approvals: 'edit' } });
      const { line } = await orderAndReceive(tx, w);
      const queued = await postPi(staff, invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 6_300 }] }));
      expect(queued.status).toBe(202);
      const requestId: string = queued.body.request.id;

      const ctx = await callRoute(approvalsRouter, 'get', '/requests/:id/context', { params: { id: requestId }, ...approver });
      expect(ctx.status).toBe(200);
      expect(ctx.body.piMatch).toMatchObject({ noteRequired: true, minNoteLength: 10 });
      expect(ctx.body.piMatch.variances.map((v: { kind: string }) => v.kind)).toEqual(['price']);

      const approve = (notes: string) => callRoute(approvalsRouter, 'post', '/requests/:id/approve', { params: { id: requestId }, body: { notes }, ...approver });
      const bare = await approve('');
      expect(bare.status).toBe(400);
      expect(bare.body.code).toBe(PI_MATCH_APPROVAL_NOTE_REQUIRED);
      const short = await approve('ok saja');
      expect(short.status).toBe(400);
      expect(short.body.code).toBe(PI_MATCH_APPROVAL_NOTE_REQUIRED);
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('Pending');
      expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(0);

      const ok = await approve(REASON);
      expect(ok.status).toBe(200);
      const request = await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
      expect(request.status).toBe('Approved');
      const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: request.documentId! } });
      expect(pi.createdBy).toBe(staff.userId);
      expect(pi.matchOverrideReason).toBe(REASON);
      expect(pi.matchOverrideBy).toBe(approver.userId);
      expect((pi.matchStatus as unknown as MatchSnapshot).override).toMatchObject({ via: 'approval', requestId });
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('a line without taxPct counts as the 0% it is posted at: tax variance in the dialog, the snapshot and the detail', async () => {
    await inWorld(async (tx, w) => {
      const staff = await createCapUser(tx, []);
      const approver = await createCapUser(tx, ['approval.decide', 'approval.view_all'], { perms: { approvals: 'edit', purchase: 'view' } });
      const { line } = await orderAndReceive(tx, w, 11);
      const payload = invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 6_000 }] });
      const queued = await postPi(staff, { ...payload, items: payload.items.map(({ taxPct: _left, ...rest }) => rest) });
      expect(queued.status).toBe(202);
      const params = { id: queued.body.request.id as string };
      const differs = { status: 'variance', summary: { taxVariance: 1 }, lines: [{ status: 'tax', invoiceTaxPct: 0, poTaxPct: 11 }] };

      const ctx = await callRoute(approvalsRouter, 'get', '/requests/:id/context', { params, ...approver });
      expect(ctx.body.piMatch).toMatchObject({ noteRequired: false, match: differs });
      expect((await callRoute(approvalsRouter, 'post', '/requests/:id/approve', { params, body: { notes: '' }, ...approver })).status).toBe(200);

      const { documentId } = await tx.approvalRequest.findUniqueOrThrow({ where: params });
      const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: documentId! }, include: { items: true } });
      expect(pi.items[0].taxPct?.toString()).toBe('0');
      expect(pi.matchStatus).toMatchObject({ status: differs.status, lines: differs.lines });
      const detail = await callRoute(purchaseRouter, 'get', '/:id', { params: { id: pi.id }, ...approver });
      expect(detail.body.match).toMatchObject(differs);
    });
  });

  it('a price below the PO, or within tolerance, posts without a reason', async () => {
    await inWorld(async (tx, w) => {
      const { po, line } = await orderAndReceive(tx, w);
      const below = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 5_700 }] });
      const belowRow = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: below.id } });
      expect(belowRow.matchOverrideReason).toBeNull();
      const snap = belowRow.matchStatus as unknown as MatchSnapshot;
      expect(snap.lines[0]).toMatchObject({ status: 'price', priceDiffPct: -5 });
      expect(snap.variances).toEqual([]);

      const stt2 = await receiveGoods(tx, w, { day: day('03-06'), lines: [{ qty: 1_000, lockedUnitCost: 6_000 }] });
      const free = await invoiceReceipt(tx, w, { day: day('03-07'), lines: [{ goodsReceiptItemId: stt2.lines[0].id, qty: 1_000, rate: 9_000 }] });
      // A receipt without a PO has no PO price to compare: no snapshot of a variance either.
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: free.id } })).matchOverrideReason).toBeNull();

      const po2 = await orderPurchase(tx, w, { day: day('03-08'), lines: [{ qty: 500, rate: 6_000 }] });
      const stt3 = await receiveGoods(tx, w, { day: day('03-08'), purchaseOrderId: po2.id, lines: [{ qty: 500, purchaseOrderItemId: po2.items[0].id }] });
      const within = await invoiceReceipt(tx, w, { day: day('03-09'), lines: [{ goodsReceiptItemId: stt3.lines[0].id, qty: 500, rate: 5_900 }] });
      const withinRow = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: within.id } });
      expect(withinRow.matchOverrideReason).toBeNull();
      expect((withinRow.matchStatus as unknown as MatchSnapshot).status).toBe('match');
      expect(po.id).not.toBe(po2.id);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('compares the DPP per paid kg after potonganItem, and skips the price of a PO line priced 0', async () => {
    await inWorld(async (tx, w) => {
      const admin = await createCapUser(tx, ['approval.bypass']);
      const { line } = await orderAndReceive(tx, w);
      const lines = [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 6_300, potonganItem: 3_000_000 }];
      const preview = await callRoute(purchaseRouter, 'post', '/match-preview', { body: { items: invoicePayload(w, { day: day('03-05'), lines }).items }, ...admin });
      expect(preview.status).toBe(200);
      expect(preview.body.lines[0]).toMatchObject({ invoiceUnitPrice: 6000, poUnitPrice: 6000, status: 'match' });
      const net = await postPi(admin, invoicePayload(w, { day: day('03-05'), lines }));
      expect(net.status).toBe(201);
      const netRow = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: net.body.id } });
      expect(netRow.matchOverrideReason).toBeNull();
      expect((netRow.matchStatus as unknown as MatchSnapshot).status).toBe('match');

      const unpriced = await orderPurchase(tx, w, { day: day('03-06'), lines: [{ qty: 1_000, rate: 0 }] });
      const stt = await receiveGoods(tx, w, {
        day: day('03-06'), purchaseOrderId: unpriced.id,
        lines: [{ qty: 1_000, lockedUnitCost: 4_000, purchaseOrderItemId: unpriced.items[0].id }],
      });
      const free = await postPi(admin, invoicePayload(w, { day: day('03-07'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_000 }] }));
      expect(free.status).toBe(201);
      const freeRow = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: free.body.id } });
      expect(freeRow.matchOverrideReason).toBeNull();
      const snap = freeRow.matchStatus as unknown as MatchSnapshot;
      expect(snap.variances).toEqual([]);
      expect(snap.lines[0]).toMatchObject({ poUnitPrice: null, status: 'match' });
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('a second invoice on a PO line billed in full is held; preview and detail count the other invoice once', async () => {
    await inWorld(async (tx, w) => {
      const admin = await createCapUser(tx, ['approval.bypass']);
      const { po, line } = await orderAndReceive(tx, w);
      const first = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 6_000 }] });
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: first.id } })).matchOverrideReason).toBeNull();
      // 5.000 kg more received past the PO with a reason (7.6b), on the same PO line.
      const stt2 = await submitGoodsReceiptInTx(tx, {
        date: day('03-06'), partyId: w.supplierA.id, purchaseOrderId: po.id,
        items: [{
          inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, quantity: 5_000, unit: w.item.unit,
          lockedUnitCost: 0, purchaseOrderItemId: po.items[0].id,
        }],
      }, w.userId, { overReceipt: { reason: 'Supplier kirim lebih, disepakati' } });
      const line2 = await tx.goodsReceiptItem.findFirstOrThrow({ where: { goodsReceiptId: stt2.id } });
      const body = invoicePayload(w, { day: day('03-07'), lines: [{ goodsReceiptItemId: line2.id, qty: 5_000, rate: 6_000 }] });

      const preview = await callRoute(purchaseRouter, 'post', '/match-preview', { body: { items: body.items }, ...admin });
      expect(preview.status).toBe(200);
      expect(preview.body.lines[0]).toMatchObject({ otherBilledQty: 10_000, overOrderedQty: 5_000, status: 'qty' });

      const held = await postPi(admin, body);
      expect(held.status).toBe(400);
      expect(held.body.code).toBe(PI_MATCH_OVERRIDE_REQUIRED);
      const posted = await postPi(admin, { ...body, matchOverrideReason: REASON });
      expect(posted.status).toBe(201);
      const snap = (await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: posted.body.id } })).matchStatus as unknown as MatchSnapshot;
      expect(snap.variances).toHaveLength(1);
      expect(snap.variances[0]).toMatchObject({ kind: 'overBilled', orderedQty: 10_000, otherBilledQty: 10_000, overOrderedQty: 5_000 });

      // Detail of the second invoice: the first one counts, its own lines are not added again.
      const detail = await callRoute(purchaseRouter, 'get', '/:id', { params: { id: posted.body.id }, ...admin });
      expect(detail.status).toBe(200);
      expect(detail.body.match.lines[0]).toMatchObject({ otherBilledQty: 10_000, overOrderedQty: 5_000 });
      // A cancelled invoice no longer counts: with the first one gone the PO line is within its quantity.
      const cancel = await callRoute(purchaseRouter, 'post', '/:id/cancel', {
        params: { id: first.id }, body: { reason: 'Salah input harga' }, ...(await createCapUser(tx, ['doc.cancel'])),
      });
      expect(cancel.status).toBe(200);
      const after = await callRoute(purchaseRouter, 'get', '/:id', { params: { id: posted.body.id }, ...admin });
      expect(after.body.match.lines[0]).toMatchObject({ otherBilledQty: 0, overOrderedQty: null, status: 'match' });
      expect(new Decimal(after.body.grandTotal).toFixed(2)).toBe('30000000.00');
      await assertApClean(tx, [w.supplierA.id]);
    });
  });
});
