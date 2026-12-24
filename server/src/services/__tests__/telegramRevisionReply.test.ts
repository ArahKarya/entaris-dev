// The reply after "Minta Revisi" in Telegram says whether the request waits for its requester or was closed (PR-13.A2).
import { afterEach, expect, it, vi } from 'vitest';

const { decide, db } = vi.hoisted(() => ({
  decide: vi.fn(),
  db: {
    telegramConfig: { findUnique: vi.fn(async () => ({ enabled: true, botToken: 'it', lastUpdateId: null })), update: vi.fn() },
    telegramPendingRevise: { findUnique: vi.fn(async () => ({ requestId: 'r1', actorUserId: 'u1' })), delete: vi.fn(async () => ({})) },
  },
}));
vi.mock('../../lib/prisma', () => ({ prisma: db }));
vi.mock('../approvalDecision', () => ({ decideApproval: decide }));

import { pollTelegramUpdates } from '../telegramService';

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
