// The pure rules of e11-ale-resync (plan step 11, PR-11.L2): class and cause of a journal, and the party of
// a ledger row its line does not name.
import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

import { ALE_RESYNC_SCRIPT, classifyResync, type ResyncFacts } from '../aleResync';
import { targetRows, type LedgerRow } from '../aleResyncFacts';
import { INVENTORY_ALIGN_SCRIPT, registryEntry } from '../registry';

const facts: ResyncFacts = {
  cause: 'no-ledger', otherYear: false, balanced: true, paired: false, documentType: 'SalesInvoice', documentActive: true, documentTyped: false,
  partyUnclear: false, cash: false, reconciled: false, worse: false,
};
const manual = { documentType: null, documentActive: null };

describe('classifyResync', () => {
  const cases: [string, Partial<ResyncFacts>, string, string[]?][] = [
    ['document in force', {}, 'repair no-ledger'],
    ['manual journal', { ...manual, cause: 'amount-differs' }, 'repair amount-differs'],
    ['journal of another year, whatever else', { otherYear: true, balanced: false, documentActive: false }, 'handled-elsewhere journal-year-differs'],
    ['lines that do not balance', { balanced: false, cash: true }, 'review lines-unbalanced'],
    ['one half of a reversal pair', { ...manual, paired: true }, 'review reversal-pair'],
    ['document cancelled or gone', { documentActive: false }, 'review source-inactive'],
    ['document unknown', { documentType: 'Unknown', documentActive: null, cash: true }, 'review source-unknown'],
    ['document whose status says nothing', { documentType: 'CogsBackfillSettlement', documentActive: null }, 'review source-unknown'],
    ['cash book journal', { documentType: 'CashBookDraft', documentActive: null, cash: true }, 'review cash-lines', ['skip', 'apply']],
    ['cash book journal without a cash row', { documentType: 'CashBookDraft', documentActive: null }, 'review source-unknown'],
    ['document with ledger rows of its own', { documentTyped: true, cash: true, worse: true }, 'review doc-typed-ale'],
    ['party not settled', { partyUnclear: true, cash: true }, 'review party-unclear'],
    ['row matched in a bank reconciliation', { reconciled: true, cash: true }, 'review cash-reconciled'],
    ['cash row, also when the impact is worse', { cash: true, worse: true }, 'review cash-lines', ['skip', 'apply']],
    ['impact worse: the accountant decides, and a blank line skips it', { worse: true }, 'review impact-worse', ['skip', 'apply']],
  ];
  it.each(cases)('%s', (_name, over, expected, choices) => {
    const verdict = classifyResync({ ...facts, ...over });
    expect(`${verdict.cls} ${verdict.cause}`).toBe(expected);
    expect(verdict.choices).toEqual(choices);
  });
});

describe('targetRows', () => {
  const journal = { id: 'j', date: new Date('2505-03-10'), narration: 'uji', fiscalYearId: 'fy' };
  const row = (accountId: string, partyId: string | null) =>
    ({ accountId, partyId, partyName: partyId && `Pihak ${partyId}`, debit: new Prisma.Decimal(100), credit: new Prisma.Decimal(0) }) as LedgerRow;

  it.each<[string, (string | null)[], (string | null)[], boolean, (string | null)[], boolean]>([
    ['the party of the line wins', ['A'], ['B'], false, ['A'], false],
    ['the one party of the ledger rows is kept', [null], ['A', 'A'], false, ['A'], false],
    ['next to a line that names it', ['A', null], ['A'], false, ['A', 'A'], false],
    ['no ledger rows, no party', [null], [], false, [null], false],
    ['several parties', [null], ['A', 'B'], false, [null], true],
    ['one party on only some rows', [null], ['A', null], false, [null], true],
    ['a posting without parties drops them all', ['A', null], ['A', 'B'], true, [null, null], false],
  ])('%s', (_name, lines, ledger, partyless, parties, unclear) => {
    const { target, partyUnclear } = targetRows(journal, lines.map((p) => row('ar', p)), ledger.map((p) => row('ar', p)), partyless);
    expect(target.map((r) => r.partyId)).toEqual(parties);
    expect(target.map((r) => r.partyName)).toEqual(parties.map((p) => p && `Pihak ${p}`));
    expect(partyUnclear).toBe(unclear);
  });

  it('looks at the ledger rows of the same account only', () => {
    expect(targetRows(journal, [row('ar', null)], [row('sales', 'A')], false).target[0].partyId).toBeNull();
  });
});

it('the run cannot be undone beneath a later inventory alignment', () => {
  expect(registryEntry(ALE_RESYNC_SCRIPT)).toMatchObject({ undo: 'full', undoBlockedBy: [INVENTORY_ALIGN_SCRIPT], decisionKey: 'JE-<journalId>' });
});
