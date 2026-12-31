// Hand-made journals (E2-R3/R4, plan §2.1 L3): the Journal menu (MANUAL) and, later, the journal
// import (IMPORT) post through here. The input is checked for shape only (CreateJournalSchema);
// every amount, balance, account and party rule lives in postJournal and the modules it calls, so
// there is no second validator. Lines a person enters use manualJournalRule: control and tax
// accounts need journal.control, deposit, guarantee and employee register accounts are refused even
// then, and the party is required on a receivable/payable line and refused anywhere else ('strict').
// A journal on a control account needs its reason, one on retained earnings the year it corrects
// (ledger/controlJournal.ts); both are kept on the journal.
// The touched parties' outstanding is recalculated afterwards, never incremented.

import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { CreateJournalSchema, type CreateJournalInput } from '../utils/schemas';
import { manualJournalRule } from './ledger/accountGuard';
import { checkControlJournal, NO_CONTROL } from './ledger/controlJournal';
import { postJournal, type PostedJournal } from './ledger/postJournal';

type Tx = Prisma.TransactionClient;

export interface ManualJournalOptions {
  userId: string;
  sourceType: 'MANUAL' | 'IMPORT';
  /** sourceKeys.importGroup(...) for an import group; none for the Journal menu. */
  sourceKey?: string | null;
  /** The poster holds journal.control. */
  canControl: boolean;
}

export async function createManualJournalInTx(
  tx: Tx,
  input: CreateJournalInput,
  opts: ManualJournalOptions,
): Promise<PostedJournal> {
  const parsed = CreateJournalSchema.safeParse(input);
  if (!parsed.success) throw new BusinessError(parsed.error.issues[0].message);
  const body = parsed.data;

  // An import route that does not read the alasan column yet (journalImportControl.ts) posts without one, as before.
  const unread = opts.sourceType === 'IMPORT' && body.controlReason === undefined;
  const control = unread ? NO_CONTROL : await checkControlJournal(tx, {
    accountIds: body.items.map((item) => item.accountId),
    canControl: opts.canControl,
    controlReason: body.controlReason,
    originFiscalYearId: body.originFiscalYearId,
  });

  const posted = await postJournal(tx, {
    date: new Date(body.date),
    narration: body.narration,
    lines: body.items.map((item) => ({
      accountId: item.accountId,
      debit: item.debit,
      credit: item.credit,
      partyId: item.partyId,
      // A line without its own description shows the narration, as before.
      description: item.description || body.narration,
    })),
    sourceType: opts.sourceType,
    sourceKey: opts.sourceKey ?? null,
    createdBy: opts.userId,
    accountRule: manualJournalRule(opts.canControl),
    partyRule: 'strict',
    partyEffect: 'recalc',
  });
  if (control.controlReason) await tx.journalEntry.update({ where: { id: posted.journal.id }, data: { ...control } });
  return posted;
}
