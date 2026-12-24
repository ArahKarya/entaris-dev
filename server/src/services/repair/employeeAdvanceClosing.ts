// Old advances paid through a payment request without a settlement (plan step 11 PR-11.A3, question #22): which
// journal may have closed one by hand. The register still counts such an advance in full. Opening its settlement
// would then credit the advance account a second time, so every credit the register cannot explain since the
// payment holds the request back until the accountant names its journal, or says that none closed it.
import type { JournalSourceType } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayOf, startOfBusinessDay } from '../../utils/businessDate';
import type { PostedAdvanceRow } from '../cashBookEmployee';
import type { AdvanceFacts, RequestAdvance } from '../employeeAdvanceLedger';
import { REMAP_KEY_PREFIX, isRepairSourceKey } from '../ledger/journalSource';
import { loadFormerRoleMoves } from '../ledger/partyRules';
import { accountHolding, type RoleTrail } from '../ledger/roleAccountTrail';
import { systemAccounts } from '../systemAccounts';
import type { Tx } from './repairPlan';

/** A credit on an advance account that belongs to no registered document. */
export interface UnexplainedCredit {
  journalId: string;
  number: string;
  day: string;
  accountId: string;
  /** Credit less debit on the account. */
  amount: Decimal;
  /** Made by hand, by import or from a template: only such a journal may be linked to a request. */
  handMade: boolean;
  /** A later hand-made journal with the same lines the other way round. */
  mirroredBy: Mirror | null;
}

export interface Mirror {
  number: string;
  /** False when the money only went to cash and back: that may as well be a repayment and a new advance. */
  takesBack: boolean;
}

/** A journal on an advance account without a registered document, its lines netted per account. */
export interface HandJournal {
  id: string;
  day: string;
  number: string;
  handMade: boolean;
  /** Account id -> debit less credit, without zeros. */
  net: ReadonlyMap<string, Decimal>;
}

const HAND_MADE: ReadonlySet<JournalSourceType> = new Set<JournalSourceType>(['MANUAL', 'IMPORT', 'RECURRING']);

/** Accounts that have or had the role, and those the advances were posted to. */
async function advanceAccounts(tx: Tx, facts: AdvanceFacts): Promise<string[]> {
  const mapped = await tx.systemAccountMapping.findMany({ where: { role: 'EMPLOYEE_ADVANCE' }, select: { accountId: true } });
  const former = (await loadFormerRoleMoves(tx)).filter((m) => m.role === 'EMPLOYEE_ADVANCE');
  return [...new Set([...mapped, ...former, ...facts.requests].map((a) => a.accountId))].sort();
}

function netPerAccount(items: ReadonlyArray<{ accountId: string; debit: { toString(): string }; credit: { toString(): string } }>): Map<string, Decimal> {
  const net = items.reduce((out, i) => new Map([...out, [i.accountId, (out.get(i.accountId) ?? new Decimal(0)).plus(i.debit.toString()).minus(i.credit.toString())]]), new Map<string, Decimal>());
  return new Map([...net].filter(([, amount]) => !amount.isZero()));
}

const linesOf = ({ net }: HandJournal, sign: 1 | -1): string => [...net].map(([id, amount]) => `${id} ${amount.times(sign).toFixed(2)}`).sort().join('|');

/** Journal id -> the later journal that mirrors it, each used for one: the latest before it. `journals`: oldest first. */
export function mirroredJournals(journals: readonly HandJournal[], cashAccountIds: ReadonlySet<string>, advanceAccountIds: ReadonlySet<string>): Map<string, Mirror> {
  const taken = new Map<string, Mirror>();
  const debited = (j: HandJournal): boolean => [...j.net].some(([id, amount]) => advanceAccountIds.has(id) && amount.gt(0));
  for (const back of journals.filter((j) => j.handMade && debited(j))) {
    const lines = linesOf(back, -1);
    const closing = journals.filter((j) => j.id !== back.id && j.day <= back.day && !taken.has(j.id) && linesOf(j, 1) === lines).at(-1);
    const takesBack = [...back.net.keys()].some((id) => !cashAccountIds.has(id) && !advanceAccountIds.has(id));
    if (closing) taken.set(closing.id, { number: back.number, takesBack });
  }
  return taken;
}

/**
 * The unexplained credits since the first request of `facts` without a settlement status. A journal and its
 * marked reversal take each other out. `linkedByRun`: journals a run without an end has linked already; they
 * count as before, so the rows its later batches compare are those of the approved plan.
 */
export async function loadUnexplainedCredits(tx: Tx, facts: AdvanceFacts, linkedByRun: readonly string[]): Promise<UnexplainedCredit[]> {
  const first = facts.requests.filter((r) => r.settlementStatus === null).map((r) => r.day).sort()[0];
  if (first === undefined) return [];
  const accountIds = await advanceAccounts(tx, facts);
  const registered = new Set(facts.cashBook.map((r) => r.journalEntryId));
  const rows = await tx.journalEntry.findMany({
    where: {
      status: 'Submitted', date: { gte: startOfBusinessDay(first) }, items: { some: { accountId: { in: accountIds } } }, reversedById: null, reverses: { is: null },
      OR: [{ paymentRequest: { is: null }, paymentRequestSettlement: { is: null }, paymentRequestJournal: { is: null } }, { id: { in: [...linkedByRun] } }],
    },
    select: { id: true, entryNumber: true, date: true, sourceType: true, sourceKey: true, items: { select: { accountId: true, debit: true, credit: true } } },
    orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }],
  });
  const journals = rows.filter((j) => !registered.has(j.id) && !j.sourceKey?.startsWith(REMAP_KEY_PREFIX)).map((j): HandJournal => ({
    id: j.id, day: businessDayOf(j.date), number: j.entryNumber, net: netPerAccount(j.items),
    handMade: j.sourceType !== null && HAND_MADE.has(j.sourceType) && !isRepairSourceKey(j.sourceKey),
  }));
  const mirrored = mirroredJournals(journals, new Set(await systemAccounts.getCashAccountIds(tx)), new Set(accountIds));
  return journals.flatMap((j) => accountIds.map((accountId): UnexplainedCredit => ({
    journalId: j.id, number: j.number, day: j.day, accountId, amount: j.net.get(accountId)?.negated() ?? new Decimal(0), handMade: j.handMade, mirroredBy: mirrored.get(j.id) ?? null,
  }))).filter((c) => c.amount.gt(0));
}

/** The credits that may have closed the request: all since its payment, whatever their amount. */
export const creditsSince = (r: RequestAdvance, credits: readonly UnexplainedCredit[]): UnexplainedCredit[] => credits.filter((c) => c.day >= r.day);

/** Returns nobody is named for since the payment, whatever their amount: the advance may have come back through the cash book, also in parts. */
export const namelessReturns = (r: RequestAdvance, facts: AdvanceFacts): PostedAdvanceRow[] =>
  facts.cashBook.filter((c) => c.employeeId === null && c.amount.isNegative() && c.day >= r.day);

/** Whether the journal can be the settlement of the request: hand-made, for its whole amount, on the account that held the advance that day. */
export const closesRequest = (r: RequestAdvance, credit: UnexplainedCredit, trail: RoleTrail): boolean =>
  credit.handMade && credit.amount.eq(r.amount) && credit.accountId === accountHolding(trail, r, credit.day);
