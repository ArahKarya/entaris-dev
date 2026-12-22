// Who is told about a payment request event: everyone the plan names, once, without the person who caused
// it. An accrual that moved to another period is the exception: the approval shows nothing of the move,
// and the approver is often the only Finance user.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { notifyUsers, users } = vi.hoisted(() => ({ notifyUsers: vi.fn(async () => 1), users: vi.fn() }));
vi.mock('../../lib/prisma', () => ({ prisma: { user: { findMany: users } } }));
vi.mock('../notificationService', () => ({ notifyUsers }));
vi.mock('../permissionService', () => ({ roleKeysWithPerm: vi.fn(async () => ['Accountant']) }));

import { dispatchPaymentRequestEvents } from '../paymentRequestNotify';
import type { PrEvent, PrEventKind } from '../paymentRequestService';

const event = (kind: PrEventKind): PrEvent => ({
  kind, requestId: 'pr-1', number: 'PP-202612-0001', requesterId: 'u-req', supervisorId: null, directorRole: null, actorId: 'u-fin', amount: 3_000_000,
  note: '2026-12-31 → 2027-01-01',
});

const recipients = async (kind: PrEventKind) => {
  await dispatchPaymentRequestEvents([event(kind)]);
  return (notifyUsers.mock.calls as unknown as Array<[unknown, { userIds: string[]; message: string }]>).map(([, input]) => input);
};

beforeEach(() => {
  vi.clearAllMocks();
  users.mockResolvedValue([{ id: 'u-fin' }]);
});

describe('dispatchPaymentRequestEvents, approved by the only Finance user', () => {
  it.each(['accrual_journals_moved', 'accrual_moved_to_next_year'] as const)('%s reaches the approver, with both days', async (kind) => {
    expect(await recipients(kind)).toEqual([
      expect.objectContaining({ userIds: ['u-fin'], message: expect.stringContaining('2026-12-31 → 2027-01-01') }),
    ]);
  });

  it('the approval itself is told to the requester only', async () => {
    expect(await recipients('approved')).toEqual([expect.objectContaining({ userIds: ['u-req'] })]);
  });
});
