/** GET /payments/rests: the overpayments that wait for a decision, and the decisions in force. */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { prisma } from '../lib/prisma';
import { firstString, parseListPaging, type ListPaging } from '../utils/listQuery';
import { leftOrMovedPaymentIds, type RestDecision } from './paymentRestDecisions';
import { splitPaymentIds, standingOf } from './paymentRest';
import { planOverpaymentToDeposit } from './repair/overpaymentToDeposit';
import { periodStatusNoLock } from './repair/repairPlan';
import { OUTSTANDING_TOLERANCE } from './salesInvoiceStatus';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

export type RestSide = 'sales' | 'purchase';
/** Where a correction of the payment would go; `missing`: no fiscal year covers it. */
export type RestPeriod = 'open' | 'locked' | 'closed' | 'missing';

export interface RestQuery extends ListPaging {
  status: 'open' | 'decided';
  side?: RestSide;
  search?: string;
}

const PAGING = { defaultLimit: 25, maxLimit: 100 };
const PAYMENT_TYPE: Readonly<Record<RestSide, 'Receive' | 'Pay'>> = { sales: 'Receive', purchase: 'Pay' };
const sideOf = (paymentType: string): RestSide => (paymentType === 'Receive' ? 'sales' : 'purchase');

export function parseRestQuery(query: Record<string, unknown>): { ok: true; query: RestQuery } | { ok: false; error: string } {
  const status = firstString(query.status) ?? 'open';
  const side = firstString(query.side);
  if (status !== 'open' && status !== 'decided') return { ok: false, error: 'Parameter status harus open atau decided.' };
  if (side !== undefined && side !== 'sales' && side !== 'purchase') return { ok: false, error: 'Parameter side harus sales atau purchase.' };
  return { ok: true, query: { ...parseListPaging(query, PAGING), status, side, search: firstString(query.search) } };
}

const paymentSelect = {
  id: true, paymentNumber: true, date: true, amount: true, paymentType: true, fiscalYearId: true, status: true,
  party: { select: { id: true, name: true } }, account: { select: { id: true, accountNumber: true, name: true } },
} as const satisfies Prisma.PaymentSelect;
type PaymentFacts = Prisma.PaymentGetPayload<{ select: typeof paymentSelect }>;

const PERIOD: Readonly<Record<string, RestPeriod>> = { 'closed-year': 'closed', 'period-locked': 'locked', 'no-fiscal-year': 'missing' };

async function paymentView(db: Db, payment: PaymentFacts) {
  const { cls, fiscalYear } = await periodStatusNoLock(db as Tx, [payment]);
  return {
    id: payment.id, paymentNumber: payment.paymentNumber, date: payment.date, amount: payment.amount.toFixed(2), side: sideOf(payment.paymentType),
    party: payment.party, account: payment.account, fiscalYear, period: cls === null ? 'open' as const : PERIOD[cls],
  };
}

/** Why `correct` is refused for the payment, as services/paymentRest.ts checks it; null when it is not. */
export type CorrectBlock = 'split' | 'decided';
function blockOf({ id, period }: { id: string; period: RestPeriod }, split: ReadonlySet<string>, partlyDecided: ReadonlySet<string>): CorrectBlock | null {
  if (split.has(id)) return 'split';
  return period === 'open' && partlyDecided.has(id) ? 'decided' : null;
}

/** Oldest first, as the plan of old overpayments shares the credit of a party. */
async function openRests(db: Db, { page, limit, skip, side, search }: RestQuery) {
  const wanted = search?.toLowerCase();
  const rests = (await planOverpaymentToDeposit(db as Tx, null))
    .filter((r) => r.cause !== 'not-submitted' && (!side || r.detail.payment_type === PAYMENT_TYPE[side]))
    .filter((r) => !wanted || [r.detail.document, r.detail.party].some((v) => String(v).toLowerCase().includes(wanted)))
    .map((r) => ({ paymentId: r.key.slice('PAY-'.length), date: String(r.detail.date), ...standingOf(r) }))
    .filter((r) => r.rest.gt(OUTSTANDING_TOLERANCE))
    .sort((a, b) => a.date.localeCompare(b.date) || a.paymentId.localeCompare(b.paymentId));
  const slice = rests.slice(skip, skip + limit);
  const payments = new Map((await db.payment.findMany({ where: { id: { in: slice.map((r) => r.paymentId) } }, select: paymentSelect })).map((p) => [p.id, p]));
  const [split, partlyDecided] = [await splitPaymentIds(db as Tx, [...payments.keys()]), await leftOrMovedPaymentIds(db as Tx, [...payments.keys()])];
  const data = await Promise.all(slice.map(async (r) => {
    const payment = await paymentView(db, payments.get(r.paymentId)!);
    return { payment, rest: r.rest.toFixed(2), available: r.available.toFixed(2), cause: r.cause, correctBlocked: blockOf(payment, split, partlyDecided) };
  }));
  return { data, total: rests.length, page, limit, totalAmount: rests.reduce((s, r) => s.plus(r.rest), new Decimal(0)).toFixed(2) };
}

async function decidedRests(db: Db, { page, limit, skip, side, search }: RestQuery) {
  const contains = { contains: search, mode: 'insensitive' as const };
  const where: Prisma.PaymentRestDecisionWhereInput = {
    cancelledAt: null,
    payment: {
      ...(side && { paymentType: PAYMENT_TYPE[side] }),
      ...(search && { OR: [{ paymentNumber: contains }, { party: { name: contains } }] }),
    },
  };
  const [rows, total, sum] = await Promise.all([
    db.paymentRestDecision.findMany({
      where, orderBy: [{ decidedAt: 'desc' }, { id: 'asc' }], skip, take: limit,
      include: { payment: { select: paymentSelect }, resultPayment: { select: { id: true, paymentNumber: true, paymentType: true } } },
    }),
    db.paymentRestDecision.count({ where }),
    db.paymentRestDecision.aggregate({ where, _sum: { amount: true } }),
  ]);
  const idsOf = (type: string) => rows.filter((r) => r.targetInvoiceType === type).map((r) => r.targetInvoiceId!);
  const named = { select: { id: true, invoiceNumber: true } };
  const [invoices, purchases, users] = await Promise.all([
    db.salesInvoice.findMany({ where: { id: { in: idsOf('SalesInvoice') } }, ...named }),
    db.purchaseInvoice.findMany({ where: { id: { in: idsOf('PurchaseInvoice') } }, ...named }),
    db.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.decidedBy))] } }, select: { id: true, fullName: true } }),
  ]);
  const numbers = new Map([...invoices, ...purchases].map((i) => [i.id, i.invoiceNumber]));
  const names = new Map(users.map((u) => [u.id, u.fullName]));
  const data = await Promise.all(rows.map(async (r) => ({
    id: r.id, decision: r.decision as RestDecision, amount: r.amount.toFixed(2), payment: await paymentView(db, r.payment),
    target: r.targetInvoiceId ? { id: r.targetInvoiceId, invoiceNumber: numbers.get(r.targetInvoiceId) ?? null } : null,
    resultPayment: r.resultPayment, bankMutationDate: r.bankMutationDate, bankReference: r.bankReference, reason: r.reason,
    decidedBy: names.get(r.decidedBy) ?? null, decidedAt: r.decidedAt, fromRepair: r.repairRunId !== null,
  })));
  return { data, total, page, limit, totalAmount: sum._sum.amount?.toFixed(2) ?? '0.00' };
}

export const listPaymentRests = (db: Db, query: RestQuery) => (query.status === 'open' ? openRests(db, query) : decidedRests(db, query));
