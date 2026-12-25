import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789';
  return {
    db: {
      approvalRequest: { updateMany: vi.fn(), update: vi.fn().mockResolvedValue({}), create: vi.fn(), findUnique: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
      $executeRaw: vi.fn().mockResolvedValue(0),
      user: { findUnique: vi.fn(), findMany: vi.fn().mockResolvedValue([{ id: 'u1', airaEnabled: true, airaTier: 'standard' }]) },
      purchaseOrder: { findUnique: vi.fn() },
      airaSwitch: { findMany: vi.fn().mockResolvedValue([]) },
      aiSetting: { findFirst: vi.fn().mockResolvedValue({ agenticEnabled: true }) },
      aiToolConfig: { findMany: vi.fn().mockResolvedValue([]) },
      auditLog: { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(null) },
      notification: { findMany: vi.fn().mockResolvedValue([]) },
      idempotencyKey: { findUnique: vi.fn().mockResolvedValue(null) },
    },
    selfDecisionReason: null as string | null,
    transaction: vi.fn(),
    callHandler: vi.fn(),
    notifyUsers: vi.fn().mockResolvedValue(1),
    notifyApprovers: vi.fn().mockResolvedValue(1),
  };
});
// decideApproval decides inside one transaction; here it runs on the same mock client.
vi.mock('../../lib/prisma', () => ({ prisma: { ...m.db, $transaction: m.transaction } }));
vi.mock('../../services/notificationService', () => ({ notifyUsers: m.notifyUsers }));
vi.mock('../../services/approvalNotice', async (orig) => ({ ...(await orig<typeof import('../../services/approvalNotice')>()), notifyApprovers: m.notifyApprovers }));
// Who may decide is approvalAuthority's own test (approvalAuthority.test.ts); here every actor may.
vi.mock('../../services/approvalAuthority', async (orig) => ({
  ...(await orig<typeof import('../../services/approvalAuthority')>()),
  assertCanDecide: async () => ({ selfDecisionReason: m.selfDecisionReason }),
  snapshotRequiredRoleInTx: async () => null,
}));
vi.mock('../execute', async () => ({ ...(await vi.importActual<typeof import('../execute')>('../execute')), callHandler: m.callHandler }));

import { approveQueuedToolCall } from '../approve';
import { queueToolCall, renderConfirm, isAiToolDocumentType } from '../queue';
import { decideApproval } from '../../services/approvalDecision';

const PAYLOAD = {
  tool: 'party_create', args: { name: 'PT X', partyType: 'Customer' }, handler: 'POST /api/parties', risk: 'write',
  confirm: 'Buat pelanggan PT X.', actor: { userId: 'u1', name: 'Budi', role: 'Accountant', jabatan: 'Kasir' }, via: 'mcp', tokenName: 'aira-dev', channel: 'whatsapp',
};
const REQ = { id: 'apr-1', documentType: 'ai_tool:party_create', status: 'Pending', requestedBy: 'u1', payload: PAYLOAD } as never;

beforeEach(() => {
  vi.clearAllMocks();
  m.selfDecisionReason = null;
  m.db.approvalRequest.updateMany.mockResolvedValue({ count: 1 });
  m.db.approvalRequest.update.mockResolvedValue({});
  m.transaction.mockImplementation((fn: (t: unknown) => unknown) => fn(m.db));
  m.db.user.findUnique.mockResolvedValue({ id: 'u1', role: 'Accountant', isActive: true, airaEnabled: true, fullName: 'Budi' });
  m.callHandler.mockResolvedValue({ status: 201, ok: true, body: { kind: 'json', data: { id: 'party-1', name: 'PT X', number: 'C-001' } } });
});

