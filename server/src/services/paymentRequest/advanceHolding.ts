// Where an advance sits, day by day, when its role was moved to another account between payment and
// settlement (plan step 10 §2.5, §2.7). A settlement journal credits the account that held the advance
// on the journal's own day. When that day lies before a reclass, the reclass carried money the
// settlement has since taken from the old account; an advance move gives it back on the reclass day
// (debit old, credit new). Every account then shows its part of the advance correctly on every date.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { accountHolding, loadRoleTrail, reclassesFollowed, type PostedOnAccount, type RoleTrail } from '../ledger/roleAccountTrail';
import { resolveAdvanceAccountId } from '../paymentRequestService';

type Tx = Prisma.TransactionClient;

export interface AdvanceHolding {
  /** The account the payment debited. */
  paid: PostedOnAccount;
  /** Only the reclasses that carried this advance. */
  trail: RoleTrail;
}

/** The advance of a payment journal; when that journal is unknown, the account mapped today. Null = not mapped. */
export async function loadAdvanceHolding(tx: Tx, paymentJournalId: string | null): Promise<AdvanceHolding | null> {
  const item = paymentJournalId
    ? await tx.journalItem.findFirst({
      where: { journalEntryId: paymentJournalId, debit: { gt: 0 } },
      orderBy: { debit: 'desc' },
      select: { accountId: true, journalEntry: { select: { createdAt: true } } },
    })
    : null;
  if (item) {
    const paid = { accountId: item.accountId, postedAt: item.journalEntry.createdAt };
    const trail = await loadRoleTrail(tx, 'EMPLOYEE_ADVANCE');
    return { paid, trail: { ...trail, steps: reclassesFollowed(trail, paid) } };
  }
  const accountId = await resolveAdvanceAccountId(tx);
  return accountId ? { paid: { accountId, postedAt: new Date(0) }, trail: { role: 'EMPLOYEE_ADVANCE', steps: [] } } : null;
}

/** The account holding the advance at the end of `day`; without a day, now. */
export const advanceHeldOn = (holding: AdvanceHolding, day?: string): string => accountHolding(holding.trail, holding.paid, day);

/** Accounts the advance has left. */
export function formerAdvanceAccounts(holding: AdvanceHolding): string[] {
  const current = advanceHeldOn(holding);
  return [...new Set(holding.trail.steps.map((s) => s.fromAccountId))].filter((id) => id !== current);
}

export function sameHolding(a: AdvanceHolding | null, b: AdvanceHolding | null): boolean {
  const path = (h: AdvanceHolding | null) => h && [h.paid.accountId, ...h.trail.steps.map((s) => `${s.day}:${s.toAccountId}`)].join('>');
  return path(a) === path(b);
}

export interface AdvanceMove {
  /** Day of the reclass it corrects. */
  day: string;
  /** Debited: the account the reclass emptied. */
  fromAccountId: string;
  /** Credited: the account the reclass filled. */
  toAccountId: string;
  amount: Decimal;
}

/** One move per reclass day for what the settlement credited before that day; `credits` by posting day. */
export function advanceMoves(holding: AdvanceHolding, credits: ReadonlyArray<{ day: string; amount: Decimal }>): AdvanceMove[] {
  const { steps } = holding.trail;
  return [...new Set(steps.map((s) => s.day))]
    .map((day): AdvanceMove => {
      const ofDay = steps.filter((s) => s.day === day);
      return {
        day,
        fromAccountId: ofDay[0]!.fromAccountId,
        toAccountId: ofDay[ofDay.length - 1]!.toAccountId,
        amount: credits.filter((c) => c.day < day).reduce((sum, c) => sum.plus(c.amount), new Decimal(0)),
      };
    })
    .filter((m) => m.amount.gt(0) && m.fromAccountId !== m.toAccountId);
}
