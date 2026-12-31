// The rest of an overpayment: what the tab Kelebihan Bayar reads and sends (server services/paymentRest.ts),
// and how the payment form spreads one over the other open Invoices.
import { isAllocatable, type AllocationLines, type OpenInvoiceRow } from '@/lib/paymentAllocation';

export type RestSide = 'sales' | 'purchase';
export type RestPeriod = 'open' | 'locked' | 'closed' | 'missing';
export const REST_DECISIONS = ['deposit', 'move', 'refund', 'correct', 'leave'] as const;
export type RestDecision = (typeof REST_DECISIONS)[number];

export interface RestPayment {
  id: string;
  paymentNumber: string;
  date: string;
  amount: string;
  side: RestSide;
  party: { id: string; name: string };
  account: { id: string; accountNumber: string; name: string };
  fiscalYear: string | null;
  period: RestPeriod;
}

export interface OpenRest {
  payment: RestPayment;
  rest: string;
  /** What a decision may use: 0 when the books do not show that the money is still there. */
  available: string;
  cause: string;
  /** Why the entry cannot be corrected: split over several accounts, or a part of the rest was left or moved already. */
  correctBlocked: 'split' | 'decided' | null;
}

export interface DecidedRest {
  id: string;
  decision: RestDecision;
  amount: string;
  payment: RestPayment;
  target: { id: string; invoiceNumber: string | null } | null;
  resultPayment: { id: string; paymentNumber: string } | null;
  bankMutationDate: string | null;
  bankReference: string | null;
  reason: string | null;
  decidedBy: string | null;
  decidedAt: string;
  fromRepair: boolean;
}

/** Why less than the rest can be used, in the words of the tab (paymentRest.json `cause`). */
const CAUSE_KEY = {
  'journal-missing': 'journal', 'journal-differs': 'journal', 'repaired-before': 'repaired', 'refund-unsourced': 'refund',
  'opening-unused': 'opening', 'opening-untraced': 'opening', 'partyless-balance': 'partyless', 'partyless-offset': 'offset',
  'corrected-before': 'used', 'no-party-credit': 'used', 'subledger-agrees': 'used', 'budget-spent': 'used',
} as const;
export type RestCauseKey = (typeof CAUSE_KEY)[keyof typeof CAUSE_KEY];
export const restCauseKey = (cause: string): RestCauseKey | null =>
  (Object.hasOwn(CAUSE_KEY, cause) ? CAUSE_KEY[cause as keyof typeof CAUSE_KEY] : null);

/** The bank is compared before money moves or an entry is called wrong. */
export const needsBank = (decision: RestDecision): boolean => decision === 'refund' || decision === 'move' || decision === 'correct';
export const needsReason = (decision: RestDecision): boolean => decision === 'correct' || decision === 'leave';
/** An entry in an open period is recorded again, so only without its whole rest and by someone who may cancel. */
export const isRecordedAgain = (decision: RestDecision, period: RestPeriod): boolean => decision === 'correct' && period === 'open';

export interface RestForm {
  decision: RestDecision;
  amount: number;
  targetInvoiceId: string;
  accountId: string;
  bankMutationDate: string;
  bankReference: string;
  reason: string;
}

export type RestFormError = 'amount' | 'target' | 'account' | 'bankDate' | 'bankReference' | 'reason';

export const restLimit = ({ rest, available }: OpenRest, decision: RestDecision): number => Number(decision === 'leave' ? rest : available);

export function restFormErrors(row: OpenRest, form: RestForm): RestFormError[] {
  const errors: [boolean, RestFormError][] = [
    [!(form.amount > 0) || form.amount > restLimit(row, form.decision), 'amount'],
    [form.decision === 'move' && !form.targetInvoiceId, 'target'],
    [form.decision === 'refund' && !form.accountId, 'account'],
    [needsBank(form.decision) && !form.bankMutationDate, 'bankDate'],
    [needsBank(form.decision) && !form.bankReference.trim(), 'bankReference'],
    [needsReason(form.decision) && !form.reason.trim(), 'reason'],
  ];
  return errors.filter(([wrong]) => wrong).map(([, field]) => field);
}

/** POST /payments/:id/rest-decisions: only what the decision asks for. */
export const restDecisionBody = (form: RestForm) => ({
  decision: form.decision,
  amount: form.amount,
  ...(form.decision === 'move' ? { targetInvoiceId: form.targetInvoiceId } : {}),
  ...(form.decision === 'refund' ? { accountId: form.accountId } : {}),
  ...(needsBank(form.decision) ? { bankMutationDate: form.bankMutationDate, bankReference: form.bankReference.trim() } : {}),
  ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
});

const cents = (n: number): number => Math.round(n * 100);

/** Adds `excess` to the lines, oldest Invoice first, as far as their outstanding goes; the lines stay as they are otherwise. */
export function spreadExcess(invoices: readonly OpenInvoiceRow[], lines: AllocationLines, excess: number, paymentDate: string): AllocationLines {
  return invoices.filter((inv) => isAllocatable(inv, paymentDate)).reduce<{ lines: AllocationLines; left: number }>(({ lines: filled, left }, inv) => {
    const now = cents(filled[inv.id] ?? 0);
    const take = Math.max(0, Math.min(left, cents(Number(inv.outstanding)) - now));
    return take > 0 ? { lines: { ...filled, [inv.id]: (now + take) / 100 }, left: left - take } : { lines: filled, left };
  }, { lines, left: cents(excess) }).lines;
}
