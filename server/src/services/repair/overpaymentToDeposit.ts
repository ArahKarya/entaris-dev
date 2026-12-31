// Old overpayments become deposits (E4-R10; plan step 11, PR-11.S1). Core of
// scripts/repair/e11-overpayment-to-deposit.ts. Before step 8 a Receive or Pay above what it settled left the
// rest in the receivable or payable, where no menu shows it as money to use. The rest becomes a deposit of the
// party with the payment as its source, as a payment recorded today would make it (services/paymentSubmit.ts):
//   Receive: DR Piutang / CR Uang Muka Customer       Pay: DR Uang Muka Pembelian / CR Hutang
//
// The rows of an old payment do not prove that its rest is still there: it may have settled the opening
// balance (partyOpeningTrace.ts), been refunded or been moved by a journal. So a party gets no more than its
// balances show (question #8, partyBudget), the oldest payment first. Only a journal of today is written, on
// balance sheet accounts; a payment of a closed year is repaired the same way and keeps its own journal, ledger
// rows and year. Moving the rest to another Invoice of the party (step 12 number 27) writes no journal at all.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessToday } from '../../utils/businessDate';
import { recalcPartyOutstanding } from '../../utils/accountBalance';
import { cancelTrail } from '../../utils/cancelClaim';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { assertPeriodOpen, businessDay } from '../../utils/periodGuard';
import { overpaymentSql, refundUnsourcedSql } from '../audit/salesPaymentAuditPaymentSql';
import type { RawAuditRow } from '../audit/salesPaymentAuditTypes';
import { createDepositCreditInTx, releaseDepositCreditInTx, type CreditSide } from '../depositCredit';
import { partyBalancesAsOf } from '../ledger/ledgerQueries';
import { handMadePartyRaises, partylessRaises } from '../ledger/partyAdjustments';
import { planOpeningConsumption, type OpeningColumns } from '../ledger/partyOpeningConsumption';
import { roleAccountIds } from '../ledger/partyRules';
import { lockRestTargetsInTx, moveRestToInvoiceInTx, sourceRestInTx, takeBackMovedRestInTx } from '../paymentAllocation';
import { OVERPAYMENT_REPAIR, overpaymentRepairKey } from '../paymentCancel';
import { closeRestDecisionsInTx, leftRestsOf, recordRestDecisionInTx } from '../paymentRestDecisions';
import { mappedAccount, type MappedAccount } from '../systemAccounts';
import {
  isDecidable, movableBudget, movableHeadroom, movesRest, type OpeningTrace, OVERPAYMENT_NOTES, type OverpaymentCause, ownCause, partyBudget, partyCause, type PartyFigures, partyHeadroom, shareBudget, TOLERANCE, usedUp,
} from './overpaymentBudget';
import { loadOpeningTraces } from './partyOpeningTrace';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep } from './repairBatch';
import { loadPartyBaseline, partyImpact, partyImpactOf, worsens, type PartyBaseline, type PartyChange } from './repairImpact';
import { checkRepairJournal, postRepairJournal, repairDate, voidRepairJournal } from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import { periodStatusNoLock, rowFingerprint, type ImpactRow, type RepairPlanRow, type Tx } from './repairPlan';
import type { UndoHandlers } from './repairUndo';

/** Limits the plan to these parties; the whole book without it. */
export interface OverpaymentScope { partyIds?: readonly string[] }

const ACTION = 'overpayment-to-deposit';
const RECLASS = 'reclass';
/** The rest stays in the receivable or payable, where a sourced refund can still give it back (8.P5). */
const LEAVE = 'leave';
/** `move:<invoice number>`: to that open Invoice of the same party, as far as it goes. */
const MOVE = 'move:';
const KEY_PREFIX = 'PAY-';
export const paymentKey = (paymentId: string): string => `${KEY_PREFIX}${paymentId}`;
const paymentIdOf = (key: string): string => key.slice(KEY_PREFIX.length);

/** The two sides mirror each other: every amount is signed by the normal side of its account. */
const SIDES = {
  CUSTOMER: { control: 'AR', deposit: 'CUSTOMER_DEPOSIT', opening: 'RECEIVABLE', label: 'Uang Muka Customer' },
  VENDOR: { control: 'AP', deposit: 'VENDOR_DEPOSIT', opening: 'PAYABLE', label: 'Uang Muka Pembelian' },
} as const satisfies Record<CreditSide, object>;
const sideOf = (paymentType: unknown): CreditSide => (paymentType === 'Receive' ? 'CUSTOMER' : 'VENDOR');

