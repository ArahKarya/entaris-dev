/**
 * Production runs for a Customer as the form and the approval queue send them (step 12, rule 21, fixture year
 * 2693): the body of the form through the routes, and what is refused before a request waits for approval.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import approvalsRouter from '../../routes/approvals';
import productionRunsRouter from '../../routes/inventory/productionRuns';
import draftsRouter from '../../routes/inventory/productionRunDrafts';
import { buildApprovalComparison } from '../../services/approvalEditRequests';
import { ITEM_CONSIGNED } from '../../services/inventory/consignmentGuard';
import { CONSIGNMENT_INPUT_REQUIRED, CONSIGNMENT_PRICE_NOT_ALLOWED } from '../../services/production/consignmentRun';
import { estimateProductionRun } from '../../services/production/productionEstimate';
import { inConsignmentWorld, receiveConsigned, receiveOwn, runToll, tollBody, variantOf, type ConsignmentWorld } from '../helpers/consignmentWorld';
import { createCapUser } from '../helpers/rbacFixture';
import { bookOf } from '../helpers/salesFlowFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const TIMEOUT = 180_000;
const inWorld = (fn: (w: ConsignmentWorld) => Promise<void>) => () => inConsignmentWorld(state, 2693, fn);

/** Paddy of both Customers, own paddy and own bags. */
async function stocked(w: ConsignmentWorld) {
  await receiveConsigned(w, { qty: 3_000 });
  await receiveConsigned(w, { qty: 1_000, owner: w.customerB });
  await receiveOwn(w, w.item, 1_000, 6_000);
  await receiveOwn(w, w.bag, 100, 1_000, 'pcs');
  return { x: await variantOf(w, w.item), b: await variantOf(w, w.item, w.customerB) };
}

d('a run for a Customer with a by-product, as the form sends it', () => {
  // The form sends Rp 0; AIRA and the API may leave the value out.
  it.each([['0', 0], ['no value', null]])('is saved, posted and edited with %s', (_name, unitPrice) => inWorld(async (w) => {
    await stocked(w);
    const outputs = [{ itemId: w.rice.id, quantity: 650, unitPrice: null, isByProduct: false }, { itemId: w.bran.id, quantity: 100, unitPrice, isByProduct: true }];
    const body = { ...(await tollBody(w)), outputs };
    // Every run starts as a draft.
    const made = await callRoute(productionRunsRouter, 'post', '/', { userId: w.userId, body });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const draft = { userId: w.userId, params: { id: made.body.draft.id as string } };
    const saved = await callRoute(draftsRouter, 'put', '/:id', { ...draft, body });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await estimateProductionRun(w.tx, body, w.userId)).total.toNumber()).toBe(400_000);
    const run = await callRoute(draftsRouter, 'post', '/:id/post', draft);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const bran = await variantOf(w, w.bran);
    expect(await bookOf(w.tx, bran.id)).toMatchObject({ stock: '100.000', value: '0.00' });
    expect(await bookOf(w.tx, (await variantOf(w, w.rice)).id)).toMatchObject({ stock: '650.000', value: '400000.00' });

    const edited = await callRoute(productionRunsRouter, 'put', '/:id', {
      userId: w.userId, params: { id: run.body.id }, body: { ...body, outputs: [outputs[0], { ...outputs[1], quantity: 90 }] },
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await bookOf(w.tx, bran.id)).toMatchObject({ stock: '90.000', value: '0.00' });
  })(), TIMEOUT);

  it('of our own still needs the value of its by-product', inWorld(async (w) => {
    await stocked(w);
    const refused = await callRoute(productionRunsRouter, 'post', '/', {
      userId: w.userId,
      body: { ...(await tollBody(w)), consignmentOwnerId: null, inputs: [{ itemId: w.item.id, quantity: 100 }], outputs: [{ itemId: w.rice.id, quantity: 60 }, { itemId: w.bran.id, quantity: 10, isByProduct: true }] },
    });
    expect([refused.status, refused.body.error]).toEqual([400, 'NRV produk sampingan wajib diisi (minimal 0).']);
  }), TIMEOUT);
});

