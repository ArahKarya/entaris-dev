// The hand-made journals on a control account, for the filter "Jurnal ke akun kontrol" of the journal list,
// and the control accounts themselves for the journal form.
import type { Prisma } from '@prisma/client';
import type { RestrictedKind } from './ledger/accountGuard';
import { isManualControl, loadManualControlKinds } from './ledger/controlJournal';

export interface ControlAccount {
  accountId: string;
  kind: RestrictedKind;
}

export async function controlAccountKinds(db: Prisma.TransactionClient): Promise<ControlAccount[]> {
  return [...(await loadManualControlKinds(db))].flatMap(([accountId, kinds]) =>
    isManualControl(kinds) ? [{ accountId, kind: kinds.includes('RETAINED_EARNINGS') ? 'RETAINED_EARNINGS' as const : kinds[0]! }] : []);
}

/** Journals written with a reason, and the older ones with a line on an account that takes one today. */
export async function controlJournalWhere(db: Prisma.TransactionClient): Promise<Prisma.JournalEntryWhereInput> {
  const accounts = await controlAccountKinds(db);
  return {
    sourceType: { in: ['MANUAL', 'IMPORT'] },
    OR: [
      { controlReason: { not: null } },
      { items: { some: { accountId: { in: accounts.map((a) => a.accountId) } } } },
    ],
  };
}