const ZERO = new Decimal(0);
/** Ledger balances count every date, as the subledger checks do. */
const ALL_DATES = '9999-12-30';
const dec = (v: { toString(): string } | null | undefined): Decimal => new Decimal(v?.toString() ?? 0);
const sum = (amounts: readonly Decimal[]): Decimal => amounts.reduce((s, a) => s.plus(a), ZERO);

// ---- facts ----

const paymentInclude = {
  party: true,
  derivedPayments: { where: { status: { not: 'Cancelled' }, paymentType: { in: ['CustomerDeposit', 'VendorDeposit'] } }, select: { amount: true } },
} as const satisfies Prisma.PaymentInclude;
type SourcePayment = Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>;
type Journal = Prisma.JournalEntryGetPayload<{ include: { items: true } }>;

interface OverpaymentFacts {
  payment: SourcePayment;
  side: CreditSide;
  /** What no invoice, opening, deposit or refund took and no decision leaves where it is. */
  rest: Decimal;
  /** The part of the rest a decision on the screen leaves in the receivable or payable. */
  left: Decimal;
  /** The part of the rest a sourced refund gave back. */
  refunded: Decimal;
  /** The allocation as section overpayment of the sales audit words it. */
  allocation: string;
  journal: Journal | null;
  repaired: boolean;
  unsourcedRefund: boolean;
}

/** The payments behind section overpayment of the sales audit, oldest first. */
async function loadFacts(tx: Tx, { partyIds }: OverpaymentScope): Promise<OverpaymentFacts[]> {
  const options = { softCancel: true, sourceLink: true, partyIds };
  const found = new Map((await tx.$queryRaw<RawAuditRow[]>(overpaymentSql(options)))
    .filter((r) => r.cause === 'unallocated-remainder').map((r) => [r.key, r]));
  if (found.size === 0) return [];
  const inPlace = new Set((await tx.$queryRaw<RawAuditRow[]>(refundUnsourcedSql(options)))
    .filter((r) => r.cause === 'refund-in-place-candidate').map((r) => r.key));
  const payments = await tx.payment.findMany({
    where: { id: { in: [...found.keys()] } }, include: paymentInclude, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { paymentNumber: 'asc' }],
  });
  const journals = await tx.journalEntry.findMany({
    where: { OR: [{ id: { in: payments.flatMap((p) => p.journalEntryId ?? []) } }, { entryNumber: { in: payments.map((p) => `JV-${p.paymentNumber}`) } }] },
    include: { items: true },
  });
  const repaired = new Set((await tx.journalEntry.findMany({
    where: { sourceKey: { in: payments.map((p) => overpaymentRepairKey(p.id)) }, status: 'Submitted' }, select: { sourceKey: true },
  })).map((j) => j.sourceKey));
  const leftRests = await leftRestsOf(tx, payments.map((p) => p.id));
  const facts: OverpaymentFacts[] = [];
  for (const payment of payments) {
    const finding = found.get(payment.id)!;
    const { rest: held } = await sourceRestInTx(tx, payment.id);
    const left = Decimal.max(Decimal.min(leftRests.get(payment.id) ?? ZERO, held), 0);
    const rest = held.minus(left);
    facts.push({
      payment, side: sideOf(payment.paymentType), rest, left, refunded: dec(finding.amount).minus(held), allocation: finding.detail,
      journal: journals.find((j) => (payment.journalEntryId ? j.id === payment.journalEntryId : j.entryNumber === `JV-${payment.paymentNumber}`)) ?? null,
      repaired: repaired.has(overpaymentRepairKey(payment.id)), unsourcedRefund: inPlace.has(payment.id),
    });
  }
  return facts;
}

type Accounts = { control: MappedAccount; deposit: MappedAccount };

/** What the plan reads once per side: the accounts the journal posts to, and the balances the budget rests on. */
interface SideBook extends Accounts {
  side: CreditSide;
  /** Accounts of the receivable or payable, the former ones included. */
  controlIds: ReadonlySet<string>;
  /** Party -> balance on those accounts; null -> what they hold without a party. */
  balances: ReadonlyMap<string | null, { toString(): string }>;
  /** What openings and journals by hand put there without a party (partylessRaises). */
  partylessGross: { toString(): string };
  /** Party -> what journals no document made added there. */
  raises: ReadonlyMap<string, { toString(): string }>;
  traces: ReadonlyMap<string, OpeningTrace>;
  parties: ReadonlyMap<string, OpeningColumns & { name: string }>;
  baseline: PartyBaseline;
}

