// Return credit above the money received (E4-R5; plan step 11, PR-11.S2). Core of
// scripts/repair/e11-return-credit-excess.ts. Before step 8 a sales return could give the Customer more
// Uang Muka than was ever paid on the invoice, while the invoice stayed open. The part above the money
// received is applied to that same invoice (question #9), dated the day of the run, as a user would do it
// from the Uang Muka menu: DR Uang Muka Customer / CR Piutang, both with the Customer.
//
// Only a journal of today is written, on balance sheet accounts. A return of a closed year is repaired the
// same way: its own journal, ledger rows and year stay as they are.
//
// A return is left to a person when its journal did not credit Uang Muka (the application would push the
// receivable below zero), when its credit or its invoice no longer has room, or when the Customer's Uang Muka
// in the ledger is below the documents, as after a journal that corrected the return already.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessToday } from '../../utils/businessDate';
import { cancelTrail } from '../../utils/cancelClaim';
import { businessDay } from '../../utils/periodGuard';
import { returnCreditSql } from '../audit/salesPaymentAuditSql';
import type { RawAuditRow } from '../audit/salesPaymentAuditTypes';
import { applyDepositInTx, cancelApplicationInTx, depositRemaining } from '../depositSettlement';
import { partyBalancesAsOf } from '../ledger/ledgerQueries';
import { manualPartyAdjustments } from '../ledger/partyAdjustments';
import { roleAccountIds } from '../ledger/partyRules';
import { lockArThenSalesInvoiceInTx } from '../salesInvoiceStatus';
import { mappedAccount, type MappedAccount } from '../systemAccounts';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairStep } from './repairBatch';
import { loadPartyBaseline, partyImpactOf, worsens, type PartyChange } from './repairImpact';
import { repairDate } from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import { periodStatusNoLock, rowFingerprint, type RepairPlanRow, type Tx } from './repairPlan';
import type { UndoHandlers } from './repairUndo';

export const RETURN_CREDIT_EXCESS_SCRIPT = 'e11-return-credit-excess';

/** Limits the plan to these invoices; the whole book without it. */
export interface ReturnCreditScope { invoiceIds?: readonly string[] }

const ACTION = 'apply-return-credit';
const KEY_PREFIX = 'RN-';
export const returnKey = (salesReturnId: string): string => `${KEY_PREFIX}${salesReturnId}`;
const returnIdOf = (key: string): string => key.slice(KEY_PREFIX.length);

const ZERO = new Decimal(0);
/** Differences up to this amount are rounding, as in the subledger checks. */
const TOLERANCE = new Decimal('0.01');
/** Ledger balances count every date, as the subledger checks do. */
const ALL_DATES = '9999-12-30';
const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());

/** Way out per cause, for the CSV; every cause but the first leaves the row to a person. */
const NOTES = {
  'credit-above-received': 'the excess is applied to the invoice of the return, dated the day of the run',
  'invoice-cancelled': 'the invoice is cancelled: cancel the return, or correct it with a journal (e11-correction-journals)',
  'credit-gone': 'the credit of the return is missing or cancelled: see section deposits of e8-sales-payment-audit',
  'journal-missing': 'the return has no active journal JV-<return number>: repair the ledger first',
  'deposit-not-credited': 'the journal of the return did not credit Uang Muka for the whole credit: correct it with a journal (e11-correction-journals)',
  'credit-used': 'the credit was applied elsewhere or refunded: cancel that first, or collect the invoice',
  'invoice-settled': 'the invoice owes less than the excess: check its payments, adjustments and other returns',
  'invoice-status-drift': 'the invoice is Paid but still owes money: correct its status first (e4-sales-invoice-audit), then make a new dry run',
  'receivable-adjusted': 'manual journals already lowered the receivable of this Customer: check whether they corrected this return',
  'deposit-balance-short': 'the ledger holds less Uang Muka for this Customer than the excess: check whether a journal corrected this return already',
  'deposit-lower': 'the ledger holds less Uang Muka for this Customer than the documents: check whether a journal corrected this return already, and settle that difference first',
  'party-worse': 'the Customer would end further from its subledger',
  'after-today': 'the credit or the invoice is dated after the day of the run',
  'today-closed': 'the day of the run is in no open period (closed, locked or without a fiscal year): run it on an open day',
} as const;
export type ReturnCreditCause = keyof typeof NOTES;

