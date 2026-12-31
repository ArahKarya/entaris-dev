/**
 * What happens to an overpayment (step 12 numbers 27 and 29): the decisions of tab Kelebihan Bayar on both
 * sides, their journals, their way back and what they refuse. Fixture year 2690, cut in two halves so that
 * the first can be closed; old payments are written with raw SQL as earlier versions left them. Every case
 * runs in a rollback transaction with Date standing still at NOW and ends with clean subledgers.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, inSavepoint, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import paymentsRouter from '../../routes/payments';
import { cancelDepositPaymentInTx } from '../../services/depositCancel';
import { applyDepositInTx } from '../../services/depositSettlement';
import { PAYMENT_HAS_ACTIVE_REFUND } from '../../services/paymentRefund';
import { DEPOSIT_CANCEL_PAYMENT } from '../../services/depositCancelGuard';
import { PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING } from '../../services/paymentAllocation';
import {
  PAYMENT_REST_BANK_DATE, PAYMENT_REST_CANCEL_RIGHT, PAYMENT_REST_CORRECT_DECIDED, PAYMENT_REST_CORRECT_SPLIT, PAYMENT_REST_CORRECT_WHOLE, PAYMENT_REST_EXCEEDS,
  PAYMENT_REST_NONE, PAYMENT_REST_OTHER_PARTY, PAYMENT_REST_REENTERED, PAYMENT_REST_UNCLEAR,
} from '../../services/paymentRest';
import { PAYMENT_HAS_REST_DECISION } from '../../services/paymentRestDecisions';
import { runMonthEndCheck } from '../../services/monthEndCheck';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { recalcPartyOutstanding } from '../../utils/accountBalance';
import { assertArApClean, createPaymentFlowWorld, purchaseInvoice, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { closeFixtureYear, legacyJournal, overpaidPayment } from '../helpers/repairFixture';
import { assertClosedYearUntouched } from '../helpers/repairRun';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2690;
const TODAY = `${Y}-09-15`;
const NOW = new Date(`${TODAY}T03:00:00Z`);
const OLD = `${Y}-03-10`;
const RECENT = `${Y}-08-10`;
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

type Side = 'sales' | 'purchase';
const BOTH: [Side][] = [['sales'], ['purchase']];
interface World extends PaymentFlowWorld { oldFyId: string; ar: string; ap: string; maker: { userId: string; role: string }; clerk: { userId: string; role: string } }
const ROLLBACK = new Error('rollback');

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  await prisma.$transaction(async (tx) => {
    state.tx = tx;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      systemAccounts.invalidateCache();
      const base = await createPaymentFlowWorld(tx, Y);
      await tx.fiscalYear.update({ where: { id: base.fyId }, data: { startDate: new Date(`${Y}-07-01`) } });
      const old = await tx.fiscalYear.create({ data: { name: `${Y} semester 1`, startDate: new Date(`${Y}-01-01`), endDate: new Date(`${Y}-06-30`) } });
      const [ar, ap] = [(await mappedAccount(tx, 'AR')).id, (await mappedAccount(tx, 'AP')).id];
      // What other tests left on the control accounts without a party is not of this world.
      const { id: nobody } = await tx.party.create({ data: { name: 'IT-RD tanpa pihak', partyType: 'Both' } });
      await tx.accountingLedgerEntry.updateMany({ where: { partyId: null, accountId: { in: [ar, ap] } }, data: { partyId: nobody } });
      const w: World = {
        ...base, oldFyId: old.id, ar, ap, maker: await createCapUser(tx, ['doc.cancel'], { perms: { payment: 'edit' } }), clerk: await createCapUser(tx, [], { perms: { payment: 'edit' } }),
      };
      await fn(tx, w);
      await assertArApClean(tx, [w.customerA.id, w.supplierA.id, w.customerB.id, w.supplierB.id].filter((id) => !dirty.has(id)));
    } finally {
      vi.useRealTimers();
      state.tx = null;
      dirty.clear();
      systemAccounts.invalidateCache();
      invalidatePermissionCache();
    }
    throw ROLLBACK;
  }, { timeout: 120_000 }).catch((e: unknown) => { if (e !== ROLLBACK) throw e; });
}
/** Parties a case leaves with an undecided rest: their subledger differs by it, as their old data does. */
const dirty = new Set<string>();