async function loadSide(tx: Tx, side: CreditSide, partyIds: readonly string[]): Promise<SideBook> {
  const { control, opening } = SIDES[side];
  const controlIds = await roleAccountIds(tx, control, { includeFormer: true });
  const accounts = await accountsOf(tx, side);
  return {
    ...accounts, side, controlIds: new Set(controlIds),
    balances: await partyBalancesAsOf(tx, ALL_DATES, controlIds), raises: await handMadePartyRaises(tx, control, partyIds),
    partylessGross: await partylessRaises(tx, control), traces: await loadOpeningTraces(tx, partyIds, opening),
    parties: new Map((await tx.party.findMany({ where: { id: { in: [...partyIds] } } })).map((p) => [p.id, p])),
    baseline: await loadPartyBaseline(tx, partyIds.map((id) => changeOf(side, id, accounts, ZERO))),
  };
}

const accountsOf = async (tx: Tx, side: CreditSide): Promise<Accounts> =>
  ({ control: await mappedAccount(tx, SIDES[side].control), deposit: await mappedAccount(tx, SIDES[side].deposit) });

function linesOf(side: CreditSide, { control, deposit }: Accounts, partyId: string, amount: Decimal.Value) {
  const [debit, credit] = side === 'CUSTOMER' ? [control, deposit] : [deposit, control];
  return [{ accountId: debit.id, partyId, debit: amount }, { accountId: credit.id, partyId, credit: amount }];
}

/** The journal moves the receivable or payable alone; the deposit moves with its document. */
const changeOf = (side: CreditSide, partyId: string, accounts: Accounts, amount: Decimal): PartyChange => ({
  lines: linesOf(side, accounts, partyId, amount), documents: [{ role: SIDES[side].deposit, partyId, delta: amount }],
});

/** What the payment's own journal took off the receivable or payable of the party. */
function settledBy({ payment, side, journal }: OverpaymentFacts, controlIds: ReadonlySet<string>): Decimal | null {
  if (journal?.status !== 'Submitted') return null;
  const net = sum(journal.items.filter((l) => controlIds.has(l.accountId) && l.partyId === payment.partyId).map((l) => dec(l.credit).minus(dec(l.debit))));
  return side === 'CUSTOMER' ? net : net.neg();
}

const ownCauseOf = (f: OverpaymentFacts, { controlIds }: SideBook): OverpaymentCause | null => ownCause({
  submitted: f.payment.status === 'Submitted', rest: f.rest, left: f.left.gt(0), repaired: f.repaired, unsourcedRefund: f.unsourcedRefund,
  // A deposit the payment made itself is on the deposit account in its own journal.
  toSettle: dec(f.payment.amount).minus(sum(f.payment.derivedPayments.map((d) => dec(d.amount)))), settled: settledBy(f, controlIds),
});

// ---- plan ----

const NO_TRACE: OpeningTrace = { taken: ZERO, unbooked: ZERO };

/** What bounds the payments `group` of one party. A repaired one keeps no share, but its rest still answers for `moved`. */
function figuresOf(partyId: string, group: readonly OverpaymentFacts[], book: SideBook): PartyFigures {
  const { control, deposit, opening: openingSide } = SIDES[book.side];
  const rests = sum(group.filter((f) => [null, 'repaired-before'].includes(ownCauseOf(f, book))).map((f) => f.rest));
  // What a decision leaves is there, but not for the other payments of the party.
  const left = sum(group.map((f) => f.left));
  const differences = partyImpactOf(book.baseline, changeOf(book.side, partyId, book, ZERO));
  const difference = (role: string): Decimal => dec(differences.find((i) => i.role === role)?.before);
  const opening = planOpeningConsumption(book.parties.get(partyId)!, openingSide, rests.toFixed(2));
  return {
    rests, opening: dec(opening.side.plus(opening.unassigned)), partyless: dec(book.balances.get(null)), partylessGross: dec(book.partylessGross),
    credit: dec(book.balances.get(partyId)).neg().minus(left), gap: difference(control).neg().minus(left),
    ...usedUp(book.traces.get(partyId) ?? NO_TRACE, dec(book.raises.get(partyId)), difference(deposit)),
  };
}