export interface ReturnCreditJudgement {
  invoiceStatus: string;
  /** False when the credit Payment is missing, cancelled, no Customer deposit or of another party. */
  creditActive: boolean;
  /** Net credit of the return's active journal on Uang Muka of the Customer; null without such a journal. */
  depositCredited: Decimal | null;
  creditCreated: Decimal;
  creditLeft: Decimal;
  excess: Decimal;
  /** What the invoice still owes, less what earlier rows of the plan take. */
  invoiceOpen: Decimal;
  /** Net manual adjustment of the Customer's receivable. */
  adjustment: Decimal;
  /** Uang Muka of the Customer in the ledger, less what earlier rows of the plan take. */
  depositBalance: Decimal;
  /**
   * Uang Muka is below the documents, as after a correcting journal without an application. The receivable
   * does not tell: its subledger follows manual journals, and the journal may have credited another account.
   */
  depositLower: boolean;
  worse: boolean;
}

/** Why a return is repaired or left alone; the first reason counts. */
export function judgeReturnCredit(f: ReturnCreditJudgement): ReturnCreditCause {
  const reasons: [boolean, ReturnCreditCause][] = [
    [f.invoiceStatus === 'Cancelled' || f.invoiceStatus === 'Draft', 'invoice-cancelled'],
    [!f.creditActive, 'credit-gone'],
    [f.depositCredited === null, 'journal-missing'],
    [f.depositCredited !== null && f.depositCredited.lt(f.creditCreated), 'deposit-not-credited'],
    [f.creditLeft.lt(f.excess), 'credit-used'],
    [f.invoiceOpen.lt(f.excess), 'invoice-settled'],
    [f.invoiceStatus === 'Paid', 'invoice-status-drift'],
    [f.invoiceOpen.plus(Decimal.min(f.adjustment, 0)).lt(f.excess), 'receivable-adjusted'],
    [f.depositBalance.lt(f.excess), 'deposit-balance-short'],
    [f.depositLower, 'deposit-lower'],
    [f.worse, 'party-worse'],
  ];
  return reasons.find(([applies]) => applies)?.[1] ?? 'credit-above-received';
}

/**
 * Splits what the returns of one invoice credited above `received` over them, oldest first: the money
 * covers the older credits, so the excess sits on the latest. A credit that is gone (not `live`) comes after
 * every live one: the Customer no longer holds it, so it takes no money from the others. Credit already
 * applied back to the invoice no longer counts, which keeps the share of a return the same whichever of
 * them was repaired before.
 */
export function splitExcess(returns: readonly { credit: Decimal; appliedBack: Decimal; live: boolean }[], received: Decimal): Decimal[] {
  const net = (r: (typeof returns)[number]) => Decimal.max(r.credit.minus(r.appliedBack), 0);
  return returns.map((ret, i) => {
    const upTo = returns.filter((other, j) => (other.live === ret.live ? j <= i : other.live));
    const above = upTo.reduce((s, r) => s.plus(net(r)), ZERO).minus(received);
    return Decimal.max(Decimal.min(above, net(ret)), 0);
  });
}

// ---- facts ----

const invoiceInclude = { customer: { select: { name: true } } } as const;
const creditInclude = { customerDepositApplications: { where: { isCancelled: false } } } as const;
const journalInclude = { items: { include: { account: { select: { accountNumber: true } } }, orderBy: { id: 'asc' } } } as const;
type Invoice = Prisma.SalesInvoiceGetPayload<{ include: typeof invoiceInclude }>;
type Credit = Prisma.PaymentGetPayload<{ include: typeof creditInclude }>;
type Journal = Prisma.JournalEntryGetPayload<{ include: typeof journalInclude }>;
type SalesReturn = Prisma.SalesReturnGetPayload<object>;