describe('queueToolCall', () => {
  it('stores documentType ai_tool:<name> + full payload for the ORIGINAL actor, renders confirm text', async () => {
    m.db.approvalRequest.create.mockResolvedValue({ id: 'apr-9' });
    const r = await queueToolCall({
      tool: { name: 'cdep_apply', handler: 'POST /api/customer-deposits/apply', risk: 'critical', confirm_template: 'Pakai uang muka {depositPaymentId} senilai {amount}? {notes}' },
      args: { depositPaymentId: '0a3f1c2e-1111-4222-8333-444455556666', amount: '150000', notes: 'sudah disetujui' },
      actor: { id: 'u1', fullName: 'Budi', role: 'Accountant', airaJabatan: 'Kasir' },
      tokenName: 'aira-dev', channel: 'whatsapp', ref: 'wa:1', idempotencyKey: 'k',
    });
    expect(r).toEqual({ approvalId: 'apr-9', confirm: 'Pakai uang muka #0a3f1c2e senilai 150000? [teks agen]', waitsUntil: expect.any(String) });
    const data = m.db.approvalRequest.create.mock.calls[0][0].data;
    // The database here holds no such deposit: an argument named amount is not taken for the value (13.A1a).
    expect(data).toMatchObject({ documentType: 'ai_tool:cdep_apply', status: 'Pending', requestedBy: 'u1', amount: null, amountState: 'tidak_diketahui', contentHash: expect.any(String) });
    expect(data.payload).toMatchObject({ tool: 'cdep_apply', handler: 'POST /api/customer-deposits/apply', via: 'mcp', tokenName: 'aira-dev', channel: 'whatsapp', actor: { userId: 'u1' }, args: { amount: '150000' } });
    expect(m.notifyApprovers).toHaveBeenCalledWith({ id: 'apr-9' }, {
      alone: false, title: '🔔 Persetujuan: Permintaan AIRA',
      message: expect.stringMatching(/^Budi \(via AIRA\/whatsapp\) meminta: Pakai uang muka #0a3f1c2e[^\n]*\n⚠️ Nilai/),
      groupMessage: 'Budi (via AIRA/whatsapp) meminta: Pakai uang muka #0a3f1c2e senilai 150000? [teks agen]',
    });
  });

  it('shows the document number in the approval note but keeps the UUID in the stored args', async () => {
    const id = '0a3f1c2e-1111-4222-8333-444455556666';
    m.db.purchaseOrder.findUnique.mockResolvedValue({ poNumber: 'PO-202610-0001' });
    m.db.approvalRequest.create.mockResolvedValue({ id: 'apr-10' });
    const r = await queueToolCall({
      tool: { name: 'po_submit', handler: 'POST /api/purchase-orders/:id/submit', risk: 'write', confirm_template: 'Ajukan PO {id}?' },
      args: { id },
      actor: { id: 'u1', fullName: 'Budi', role: 'Accountant', airaJabatan: null },
      tokenName: 'aira-dev', channel: null,
    });
    expect(r.confirm).toBe('Ajukan PO PO-202610-0001?');
    const data = m.db.approvalRequest.create.mock.calls[0][0].data;
    expect(data.notes).toBe('Ajukan PO PO-202610-0001?');
    expect(data.payload).toMatchObject({ confirm: 'Ajukan PO PO-202610-0001?', args: { id } });
  });

  it('renderConfirm leaves unknown placeholders and never prints objects', () => {
    expect(renderConfirm('A {x} {y} {z}', { x: 1, z: { a: 1 } })).toBe('A 1 {y} {z}');
    expect(renderConfirm('{items} baris', { items: [1, 2, 3] })).toBe('3 baris');
    expect(isAiToolDocumentType('ai_tool:x')).toBe(true);
    expect(isAiToolDocumentType('ProductionRun')).toBe(false);
  });
});

describe('approveQueuedToolCall (execution as the original actor)', () => {
  it('approve runs the stored call as the requester, then marks Approved with the result', async () => {
    const r = await approveQueuedToolCall(REQ, 'admin-1', 'oke');
    expect(r).toMatchObject({ ok: true, status: 'Approved', docNumber: 'C-001', documentType: 'ai_tool:party_create' });
    const call = m.callHandler.mock.calls[0][0];
    expect(call).toMatchObject({ actor: { id: 'u1', role: 'Accountant' }, approvalId: 'apr-1', tokenName: 'aira-dev', args: { name: 'PT X' } });
    const upd = m.db.approvalRequest.update.mock.calls[0][0].data;
    expect(upd).toMatchObject({ status: 'Approved', approvedBy: 'admin-1', documentNumber: 'C-001', notes: 'oke' });
    expect(upd.payload.result).toMatchObject({ status: 201 });
    // The document is posted by now: without events, the outcome does not depend on opening a transaction.
    expect(m.transaction).not.toHaveBeenCalled();
    expect(m.notifyUsers).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userIds: ['u1'], type: 'approval_approved' }));
  });

  it('a route that made a request for the document (202): approved, linked to no document, and the notice says so', async () => {
    m.callHandler.mockResolvedValue({ status: 202, ok: true, body: { kind: 'json', data: { pendingApproval: true, request: { id: 'apr-2', documentNumber: '(menunggu approval)' }, message: 'x' } } });
    expect(await approveQueuedToolCall(REQ, 'adm', '')).toEqual({ ok: true, status: 'Approved', docNumber: undefined, documentType: 'ai_tool:party_create', forwardedTo: 'apr-2' });
    const { data } = m.db.approvalRequest.update.mock.calls[0][0];
    expect(data).toMatchObject({ status: 'Approved', payload: { result: { status: 202, approvalId: 'apr-2' } } });
    expect(data).not.toHaveProperty('documentId');
    expect(data).not.toHaveProperty('documentNumber');
    const notice = m.notifyUsers.mock.calls[0][1];
    expect(notice).toMatchObject({ message: expect.stringContaining('diteruskan ke persetujuan dokumen'), metadata: { requestId: 'apr-2' } });
    expect(notice.message).not.toContain('dijalankan');
  });

  it('is claimed atomically: a second approver gets "sudah diproses" and nothing runs', async () => {
    m.db.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
    const r = await approveQueuedToolCall(REQ, 'admin-2', '');
    expect(r).toMatchObject({ ok: false, error: 'Pengajuan sudah diproses.' });
    expect(m.callHandler).not.toHaveBeenCalled();
  });

  it('handler rejection (gate/validation) -> back to Pending with lastError, not Approved', async () => {
    m.callHandler.mockResolvedValue({ status: 400, ok: false, body: { kind: 'json', data: { error: 'Stok tidak mencukupi.' } } });
    const r = await approveQueuedToolCall(REQ, 'admin-1', '');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Stok tidak mencukupi.');
    const upd = m.db.approvalRequest.update.mock.calls[0][0].data;
    expect(upd.status).toBe('Pending');
    expect(upd.payload.lastError).toContain('Stok tidak mencukupi.');
    expect(m.notifyUsers).toHaveBeenCalledTimes(1);
    expect(m.notifyUsers).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userIds: ['u1'], type: 'approval_failed', message: expect.stringContaining('Stok tidak mencukupi.') }));
    expect(r).not.toHaveProperty('code');
  });

  it('the notice of a failure is in the words of the server: no text of the agent, a reason of limited length', async () => {
    const id = '0a3f1c2e-1111-4222-8333-444455556666';
    m.db.purchaseOrder.findUnique.mockResolvedValue({ poNumber: 'PO-202610-0001' });
    m.callHandler.mockResolvedValue({ status: 400, ok: false, body: { kind: 'json', data: { error: `Ditolak ${'x'.repeat(5_000)}` } } });
    const payload = { ...PAYLOAD, tool: 'po_close', handler: 'POST /api/purchase-orders/:id/close', args: { id, reason: 'transfer ulang ke rek 123456' }, confirm: 'Tutup PO? Alasan: transfer ulang ke rek 123456' };
    await approveQueuedToolCall({ ...(REQ as object), documentType: 'ai_tool:po_close', payload } as never, 'admin-1', '');
    const { message } = m.notifyUsers.mock.calls[0][1];
    expect(message).toMatch(/^Permintaan AIRA \(po_close PO-202610-0001\) sudah disetujui, tetapi gagal dijalankan: Ditolak x+… Belum ada yang tercatat/);
    expect(message).not.toContain('123456');
    expect(message.length).toBeLessThan(800);
  });

  it('handler rejection keeps its error code (PERIOD_CLOSED) for the approvals route', async () => {
    m.callHandler.mockResolvedValue({
      status: 400, ok: false,
      body: { kind: 'json', data: { error: 'Tahun buku 2025 sudah ditutup; uang muka di periode ini tidak bisa diposting, diubah, atau dibatalkan.', code: 'PERIOD_CLOSED' } },
    });
    const r = await approveQueuedToolCall(REQ, 'admin-1', '');
    expect(r).toMatchObject({ ok: false, code: 'PERIOD_CLOSED' });
    expect(r.error).toContain('sudah ditutup');
    expect(m.db.approvalRequest.update.mock.calls[0][0].data.status).toBe('Pending');
  });

  it('handler says partner not found -> lastError carries the corrective hint (party_search)', async () => {
    m.callHandler.mockResolvedValue({ status: 404, ok: false, body: { kind: 'json', data: { error: 'Data mitra tidak ditemukan.' } } });
    const r = await approveQueuedToolCall(REQ, 'admin-1', '');
    expect(r.ok).toBe(false);
    const upd = m.db.approvalRequest.update.mock.calls[0][0].data;
    expect(upd.payload.lastError).toContain('Data mitra tidak ditemukan.');
    expect(upd.payload.lastError).toContain('party_search');
    expect(upd.payload.lastErrorAt).toBeTruthy();
  });

  it('claims Executing with executingSince, so the boot sweep can tell an earlier process apart', async () => {
    await approveQueuedToolCall(REQ, 'admin-1', '');
    const claim = m.db.approvalRequest.updateMany.mock.calls[0][0];
    expect(claim.where).toMatchObject({ id: 'apr-1', status: 'Pending' });
    expect(claim.data.status).toBe('Executing');
    expect(Date.parse(claim.data.payload.executingSince)).not.toBeNaN();
    expect(claim.data.payload).toMatchObject({ tool: 'party_create' });
  });

  it('claims only while the time to press is the one that was checked (13.W1a)', async () => {
    const expiresAt = new Date('2623-03-11T03:00:00Z');
    for (const at of [expiresAt, null]) {
      m.db.approvalRequest.updateMany.mockClear();
      await approveQueuedToolCall({ ...(REQ as object), expiresAt: at } as typeof REQ, 'admin-1', '');
      expect(m.db.approvalRequest.updateMany.mock.calls[0][0].where).toHaveProperty('expiresAt', at);
    }
  });

  // E7-R4: an answer that may come after a commit never returns the request to Pending.
  it.each([
    ['a timeout', () => m.callHandler.mockRejectedValue(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))],
    ['a network error', () => m.callHandler.mockRejectedValue(new TypeError('fetch failed'))],
    ['a 5xx', () => m.callHandler.mockResolvedValue({ status: 500, ok: false, body: { kind: 'json', data: { error: 'Terjadi kesalahan pada server.' } } })],
    ['409 IDEMPOTENCY_NEEDS_CHECK', () => m.callHandler.mockResolvedValue({ status: 409, ok: false, body: { kind: 'json', data: { error: 'terputus', code: 'IDEMPOTENCY_NEEDS_CHECK' } } })],
    // The earlier run under this approval's key still runs and may yet commit.
    ['409 IDEMPOTENCY_IN_FLIGHT', () => m.callHandler.mockResolvedValue({ status: 409, ok: false, body: { kind: 'json', data: { error: 'Permintaan yang sama masih diproses.', code: 'IDEMPOTENCY_IN_FLIGHT' } } })],
  ])('%s -> NeedsCheck (not Pending), approvers notified', async (_label, arrange) => {
    arrange();
    const r = await approveQueuedToolCall(REQ, 'admin-1', '');
    expect(r).toMatchObject({ ok: false, code: 'AIRA_NEEDS_CHECK' });
    const moved = m.db.approvalRequest.updateMany.mock.calls[1][0];
    expect(moved.where).toEqual({ id: 'apr-1', status: 'Executing' });
    expect(moved.data.status).toBe('NeedsCheck');
    expect(moved.data.payload.lastError).toBeTruthy();
    expect(moved.data.payload).not.toHaveProperty('executingSince');
    expect(m.db.approvalRequest.update).not.toHaveBeenCalled();
    expect(m.notifyApprovers).toHaveBeenCalledWith(REQ, expect.objectContaining({ title: 'Perlu Cek: Permintaan AIRA', alone: true }));
  });

  it('another 409 (IDEMPOTENCY_KEY_REUSED) is a sure refusal: back to Pending', async () => {
    m.callHandler.mockResolvedValue({ status: 409, ok: false, body: { kind: 'json', data: { error: 'Sudah dipakai.', code: 'IDEMPOTENCY_KEY_REUSED' } } });
    const r = await approveQueuedToolCall(REQ, 'admin-1', '');
    expect(r).toMatchObject({ ok: false, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(m.db.approvalRequest.update.mock.calls[0][0].data.status).toBe('Pending');
  });

  it('bad arguments (ArgsError, nothing sent) -> back to Pending', async () => {
    const { ArgsError } = await import('../execute');
    m.callHandler.mockRejectedValue(new ArgsError('Argumen wajib belum diisi: id.'));
    const r = await approveQueuedToolCall(REQ, 'admin-1', '');
    expect(r.code).toBeUndefined();
    expect(m.db.approvalRequest.update.mock.calls[0][0].data.status).toBe('Pending');
  });

  it('inactive requester or revoked AIRA access -> refuses to execute', async () => {
    m.db.user.findUnique.mockResolvedValueOnce({ id: 'u1', role: 'Accountant', isActive: false, airaEnabled: true, fullName: 'Budi' });
    expect((await approveQueuedToolCall(REQ, 'a', '')).error).toContain('tidak aktif');
    m.db.user.findUnique.mockResolvedValueOnce({ id: 'u1', role: 'Accountant', isActive: true, airaEnabled: false, fullName: 'Budi' });
    expect((await approveQueuedToolCall(REQ, 'a', '')).error).toContain('Akses AIRA');
    expect(m.callHandler).not.toHaveBeenCalled();
  });

  it('tool removed from registry or corrupt payload -> clean failure', async () => {
    expect((await approveQueuedToolCall({ ...(REQ as object), payload: { ...PAYLOAD, tool: 'tool_gone' } } as never, 'a', '')).error).toContain('tidak terdaftar');
    expect((await approveQueuedToolCall({ ...(REQ as object), payload: null } as never, 'a', '')).error).toContain('tidak valid');
  });
});

