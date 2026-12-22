// Which account holds a document's balance after its system account role was remapped (plan step 10
// §2.5). A document keeps the account it was posted to. Moving a balance-sheet role moves the balance
// with a reclass journal (services/systemAccountRemap.ts), so settling the old document has to credit
// the account the balance sits on now, which is neither always the stored account nor always the
// mapping of today.
//
// The trail follows the reclass journals, not system_account_role_moves: a role can also move without
// its balance (the account is shared with another role, or the role was cleared and mapped again) and
// that table records those moves too, while the document's balance stays where it was.
//
// The journals of every role are followed, not only those of the document's own role. A reclass is
// posted only when no other role still maps the account, and it takes the whole balance: the last role
// to leave a shared account carries the documents of a role that left before it, under its own
// sourceKey.
//
// Voiding a document never uses the trail: a void reverses the original journal lines.

import type { Prisma } from '@prisma/client';
import type { prisma as prismaClient } from '../../lib/prisma';
import type { SystemAccountRole } from '../../types/systemAccounts';
import { businessDayOf } from '../../utils/businessDate';
import { REMAP_KEY_PREFIX, parseRemapSourceKey } from './journalSource';

type Db = Prisma.TransactionClient | typeof prismaClient;

export interface RoleTrailStep {
  fromAccountId: string;
  toAccountId: string;
  /** When the reclass was written: it took along what was posted to the account before. */
  createdAt: Date;
  /** Business day of the reclass journal, YYYY-MM-DD. */
  day: string;
}

export interface RoleTrail {
  /** The role whose documents the caller resolves; the steps may name other roles. */
  role: SystemAccountRole;
  /** Oldest first. */
  steps: readonly RoleTrailStep[];
}

/** The trail for documents of `role`: the active reclass journals (remaps and sweeps) of all roles, in the order they were written. */
export async function loadRoleTrail(db: Db, role: SystemAccountRole): Promise<RoleTrail> {
  const journals = await db.journalEntry.findMany({
    where: { sourceType: 'SYSTEM_DOC', sourceKey: { startsWith: REMAP_KEY_PREFIX }, status: { not: 'Cancelled' } },
    select: { sourceKey: true, createdAt: true, date: true },
    orderBy: [{ createdAt: 'asc' }, { entryNumber: 'asc' }],
  });
  const steps = journals.flatMap((j): RoleTrailStep[] => {
    const key = parseRemapSourceKey(j.sourceKey);
    return key
      ? [{ fromAccountId: key.fromAccountId, toAccountId: key.toAccountId, createdAt: j.createdAt, day: businessDayOf(j.date) }]
      : [];
  });
  return { role, steps };
}

export interface PostedOnAccount {
  /** The role account stored on the document, or the one its journal posted to. */
  accountId: string;
  /** `createdAt` of the document's journal; not its date, and not submittedAt, which a caller may set. */
  postedAt: Date;
}

/** The reclasses that carried the balance of a document, oldest first: the path accountHolding walks. */
export function reclassesFollowed(trail: RoleTrail, posted: PostedOnAccount): RoleTrailStep[] {
  return trail.steps
    .filter((s) => s.createdAt >= posted.postedAt)
    .reduce<RoleTrailStep[]>((followed, s) => {
      const held = followed[followed.length - 1]?.toAccountId ?? posted.accountId;
      return s.fromAccountId === held ? [...followed, s] : followed;
    }, []);
}

/**
 * The account holding the balance of a document posted to `accountId` at `postedAt`: follows every
 * reclass written after the document that leaves the account the balance is on at that point. With
 * `asOf` (YYYY-MM-DD) only reclasses dated on or before that day count, which gives the account as
 * the ledger shows it at the end of that day. A reclass written in the same millisecond as the document
 * counts as later: it can only have found the document on the account it empties.
 *
 * Hand-made journals (Journal menu, import, template, cash book) written to an account after the role
 * left it are the exception: a sweep leaves them there (accountResidue in systemAccountRemap.ts), so
 * do not resolve such a journal through the trail.
 */
export function accountHolding(trail: RoleTrail, posted: PostedOnAccount, asOf?: string): string {
  return trail.steps
    .filter((s) => s.createdAt >= posted.postedAt && (asOf === undefined || s.day <= asOf))
    .reduce((held, s) => (s.fromAccountId === held ? s.toAccountId : held), posted.accountId);
}