interface ReturnFacts {
  ret: SalesReturn;
  invoice: Invoice;
  credit: Credit | null;
  journal: Journal | null;
  /** Credit of all returns of the invoice that is applied back to it. */
  appliedBack: Decimal;
  /** Money received on the invoice, the returns' own credit apart. */
  received: Decimal;
  excess: Decimal;
}

const appliedTo = (credit: Credit | null, invoiceId: string): Decimal => (credit?.customerDepositApplications ?? [])
  .filter((a) => a.salesInvoiceId === invoiceId).reduce((s, a) => s.plus(dec(a.appliedAmount)), ZERO);

const isActiveCredit = (credit: Credit | null, ret: SalesReturn, invoice: Invoice): boolean =>
  credit?.status === 'Submitted' && credit.paymentType === 'CustomerDeposit' && credit.partyId === ret.partyId && invoice.partyId === ret.partyId;

const byId = <T extends { id: string }>(rows: readonly T[]): ReadonlyMap<string, T> => new Map(rows.map((r) => [r.id, r]));

/** The returns behind section return-credit of the sales audit, with their share of the excess; latest first per invoice. */
async function loadFacts(tx: Tx, scope: ReturnCreditScope): Promise<ReturnFacts[]> {
  const found = await tx.$queryRaw<RawAuditRow[]>(returnCreditSql({ softCancel: true, invoiceIds: scope.invoiceIds }));
  const invoiceIds = found.map((r) => r.key);
  const returns = await tx.salesReturn.findMany({
    where: { salesInvoiceId: { in: invoiceIds }, status: { not: 'Cancelled' }, creditCreatedAmount: { gt: 0 } },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { returnNumber: 'asc' }],
  });
  const invoices = byId(await tx.salesInvoice.findMany({ where: { id: { in: invoiceIds } }, include: invoiceInclude }));
  const credits = byId(await tx.payment.findMany({ where: { id: { in: returns.flatMap((r) => r.customerDepositId ?? []) } }, include: creditInclude }));
  const journals = new Map((await tx.journalEntry.findMany({
    where: { entryNumber: { in: returns.map((r) => `JV-${r.returnNumber}`) } }, include: journalInclude,
  })).map((j) => [j.entryNumber, j]));
  return found.flatMap((finding) => {
    const invoice = invoices.get(finding.key)!;
    const own = returns.filter((ret) => ret.salesInvoiceId === finding.key)
      .map((ret) => ({ ret, credit: credits.get(ret.customerDepositId ?? '') ?? null }));
    const amounts = own.map(({ ret, credit }) => ({
      credit: dec(ret.creditCreatedAmount), appliedBack: appliedTo(credit, invoice.id), live: isActiveCredit(credit, ret, invoice),
    }));
    const sum = (part: 'credit' | 'appliedBack') => amounts.reduce((s, a) => s.plus(a[part]), ZERO);
    const appliedBack = sum('appliedBack');
    // The finding is the credit less everything received, and it counts the credit applied back as received.
    const received = sum('credit').minus(appliedBack).minus(finding.amount ?? 0);
    const excess = splitExcess(amounts, received);
    return own.map((o, i): ReturnFacts => ({
      ...o, appliedBack, received, excess: excess[i], invoice, journal: journals.get(`JV-${o.ret.returnNumber}`) ?? null,
    })).filter((f) => f.excess.gt(0)).reverse();
  });
}

interface Posting { deposit: MappedAccount; receivable: MappedAccount }

const postingAccounts = async (tx: Tx): Promise<Posting> =>
  ({ deposit: await mappedAccount(tx, 'CUSTOMER_DEPOSIT'), receivable: await mappedAccount(tx, 'AR') });

/** The application as applyDepositInTx posts it: ledger and documents move together. */
function changeOf({ ret, excess }: ReturnFacts, { deposit, receivable }: Posting): PartyChange {
  const partyId = ret.partyId;
  return {
    lines: [{ accountId: deposit.id, partyId, debit: excess }, { accountId: receivable.id, partyId, credit: excess }],
    documents: [{ role: 'CUSTOMER_DEPOSIT', partyId, delta: excess.neg() }, { role: 'AR', partyId, delta: excess.neg() }],
  };
}