describe('decideApproval integration', () => {
  it('approve routes ai_tool:* to the stored-call executor; reject touches nothing else', async () => {
    m.db.approvalRequest.findUnique.mockResolvedValue(REQ);
    const ok = await decideApproval({ requestId: 'apr-1', action: 'approve', actorUserId: 'admin-1' });
    expect(ok).toMatchObject({ ok: true, status: 'Approved' });
    expect(m.callHandler).toHaveBeenCalledTimes(1);

    m.callHandler.mockClear();
    const rej = await decideApproval({ requestId: 'apr-1', action: 'reject', actorUserId: 'admin-1', note: 'Tidak perlu' });
    expect(rej).toMatchObject({ ok: true, status: 'Rejected' });
    expect(m.callHandler).not.toHaveBeenCalled();
    // Conditional on Pending: a reject can no longer overwrite an Executing or Approved request.
    expect(m.db.approvalRequest.updateMany.mock.calls.at(-1)![0]).toMatchObject({
      where: { id: 'apr-1', status: 'Pending' },
      data: { status: 'Rejected', rejectedBy: 'admin-1' },
    });
  });

  it('a super-admin approving their own request is audited when the run ends uncertain too (NeedsCheck)', async () => {
    m.selfDecisionReason = 'Darurat, approver lain cuti';
    m.db.approvalRequest.findUnique.mockResolvedValue(REQ);
    m.callHandler.mockRejectedValue(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    const r = await decideApproval({ requestId: 'apr-1', action: 'approve', actorUserId: 'u1', note: 'Darurat, approver lain cuti' });
    expect(r).toMatchObject({ ok: false, code: 'AIRA_NEEDS_CHECK' });
    expect(m.db.auditLog.create).toHaveBeenCalledTimes(1);
    expect(m.db.auditLog.create.mock.calls[0][0].data).toMatchObject({
      action: 'APPROVAL_SELF_DECISION', entityId: 'apr-1', userId: 'u1',
      newValues: { decision: 'approve', status: 'NeedsCheck', reason: 'Darurat, approver lain cuti' },
    });
  });

  it('a sure refusal under a self-approval writes no self-decision row (nothing ran to completion)', async () => {
    m.selfDecisionReason = 'Darurat';
    m.db.approvalRequest.findUnique.mockResolvedValue(REQ);
    m.callHandler.mockResolvedValue({ status: 400, ok: false, body: { kind: 'json', data: { error: 'Periode tutup.', code: 'PERIOD_CLOSED' } } });
    const r = await decideApproval({ requestId: 'apr-1', action: 'approve', actorUserId: 'u1', note: 'Darurat' });
    expect(r).toMatchObject({ ok: false, code: 'PERIOD_CLOSED' });
    expect(m.db.auditLog.create).not.toHaveBeenCalled();
  });
});