const asPlanned = (rows: ReturnType<typeof partyImpactOf>): ImpactRow[] =>
  rows.map((i) => ({ ...i, before: new Prisma.Decimal(i.before.toString()), after: new Prisma.Decimal(i.after.toString()) }));

interface Verdict { facts: OverpaymentFacts; cause: OverpaymentCause; share: Decimal; movable: Decimal; figures: PartyFigures | null; impact: ImpactRow[]; refusal: string | null }

/** Judges the payments of one party on one side together: they share its budget, the oldest first. */
async function judgeParty(tx: Tx, partyId: string, group: readonly OverpaymentFacts[], book: SideBook): Promise<Verdict[]> {
  const own = new Map(group.map((f) => [f, ownCauseOf(f, book)]));
  const counting = group.filter((f) => own.get(f) === null);
  const figures = figuresOf(partyId, group, book);
  const rests = counting.map((f) => f.rest);
  const [shares, movables] = [partyBudget(figures), movableBudget(figures)].map((budget) => shareBudget(rests, budget));
  const verdicts: Verdict[] = [];
  for (const facts of group) {
    const stays = own.get(facts) ?? null;
    const [reclass, movable] = stays ? [ZERO, ZERO] : [shares, movables].map((s) => s[counting.indexOf(facts)]);
    const cause = stays ?? partyCause(figures, reclass, movable);
    const share = cause === 'open-invoices' ? movable : reclass;
    const impact = movesRest(cause) ? asPlanned(partyImpactOf(book.baseline, changeOf(book.side, partyId, book, share))) : [];
    const refusal = movesRest(cause) ? await checkRepairJournal(tx, { lines: linesOf(book.side, book, partyId, share) }) : null;
    verdicts.push({
      facts, share, movable, impact, figures: stays ? null : figures, refusal: refusal?.code ?? null,
      cause: refusal ? 'posting-refused' : worsens(impact) ? 'party-worse' : cause,
    });
  }
  return verdicts;
}

/** Everything the deposit of this payment rests on; repairing another payment of the party leaves it as it is. */
function fingerprintOf({ facts, cause, share }: Verdict, { control, deposit }: Accounts): string {
  const { payment, rest, refunded, journal, allocation } = facts;
  return rowFingerprint(isDecidable(cause) ? 'repair' : 'review', ACTION, {
    cause, share: share.toFixed(2), rest: rest.toFixed(2), refunded: refunded.toFixed(2), allocation, accounts: [control.id, deposit.id],
    payment: [payment.status, payment.paymentType, payment.partyId, payment.amount.toFixed(2), businessDay(payment.date)],
    journal: journal && [journal.id, journal.status, journal.items.map((l) => [l.accountId, l.partyId, l.debit.toFixed(2), l.credit.toFixed(2)].join()).sort()],
  });
}

function detailOf({ facts, cause, figures, movable, refusal }: Verdict): RepairPlanRow['detail'] {
  const { payment, rest, refunded, allocation } = facts;
  const party = figures && {
    party_rests: figures.rests.toFixed(2), party_moved: figures.moved.toFixed(2), party_credit: figures.credit.toFixed(2),
    party_gap: figures.gap.toFixed(2), party_budget: partyBudget(figures).toFixed(2), movable: movable.toFixed(2),
    opening_untraced: figures.untraced.toFixed(2), balance_without_party: figures.partyless.toFixed(2),
    balance_without_party_gross: figures.partylessGross.toFixed(2),
  };
  return {
    document: payment.paymentNumber, date: businessDay(payment.date), party: payment.party.name, payment_type: payment.paymentType,
    allocation, refunded: refunded.toFixed(2), rest: rest.toFixed(2), ...party, ...(refusal ? { refusal } : {}), note: OVERPAYMENT_NOTES[cause],
  };
}

/** What the day of the run adds to a row that is sound otherwise. */
function onDay({ facts, cause }: Verdict, today: { day: string; closed: boolean } | null): OverpaymentCause {
  if (!isDecidable(cause) || !today) return cause;
  if (businessDay(facts.payment.date) > today.day) return 'after-today';
  return today.closed ? 'today-closed' : cause;
}

const choicesOf = (cause: OverpaymentCause): string[] => {
  if (cause === 'overpaid') return [RECLASS, LEAVE, MOVE];
  return cause === 'open-invoices' ? [LEAVE, MOVE] : [LEAVE, RECLASS, MOVE];
};