function depositCreditedBy({ journal, ret }: ReturnFacts, depositAccountIds: ReadonlySet<string>): Decimal | null {
  if (journal?.status !== 'Submitted') return null;
  return journal.items.filter((l) => depositAccountIds.has(l.accountId) && l.partyId === ret.partyId)
    .reduce((s, l) => s.plus(dec(l.credit)).minus(dec(l.debit)), ZERO);
}

const leftOf = ({ credit }: ReturnFacts): Decimal =>
  (credit ? depositRemaining({ amount: credit.amount, refundedAmount: credit.refundedAmount, applications: credit.customerDepositApplications }) : ZERO);

// ---- plan ----

/** Statuses applyDepositInTx refuses, and Draft. The open ones are alike: repairing another return moves between them. */
const REFUSED_STATUSES: readonly string[] = ['Cancelled', 'Draft', 'Paid'];

/** Everything the application rests on; repairing another return of the same invoice leaves it as it is. */
function fingerprintOf(facts: ReturnFacts, cause: ReturnCreditCause, { deposit, receivable }: Posting): string {
  const { ret, invoice, credit, journal, appliedBack, received, excess } = facts;
  return rowFingerprint(cause === 'credit-above-received' ? 'repair' : 'review', ACTION, {
    cause, excess: excess.toFixed(2), received: received.toFixed(2), accounts: [deposit.id, receivable.id],
    return: [ret.status, ret.creditCreatedAmount.toFixed(2), ret.partyId],
    credit: credit && [credit.id, credit.status, credit.amount.toFixed(2), leftOf(facts).toFixed(2)],
    invoice: [invoice.id, REFUSED_STATUSES.includes(invoice.status) ? invoice.status : 'open', invoice.partyId, dec(invoice.outstanding).plus(appliedBack).toFixed(2)],
    journal: journal && [journal.id, journal.status, journal.items.map((l) => [l.accountId, l.partyId, l.debit.toFixed(2), l.credit.toFixed(2)])],
  });
}

function detailOf(facts: ReturnFacts, cause: ReturnCreditCause): RepairPlanRow['detail'] {
  const { ret, invoice, credit, journal, received } = facts;
  return {
    document: ret.returnNumber, date: businessDay(ret.date), party: invoice.customer.name,
    // The accounts the journal of the return credited: Uang Muka, or the receivable.
    accounts: [...new Set((journal?.items ?? []).filter((l) => l.credit.gt(0)).map((l) => l.account.accountNumber))].join(' ') || null,
    invoice: `${invoice.invoiceNumber} ${invoice.status}`, invoice_outstanding: invoice.outstanding.toFixed(2),
    received: received.toFixed(2), credit_created: ret.creditCreatedAmount.toFixed(2),
    credit_payment: credit?.paymentNumber ?? null, credit_left: credit ? leftOf(facts).toFixed(2) : null,
    note: NOTES[cause],
  };
}

/** What the day of the run adds to a row that is sound otherwise. */
function onDay(cause: ReturnCreditCause, { credit, invoice }: ReturnFacts, today: { day: string; closed: boolean } | null): ReturnCreditCause {
  if (cause !== 'credit-above-received' || !today) return cause;
  if ([credit!.date, invoice.date].some((date) => businessDay(date) > today.day)) return 'after-today';
  return today.closed ? 'today-closed' : cause;
}

/**
 * One row per return whose credit is above the money received. Rows of one invoice or Customer share its
 * open amount and its Uang Muka, so each row counts what the repaired rows before it take. Without `now`
 * the day of the run is not checked, which leaves the fingerprints as they are.
 */
