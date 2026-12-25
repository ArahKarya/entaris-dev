// "Minta Revisi" in Telegram says before and after the reason whether the request waits for its requester or is closed (PR-13.A2).
import { afterEach, expect, it, vi } from 'vitest';

const { decide, db } = vi.hoisted(() => ({
  decide: vi.fn(),
  db: {
    telegramConfig: { findUnique: vi.fn(async () => ({ enabled: true, botToken: 'it', lastUpdateId: null })), update: vi.fn() },
    telegramPendingRevise: { findUnique: vi.fn(async () => ({ requestId: 'r1', actorUserId: 'u1' })), delete: vi.fn(async () => ({})), upsert: vi.fn() },
    user: { findFirst: vi.fn(async () => ({ id: 'u1', role: 'Admin', isActive: true, fullName: 'Uji' })) },
    approvalRequest: { findUnique: vi.fn() },
  },
}));
vi.mock('../../lib/prisma', () => ({ prisma: db }));
vi.mock('../approvalDecision', () => ({ decideApproval: decide }));
vi.mock('../approvalAuthority', () => ({ canDecideApprovals: async () => true }));

import { handleApprovalCallback, pollTelegramUpdates } from '../telegramService';

afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  [{ ok: true, status: 'NeedsRevision' }, /Revisi diminta/],
  [{ ok: true, status: 'Rejected', newRequestNeeded: true }, /ditutup sebagai Ditolak[\s\S]*mengajukan yang baru/],
])('%o', async (outcome, text) => {
  decide.mockResolvedValue(outcome);
  const sent: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
    if (init?.body) sent.push(JSON.parse(init.body).text);
    return { ok: true, json: async () => ({ ok: true, result: [{ update_id: 1, message: { text: 'Harga keliru', chat: { id: 7 } } }] }) };
  }));
  await pollTelegramUpdates();
  expect(decide).toHaveBeenCalledWith({ requestId: 'r1', action: 'revise', actorUserId: 'u1', note: 'Harga keliru' });
  expect(sent).toEqual([expect.stringMatching(text)]);
});

const press = async (action: string): Promise<string[]> => {
  const sent: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
    sent.push(JSON.parse(init?.body ?? '{}').text ?? '');
    return { ok: true, json: async () => ({ ok: true }) };
  }));
  await handleApprovalCallback('it', { id: 'cb', data: `apv:${action}:r1`, from: { id: 9 }, message: { chat: { id: 7 }, message_id: 3, text: 'Pengajuan' } });
  return sent;
};

it.each([
  ['ai_tool:pay_record', true], ['SalesReturn', true], ['DeliveryOrder', true], ['ProductionRunEdit', true], ['PurchaseInvoice', false], ['PurchaseOrder', false],
])('the question for the reason on %s: says that the reply closes the request = %s', async (documentType, closes) => {
  db.approvalRequest.findUnique.mockResolvedValue({ documentType });
  const question = (await press('revise')).find((t) => t.includes('Minta Revisi'))!;
  expect(question).toMatch(/alasan/);
  expect(/tidak bisa diajukan ulang[\s\S]*ditutup sebagai Ditolak/.test(question)).toBe(closes);
});

it('a rejection of a request that already ran says so', async () => {
  decide.mockResolvedValue({ ok: true, status: 'Rejected', alreadyRan: true, message: 'Sudah tercatat (PAY-9).' });
  expect((await press('reject')).at(-1)).toMatch(/Ditolak[\s\S]*⚠️ Sudah tercatat \(PAY-9\)\./);
});