async function rowOf(tx: Tx, verdict: Verdict, book: SideBook, today: { day: string; closed: boolean } | null): Promise<RepairPlanRow> {
  const { facts: { payment, rest }, share, impact } = verdict;
  const cause = onDay(verdict, today);
  const repair = isDecidable(cause);
  const period = await periodStatusNoLock(tx, [{ date: payment.date, fiscalYearId: payment.fiscalYearId }]);
  return {
    key: paymentKey(payment.id), cls: repair ? 'repair' : cause === 'refunded' || cause === 'left-by-decision' ? 'handled-elsewhere' : 'review', action: ACTION, cause,
    fingerprint: fingerprintOf(verdict, book), fiscalYear: period.fiscalYear, yearClosed: period.yearClosed,
    originFiscalYear: period.fiscalYear, originClosed: period.yearClosed,
    amount: new Prisma.Decimal((isDecidable(verdict.cause) ? share : Decimal.max(rest, 0)).toFixed(2)), impact,
    detail: detailOf({ ...verdict, cause }), ...(repair ? { choices: choicesOf(cause) } : {}),
  };
}

/**
 * One row per payment with an unallocated rest. The payments of a party share its budget, and a repaired one
 * takes its share off every figure of it (partyHeadroom), so the others keep theirs in any order. Without
 * `now` the day of the run is not checked, which leaves the fingerprints as they are.
 */
export async function planOverpaymentToDeposit(tx: Tx, now: Date | null, scope: OverpaymentScope = {}): Promise<RepairPlanRow[]> {
  const all = await loadFacts(tx, scope);
  const today = now && { day: businessToday(now), closed: (await periodStatusNoLock(tx, [{ date: repairDate({ now }) }])).cls !== null };
  const rows: RepairPlanRow[] = [];
  for (const side of ['CUSTOMER', 'VENDOR'] as const) {
    const own = all.filter((f) => f.side === side);
    if (own.length === 0) continue;
    const partyIds = [...new Set(own.map((f) => f.payment.partyId))];
    const book = await loadSide(tx, side, partyIds);
    for (const partyId of partyIds) {
      for (const verdict of await judgeParty(tx, partyId, own.filter((f) => f.payment.partyId === partyId), book)) {
        rows.push(await rowOf(tx, verdict, book, today));
      }
    }
  }
  return rows;
}

// ---- move ----

interface MoveTarget { invoiceId: string; invoiceType: 'SalesInvoice' | 'PurchaseInvoice'; amount: Decimal }

const targetNumberOf = (decision: string): string | null => (decision.startsWith(MOVE) ? decision.slice(MOVE.length).trim() : null);

/** The Invoice `decision` names and what of the row fits in it; throws, naming the row, when it is no open one of the party. */
async function moveTargetOf(tx: Tx, { row, decision }: ApprovedRow): Promise<MoveTarget> {
  const refuse = (why: string): never => { throw new Error(`${row.key} (${row.detail.document}) "${decision}": ${why}`); };
  const where = { invoiceNumber: targetNumberOf(decision) ?? '' };
  const customer = sideOf(row.detail.payment_type) === 'CUSTOMER';
  const { partyId } = await tx.payment.findUniqueOrThrow({ where: { id: paymentIdOf(row.key) }, select: { partyId: true } });
  const invoice = customer ? await tx.salesInvoice.findUnique({ where }) : await tx.purchaseInvoice.findUnique({ where });
  if (!invoice) return refuse('there is no such invoice');
  if (invoice.partyId !== partyId) return refuse('the invoice is of another party');
  if (!['Submitted', 'PartiallyPaid', 'Overdue'].includes(invoice.status) || dec(invoice.outstanding).lte(TOLERANCE)) return refuse('the invoice has nothing open');
  return {
    invoiceId: invoice.id, invoiceType: customer ? 'SalesInvoice' : 'PurchaseInvoice', amount: Decimal.min(dec(row.amount), dec(invoice.outstanding)),
  };
}

/** A move takes the amount off the Invoice, so off the documents, and leaves the ledger. */
async function moveImpact(tx: Tx, item: ApprovedRow): Promise<ImpactRow[]> {
  const { amount } = await moveTargetOf(tx, item);
  const { partyId } = await tx.payment.findUniqueOrThrow({ where: { id: paymentIdOf(item.row.key) }, select: { partyId: true } });
  return asPlanned(await partyImpact(tx, { lines: [], documents: [{ role: SIDES[sideOf(item.row.detail.payment_type)].control, partyId, delta: amount.neg() }] }));
}