const partyOf = (w: World, side: Side) => (side === 'sales' ? w.customerA : w.supplierA).id;
const otherParty = (w: World, side: Side) => (side === 'sales' ? w.customerB : w.supplierB).id;
const bill = (tx: Tx, w: World, side: Side, day: string, amount: number, partyId = partyOf(w, side)) =>
  (side === 'sales' ? salesInvoice : purchaseInvoice)(tx, w, { day, amount, partyId });
const outstandingOf = async (tx: Tx, side: Side, id: string) => {
  const invoice = side === 'sales' ? await tx.salesInvoice.findUniqueOrThrow({ where: { id } }) : await tx.purchaseInvoice.findUniqueOrThrow({ where: { id } });
  return Number(invoice.outstanding);
};

/** Rp 10 jt paid on a bill of Rp 8 jt, as before step 8: the rest of Rp 2 jt sits in the receivable or payable. */
async function overpaid(tx: Tx, w: World, side: Side, day = OLD) {
  const partyId = partyOf(w, side);
  const invoiceId = (await bill(tx, w, side, day, 8 * JT)).id;
  const { paymentId } = await overpaidPayment(tx, { fyId: day < `${Y}-07` ? w.oldFyId : w.fyId, userId: w.userId }, {
    type: side === 'sales' ? 'Receive' : 'Pay', partyId, accountId: w.accounts.cash.id, controlAccountId: side === 'sales' ? w.ar : w.ap, day, amount: 10 * JT,
    allocated: { invoiceId, amount: 8 * JT },
  });
  const settled = { where: { id: invoiceId }, data: { outstanding: 0, status: 'Paid' as const } };
  await (side === 'sales' ? tx.salesInvoice.update(settled) : tx.purchaseInvoice.update(settled));
  await recalcPartyOutstanding(tx, partyId);
  return { id: paymentId, invoiceId };
}

const BANK = { bankMutationDate: TODAY, bankReference: 'MUTASI-77' };
const decide = (w: World, paymentId: string, body: object, who = w.maker) =>
  callRoute(paymentsRouter, 'post', '/:id/rest-decisions', { params: { id: paymentId }, body, ...who });
const undo = (w: World, id: string, who = w.maker) => callRoute(paymentsRouter, 'post', '/rest-decisions/:id/cancel', { params: { id }, body: { reason: 'uji' }, ...who });
const cancelPayment = (w: World, id: string) => callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id }, body: { reason: 'uji' }, ...w.maker });
const rests = async (query: Record<string, string> = {}) => (await callRoute(paymentsRouter, 'get', '/rests', { query: { search: 'IT-PY', limit: '100', ...query } })).body;

/** Account id -> debit minus credit of the active journals written after `known`. */
async function newJournals(tx: Tx, known: ReadonlySet<string>) {
  const journals = await tx.journalEntry.findMany({ where: { status: 'Submitted' }, include: { items: true } });
  return journals.filter((j) => !known.has(j.id)).map((j) => ({
    date: j.date.toISOString().slice(0, 10), lines: new Map(j.items.map((l) => [l.accountId, Number(l.debit) - Number(l.credit)])),
  }));
}
/** A journal by hand of `amount` on the receivable (or payable), on its normal side, against `counter`. */
async function byHand(tx: Tx, w: World, side: Side, amount: number, counter: string, { party = true, ...journal }: { party?: boolean; narration?: string; sourceType?: 'CASH_BOOK' | 'OPENING' } = {}) {
  const [control, up, down] = side === 'sales' ? [w.ar, 'debit', 'credit'] as const : [w.ap, 'credit', 'debit'] as const;
  const { id } = await legacyJournal(tx, { fyId: w.fyId, userId: w.userId }, {
    day: RECENT, entryNumber: `JV-${Y}08-${randomUUID().slice(0, 8)}`, narration: journal.narration,
    lines: [{ accountId: control, [up]: amount, partyId: party ? partyOf(w, side) : undefined }, { accountId: counter, [down]: amount }],
  });
  await tx.journalEntry.update({ where: { id }, data: { sourceType: journal.sourceType ?? 'CASH_BOOK' } });
}
const journalIds = async (tx: Tx) => new Set((await tx.journalEntry.findMany({ select: { id: true } })).map((j) => j.id));

