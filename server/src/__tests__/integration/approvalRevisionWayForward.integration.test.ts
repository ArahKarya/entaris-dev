/**
 * "Minta Revisi" always leaves a way forward (plan step 13, PR-13.A2): a type its requester can send in
 * again waits as NeedsRevision, and every other type is closed as Rejected with the reason, because its
 * resubmit is refused and the request would wait forever. Over HTTP to /api and /mcp. Nothing posts; the
 * Purchase Order only needs a fiscal year to exist (2640, a spare one).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { translateMessage } from '../../i18n/translateMessage';
import { createFiscalYear } from '../helpers/periodFixture';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type Person } from '../helpers/mcpHarness';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const mcp = new McpHarness();
const REASON = 'Alamatnya keliru, pakai alamat gudang';

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

interface World { tx: Tx; requester: Person; approver: Person }
const withWorld = (fn: (c: World) => Promise<void>) => inRollback(state, async (tx) => {
  await fn({ tx, requester: await airaAccountant(tx, 'standard'), approver: await airaAdmin(tx, 'read') });
});

const waiting = (c: World, documentType: string, documentId: string | null = null) => c.tx.approvalRequest.create({
  data: { documentType, documentId, status: 'Pending', payload: documentId ? undefined : { old: true }, requestedBy: c.requester.userId },
});
const askRevision = (c: World, id: string) => mcp.api(c.approver, 'POST', `/approvals/requests/${id}/request-revision`, { notes: REASON });
const resubmit = (c: World, id: string) => mcp.api(c.requester, 'PUT', `/approvals/requests/${id}/resubmit`, { payload: {} });
const rowOf = (c: World, id: string) => c.tx.approvalRequest.findUniqueOrThrow({ where: { id } });

d('request-revision leaves a way forward for every type', () => {
  it.each(['ai_tool:pay_record', 'SalesReturn', 'DeliveryOrder', 'ProductionRunEdit', 'PurchaseInvoiceRevisePrice', 'SalesInvoiceCloseRemainder', 'SalesInvoice'])(
    '%s cannot be sent in again: closed as Rejected, and the requester is told to make a new one', (documentType) => withWorld(async (c) => {
      const { id } = await waiting(c, documentType);
      expect(await askRevision(c, id)).toEqual({ status: 200, body: { ok: true, status: 'Rejected', documentType, newRequestNeeded: true } });
      expect(await rowOf(c, id)).toMatchObject({ status: 'Rejected', notes: REASON, rejectedBy: c.approver.userId, decidedAt: expect.any(Date) });
      const notice = await c.tx.notification.findFirstOrThrow({ where: { userId: c.requester.userId } });
      expect(notice).toMatchObject({ type: 'approval_rejected', message: expect.stringContaining(`perlu diperbaiki: ${REASON}`) });
      expect(notice.message).toContain('ajukan yang baru');
      expect(translateMessage(notice.message, 'en')).toBe(`The request needs fixing: ${REASON}. This request is closed; submit a new one after fixing it.`);
      expect((await askRevision(c, id)).status).toBe(409);
    }),
  );

  it.each(['PurchaseInvoice', 'PurchaseReturn', 'ProductionRun'])('%s waits for its requester, whose payload the resubmit reads', (documentType) => withWorld(async (c) => {
    const { id } = await waiting(c, documentType);
    expect(await askRevision(c, id)).toEqual({ status: 200, body: { ok: true, status: 'NeedsRevision', documentType } });
    // Refused for what the payload holds, not because of the type.
    const { status, body } = await resubmit(c, id);
    expect([status, body.error]).toEqual([400, expect.stringMatching(/tidak valid/)]);
  }));

  it('a Purchase Order goes back to an open draft that can be submitted again', () => withWorld(async (c) => {
    const supplier = await c.tx.party.create({ data: { name: 'IT-13A2 Supplier', partyType: 'Supplier' } });
    const { id: fiscalYearId } = await createFiscalYear(c.tx, { year: 2640 });
    const po = await c.tx.purchaseOrder.create({
      data: {
        poNumber: `PO-IT13A2-${Date.now()}`, partyId: supplier.id, date: new Date('2640-05-04'), fiscalYearId, createdBy: c.requester.userId,
        status: 'Draft', approvalStatus: 'Pending',
      },
    });
    const { id } = await waiting(c, 'PurchaseOrder', po.id);
    expect((await askRevision(c, id)).body).toMatchObject({ ok: true, status: 'NeedsRevision' });
    expect(await c.tx.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).toMatchObject({ status: 'Draft', approvalStatus: 'Rejected', approvalNote: REASON });
  }));
});

d('an agent whose request was sent back', () => {
  it('reads the reason with appr_request_get, and its corrected call waits as a new request', () => withWorld(async (c) => {
    const token = await mcpToken(c.requester);
    const party = await c.tx.party.create({ data: { name: 'IT-13A2 Customer', partyType: 'Customer' } });
    const ask = async (address: string): Promise<string> => {
      const { body, text } = await mcp.call(token, 'party_update', { id: party.id, address });
      expect(body, text).toMatchObject({ ok: true, status: 'pending_approval' });
      return body.approvalId;
    };
    const first = await ask('Jalan Keliru 1');
    expect((await askRevision(c, first)).body).toMatchObject({ status: 'Rejected', newRequestNeeded: true });
    const read = await mcp.call(token, 'appr_request_get', { id: first });
    expect(read.body.data).toMatchObject({ status: 'Rejected', notes: REASON });

    const second = await ask('Jalan Gudang 2');
    expect(second).not.toBe(first);
    expect((await mcp.api(c.approver, 'POST', `/approvals/requests/${second}/approve`, {})).body).toMatchObject({ ok: true, status: 'Approved' });
    expect((await c.tx.party.findUniqueOrThrow({ where: { id: party.id } })).address).toBe('Jalan Gudang 2');
  }));

  it('an agent that decides is told so in the answer of appr_request_revision', () => withWorld(async (c) => {
    const direct = await airaAdmin(c.tx, 'direct');
    const { id } = await waiting(c, 'SalesReturn');
    const { body } = await mcp.call(await mcpToken(direct), 'appr_request_revision', { id, notes: REASON });
    expect(body).toMatchObject({ ok: true, status: 200, data: { status: 'Rejected', newRequestNeeded: true } });
  }));
});