/** The journal of the row, for the effective CSV. */
async function preview(tx: Tx, item: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  const { row, decision } = item;
  if (decision === LEAVE) return [];
  if (targetNumberOf(decision) !== null) {
    await moveTargetOf(tx, item);
    return [];
  }
  const side = sideOf(row.detail.payment_type);
  const accounts = await accountsOf(tx, side);
  const { fiscalYear } = await periodStatusNoLock(tx, [{ date: repairDate({ now }) }]);
  // Uang Muka Pembelian and the receivable are assets, Uang Muka Customer and the payable liabilities.
  const [debit, credit] = side === 'CUSTOMER' ? [accounts.control, accounts.deposit] : [accounts.deposit, accounts.control];
  const [amount, none] = [row.amount!, new Prisma.Decimal(0)];
  const common = { party: String(row.detail.party), fiscalYear: fiscalYear ?? '' };
  return [
    { ...common, accountNumber: debit.accountNumber, accountName: debit.name, rootType: 'ASSET', debit: amount, credit: none },
    { ...common, accountNumber: credit.accountNumber, accountName: credit.name, rootType: 'LIABILITY', debit: none, credit: amount },
  ];
}

// ---- apply ----

/** Source payments, then their deposits (0), then the receivable with its Invoices (1), as a payment cancel takes them, then the purchase invoices. */
async function lockPayments(
  tx: Tx, sourceIds: readonly string[], creditIds: readonly string[], receivable: boolean, targets: readonly Pick<MoveTarget, 'invoiceId' | 'invoiceType'>[] = [],
): Promise<void> {
  for (const ids of [sourceIds, creditIds]) {
    if (ids.length > 0) await tx.$queryRaw`SELECT id FROM payments WHERE id = ANY(${[...ids]}::text[]) ORDER BY id FOR UPDATE`;
  }
  const idsOf = (type: MoveTarget['invoiceType']) => targets.filter((t) => t.invoiceType === type).map((t) => t.invoiceId);
  if (receivable) await lockRestTargetsInTx(tx, 'RECEIVABLE', idsOf('SalesInvoice'));
  await lockRestTargetsInTx(tx, 'PAYABLE', idsOf('PurchaseInvoice'));
}

const paymentsOf = (tx: Tx, items: readonly ApprovedRow[]) => tx.payment.findMany({
  where: { id: { in: items.map((i) => paymentIdOf(i.row.key)) } }, select: { id: true, partyId: true, paymentType: true },
});

/** The facts of a deposit that an undo compares. Its use is not among them: releasing it names what to cancel first. */
async function depositState(tx: Tx, creditId: string, journalId: string) {
  const credit = await tx.payment.findUnique({ where: { id: creditId } });
  const journal = await tx.journalEntry.findUnique({ where: { id: journalId }, select: { status: true } });
  return credit && {
    status: credit.status, amount: credit.amount.toFixed(2), partyId: credit.partyId, sourcePaymentId: credit.sourcePaymentId, journalId, journalStatus: journal?.status ?? null,
  };
}

async function moveState(tx: Tx, allocationId: string) {
  const row = await tx.paymentAllocation.findUnique({ where: { id: allocationId } });
  return row && { paymentId: row.paymentId, invoiceId: row.invoiceId, amount: row.allocatedAmount.toFixed(2), cancelled: row.isCancelled };
}

async function applyMove(tx: Tx, item: ApprovedRow, ctx: RepairRunContext): Promise<void> {
  const source = await tx.payment.findUniqueOrThrow({ where: { id: paymentIdOf(item.row.key) } });
  const day = repairDate({ now: ctx.now });
  await assertPeriodOpen(tx, { date: day }, 'pembayaran');
  const target = await moveTargetOf(tx, item);
  const allocationId = await moveRestToInvoiceInTx(tx, {
    paymentId: source.id, side: SIDES[sideOf(source.paymentType)].opening, partyId: source.partyId, invoiceId: target.invoiceId, amount: target.amount, day,
  });
  await recalcPartyOutstanding(tx, source.partyId);
  await recordRestDecisionInTx(tx, {
    paymentId: source.id, decision: 'move', amount: target.amount, target, reason: ctx.approvalRef, decidedBy: ctx.operatorId, decidedAt: ctx.now, repairRunId: ctx.runId,
  });
  await recordRepairItem(tx, ctx, {
    action: ACTION, entityType: 'PaymentAllocation', entityId: allocationId,
    before: { reason: `rest of ${source.paymentNumber} to ${targetNumberOf(item.decision)}`, rest: item.row.detail.rest, allocation: item.row.detail.allocation },
    after: await moveState(tx, allocationId), undo: { kind: 'restore-columns' },
  });
}