d('decisions about the rest of an overpayment', () => {
  it.each(BOTH)('%s, deposit: the rest leaves the receivable or payable for the deposit account, today, and comes back on cancel', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, side);
    await closeFixtureYear(tx, w.oldFyId);
    const known = await journalIds(tx);
    const res = await assertClosedYearUntouched(tx, [w.oldFyId], () => decide(w, old.id, { decision: 'deposit', amount: 2 * JT }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [debit, credit] = side === 'sales' ? [w.ar, w.accounts.customerDeposit.id] : [w.accounts.vendorDeposit.id, w.ap];
    expect(await newJournals(tx, known)).toEqual([{ date: TODAY, lines: new Map([[debit, 2 * JT], [credit, -2 * JT]]) }]);
    await assertArApClean(tx, [partyOf(w, side)]);
    const deposit = await tx.payment.findUniqueOrThrow({ where: { id: res.body.resultPayment.id } });
    expect(deposit).toMatchObject({ paymentType: side === 'sales' ? 'CustomerDeposit' : 'VendorDeposit', status: 'Submitted', sourcePaymentId: old.id });
    expect((await rests()).data).toEqual([]);

    expect(await undo(w, res.body.id, w.clerk)).toMatchObject({ status: 403 });
    expect((await undo(w, res.body.id)).status).toBe(200);
    expect(await newJournals(tx, known)).toEqual([]);
    expect((await rests()).data).toMatchObject([{ rest: '2000000.00', available: '2000000.00', payment: { period: 'closed' } }]);
    expect((await undo(w, res.body.id)).status).toBe(400);
    dirty.add(partyOf(w, side));
  }));

  it.each(BOTH)('%s, deposit: used on an Invoice it cannot be cancelled, and the payment waits for the decision', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, side, RECENT);
    const res = await decide(w, old.id, { decision: 'deposit', amount: 2 * JT });
    expect((await cancelPayment(w, old.id)).body).toMatchObject({ code: PAYMENT_HAS_REST_DECISION });
    const next = await bill(tx, w, side, TODAY, 5 * JT);
    await applyDepositInTx(tx, { side: side === 'sales' ? 'CUSTOMER' : 'VENDOR', depositId: res.body.resultPayment.id, invoiceId: next.id, amount: 2 * JT, date: TODAY, userId: w.userId });
    expect((await undo(w, res.body.id)).body.code).toBe(side === 'sales' ? 'CUSTOMER_CREDIT_APPLIED' : 'VENDOR_CREDIT_APPLIED');
  }));

  it.each(BOTH)('%s, refund: dated the bank mutation, against the bank; its cancel in the payment menu opens the decision again', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, side);
    await closeFixtureYear(tx, w.oldFyId);
    const known = await journalIds(tx);
    const day = `${Y}-09-12`;
    const res = await decide(w, old.id, { decision: 'refund', amount: 2 * JT, accountId: w.accounts.cash.id, bankMutationDate: day, bankReference: 'TRF-1' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const lines: [string, number][] = side === 'sales' ? [[w.accounts.cash.id, -2 * JT], [w.ar, 2 * JT]] : [[w.accounts.cash.id, 2 * JT], [w.ap, -2 * JT]];
    expect(await newJournals(tx, known)).toEqual([{ date: day, lines: new Map(lines) }]);
    expect(await outstandingOf(tx, side, old.invoiceId)).toBe(0);
    await assertArApClean(tx, [partyOf(w, side)]);

    expect((await cancelPayment(w, res.body.resultPayment.id)).status).toBe(200);
    expect(await tx.paymentRestDecision.count({ where: { paymentId: old.id, cancelledAt: null } })).toBe(0);
    expect((await rests()).data).toHaveLength(1);
    dirty.add(partyOf(w, side));
  }));

  it.each(BOTH)('%s, move: another open Invoice of the party goes down from 5 to 3 jt without a journal, and a closed year stays as it was', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, side);
    const target = await bill(tx, w, side, RECENT, 5 * JT);
    await closeFixtureYear(tx, w.oldFyId);
    const known = await journalIds(tx);
    const res = await assertClosedYearUntouched(tx, [w.oldFyId], () => decide(w, old.id, { decision: 'move', amount: 2 * JT, targetInvoiceId: target.id, ...BANK }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await newJournals(tx, known)).toEqual([]);
    expect(await outstandingOf(tx, side, target.id)).toBe(3 * JT);
    const row = await tx.paymentAllocation.findFirstOrThrow({ where: { paymentId: old.id, invoiceId: target.id } });
    expect([row.allocationDate.toISOString().slice(0, 10), Number(row.allocatedAmount)]).toEqual([TODAY, 2 * JT]);
    await assertArApClean(tx, [partyOf(w, side)]);
    expect((await rests({ status: 'decided' })).data).toMatchObject([{ decision: 'move', target: { id: target.id, invoiceNumber: target.invoiceNumber }, bankReference: 'MUTASI-77' }]);

    expect((await undo(w, res.body.id)).status).toBe(200);
    expect(await outstandingOf(tx, side, target.id)).toBe(5 * JT);
    expect((await tx.paymentAllocation.findUniqueOrThrow({ where: { id: row.id } })).isCancelled).toBe(true);
    dirty.add(partyOf(w, side));
  }));

  it('move: at most what the Invoice has open, and in parts that add up to the rest', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, 'sales');
    const [small, large] = [await bill(tx, w, 'sales', RECENT, 0.5 * JT), await bill(tx, w, 'sales', RECENT, 5 * JT)];
    const move = (amount: number, targetInvoiceId: string) => decide(w, old.id, { decision: 'move', amount, targetInvoiceId, ...BANK });
    expect((await move(2 * JT, small.id)).body).toMatchObject({ code: PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING });
    expect((await move(3 * JT, large.id)).body).toMatchObject({ code: PAYMENT_REST_EXCEEDS });
    expect((await move(0.5 * JT, small.id)).status).toBe(201);
    expect((await rests()).data).toMatchObject([{ rest: '1500000.00', available: '1500000.00' }]);
    expect((await move(1 * JT, large.id)).status).toBe(201);
    expect((await decide(w, old.id, { decision: 'deposit', amount: 0.5 * JT })).status).toBe(201);
    expect((await decide(w, old.id, { decision: 'deposit', amount: 1 })).body).toMatchObject({ code: PAYMENT_REST_NONE });
  }));

  it.each(BOTH)('%s, correct in a closed year: the difference comes back today on the same account, marked as a typing error', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, side);
    await closeFixtureYear(tx, w.oldFyId);
    const known = await journalIds(tx);
    const res = await assertClosedYearUntouched(tx, [w.oldFyId], () =>
      decide(w, old.id, { decision: 'correct', amount: 2 * JT, reason: 'Salah ketik nominal', bankMutationDate: OLD, bankReference: 'BCA-8JT' }, w.clerk));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const sign = side === 'sales' ? 1 : -1;
    expect(await newJournals(tx, known)).toEqual([{ date: TODAY, lines: new Map([[w.accounts.cash.id, -2 * JT * sign], [side === 'sales' ? w.ar : w.ap, 2 * JT * sign]]) }]);
    const refund = await tx.payment.findUniqueOrThrow({ where: { id: res.body.resultPayment.id } });
    expect(refund.notes).toMatch(/^Koreksi input .*Salah ketik nominal$/);
    expect((await cancelPayment(w, old.id)).body.code).toMatch(new RegExp(`${PAYMENT_HAS_ACTIVE_REFUND}|PERIOD_CLOSED`));
    expect((await undo(w, res.body.id)).status).toBe(200);
    expect((await tx.payment.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe('Cancelled');
    dirty.add(partyOf(w, side));
  }));

  it.each(BOTH)('%s, correct in an open period: the payment is cancelled and recorded again without the rest, by someone who may cancel', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, side, RECENT);
    const body = { decision: 'correct', amount: 2 * JT, reason: 'Salah ketik nominal', ...BANK };
    expect((await decide(w, old.id, body, w.clerk)).body).toMatchObject({ code: PAYMENT_REST_CANCEL_RIGHT });
    expect((await decide(w, old.id, { ...body, amount: JT })).body).toMatchObject({ code: PAYMENT_REST_CORRECT_WHOLE });
    const res = await decide(w, old.id, body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await tx.payment.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('Cancelled');
    const again = await tx.payment.findUniqueOrThrow({ where: { id: res.body.resultPayment.id } });
    expect([Number(again.amount), again.date.toISOString().slice(0, 10), again.status]).toEqual([8 * JT, RECENT, 'Submitted']);
    expect(await outstandingOf(tx, side, old.invoiceId)).toBe(0);
    expect((await undo(w, res.body.id)).body).toMatchObject({ code: PAYMENT_REST_REENTERED });
  }));

  it.each(BOTH)('%s, other party (29): with a closed year refused, then left with a reason and listed; both open names the way out', (side) => inWorld(async (tx, w) => {
    const foreign = await bill(tx, w, side, RECENT, 5 * JT, otherParty(w, side));
    const recent = await overpaid(tx, w, side, RECENT);
    const move = (id: string) => decide(w, id, { decision: 'move', amount: 2 * JT, targetInvoiceId: foreign.id, ...BANK });
    const open = await move(recent.id);
    expect(open.body).toMatchObject({ code: PAYMENT_REST_OTHER_PARTY });
    expect(open.body.error).toContain('catat lagi atas nama pihak yang benar');
    expect((await decide(w, recent.id, { decision: 'deposit', amount: 2 * JT })).status).toBe(201);

    const old = await overpaid(tx, w, side);
    await closeFixtureYear(tx, w.oldFyId);
    const closed = await move(old.id);
    expect(closed.body).toMatchObject({ code: PAYMENT_REST_OTHER_PARTY });
    expect(closed.body.error).toContain('pilih Biarkan');
    expect(await outstandingOf(tx, side, foreign.id)).toBe(5 * JT);
    expect((await decide(w, old.id, { decision: 'leave', amount: 2 * JT })).status).toBe(400);
    expect((await decide(w, old.id, { decision: 'leave', amount: 2 * JT, reason: 'Milik pihak lain, tahun ditutup' })).status).toBe(201);
    expect((await rests()).data).toEqual([]);
    expect((await rests({ status: 'decided' })).data).toEqual(expect.arrayContaining([
      expect.objectContaining({ decision: 'leave', amount: '2000000.00', reason: 'Milik pihak lain, tahun ditutup' }),
    ]));
    // A rest that was left is not moved after all while the decision stands.
    // The month-end check names it once, in the month of the later of the payment and the decision: the
    // payment's month is closed by now, and a rest may stay where it is for good.
    const left = async (month: string) => (await runMonthEndCheck(tx, { month, today: TODAY, checkId: 'payment-rest-left' })).checks[0]!;
    const { paymentNumber } = await tx.payment.findUniqueOrThrow({ where: { id: old.id } });
    const named = { count: 1, items: [{ kind: 'Payment', label: `${paymentNumber} ${side === 'sales' ? w.customerA.name : w.supplierA.name}`, date: OLD, amount: '2000000.00' }] };
    expect(await left(TODAY.slice(0, 7))).toMatchObject(named);
    for (const month of [OLD.slice(0, 7), RECENT.slice(0, 7), `${Y}-10`]) expect(await left(month)).toMatchObject({ count: 0 });
    // A payment dated after the decision (a date typed ahead) is named in its own month.
    await tx.paymentRestDecision.updateMany({ where: { paymentId: old.id }, data: { decidedAt: new Date(`${Y}-02-20T03:00:00Z`) } });
    expect(await left(OLD.slice(0, 7))).toMatchObject(named);
    for (const month of [`${Y}-02`, TODAY.slice(0, 7)]) expect(await left(month)).toMatchObject({ count: 0 });
    expect((await decide(w, old.id, { decision: 'deposit', amount: 2 * JT })).body).toMatchObject({ code: PAYMENT_REST_NONE });
    dirty.add(partyOf(w, side));
  }));

  it.each(BOTH)('%s: a payment whose rest a decision about another one used cannot be cancelled before that decision', (side) => inWorld(async (tx, w) => {
    const [first, second] = [await overpaid(tx, w, side, RECENT), await overpaid(tx, w, side, RECENT)];
    // One of the two rests went back through the cash book, so the party has Rp 2 jt too much, not 4.
    await byHand(tx, w, side, 2 * JT, w.accounts.cash.id);
    const open: { available: string; payment: { id: string } }[] = (await rests()).data;
    const id = open.find((r) => r.available === '2000000.00')!.payment.id;
    const other = id === first.id ? second.id : first.id;
    const target = await bill(tx, w, side, RECENT, 5 * JT);
    const { paymentNumber } = await tx.payment.findUniqueOrThrow({ where: { id } });
    const bodies = [
      { decision: 'deposit' }, { decision: 'move', targetInvoiceId: target.id, ...BANK }, { decision: 'refund', accountId: w.accounts.cash.id, ...BANK },
    ];
    for (const body of bodies) {
      const decided = await decide(w, id, { amount: 2 * JT, ...body });
      expect(decided.status, JSON.stringify(decided.body)).toBe(201);
      const refused = await cancelPayment(w, other);
      expect([refused.status, refused.body.code], body.decision).toEqual([400, PAYMENT_HAS_REST_DECISION]);
      expect(refused.body.error).toContain(paymentNumber);
      await assertArApClean(tx, [partyOf(w, side)]);
      expect((await undo(w, decided.body.id)).status).toBe(200);
    }
    expect((await cancelPayment(w, other)).status).toBe(200);
    dirty.add(partyOf(w, side));
  }));

  it.each(BOTH)('%s: a payment that still has its own rest is cancelled beside a decision about another one, also with an open Invoice', (side) => inWorld(async (tx, w) => {
    const [first, second] = [await overpaid(tx, w, side, RECENT), await overpaid(tx, w, side, RECENT)];
    const target = await bill(tx, w, side, RECENT, 5 * JT);
    expect((await decide(w, first.id, { decision: 'move', amount: 2 * JT, targetInvoiceId: target.id, ...BANK })).status).toBe(201);
    expect((await cancelPayment(w, second.id)).status).toBe(200);
  }));

  it.each(BOTH)('%s: a rest that may have settled an opening or a balance without a party can only be left', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, side);
    const onlyLeft = async (cause: string) => {
      expect((await rests()).data).toMatchObject([{ rest: '2000000.00', available: '0.00', cause }]);
      for (const body of [{ decision: 'refund', accountId: w.accounts.cash.id, ...BANK }, { decision: 'deposit' }]) {
        expect((await decide(w, old.id, { amount: 2 * JT, ...body })).body).toMatchObject({ code: PAYMENT_REST_UNCLEAR });
      }
      const left = await decide(w, old.id, { decision: 'leave', amount: 2 * JT, reason: 'Menunggu saldo awal' });
      expect(left.status).toBe(201);
      expect((await undo(w, left.body.id)).status).toBe(200);
    };
    const opening = (amount: number) => tx.party.update({
      where: { id: partyOf(w, side) }, data: { openingOutstanding: amount, ...(side === 'sales' ? { openingReceivable: amount } : { openingPayable: amount }) },
    });
    await opening(2 * JT);
    await onlyLeft('opening-unused');
    await opening(0);
    await byHand(tx, w, side, 2 * JT, w.accounts.cogs.id, { party: false, sourceType: 'OPENING', narration: 'Saldo awal piutang: uji' });
    await onlyLeft('partyless-balance');
    // An open Invoice hides the credit of the party, not the doubt.
    await bill(tx, w, side, RECENT, 5 * JT);
    await onlyLeft('partyless-balance');
    dirty.add(partyOf(w, side));
  }));

  it('correct: a payment split over two accounts is refused, in a closed year with the way to choose the account', () => inWorld(async (tx, w) => {
    const split = async (paymentId: string) => {
      const second = await tx.account.findFirstOrThrow({ where: { id: { not: w.accounts.cash.id }, isGroup: false, rootType: 'ASSET' } });
      await tx.paymentSplit.createMany({ data: [{ paymentId, accountId: w.accounts.cash.id, amount: 8 * JT }, { paymentId, accountId: second.id, amount: 2 * JT }] });
    };
    const body = { decision: 'correct', amount: 2 * JT, reason: 'Salah ketik nominal', ...BANK };
    const [old, recent] = [await overpaid(tx, w, 'sales'), await overpaid(tx, w, 'purchase', RECENT)];
    for (const { id } of [old, recent]) await split(id);
    await closeFixtureYear(tx, w.oldFyId);
    const [closed, open] = [await decide(w, old.id, body), await decide(w, recent.id, body)];
    expect([closed.body.code, open.body.code]).toEqual([PAYMENT_REST_CORRECT_SPLIT, PAYMENT_REST_CORRECT_SPLIT]);
    expect(closed.body.error).toContain('pilih akunnya');
    expect(open.body.error).toContain('Batalkan lalu catat lagi');
    expect((await rests()).data.map((r: { correctBlocked: string }) => r.correctBlocked)).toEqual(['split', 'split']);
    expect((await decide(w, old.id, { decision: 'refund', amount: 2 * JT, accountId: w.accounts.cash.id, ...BANK })).status).toBe(201);
    dirty.add(w.supplierA.id);
  }));

  it('correct in an open period: refused while a part of the rest was left or moved, and possible once that is taken back', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, 'sales', RECENT);
    const later = await bill(tx, w, 'sales', `${Y}-09-01`, 5 * JT);
    const correct = (amount: number) => decide(w, old.id, { decision: 'correct', amount, reason: 'Salah ketik nominal', ...BANK });
    expect((await rests()).data).toMatchObject([{ correctBlocked: null }]);
    for (const part of [{ decision: 'leave', reason: 'uji' }, { decision: 'move', targetInvoiceId: later.id, ...BANK }]) {
      const decided = await decide(w, old.id, { amount: 0.5 * JT, ...part });
      expect(decided.status, JSON.stringify(decided.body)).toBe(201);
      expect((await rests()).data).toMatchObject([{ rest: '1500000.00', correctBlocked: 'decided' }]);
      expect((await correct(1.5 * JT)).body).toMatchObject({ code: PAYMENT_REST_CORRECT_DECIDED });
      expect((await undo(w, decided.body.id)).status).toBe(200);
    }
    expect((await correct(2 * JT)).status).toBe(201);
  }));

  it.each(BOTH)('%s: the deposit menu names the decision that made the deposit, not the payment', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, side, RECENT);
    const { body } = await decide(w, old.id, { decision: 'deposit', amount: 2 * JT });
    const cancel = () => inSavepoint(tx, () => cancelDepositPaymentInTx(
      tx, body.resultPayment.id, side === 'sales' ? 'CUSTOMER' : 'VENDOR', { cancelledById: w.userId, cancelReason: 'uji' },
    ));
    await expect(cancel()).rejects.toMatchObject({ code: DEPOSIT_CANCEL_PAYMENT, message: expect.stringContaining('tab Kelebihan Bayar') });
    await tx.paymentRestDecision.update({ where: { id: body.id }, data: { repairRunId: 'uji' } });
    await expect(cancel()).rejects.toMatchObject({ code: DEPOSIT_CANCEL_PAYMENT, message: expect.stringContaining('meng-undo run') });
  }));

  it('never more than the party really has: a rest the ledger no longer holds is refused', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, 'sales');
    // Somebody took the credit off by hand: DR Piutang by a manual journal.
    const { postJournal } = await import('../../services/ledger/postJournal');
    const { DOCUMENT_RULE } = await import('../../services/ledger/accountGuard');
    await postJournal(tx, {
      date: new Date(RECENT), narration: 'Koreksi lama', sourceType: 'MANUAL', createdBy: w.userId, accountRule: DOCUMENT_RULE, partyRule: 'strict', partyEffect: 'recalc',
      lines: [{ accountId: w.ar, partyId: w.customerA.id, debit: 2 * JT }, { accountId: w.accounts.cogs.id, credit: 2 * JT }],
    });
    expect((await rests()).data).toMatchObject([{ rest: '2000000.00', available: '0.00', cause: 'corrected-before' }]);
    expect((await decide(w, old.id, { decision: 'deposit', amount: 2 * JT })).body).toMatchObject({ code: PAYMENT_REST_EXCEEDS });
    dirty.add(w.customerA.id);
  }));

  it('what a decision needs is asked for, and no decision takes an income account', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, 'sales');
    const status = async (body: object) => (await decide(w, old.id, { amount: 2 * JT, ...body })).status;
    expect(await status({ decision: 'refund', accountId: w.accounts.cash.id })).toBe(400);
    expect(await status({ decision: 'refund', ...BANK })).toBe(400);
    expect(await status({ decision: 'move', ...BANK })).toBe(400);
    expect(await status({ decision: 'correct', ...BANK })).toBe(400);
    expect(await status({ decision: 'income' })).toBe(400);
    expect(await status({ decision: 'deposit', accountId: w.accounts.cash.id })).toBe(400);
    expect((await decide(w, old.id, { decision: 'refund', amount: JT, accountId: w.accounts.cash.id, bankMutationDate: `${Y}-09-16`, bankReference: 'x' })).body)
      .toMatchObject({ code: PAYMENT_REST_BANK_DATE });
    const sales = (await mappedAccount(tx, 'SALES')).id;
    expect((await decide(w, old.id, { decision: 'refund', amount: 2 * JT, accountId: sales, ...BANK })).body).toMatchObject({ code: 'PAYMENT_ACCOUNT_NOT_CASH' });
    expect((await decide(w, randomUUID(), { decision: 'deposit', amount: 1 })).status).toBe(400);
    dirty.add(w.customerA.id);
  }));

  it('the list filters by side and says what it does not know', () => inWorld(async (tx, w) => {
    await overpaid(tx, w, 'sales');
    await overpaid(tx, w, 'purchase', RECENT);
    expect(await rests()).toMatchObject({ total: 2, totalAmount: '4000000.00' });
    expect((await rests({ side: 'purchase' })).data).toMatchObject([{ payment: { side: 'purchase', period: 'open', party: { id: w.supplierA.id } } }]);
    expect((await callRoute(paymentsRouter, 'get', '/rests', { query: { status: 'x' } })).status).toBe(400);
    dirty.add(w.customerA.id).add(w.supplierA.id);
  }));
});