export async function planReturnCreditExcess(tx: Tx, now: Date | null, scope: ReturnCreditScope = {}): Promise<RepairPlanRow[]> {
  const all = await loadFacts(tx, scope);
  if (all.length === 0) return [];
  const posting = await postingAccounts(tx);
  const baseline = await loadPartyBaseline(tx, all.map((f) => changeOf(f, posting)));
  const depositAccountIds = await roleAccountIds(tx, 'CUSTOMER_DEPOSIT', { includeFormer: true });
  const balances = await partyBalancesAsOf(tx, ALL_DATES, depositAccountIds);
  const partyIds = [...new Set(all.map((f) => f.ret.partyId))];
  const adjustments = await manualPartyAdjustments(tx, 'AR', partyIds);
  const depositAdjustments = await manualPartyAdjustments(tx, 'CUSTOMER_DEPOSIT', partyIds);
  const today = now && { day: businessToday(now), closed: (await periodStatusNoLock(tx, [{ date: repairDate({ now }) }])).cls !== null };

  const rows: RepairPlanRow[] = [];
  const taken = new Map<string, Decimal>();
  const takenOf = (id: string): Decimal => taken.get(id) ?? ZERO;
  for (const facts of all) {
    const { ret, invoice, excess } = facts;
    const impact = partyImpactOf(baseline, changeOf(facts, posting));
    // A credit that is gone may leave the ledger above the documents and hide a manual journal in the difference.
    const depositLower = depositAdjustments.get(ret.partyId)?.lt(0) || impact.some((i) => i.role === 'CUSTOMER_DEPOSIT' && i.before.lt(TOLERANCE.neg()));
    const cause = judgeReturnCredit({
      invoiceStatus: invoice.status, creditActive: isActiveCredit(facts.credit, ret, invoice), depositCredited: depositCreditedBy(facts, new Set(depositAccountIds)),
      creditCreated: dec(ret.creditCreatedAmount), creditLeft: leftOf(facts), excess, invoiceOpen: dec(invoice.outstanding).minus(takenOf(invoice.id)),
      adjustment: dec(adjustments.get(ret.partyId) ?? 0), depositBalance: dec(balances.get(ret.partyId) ?? 0).minus(takenOf(ret.partyId)),
      depositLower, worse: worsens(impact),
    });
    if (cause === 'credit-above-received') for (const id of [invoice.id, ret.partyId]) taken.set(id, takenOf(id).plus(excess));
    const shown = onDay(cause, facts, today);
    const period = await periodStatusNoLock(tx, [{ date: ret.date, fiscalYearId: ret.fiscalYearId }]);
    rows.push({
      key: returnKey(ret.id), cls: shown === 'credit-above-received' ? 'repair' : 'review', action: ACTION, cause: shown,
      fingerprint: fingerprintOf(facts, cause, posting), fiscalYear: period.fiscalYear, yearClosed: period.yearClosed,
      originFiscalYear: period.fiscalYear, originClosed: period.yearClosed, amount: new Prisma.Decimal(excess.toFixed(2)),
      impact: impact.map((i) => ({ ...i, before: new Prisma.Decimal(i.before.toString()), after: new Prisma.Decimal(i.after.toString()) })),
      detail: detailOf(facts, shown),
    });
  }
  return rows;
}

/** The journal the application posts, for the effective CSV. */
async function preview(tx: Tx, { row }: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  const { deposit, receivable } = await postingAccounts(tx);
  const { fiscalYear } = await periodStatusNoLock(tx, [{ date: repairDate({ now }) }]);
  const [amount, none] = [row.amount!, new Prisma.Decimal(0)];
  const common = { party: String(row.detail.party), fiscalYear: fiscalYear ?? '' };
  return [
    { ...common, accountNumber: deposit.accountNumber, accountName: deposit.name, rootType: 'LIABILITY', debit: amount, credit: none },
    { ...common, accountNumber: receivable.accountNumber, accountName: receivable.name, rootType: 'ASSET', debit: none, credit: amount },
  ];
}

// ---- apply ----

