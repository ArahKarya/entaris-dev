// What an old overpayment may move to a deposit (question #8; plan step 11, PR-11.S1), without a database.
// The rows of an old payment say what it settled, not whether its rest is still in the receivable or payable,
// so the balances of the party cap what all its payments move together. Both sides are signed alike: a
// `credit` is what the party has too much on the receivable or payable.

import Decimal from 'decimal.js';

/** Differences up to this amount are rounding, as in the subledger checks. */
export const TOLERANCE = new Decimal('0.01');

/** What to do per cause, for the CSV; only those of movesRest are written. */
export const OVERPAYMENT_NOTES = {
  overpaid: 'the amount becomes a deposit of the party, dated the day of the run; leave keeps it where it is, to be refunded from the payment',
  'left-by-decision': 'a decision on the screen Kelebihan Bayar leaves the rest where it is',
  refunded: 'refunds of this payment already gave the rest back',
  'not-submitted': 'the payment is a draft: submit or cancel it first',
  'journal-missing': 'the payment has no active journal: repair the ledger first (e11-ale-stale-void, e11-ale-resync)',
  'journal-differs': 'the journal of the payment took less off the receivable or payable than the payment left there: correct it with a journal (e11-correction-journals)',
  'repaired-before': 'a run already made part of this payment a deposit: undo that run to move another amount',
  'refund-unsourced': 'a later refund of the party names no payment and may have given this rest back: see section refund-unsourced of e8-sales-payment-audit',
  'opening-unused': 'the party still has an opening balance on this side: check whether the payment settled it',
  'opening-untraced': 'the party had an opening balance that is gone without a row and that no opening journal of the party holds: the payment may have settled it. A journal made by hand since does not settle this, it may be a refund',
  'corrected-before': 'manual journals, an unexplained deposit balance or a settled opening balance cover the rest: check whether it is used up already',
  'open-invoices': 'the open invoices of the party take its credit: move the amount to one of them (move:<invoice number>=<amount>), or leave it',
  'no-party-credit': 'the ledger holds no credit of the party on the receivable or payable: collect or pay its open invoices, or refund the payment',
  'subledger-agrees': 'the ledger agrees with the documents of the party, so moving the rest would make them differ',
  'partyless-balance': 'the receivable or payable holds a balance without a party, maybe the opening this payment settled: give it to its parties first (e11-correction-journals, phase party)',
  'partyless-offset': 'an opening or a journal by hand without a party (balance_without_party_gross) is hidden by credits without a party, and may be what this payment settled: reclass only when it is not of this party',
  'budget-spent': 'older payments of the party take all it has too much',
  'posting-refused': 'the journal would be refused, see refusal',
  'party-worse': 'the party would end further from its subledger',
  'after-today': 'the payment is dated after the day of the run',
  'today-closed': 'the day of the run is in no open period (closed, locked or without a fiscal year): run it on an open day',
} as const;
export type OverpaymentCause = keyof typeof OVERPAYMENT_NOTES;

/** The causes whose share can become a deposit; 'partyless-offset' only when the accountant decides so. */
export const movesRest = (cause: OverpaymentCause): boolean => cause === 'overpaid' || cause === 'partyless-offset';

/** The causes a run writes for, by a decision. */
export const isDecidable = (cause: OverpaymentCause): boolean => movesRest(cause) || cause === 'open-invoices';

const first = (reasons: readonly [boolean, OverpaymentCause][]): OverpaymentCause | null => reasons.find(([applies]) => applies)?.[1] ?? null;

export interface PaymentStanding {
  submitted: boolean;
  /** What no invoice, opening, deposit or refund took. */
  rest: Decimal;
  /** A decision on the screen leaves all of the rest where it is; `rest` no longer counts it. */
  left?: boolean;
  repaired: boolean;
  /** A refund without a source came after the payment. */
  unsourcedRefund: boolean;
  /** What the payment left on the receivable or payable by its rows. */
  toSettle: Decimal;
  /** What its journal took off there; null without an active journal. */
  settled: Decimal | null;
}

