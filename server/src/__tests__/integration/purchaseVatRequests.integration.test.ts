/**
 * Purchase VAT of requests waiting for approval (step 12, rule 2): what POST stores, and an Invoice queued on
 * v4.2.5 (no treatment) that is approved after the company became PKP. Also Purchase Orders and goods of a
 * Customer. In a transaction that rolls back; fiscal year 2772.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, inSavepoint, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import type { PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';
import { bill, billPayload, inPurchaseWorld, journalOf, orderWithVat, receive, setCompanyVat, type CompanyVat } from '../helpers/purchaseVatFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/notificationService')>()),
  notifyAdmins: vi.fn().mockResolvedValue(0), notifyUsers: vi.fn().mockResolvedValue(0),
}));

import purchaseRouter from '../../routes/purchase';
import purchaseOrdersRouter from '../../routes/purchaseOrders';
import approvalsRouter from '../../routes/approvals';
import { applyPurchaseOrderApprovalDecisionInTx, submitPurchaseOrderDraftInTx, submitPurchaseOrderInTx } from '../../services/purchaseOrderSubmit';
import { buildApprovalComparison } from '../../services/approvalEditRequests';
import { decideApproval } from '../../services/approvalDecision';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const YEAR = 2772;
const DAY = `${YEAR}-03-10`;
const PKP: CompanyVat = { taxStatus: 'PKP', sharedPct: 60 };

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  if (!process.env.DATABASE_URL) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

const inWorld = (vat: CompanyVat, fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) =>
  inPurchaseWorld(prisma, state, YEAR, async (tx, w) => { await setCompanyVat(tx, YEAR, vat); await fn(tx, w); });

const staffUser = (tx: Tx) => createCapUser(tx, [], { perms: { purchasing: 'edit' } });
const queue = (actor: { userId: string; role: string }, body: unknown) => callRoute(purchaseRouter, 'post', '/', { body, ...actor });

d('an Invoice waiting for approval', () => {
  it('queued on v4.2.5 and approved at a PKP company: refused, and passes once the choice is filled in', async () => {
    await inWorld({ taxStatus: null }, async (tx, w) => {
      const [staff, decider] = [await staffUser(tx), await createCapUser(tx, ['approval.decide'], { perms: { approvals: 'edit' } })];
      const { line } = await receive(tx, w, DAY);
      const payload = billPayload(w, DAY, line.id, {});
      const queued = await queue(staff, payload);
      expect(queued.status).toBe(202);
      const { id } = queued.body.request;
      await setCompanyVat(tx, YEAR, PKP);

      const refused = await decideApproval({ requestId: id, action: 'approve', actorUserId: decider.userId });
      expect(refused).toMatchObject({ ok: false, code: 'VAT_TREATMENT_REQUIRED' });
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('Pending');

      expect(await decideApproval({ requestId: id, action: 'revise', actorUserId: decider.userId, note: 'Pilih perlakuan PPN' })).toMatchObject({ ok: true });
      const resubmit = (body: unknown) => callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', { params: { id }, body: { payload: body }, ...staff });
      expect(await resubmit(payload)).toMatchObject({ status: 400, body: { code: 'VAT_TREATMENT_REQUIRED' } });
      const filled = { ...payload, items: payload.items.map((it) => ({ ...it, vatTreatment: 'CREDITABLE' })) };
      expect((await resubmit(filled)).status).toBe(200);
      expect(await decideApproval({ requestId: id, action: 'approve', actorUserId: decider.userId })).toMatchObject({ ok: true });
      const invoice = await tx.purchaseInvoice.findFirstOrThrow({ where: { partyId: w.supplierA.id } });
      expect(await journalOf(tx, w, `JV-${invoice.invoiceNumber}`)).toEqual({ ACCRUED_PAYABLE: '1000000.00', TAX_INPUT: '110000.00', AP: '-1110000.00' });
    });
  });

  it('is refused at the door without a choice, and stores the rate it was priced with', async () => {
    await inWorld(PKP, async (tx, w) => {
      const [staff, decider] = [await staffUser(tx), await createCapUser(tx, ['approval.decide'], { perms: { approvals: 'edit' } })];
      const { line } = await receive(tx, w, DAY, { order: await orderWithVat(tx, w, DAY, 'CREDITABLE') });
      expect(await queue(staff, billPayload(w, DAY, line.id, {}))).toMatchObject({ status: 400, body: { code: 'VAT_TREATMENT_REQUIRED' } });

      const { items: [first], ...head } = billPayload(w, DAY, line.id, { vatTreatment: 'CREDITABLE' });
      const { taxPct: _omitted, ...withoutRate } = first!;
      const queued = await queue(staff, { ...head, items: [withoutRate] });
      expect(queued.status).toBe(202);
      expect(Number(queued.body.request.amount)).toBe(1_110_000);
      expect(queued.body.request.payload.items[0].taxPct).toBe(11);
      await tx.purchaseOrderItem.updateMany({ where: { inventoryItemId: w.item.id }, data: { taxPct: 0 } });
      await decideApproval({ requestId: queued.body.request.id, action: 'approve', actorUserId: decider.userId });
      expect(Number((await tx.purchaseInvoice.findFirstOrThrow({ where: { partyId: w.supplierA.id } })).grandTotal)).toBe(1_110_000);
    });
  });
});

d('a request that is sent again or decided later', () => {
  it('resubmitted without a rate, takes the rate of the order as when it was queued', async () => {
    await inWorld(PKP, async (tx, w) => {
      const [staff, decider] = [await staffUser(tx), await createCapUser(tx, ['approval.decide'], { perms: { approvals: 'edit' } })];
      const { line } = await receive(tx, w, DAY, { order: await orderWithVat(tx, w, DAY, 'CREDITABLE') });
      const { items: [first], ...head } = billPayload(w, DAY, line.id, { vatTreatment: 'CREDITABLE' });
      const { taxPct: _omitted, ...withoutRate } = first!;
      const payload = { ...head, items: [withoutRate] };
      const { id } = (await queue(staff, payload)).body.request;
      await decideApproval({ requestId: id, action: 'revise', actorUserId: decider.userId, note: 'Periksa lagi' });
      const again = await callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', { params: { id }, body: { payload }, ...staff });
      expect([again.status, Number(again.body.amount), again.body.payload.items[0].taxPct]).toEqual([200, 1_110_000, 11]);
      expect(await decideApproval({ requestId: id, action: 'approve', actorUserId: decider.userId })).toMatchObject({ ok: true });
      const invoice = await tx.purchaseInvoice.findFirstOrThrow({ where: { partyId: w.supplierA.id } });
      expect(await journalOf(tx, w, `JV-${invoice.invoiceNumber}`)).toEqual({ ACCRUED_PAYABLE: '1000000.00', TAX_INPUT: '110000.00', AP: '-1110000.00' });
    });
  });

  it('a revision of the treatment alone shows what moves on 1.5.3, and is refused when the shared percentage changed', async () => {
    await inWorld(PKP, async (tx, w) => {
      const [staff, decider] = [await staffUser(tx), await createCapUser(tx, ['approval.decide'], { perms: { approvals: 'edit' } })];
      const { line } = await receive(tx, w, DAY);
      const invoice = await bill(tx, w, DAY, line.id, { vatTreatment: 'CREDITABLE' });
      const body = { lines: [{ itemId: invoice.items[0]!.id, newRate: 10_000, vatTreatment: 'SHARED' }], reason: 'Dipakai bersama barang lain' };
      const queued = await callRoute(purchaseRouter, 'post', '/:id/revise-price', { params: { id: invoice.id }, body, ...staff });
      expect(queued.status).toBe(202);
      const { request } = queued.body;
      expect(request.payload).toMatchObject({ previewTotalDelta: 0, previewToInputVat: -44_000 });
      const [summary, lines] = buildApprovalComparison(request)!.sections;
      expect(summary!.rows).toContainEqual(expect.objectContaining({ label: 'Ke PPN Masukan (1.5.3)', after: -44_000, changed: true }));
      expect(lines!.rows).toContainEqual(expect.objectContaining({ before: 'Dikreditkan', after: 'Dipakai bersama', changed: true }));

      const approve = () => decideApproval({ requestId: request.id, action: 'approve', actorUserId: decider.userId });
      await setCompanyVat(tx, YEAR, { ...PKP, sharedPct: 50 });
      expect(await approve()).toMatchObject({ ok: false, code: 'REVISION_PREVIEW_CHANGED' });
      await setCompanyVat(tx, YEAR, PKP);
      expect(await approve()).toMatchObject({ ok: true });
      expect(await journalOf(tx, w, `JV-${invoice.invoiceNumber}-REV-1`)).toEqual({ TAX_INPUT: '-44000.00', stock: '44000.00' });
    });
  });
});

d('a Purchase Order', () => {
  const orderBody = (w: PurchaseFlowWorld, over: object = {}) => ({
    date: DAY, partyId: w.supplierA.id, saveAs: 'draft',
    items: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 100, unit: w.item.unit, estimatedRate: 10_000, taxPct: 11, ...over }],
  });

  it('is saved as a draft without a choice, sent only with one, and keeps the shared percentage of that day', async () => {
    await inWorld(PKP, async (tx, w) => {
      const actor = { userId: w.userId, role: 'Admin' };
      const draft = await callRoute(purchaseOrdersRouter, 'post', '/', { body: orderBody(w), ...actor });
      expect(draft.status).toBe(201);
      const params = { id: draft.body.id };
      expect(await callRoute(purchaseOrdersRouter, 'post', '/:id/submit', { params, ...actor })).toMatchObject({ status: 400, body: { code: 'VAT_TREATMENT_REQUIRED' } });
      const edited = await callRoute(purchaseOrdersRouter, 'put', '/:id', { params, body: orderBody(w, { vatTreatment: 'SHARED' }), ...actor });
      expect(edited.status).toBe(200);
      const [item] = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: params.id } });
      expect([item!.vatTreatment, Number(item!.vatSharePct)]).toEqual(['SHARED', 60]);
      expect((await callRoute(purchaseOrdersRouter, 'post', '/:id/submit', { params, ...actor })).status).toBeLessThan(300);
      expect((await callRoute(purchaseOrdersRouter, 'put', '/:id', { params, body: orderBody(w), ...actor })).body.code).toBe('VAT_TREATMENT_REQUIRED');
    });
  });
});

d('a Purchase Order from before the VAT status was filled in', () => {
  const NON_PKP: CompanyVat = { taxStatus: 'NON_PKP' };
  const draftOf = (tx: Tx, w: PurchaseFlowWorld) => submitPurchaseOrderInTx(tx, {
    date: DAY, partyId: w.supplierA.id, saveAs: 'draft',
    items: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 100, unit: w.item.unit, estimatedRate: 10_000, taxPct: 11 }],
  }, w.userId);
  const priceOfReceipt = async (tx: Tx, w: PurchaseFlowWorld, poId: string) => {
    const item = await tx.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: poId } });
    const { line } = await receive(tx, w, DAY, { order: { po: { id: poId }, item } });
    return [item.vatTreatment, Number(line.lockedUnitCost)];
  };

  it('a draft ordered at a Non PKP company has its VAT in the price of the STT', async () => {
    await inWorld({ taxStatus: null }, async (tx, w) => {
      const po = await draftOf(tx, w);
      await setCompanyVat(tx, YEAR, NON_PKP);
      await submitPurchaseOrderDraftInTx(tx, po.id, w.userId);
      expect(await priceOfReceipt(tx, w, po.id)).toEqual(['NON_CREDITABLE', 11_100]);
    });
  });

  it('so does one that waited for approval meanwhile', async () => {
    await inWorld({ taxStatus: null }, async (tx, w) => {
      const po = await draftOf(tx, w);
      await tx.purchaseOrder.update({ where: { id: po.id }, data: { approvalStatus: 'Pending' } });
      await setCompanyVat(tx, YEAR, NON_PKP);
      await applyPurchaseOrderApprovalDecisionInTx(tx, po.id, 'approve');
      expect(await priceOfReceipt(tx, w, po.id)).toEqual(['NON_CREDITABLE', 11_100]);
    });
  });
});

d('goods of a Customer', () => {
  it('cannot be ordered, received as own goods or billed', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { line } = await receive(tx, w, DAY);
      const base = await tx.inventoryItem.create({ data: { code: `VB-${w.item.id.slice(0, 8)}`, name: 'Gabah sendiri', unit: 'Kg', accountId: w.accounts.inventory.id } });
      await tx.inventoryItem.update({ where: { id: w.item.id }, data: { consignmentOwnerId: w.supplierB.id, baseItemId: base.id } });
      for (const attempt of [
        (t: Tx) => orderWithVat(t, w, DAY, 'CREDITABLE'), (t: Tx) => receive(t, w, DAY), (t: Tx) => bill(t, w, DAY, line.id, { vatTreatment: 'CREDITABLE' }),
      ]) await expect(inSavepoint(tx, attempt as (t: Tx) => Promise<unknown>)).rejects.toMatchObject({ code: 'ITEM_CONSIGNED' });
    });
  });
});
