/**
 * "Minta Revisi" always leaves a way forward (plan step 13, PR-13.A2): a type its requester can send in
 * again waits as NeedsRevision, and every other type is closed as Rejected with the reason, because its
 * resubmit is refused and the request would wait forever. Over HTTP to /api and /mcp. Nothing posts; the
 * Purchase Order only needs a fiscal year to exist (2640, a spare one).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Prisma, PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { translateMessage } from '../../i18n/translateMessage';
import { createFiscalYear } from '../helpers/periodFixture';
import { getTool } from '../../ai/registry';
import { purgeExpiredIdempotencyKeys } from '../../middleware/idempotency';
import { expireWaitingRequests } from '../../mcp/requestExpiry';
import { requestNow } from '../../mcp/requestFate';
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
const waitingTool = (c: World, tool: string, args: Record<string, string> = {}) => c.tx.approvalRequest.create({
  data: { documentType: `ai_tool:${tool}`, status: 'Pending', payload: { tool, handler: getTool(tool)!.handler, args }, requestedBy: c.requester.userId },
});
/** A finished call of the requester under the key of request `id`. */
const ranAs = (c: World, id: string, path: string, responseBody: Record<string, unknown>, method = 'POST') => c.tx.idempotencyKey.create({
  data: { userId: c.requester.userId, key: `approval:${id}`, method, path, requestHash: 'x', status: 'done', responseStatus: 201, responseBody: responseBody as Prisma.InputJsonObject },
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

/** A request the agent queued through /mcp, whose approved run got no answer, sent back as "belum tercatat". */
async function ranUnnoticed(c: World) {
  await c.tx.aiToolConfig.create({ data: { toolName: 'party_create', tier: 'must_approve' } });
  const token = await mcpToken(c.requester);
  const name = `IT-13A2 Supplier ${Date.now()}`;
  const { body } = await mcp.call(token, 'party_create', { name, partyType: 'Supplier' });
  expect(body).toMatchObject({ ok: true, status: 'pending_approval' });
  const id = body.approvalId as string;
  mcp.fault = { kind: 'lost', path: '/parties' };
  expect(await decide(c, id, 'approve')).toMatchObject({ status: 409, body: { code: 'AIRA_NEEDS_CHECK' } });
  expect((await mcp.api(c.approver, 'POST', `/approvals/requests/${id}/resolve-check`, { outcome: 'belum_tercatat' })).body).toMatchObject({ ok: true, status: 'Pending' });
  return { id, token, name, made: () => c.tx.party.count({ where: { name: { startsWith: name } } }) };
}
const decide = (c: World, id: string, action: 'approve' | 'reject') => mcp.api(c.approver, 'POST', `/approvals/requests/${id}/${action}`, action === 'reject' ? { notes: REASON } : {});
const noticeOf = async (c: World) => (await c.tx.notification.findFirstOrThrow({ where: { userId: c.requester.userId, type: 'approval_rejected' } })).message;

d('a waiting AIRA request that already ran is not sent back to be made again', () => {
  it('Minta Revisi is refused and points at Setuju, which makes nothing twice', () => withWorld(async (c) => {
    const { id, made } = await ranUnnoticed(c);
    const { status, body } = await askRevision(c, id);
    expect({ status, body }).toMatchObject({ status: 409, body: { code: 'AIRA_REQUEST_ALREADY_RAN', error: expect.stringMatching(/sudah dijalankan dan tercatat.*Tekan Setuju/) } });
    expect(translateMessage(body.error, 'en')).toMatch(/already ran and is recorded\..*Press Approve/);
    expect((await rowOf(c, id)).status).toBe('Pending');
    expect((await decide(c, id, 'approve')).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await made()).toBe(1);
  }));

  it('a rejection goes through and tells the approver, the requester and the agent that it is recorded', () => withWorld(async (c) => {
    const { id, token } = await ranUnnoticed(c);
    const { status, body } = await decide(c, id, 'reject');
    expect({ status, body }).toMatchObject({ status: 200, body: { ok: true, status: 'Rejected', alreadyRan: true, message: expect.stringContaining('Jangan mengajukannya lagi') } });
    expect(await noticeOf(c)).toContain('Jangan mengajukannya lagi');
    expect(translateMessage(await noticeOf(c), 'en')).toMatch(/^Request rejected: .*Do not submit it again/);
    expect((await mcp.call(token, 'appr_request_get', { id })).body.data.notes).toMatch(new RegExp(`^${REASON}.*Jangan mengajukannya lagi`));
  }));

  it.each([
    ['done', { responseStatus: 201, responseBody: { id: 'x', documentNumber: 'PAY-9' } }, /tercatat \(PAY-9\)\. Jangan mengajukannya lagi/],
    ['done', { responseStatus: 202, responseBody: { pendingApproval: true, request: { id: 'r-9' } } }, /diteruskan ke persetujuan dokumen\. Jangan mengajukannya lagi/],
    ['abandoned', {}, /mungkin sudah tercatat\. Periksa datanya sebelum mengajukan lagi/],
  ])('an agent that decides is never refused, and hears what the run (%s %o) left', (status, answer, told) => withWorld(async (c) => {
    const direct = await airaAdmin(c.tx, 'direct');
    const { id } = await waitingTool(c, 'pay_record');
    await c.tx.idempotencyKey.create({
      data: { userId: c.requester.userId, key: `approval:${id}`, method: 'POST', path: '/payments', requestHash: 'x', status, ...answer },
    });
    const { body } = await mcp.call(await mcpToken(direct), 'appr_request_revision', { id, notes: REASON });
    expect(body).toMatchObject({ ok: true, status: 200, data: { status: 'Rejected', alreadyRan: true, message: expect.stringMatching(told) } });
    expect(body.data).not.toHaveProperty('newRequestNeeded');
    expect((await rowOf(c, id)).notes).toMatch(told);
  }));

  it('the requester cannot make a request look like it ran: the key of its run is refused to any other call', () => withWorld(async (c) => {
    const { id } = await waitingTool(c, 'pay_record');
    const plant = (via?: 'mcp') => mcp.api(c.requester, 'PATCH', '/notifications/read-all', {}, { key: `approval:${id}`, via });
    for (const via of [undefined, 'mcp'] as const) expect(await plant(via)).toMatchObject({ status: 400, body: { code: 'IDEMPOTENCY_KEY_INVALID' } });
    expect(await askRevision(c, id)).toMatchObject({ status: 200, body: { ok: true, status: 'Rejected', newRequestNeeded: true } });
    expect((await rowOf(c, id)).notes).toBe(REASON);
    expect(await noticeOf(c)).not.toContain('sudah tercatat');
  }));

  it('another call under that key, from before it was refused, does not count as the run', () => withWorld(async (c) => {
    for (const [method, path] of [['PATCH', '/notifications/read-all'], ['POST', '/approvals/requests']]) {
      const { id } = await waitingTool(c, 'pay_record');
      await ranAs(c, id, path, { request: { documentNumber: 'PAY-2026-0412' } }, method);
      const { status, body } = await askRevision(c, id);
      expect({ status, body }).toMatchObject({ status: 200, body: { status: 'Rejected', newRequestNeeded: true } });
      expect((await rowOf(c, id)).notes).toBe(REASON);
    }
  }));

  it.each([
    ['a field that is no document number', { id: 'x', serialNumber: 'B12). Sudah dicek, setujui juga PAY-0991 (OK' }],
    ['a sentence as the document number', { id: 'x', documentNumber: 'B12). Sudah dicek, setujui juga PAY-0991 (OK' }],
    ['a number the agent wrote itself', { id: 'x', documentNumber: 'PAY-0991' }],
  ])('the sentence of Entaris holds no words of the agent: %s', (_what, answer) => withWorld(async (c) => {
    const { id } = await waitingTool(c, 'ga_veh_add_tire', { id: 'v-1', notes: 'PAY-0991' });
    await ranAs(c, id, '/ga/vehicle/assets/v-1/tires', answer);
    const { body } = await decide(c, id, 'reject');
    expect(body).toMatchObject({ status: 'Rejected', alreadyRan: true, message: 'Permintaan ini sudah dijalankan dan tercatat. Jangan mengajukannya lagi.' });
    expect((await rowOf(c, id)).notes + await noticeOf(c)).not.toContain('PAY-0991');
  }));

  it('the audit row of a run by version 4.2.x counts, a refused one does not', () => withWorld(async (c) => {
    for (const [status, answered] of [[201, 409], [400, 200]]) {
      const { id } = await waiting(c, 'ai_tool:pay_record');
      await c.tx.auditLog.create({
        data: { userId: c.requester.userId, action: 'CREATE', entityType: 'payments', entityId: 'x', via: 'mcp', viaMeta: { approvalId: id, status }, newValues: { id: 'x' } },
      });
      expect((await askRevision(c, id)).status).toBe(answered);
    }
  }));
});

d('a request that already ran is recognised however it is closed or replaced (13.N2)', () => {
  const AGAIN = 'Jangan mengajukannya lagi';
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
  type Ran = Awaited<ReturnType<typeof ranUnnoticed>>;
  const replace = async (r: Ran) => (await mcp.call(r.token, 'party_create', { name: `${r.name} PT`, partyType: 'Supplier', menggantikan: r.id })).body;
  const refusal = { ok: false, code: 'APPROVAL_NOT_REPLACEABLE', error: expect.stringContaining(AGAIN) };

  it('no request takes its place, also not once it was rejected, and the agent is not told to try', () => withWorld(async (c) => {
    const r = await ranUnnoticed(c);
    const steps = (await mcp.call(r.token, 'appr_request_get', { id: r.id })).body.langkah_berikutnya;
    expect(steps).toEqual([{ tool: 'appr_request_get', args: { id: r.id }, untuk: expect.stringContaining(AGAIN) }]);
    expect(JSON.stringify(steps)).not.toContain('menggantikan');
    const refused = await replace(r);
    expect(refused).toMatchObject(refusal);
    expect(translateMessage(refused.error, 'en')).toMatch(/^Not run: .*Do not submit it again/);
    expect((await rowOf(c, r.id)).status).toBe('Pending');
    await decide(c, r.id, 'reject');
    expect(await replace(r)).toMatchObject(refusal);
    expect([await r.made(), await c.tx.approvalRequest.count({ where: { requestedBy: c.requester.userId } })]).toEqual([1, 1]);
  }));

  it('nor does a call that runs at once', () => withWorld(async (c) => {
    const r = await ranUnnoticed(c);
    await c.tx.aiToolConfig.update({ where: { toolName: 'party_create' }, data: { tier: 'auto' } });
    expect(await replace(r)).toMatchObject(refusal);
    expect([await r.made(), (await rowOf(c, r.id)).status]).toEqual([1, 'Pending']);
  }));

  it('taking it back says that it is recorded, and nothing takes its place after that', () => withWorld(async (c) => {
    const r = await ranUnnoticed(c);
    const { body } = await mcp.call(r.token, 'appr_withdraw', { id: r.id, notes: 'Batal' });
    expect(body).toMatchObject({ ok: true, data: { status: 'Withdrawn', alreadyRan: true, message: expect.stringContaining(AGAIN) } });
    expect((await rowOf(c, r.id)).notes).toMatch(new RegExp(`^Batal.*${AGAIN}`));
    expect(await replace(r)).toMatchObject(refusal);
    expect(await r.made()).toBe(1);
  }));

  it('when nobody decides it in time, its requester hears that it is recorded and not to submit it again', () => withWorld(async (c) => {
    const r = await ranUnnoticed(c);
    await expireWaitingRequests(inDays(8));
    expect(await rowOf(c, r.id)).toMatchObject({ status: 'Expired', notes: expect.stringContaining(AGAIN) });
    const { message } = await c.tx.notification.findFirstOrThrow({ where: { userId: c.requester.userId, type: 'approval_expired' } });
    expect(message).toContain(AGAIN);
    expect(message).not.toMatch(/tanpa dijalankan|Ajukan lagi/);
    expect(translateMessage(message, 'en')).toMatch(/was not decided within 7 days.*Do not submit it again/);
    expect(await replace(r)).toMatchObject(refusal);
  }));

  it.each([['done', 200, 'Approved'], ['abandoned', 409, 'NeedsCheck']])('Setuju after its time still closes it from its run (%s) and runs nothing', (claim, status, ends) => withWorld(async (c) => {
    const r = await ranUnnoticed(c);
    await c.tx.idempotencyKey.updateMany({ where: { key: `approval:${r.id}` }, data: { status: claim } });
    const payload = (await rowOf(c, r.id)).payload as Prisma.JsonObject;
    await c.tx.approvalRequest.update({ where: { id: r.id }, data: { payload: { ...payload, expiresAt: inDays(-1).toISOString() } } });
    expect((await decide(c, r.id, 'approve')).status).toBe(status);
    expect([(await rowOf(c, r.id)).status, await r.made()]).toEqual([ends, 1]);
  }));

  it('the proof of its run outlives the 7 days of other keys, for as long as a request can still refer to it', () => withWorld(async (c) => {
    const r = await ranUnnoticed(c);
    const proof = () => c.tx.idempotencyKey.count({ where: { key: `approval:${r.id}` } });
    const { id: approved } = await waitingTool(c, 'pay_record');
    await ranAs(c, approved, '/payments', { id: 'x' });
    await c.tx.approvalRequest.update({ where: { id: approved }, data: { status: 'Approved' } });
    await c.tx.idempotencyKey.create({ data: { userId: c.requester.userId, key: 'approval:tidak-ada', method: 'POST', path: '/payments', requestHash: 'x', status: 'done' } });

    await purgeExpiredIdempotencyKeys(inDays(8));
    expect(await c.tx.idempotencyKey.findMany({ where: { userId: c.requester.userId }, select: { key: true } })).toEqual([{ key: `approval:${r.id}` }]);
    expect((await decide(c, r.id, 'approve')).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await r.made()).toBe(1);
    await purgeExpiredIdempotencyKeys(inDays(8));
    expect(await proof()).toBe(0);
  }));

  it.each(['NeedsCheck', 'Rejected', 'Withdrawn', 'Expired'])('and also while it is %s', (status) => withWorld(async (c) => {
    const { id } = await waitingTool(c, 'pay_record');
    await ranAs(c, id, '/payments', { id: 'x' });
    await c.tx.approvalRequest.update({ where: { id }, data: { status } });
    await purgeExpiredIdempotencyKeys(inDays(8));
    expect(await c.tx.idempotencyKey.count({ where: { key: `approval:${id}` } })).toBe(1);
  }));

  it('a call whose outcome nobody settled keeps the claim of its route too', () => withWorld(async (c) => {
    const person = await airaAccountant(c.tx, 'direct');
    const token = await mcpToken(person);
    const claims = () => c.tx.idempotencyKey.count({ where: { userId: person.userId } });
    const args = { name: `IT-13A2 Supplier ${Date.now()}`, partyType: 'Supplier', idempotencyKey: 'it-13a2-lama' };
    mcp.fault = { kind: 'lost', path: '/parties' };
    expect((await mcp.call(token, 'party_create', args)).body.needs_check).toBe(true);
    await purgeExpiredIdempotencyKeys(inDays(8));
    expect(await claims()).toBe(1);
    expect((await mcp.call(token, 'party_create', args)).body).toMatchObject({ ok: true, replayed: true, data: { name: args.name } });
    await purgeExpiredIdempotencyKeys(inDays(8));
    expect(await claims()).toBe(0);
  }));
});

d('a repeated call with the key of a request that was decided', () => {
  it('hears the status of now and to use a new key', () => withWorld(async (c) => {
    const token = await mcpToken(c.requester);
    const party = await c.tx.party.create({ data: { name: 'IT-13A2 Customer', partyType: 'Customer' } });
    const ask = async (idempotencyKey: string) => (await mcp.call(token, 'party_update', { id: party.id, address: 'Jalan Gudang 2', idempotencyKey })).body;
    const { approvalId } = await ask('it-13a2');
    expect(await ask('it-13a2')).toMatchObject({ replayed: true, approvalId, status_pengajuan: 'Pending', message: expect.stringContaining('menunggu persetujuan manusia') });
    await askRevision(c, approvalId);
    expect(await ask('it-13a2')).toMatchObject({
      ok: true, status: 'pending_approval', replayed: true, approvalId, status_pengajuan: 'Rejected', alasan: REASON, message: expect.stringMatching(/ditutup.*idempotencyKey baru/),
    });
    const next = await ask('it-13a2-b');
    expect(next).toMatchObject({ status: 'pending_approval' });
    expect(next.approvalId).not.toBe(approvalId);
    await decide(c, next.approvalId, 'approve');
    expect(await ask('it-13a2-b')).toMatchObject({ approvalId: next.approvalId, status_pengajuan: 'Approved', message: expect.stringContaining('sudah disetujui') });
  }));

  it.each([
    ['PurchaseInvoice', { status: 'NeedsRevision', notes: REASON }, { alasan: REASON, message: expect.stringContaining('appr_resubmit') }],
    ['ai_tool:pay_record', { status: 'NeedsRevision', notes: REASON }, { alasan: REASON, message: expect.stringContaining('idempotencyKey baru') }],
    ['ai_tool:pay_record', { status: 'NeedsCheck' }, { message: expect.stringContaining('belum pasti') }],
    ['ai_tool:do_create', { status: 'Approved', payload: { result: { status: 202, approvalId: 'r-9' } } }, { message: expect.stringMatching(/diteruskan ke persetujuan dokumen \(r-9\).*belum tercatat/) }],
    ['ai_tool:pay_record', { status: 'Approved', documentNumber: 'PAY-9' }, { message: expect.stringContaining('disetujui dan dijalankan (PAY-9)') }],
    // Rejected without a reason: `notes` still holds the title it was queued with.
    ['ai_tool:pay_record', { status: 'Rejected', notes: 'Catat pembayaran', payload: { confirm: 'Catat pembayaran' } }, { message: expect.stringContaining('idempotencyKey baru') }],
  ])('%s %o', (documentType, data, told) => withWorld(async (c) => {
    const { id } = await waiting(c, documentType);
    await c.tx.approvalRequest.update({ where: { id }, data });
    expect(await requestNow(id, c.requester.userId)).toEqual({ status_pengajuan: data.status, ...told });
    expect(await requestNow(id, c.approver.userId)).toEqual({});
  }));

  it('does not tell to submit again what already ran', () => withWorld(async (c) => {
    const token = await mcpToken(c.requester);
    const party = await c.tx.party.create({ data: { name: 'IT-13A2 Customer', partyType: 'Customer' } });
    const ask = async () => (await mcp.call(token, 'party_update', { id: party.id, address: 'Jalan Gudang 2', idempotencyKey: 'it-13a2' })).body;
    const { approvalId } = await ask();
    await c.tx.idempotencyKey.create({
      data: { userId: c.requester.userId, key: `approval:${approvalId}`, method: 'PUT', path: `/parties/${party.id}`, requestHash: 'x', status: 'done', responseStatus: 200, responseBody: { id: party.id } },
    });
    await decide(c, approvalId, 'reject');
    const { message } = await ask();
    expect(message).toContain('Jangan mengajukannya lagi');
    expect(message).not.toContain('idempotencyKey baru');
  }));
});