/** Why the payment itself stays out, so its rest does not count for the party either; null when it counts. */
export const ownCause = (p: PaymentStanding): OverpaymentCause | null => first([
  [!p.submitted, 'not-submitted'],
  [p.rest.lte(TOLERANCE) && p.left === true, 'left-by-decision'],
  [p.rest.lte(TOLERANCE), 'refunded'],
  [p.repaired, 'repaired-before'],
  [p.settled === null, 'journal-missing'],
  [p.settled !== null && p.settled.lt(p.toSettle), 'journal-differs'],
  [p.unsourcedRefund, 'refund-unsourced'],
]);

export interface PartyFigures {
  /** Rests of the payments that count, and what a repair left on the others: `moved` was never split between them. */
  rests: Decimal;
  /** Opening balance on this side that no payment took. */
  opening: Decimal;
  /** Opening balance that went without a row and that no opening journal of the party holds. */
  untraced: Decimal;
  /** What the receivable or payable holds without a party, on its normal side. */
  partyless: Decimal;
  /** What openings and journals by hand put there without a party, also when credits without a party hide it. */
  partylessGross: Decimal;
  /** Balance of the party in the ledger on the wrong side of the receivable or payable. */
  credit: Decimal;
  /** What the ledger lacks against the documents there: money without a row. */
  gap: Decimal;
  /** What is used up already: journals raised the receivable or payable by hand or left more deposit in the ledger than there are documents, and what the opening took without a row. */
  moved: Decimal;
}

export interface OpeningTrace {
  /** Opening the party had once that its columns no longer hold and no Opening* row explains: old payments cut the column alone (before PR-5.13). */
  taken: Decimal;
  /** The part of that opening no opening journal of the party holds. */
  unbooked: Decimal;
}

/**
 * What hand-made journals and the opening used up of the rests. A raise by hand never stands for the missing
 * opening: it may be a refund, a second use of the rests, and one given to the party out of the balance without
 * a party may have been a refund there. So a party with an opening nobody booked stays with a person.
 */
export const usedUp = ({ taken, unbooked }: OpeningTrace, raised: Decimal, depositDifference: Decimal): Pick<PartyFigures, 'untraced' | 'moved'> => ({
  untraced: Decimal.min(taken, unbooked), moved: Decimal.max(raised, depositDifference, 0).plus(taken),
});

/** What the party still has too much. Every share comes off all three alike, so it never goes below 0 by a repair alone. */
export const partyHeadroom = ({ rests, moved, credit, gap }: PartyFigures): Decimal => Decimal.min(rests.minus(moved), credit, gap);

/** What the payments of one party may move together. */
export const partyBudget = (party: PartyFigures): Decimal => Decimal.max(partyHeadroom(party), 0);

/**
 * The same, for a decision that need not leave the party without a debit balance: an open Invoice of the party
 * hides the money in `credit`, and is also what a move settles. `gap` still holds only money without a row.
 */
export const movableHeadroom = ({ rests, moved, gap }: PartyFigures): Decimal => Decimal.min(rests.minus(moved), gap);
export const movableBudget = (party: PartyFigures): Decimal => Decimal.max(movableHeadroom(party), 0);

/** Gives the budget to the rests in their order, oldest payment first. */
export function shareBudget(rests: readonly Decimal[], budget: Decimal): Decimal[] {
  return rests.map((rest, i) => {
    const before = rests.slice(0, i).reduce((s, r) => s.plus(r), new Decimal(0));
    return Decimal.max(Decimal.min(rest, budget.minus(before)), 0);
  });
}

/** Why a payment that counts gets nothing from the budget; a cause of isDecidable when it has a share, or a part of movableBudget. */
export const partyCause = (party: PartyFigures, share: Decimal, movable: Decimal = new Decimal(0)): OverpaymentCause => first([
  [party.opening.gt(TOLERANCE), 'opening-unused'],
  [party.untraced.gt(TOLERANCE), 'opening-untraced'],
  [party.rests.minus(party.moved).lte(TOLERANCE), 'corrected-before'],
  [party.credit.lte(TOLERANCE) && (movable.lte(TOLERANCE) || party.partyless.gt(TOLERANCE) || party.partylessGross.gt(TOLERANCE)), 'no-party-credit'],
  [party.credit.lte(TOLERANCE), 'open-invoices'],
  [party.gap.lte(TOLERANCE), 'subledger-agrees'],
  [party.partyless.gt(TOLERANCE), 'partyless-balance'],
  [share.lte(TOLERANCE), 'budget-spent'],
  [party.partylessGross.gt(TOLERANCE), 'partyless-offset'],
]) ?? 'overpaid';