const step: RepairStep = {
  ledger: true,
  lock: async (tx, items) => {
    const payments = await paymentsOf(tx, items);
    // The other payments of the party too: the shares depend on them, and a cancel of one looks for this journal.
    const siblings = await tx.payment.findMany({
      where: { partyId: { in: payments.map((p) => p.partyId) }, paymentType: { in: ['Receive', 'Pay'] }, status: { not: 'Cancelled' } }, select: { id: true },
    });
    const targets: MoveTarget[] = [];
    for (const item of items) if (targetNumberOf(item.decision) !== null) targets.push(await moveTargetOf(tx, item));
    await lockPayments(tx, [...payments, ...siblings].map((p) => p.id), [], payments.some((p) => sideOf(p.paymentType) === 'CUSTOMER'), targets);
  },
  current: async (tx, items) => {
    const partyIds = [...new Set((await paymentsOf(tx, items)).map((p) => p.partyId))];
    return new Map((await planOverpaymentToDeposit(tx, null, { partyIds })).map((r) => [r.key, r.fingerprint]));
  },
  apply: async (tx, item, ctx) => {
    const { row, decision } = item;
    if (decision === LEAVE) return;
    if (targetNumberOf(decision) !== null) {
      await applyMove(tx, item, ctx);
      return;
    }
    const source = await tx.payment.findUniqueOrThrow({ where: { id: paymentIdOf(row.key) } });
    const side = sideOf(source.paymentType);
    const amount = row.amount!.toFixed(2);
    const date = repairDate({ now: ctx.now });
    const fiscalYear = await assertPeriodOpen(tx, { date }, 'jurnal');
    // The PAY number before the journal locks its accounts (stockLocks.ts, step 3 before 4).
    const paymentNumber = await generateDocumentNumber(tx, 'PAY', date, fiscalYear.id);
    const reason = `kelebihan bayar ${source.paymentNumber} menjadi ${SIDES[side].label}`;
    const journal = await postRepairJournal(tx, ctx, {
      kind: OVERPAYMENT_REPAIR.kind, id: source.id, narration: reason, now: ctx.now, createdBy: ctx.operatorId,
      lines: linesOf(side, await accountsOf(tx, side), source.partyId, amount),
    });
    // The plan leaves a payment with a journal of its own out, and the source payment is locked.
    if (!journal.created) throw new Error(`${source.paymentNumber} already has repair journal ${journal.entryNumber}`);
    const credit = await createDepositCreditInTx(tx, {
      side, source: { kind: 'Payment', sourcePaymentId: source.id }, partyId: source.partyId, amount, date, fiscalYearId: fiscalYear.id,
      referenceNo: source.paymentNumber, notes: `Perbaikan data lama (${ctx.script}): ${reason}`, userId: ctx.operatorId, paymentNumber,
    });
    await recordRestDecisionInTx(tx, {
      paymentId: source.id, decision: 'deposit', amount: dec(row.amount), resultPaymentId: credit.id, reason: ctx.approvalRef,
      decidedBy: ctx.operatorId, decidedAt: ctx.now, repairRunId: ctx.runId,
    });
    await recordRepairItem(tx, ctx, {
      action: ACTION, entityType: 'Payment', entityId: credit.id,
      before: { reason: `rest of ${source.paymentNumber}`, rest: row.detail.rest, allocation: row.detail.allocation },
      after: await depositState(tx, credit.id, journal.journalId), undo: { kind: 'release-credit', creditId: credit.id, journalId: journal.journalId },
    });
    return { journalIds: [journal.journalId] };
  },
  // The payable has no lock before its journal (stockLocks.ts), so a posting between the check and the journal
  // shows only here: a budget is never above what the party had, so what is left of it cannot be below zero.
  finish: async (tx, items) => {
    const written = await paymentsOf(tx, items.filter((i) => i.decision !== LEAVE));
    // An open Invoice a rest was moved to may leave the party with a debit balance.
    const moved = new Set((await paymentsOf(tx, items.filter((i) => targetNumberOf(i.decision) !== null))).map((p) => p.partyId));
    const above: string[] = [];
    for (const side of ['CUSTOMER', 'VENDOR'] as const) {
      const partyIds = [...new Set(written.filter((p) => sideOf(p.paymentType) === side).map((p) => p.partyId))];
      if (partyIds.length === 0) continue;
      const facts = (await loadFacts(tx, { partyIds })).filter((f) => f.side === side);
      const book = await loadSide(tx, side, partyIds);
      const headroom = (id: string) =>
        (moved.has(id) ? movableHeadroom : partyHeadroom)(figuresOf(id, facts.filter((f) => f.payment.partyId === id), book));
      const over = partyIds.filter((id) => headroom(id).lt(TOLERANCE.neg()));
      above.push(...over.map((id) => book.parties.get(id)!.name));
    }
    if (above.length > 0) throw new Error(`More was moved than the party had too much, the batch was rolled back: ${above.join(', ')}`);
  },
};

