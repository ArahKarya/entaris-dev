// Old advances paid through a payment request without a settlement (plan step 11 PR-11.A3, question #22): which
// journal may have closed one by hand. The register still counts such an advance in full. Opening its settlement
// would then credit the advance account a second time, so every credit the register cannot explain since the
// payment holds the request back until the accountant names its journal, or says that none closed it.
import type { JournalSourceType } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayOf, startOfBusinessDay } from '../../utils/businessDate';
import type { AdvanceFacts, RequestAdvance } from '../employeeAdvanceLedger';
import { REMAP_KEY_PREFIX, isRepairSourceKey } from '../ledger/journalSource';
import { loadFormerRoleMoves } from '../ledger/partyRules';
import { accountHolding, type RoleTrail } from '../ledger/roleAccountTrail';
import type { Tx } from './repairPlan';

/** A credit on an advance account that belongs to no registered document. */
export interface UnexplainedCredit {
  journalId: string;
  number: string;
  day: string;
  createdAt: Date;
  accountId: string;
  /** Credit less debit on the account. */
  amount: Decimal;
  /** Made by hand, by import or from a template: only such a journal may be linked to a request. */
  handMade: boolean;
}

const HAND_MADE: ReadonlySet<JournalSourceType> = new Set<JournalSourceType>(['MANUAL', 'IMPORT', 'RECURRING']);

/** Accounts that have or had the role, and those the advances were posted to. */
async function advanceAccounts(tx: Tx, facts: AdvanceFacts): Promise<string[]> {
  const mapped = await tx.systemAccountMapping.findMany({ where: { role: 'EMPLOYEE_ADVANCE' }, select: { accountId: true } });
  const former = (await loadFormerRoleMoves(tx)).filter((m) => m.role === 'EMPLOYEE_ADVANCE');
  return [...new Set([...mapped, ...former, ...facts.requests].map((a) => a.accountId))].sort();
}

/** The unexplained credits since the first request of `facts` without a settlement status. A journal and its reversal take each other out. */
export async function loadUnexplainedCredits(tx: Tx, facts: AdvanceFacts): Promise<UnexplainedCredit[]> {
  const first = facts.requests.filter((r) => r.settlementStatus === null).map((r) => r.day).sort()[0];
  if (first === undefined) return [];
  const accountIds = await advanceAccounts(tx, facts);
  const registered = new Set(facts.cashBook.map((r) => r.journalEntryId));
  const where = { accountId: { in: accountIds } };
  const journals = await tx.journalEntry.findMany({
    where: {
      status: 'Submitted', date: { gte: startOfBusinessDay(first) }, items: { some: { ...where, credit: { gt: 0 } } }, reversedById: null, reverses: { is: null },
      paymentRequest: { is: null }, paymentRequestSettlement: { is: null }, paymentRequestJournal: { is: null },
    },
    select: { id: true, entryNumber: true, date: true, createdAt: true, sourceType: true, sourceKey: true, items: { where, select: { accountId: true, debit: true, credit: true } } },
    orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }],
  });
  return journals
    .filter((j) => !registered.has(j.id) && !j.sourceKey?.startsWith(REMAP_KEY_PREFIX))
    .flatMap((j) => accountIds.map((accountId): UnexplainedCredit => ({
      journalId: j.id, number: j.entryNumber, day: businessDayOf(j.date), createdAt: j.createdAt, accountId,
      amount: j.items.filter((i) => i.accountId === accountId).reduce((sum, i) => sum.plus(i.credit.toString()).minus(i.debit.toString()), new Decimal(0)),
      handMade: j.sourceType !== null && HAND_MADE.has(j.sourceType) && !isRepairSourceKey(j.sourceKey),
    })))
    .filter((c) => c.amount.gt(0));
}

/** The credits that may have closed the request: all since its payment, whatever their amount. */
export const creditsSince = (r: RequestAdvance, credits: readonly UnexplainedCredit[]): UnexplainedCredit[] => credits.filter((c) => c.day >= r.day);

/** Returns nobody is named for that match the advance: its money may have come back through the cash book. */
export const matchingReturns = (r: RequestAdvance, facts: AdvanceFacts): string[] =>
  facts.cashBook.filter((c) => c.employeeId === null && c.day >= r.day && c.amount.negated().eq(r.amount)).map((c) => c.number);

/** Whether the journal can be the settlement of the request: hand-made, for its whole amount, on the account that held the advance that day. */
export const closesRequest = (r: RequestAdvance, credit: UnexplainedCredit, trail: RoleTrail): boolean =>
  credit.handMade && credit.amount.eq(r.amount) && credit.accountId === accountHolding(trail, r, credit.day);

/**
 * Whether taking `amount` off the register leaves the account nearer to it, or no further than the money
 * nobody was named for on the day before the closing journal: that part was there already and is named by an
 * opening balance. Otherwise something else brought the money back after the closing, a reversal by hand.
 */
export function linkFits(difference: Decimal, amount: Decimal, unnamedBefore: Decimal): boolean {
  const after = difference.plus(amount);
  return after.abs().lte(Decimal.max(difference.abs(), unnamedBefore).plus('0.01'));
}