d('a run for a Customer that waits for approval', () => {
  const staffOf = (w: ConsignmentWorld) => createCapUser(w.tx, ['production.hpp_override'], { perms: { production: 'edit' } });

  it('an edit on the wrong goods or with a price is refused and leaves no request', inWorld(async (w) => {
    const { x, b } = await stocked(w);
    const run = await runToll(w);
    const staff = await staffOf(w);
    const { consignmentOwnerId: _owner, ...body } = await tollBody(w);
    const send = (over: object) => callRoute(productionRunsRouter, 'put', '/:id', { ...staff, params: { id: run.id }, body: { ...body, ...over } });
    const bags = { itemId: w.bag.id, quantity: 40 };
    for (const [over, code] of [
      [{ inputs: [{ itemId: x.id, quantity: 900 }, { itemId: b.id, quantity: 100 }] }, ITEM_CONSIGNED],
      [{ inputs: [{ itemId: w.item.id, quantity: 900 }, bags] }, CONSIGNMENT_INPUT_REQUIRED],
      [{ consignmentOwnerId: null }, ITEM_CONSIGNED],
      [{ outputs: [{ itemId: w.rice.id, quantity: 650, unitPrice: 500 }], hppOverrideReason: 'Harga pasar di bawah biaya' }, CONSIGNMENT_PRICE_NOT_ALLOWED],
    ] as const) {
      const refused = await send(over);
      expect([refused.status, refused.body.code], JSON.stringify(refused.body)).toEqual([400, code]);
    }
    expect(await w.tx.approvalRequest.count({ where: { documentType: 'ProductionRunEdit', documentId: run.id } })).toBe(0);
    // The calculated price sent back is no typed price, on our item as on the Customer's.
    const queued = await send({ outputs: [{ itemId: w.rice.id, quantity: 640, unitPrice: 615.384615 }] });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
  }), TIMEOUT);

  it('an edit that makes our own run one for a Customer shows the Customer to the approver', inWorld(async (w) => {
    await stocked(w);
    const run = await runToll(w, { consignmentOwnerId: null, inputs: [{ itemId: w.item.id, quantity: 1_000 }], outputs: [{ itemId: w.rice.id, quantity: 650 }] });
    const queued = await callRoute(productionRunsRouter, 'put', '/:id', { ...(await staffOf(w)), params: { id: run.id }, body: await tollBody(w) });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    const details = buildApprovalComparison(queued.body.request)!.sections.find((s) => s.key === 'runDetails')!;
    expect(details.rows).toContainEqual({
      key: 'consignmentOwner', label: 'Jasa maklon untuk Customer', before: null, after: w.customer.name, kind: 'text', changed: true,
    });
  }), TIMEOUT);

  it('a returned request sent again for the wrong Customer is refused and stays with its maker', inWorld(async (w) => {
    await stocked(w);
    const staff = await staffOf(w);
    const body = await tollBody(w);
    const request = await w.tx.approvalRequest.create({
      data: { documentType: 'ProductionRun', payload: JSON.parse(JSON.stringify(body)), requestedBy: staff.userId, amount: 1_000, status: 'NeedsRevision' },
    });
    const send = (payload: object) => callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', { ...staff, params: { id: request.id }, body: { payload } });
    const refused = await send({ ...body, consignmentOwnerId: w.customerB.id });
    expect([refused.status, refused.body.code]).toEqual([400, ITEM_CONSIGNED]);
    expect(await w.tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({ status: 'NeedsRevision' });
    const sent = await send(body);
    expect([sent.status, sent.body.status], JSON.stringify(sent.body)).toEqual([200, 'Pending']);
  }), TIMEOUT);
});