/** The credits (0), then AR and the invoices (1), as applyDepositInTx takes them for one of each. */
async function lockCreditsAndInvoices(tx: Tx, creditIds: readonly string[], invoiceIds: readonly string[]): Promise<void> {
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ANY(${[...creditIds]}::text[]) ORDER BY id FOR UPDATE`;
  await lockArThenSalesInvoiceInTx(tx, invoiceIds);
}

const returnsOf = (tx: Tx, items: readonly ApprovedRow[]) => tx.salesReturn.findMany({
  where: { id: { in: items.map((i) => returnIdOf(i.row.key)) } }, select: { customerDepositId: true, salesInvoiceId: true },
});

/** The facts of an application that an undo compares. */
async function applicationState(tx: Tx, id: string) {
  const row = await tx.customerDepositApplication.findUnique({ where: { id } });
  return row && {
    isCancelled: row.isCancelled, appliedAmount: row.appliedAmount.toFixed(2), depositPaymentId: row.depositPaymentId,
    salesInvoiceId: row.salesInvoiceId, journalEntryId: row.journalEntryId,
  };
}

const step: RepairStep = {
  ledger: true,
  lock: async (tx, items) => {
    const returns = await returnsOf(tx, items);
    await lockCreditsAndInvoices(tx, returns.flatMap((r) => r.customerDepositId ?? []), returns.flatMap((r) => r.salesInvoiceId ?? []));
  },
  current: async (tx, items) => {
    const invoiceIds = (await returnsOf(tx, items)).flatMap((r) => r.salesInvoiceId ?? []);
    return new Map((await planReturnCreditExcess(tx, null, { invoiceIds })).map((r) => [r.key, r.fingerprint]));
  },
  apply: async (tx, { row }, ctx) => {
    const ret = await tx.salesReturn.findFirstOrThrow({ where: { id: returnIdOf(row.key), salesInvoiceId: { not: null } }, include: { salesInvoice: true } });
    const invoice = ret.salesInvoice!;
    const application = await applyDepositInTx(tx, {
      side: 'CUSTOMER', depositId: ret.customerDepositId!, invoiceId: invoice.id, amount: row.amount!.toFixed(2), date: businessToday(ctx.now), userId: ctx.operatorId,
    });
    // The service writes the narration of any application, so the reason is told here.
    await recordRepairItem(tx, ctx, {
      action: ACTION, entityType: 'CustomerDepositApplication', entityId: application.id,
      before: { reason: `credit of ${ret.returnNumber} above the money received on ${invoice.invoiceNumber}`, invoiceOutstanding: invoice.outstanding.toFixed(2) },
      after: await applicationState(tx, application.id), undo: { kind: 'cancel-deposit-application', id: application.id },
    });
    return { journalIds: application.journalEntryId ? [application.journalEntryId] : [] };
  },
};

// ---- undo ----

const applicationsOf = (tx: Tx, items: readonly RepairItemRecord[]) => tx.customerDepositApplication.findMany({
  where: { id: { in: items.map((i) => i.entityId) } }, include: { journalEntry: { select: { date: true, fiscalYearId: true } } },
});

const undo: UndoHandlers = {
  // Gives back the open amount of the invoice, the credit, the Customer's balances and the journal.
  'cancel-deposit-application': {
    periods: async (tx, item) => (await applicationsOf(tx, [item])).map((a) => a.journalEntry ?? { date: a.appliedAt }),
    lock: async (tx, items) => {
      const applications = await applicationsOf(tx, items);
      await lockCreditsAndInvoices(tx, applications.map((a) => a.depositPaymentId), applications.map((a) => a.salesInvoiceId));
    },
    current: (tx, { entityId }) => applicationState(tx, entityId),
    undo: async (tx, { entityId }, ctx) => {
      const trail = cancelTrail(ctx.operatorId, `Undo perbaikan data lama (${ctx.script}, ${ctx.approvalRef})`);
      await cancelApplicationInTx(tx, { side: 'CUSTOMER', applicationId: entityId, trail });
    },
  },
};

/** Everything of the script but its name and version; `scope` limits the plan to a test's invoices. */
export function returnCreditExcessRepair(scope: ReturnCreditScope = {}) {
  return { plan: (tx: Tx, { now }: { now: Date }) => planReturnCreditExcess(tx, now, scope), preview, step, undo };
}