// ---- undo ----

const journalOf = (item: RepairItemRecord): string => String(item.undo?.journalId);

const undo: UndoHandlers = {
  // Refused with *_CREDIT_APPLIED or *_CREDIT_REFUNDED while the deposit is in use.
  'release-credit': {
    periods: (tx, item) => tx.journalEntry.findMany({ where: { id: journalOf(item) }, select: { date: true, fiscalYearId: true } }),
    lock: async (tx, items) => {
      const credits = await tx.payment.findMany({ where: { id: { in: items.map((i) => i.entityId) } } });
      await lockPayments(tx, credits.flatMap((c) => c.sourcePaymentId ?? []), credits.map((c) => c.id), credits.some((c) => c.paymentType === 'CustomerDeposit'));
    },
    current: (tx, item) => depositState(tx, item.entityId, journalOf(item)),
    undo: async (tx, item, ctx) => {
      const { paymentType } = await tx.payment.findUniqueOrThrow({ where: { id: item.entityId }, select: { paymentType: true } });
      const trail = cancelTrail(ctx.operatorId, `Undo perbaikan data lama (${ctx.script}, ${ctx.approvalRef})`);
      // The journal first: its accounts are locked before the party (paymentCancel.ts).
      await voidRepairJournal(tx, journalOf(item), trail);
      await releaseDepositCreditInTx(tx, item.entityId, { side: paymentType === 'CustomerDeposit' ? 'CUSTOMER' : 'VENDOR', trail });
      await closeRestDecisionsInTx(tx, item.entityId, ctx.now);
    },
  },
  // The allocation row of a move: marked cancelled, its Invoice open again by the amount.
  'restore-columns': {
    periods: async (tx, item) => (await tx.paymentAllocation.findMany({ where: { id: item.entityId } })).map((a) => ({ date: a.allocationDate })),
    lock: async (tx, items) => {
      const rows = await tx.paymentAllocation.findMany({ where: { id: { in: items.map((i) => i.entityId) } } });
      const targets = rows.map((r) => ({ invoiceId: r.invoiceId, invoiceType: r.invoiceType as MoveTarget['invoiceType'] }));
      await lockPayments(tx, rows.map((r) => r.paymentId), [], targets.some((t) => t.invoiceType === 'SalesInvoice'), targets);
    },
    current: (tx, item) => moveState(tx, item.entityId),
    undo: async (tx, item, ctx) => {
      const row = await tx.paymentAllocation.findUniqueOrThrow({ where: { id: item.entityId }, include: { payment: { select: { partyId: true } } } });
      await takeBackMovedRestInTx(tx, row, cancelTrail(ctx.operatorId, `Undo perbaikan data lama (${ctx.script}, ${ctx.approvalRef})`));
      await recalcPartyOutstanding(tx, row.payment.partyId);
      await tx.paymentRestDecision.updateMany({
        where: { paymentId: row.paymentId, decision: 'move', targetInvoiceId: row.invoiceId, repairRunId: ctx.runId, cancelledAt: null }, data: { cancelledAt: ctx.now },
      });
    },
  },
};

/** Everything of the script but its name and version; `scope` limits the plan to a test's parties. */
export function overpaymentToDepositRepair(scope: OverpaymentScope = {}) {
  return {
    plan: (tx: Tx, { now }: { now: Date }) => planOverpaymentToDeposit(tx, now, scope), preview, step, undo,
    impact: async (tx: Tx, item: ApprovedRow): Promise<ImpactRow[]> => {
      if (targetNumberOf(item.decision) !== null) return moveImpact(tx, item);
      return item.decision === LEAVE ? [] : item.row.impact ?? [];
    },
  };
}
