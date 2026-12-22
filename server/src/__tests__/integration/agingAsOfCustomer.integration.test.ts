/**
 * Integration test: the receivable aging as of a date (plan step 9 §2.3, PR-9.A1, E2-R18;
 * services/reports/agingAsOf.ts customerAgingAsOf).
 *
 * Fixture year 2409 (unique to this file), cut-over 1 January, business day "today" pinned to 30 June.
 * Everything runs in a rollback transaction built by paymentFlowFixture, through the real services:
 * - acceptance E2-R18: an opening receivable of 50 jt without invoices ages as 50 jt = GL AR with no
 *   difference; two Customers with the same name stay two rows; a Receive taking the opening lowers
 *   it from its own date;
 * - an invoice of 10 jt paid 4 jt on the 15th and refunded 1 jt on the 20th: 10 jt as of the 14th,
 *   6 jt as of the 16th, 7 jt as of the 21st;
 * - a deposit application, a sales return and a closed remainder (ar_adjustments) each from its date;
 * - an invoice cancelled now never shows, and the GL AR as of any date has no row of it (#4);
 * - the WIB age rule: due 10 March is not yet due on 10 March; without a due date the age counts
 *   from the invoice date;
 * - a manual journal is the party's adjustment, a cash-book row on AR is a difference (#5), a row
 *   without a party lands in the row without a party, and assertReportsAgree rejects a difference
 *   on a party it is told is clean;
 * - without a stored cut-over date the opening counts from the start of the earliest open fiscal
 *   year (peekCutoverDate), and from today when no fiscal year is open.
 * Every test checks that the aging as of today equals the stored outstanding of every fixture
 * invoice, then ends with assertArApClean and assertReportsAgree over the same clean parties.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { applyDepositInTx } from '../../services/depositSettlement';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { closeInvoiceRemainderInTx } from '../../services/arAdjustment';
import { postJournal } from '../../services/ledger/postJournal';
import { manualJournalRule } from '../../services/ledger/accountGuard';
import { ageFrom, customerAgingAsOf, receivableDocumentsAsOf, type AgingReport } from '../../services/reports/agingAsOf';
import { addDays } from '../../utils/businessDate';
import { fiscalYearRange } from '../../utils/periodGuard';
import {
  assertArApClean, createPaymentFlowWorld, customerDeposit, receive, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { assertReportsAgree, partyOpening, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2409;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const TODAY = day('06-30');
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
}, 60_000);

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

/** As of today the rebuilt outstanding of every fixture invoice equals the stored one (plan §2.3 self-check). */
async function expectStoredIdentity(tx: Tx) {
  const year = { gte: new Date(`${Y}-01-01T00:00:00+07:00`), lt: new Date(`${Y + 1}-01-01T00:00:00+07:00`) };
  const stored = await tx.salesInvoice.findMany({
    where: { date: year, status: { notIn: ['Draft', 'Cancelled'] } }, select: { id: true, partyId: true, outstanding: true },
  });
  const partyIds = [...new Set(stored.map((i) => i.partyId))];
  const rebuilt = await receivableDocumentsAsOf(tx, TODAY, { partyIds, includeSettled: true });
  const pairs = (rows: Array<[string, string]>) => rows.sort(([a], [b]) => a.localeCompare(b));
  expect(pairs(rebuilt.map((r) => [r.id, r.outstanding.toFixed(2)]))).toEqual(pairs(stored.map((i) => [i.id, i.outstanding.toFixed(2)])));
  for (const r of rebuilt) expect(r.outstanding.toFixed(2), r.number).toBe(r.storedOutstanding.toFixed(2));
}

/** `fn` returns the parties whose subledger must equal the GL (default Customer A and B). */
async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<string[] | void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${TODAY}T05:00:00Z`));
      try {
        await setCutoverDay(tx, day('01-01'));
        await tx.$executeRaw`UPDATE company_settings SET small_balance_limit = 10000 WHERE slug = 'default'`;
        const w = await createPaymentFlowWorld(tx, Y);
        const clean = (await fn(tx, w)) ?? [w.customerA.id, w.customerB.id];
        await expectStoredIdentity(tx);
        await assertArApClean(tx, clean);
        await assertReportsAgree(tx, { day: TODAY, fyStart: day('01-01'), agingParties: clean });
      } finally {
        vi.useRealTimers();
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const s = (v: Prisma.Decimal) => v.toFixed(2);
const m = (n: number) => n.toFixed(2);

const row = (r: AgingReport, partyId: string | null) => r.parties.find((p) => p.partyId === partyId);

/** One party's row as of `asOf`: documents left, opening, adjustment, difference, GL. */
async function partyAt(tx: Tx, partyId: string, asOf: string) {
  const r = await customerAgingAsOf(tx, asOf, { partyIds: [partyId] });
  const p = row(r, partyId);
  return p && {
    documents: p.documents.map((doc) => [doc.id, s(doc.outstanding)]),
    opening: s(p.opening), adjustments: s(p.adjustments), difference: s(p.difference), gl: s(p.gl), total: s(p.total),
  };
}

/** A journal through the real poster on the mapped AR account and a world leaf. */
async function arJournal(
  tx: Tx, w: PaymentFlowWorld,
  input: { md: string; sourceType: 'MANUAL' | 'CASH_BOOK'; amount: number; partyId: string | null; side: 'debit' | 'credit' },
) {
  const ar = await systemAccounts.getAccount('AR');
  const amount = m(input.amount);
  const arLine = { accountId: ar.id, partyId: input.partyId, debit: input.side === 'debit' ? amount : '0.00', credit: input.side === 'credit' ? amount : '0.00' };
  const other = { accountId: w.accounts.rounding.id, partyId: null, debit: arLine.credit, credit: arLine.debit };
  return postJournal(tx, {
    date: new Date(`${day(input.md)}T10:00:00.000+07:00`), narration: 'IT-AG jurnal', lines: [arLine, other],
    sourceType: input.sourceType, createdBy: w.userId, accountRule: manualJournalRule(true), partyRule: 'off',
  });
}

d('receivable aging as of a date (PR-9.A1)', () => {
  it('acceptance E2-R18: an opening of 50 jt without invoices is 50 jt = GL AR; same-name Customers stay apart', async () => {
    await inRollback(async (tx, w) => {
      const name = `IT-AG Kembar ${tag()}`;
      const twinA = await tx.party.create({ data: { name, partyType: 'Customer', isActive: true } });
      const twinB = await tx.party.create({ data: { name, partyType: 'Customer', isActive: true } });
      await partyOpening(tx, { partyId: twinA.id, subledger: 'AR', amount: 50 * JT, userId: w.userId });
      await partyOpening(tx, { partyId: twinB.id, subledger: 'AR', amount: 20 * JT, userId: w.userId });
      const both = [twinA.id, twinB.id];

      const march = await customerAgingAsOf(tx, day('03-31'), { partyIds: both });
      expect(march.parties.map((p) => [p.partyId, p.name, s(p.opening), s(p.gl), s(p.difference), s(p.total)])).toEqual(
        [twinA, twinB].map((t, i) => [t.id, name, m([50, 20][i] * JT), m([50, 20][i] * JT), '0.00', m([50, 20][i] * JT)]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      );
      // 1 January to 31 March is 89 days.
      expect(s(row(march, twinA.id)!.buckets.d61to90)).toBe(m(50 * JT));
      expect(row(march, twinA.id)!.openingDay).toBe(day('01-01'));
      expect(s(march.totals.gl)).toBe(m(70 * JT));
      expect(s(march.totals.difference)).toBe('0.00');

      // Before the cut-over there is nothing on either side.
      expect((await customerAgingAsOf(tx, `${Y - 1}-12-31`, { partyIds: both })).parties).toEqual([]);

      // A Receive without invoices takes the opening from its own day on.
      await receive(tx, w, { day: day('04-15'), amount: 10 * JT, partyId: twinA.id });
      expect(await partyAt(tx, twinA.id, day('04-14'))).toMatchObject({ opening: m(50 * JT), gl: m(50 * JT), difference: '0.00' });
      expect(await partyAt(tx, twinA.id, day('04-15'))).toMatchObject({ opening: m(40 * JT), gl: m(40 * JT), difference: '0.00' });
      expect(await partyAt(tx, twinB.id, day('04-15'))).toMatchObject({ opening: m(20 * JT), gl: m(20 * JT), difference: '0.00' });
      return both;
    });
  });

  it('an invoice of 10 jt paid 4 jt on the 15th and refunded 1 jt on the 20th: 10 jt, 6 jt, 7 jt', async () => {
    await inRollback(async (tx, w) => {
      const si = await salesInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const { payment } = await receive(tx, w, { day: day('03-15'), amount: 4 * JT });
      await submitPaymentInTx(tx, {
        date: day('03-20'), partyId: w.customerA.id, paymentType: 'CustomerRefund', accountId: w.accounts.cash.id,
        amount: 1 * JT, refundSourcePaymentId: payment.id,
      }, w.userId);

      const at = (md: string) => partyAt(tx, w.customerA.id, day(md));
      expect(await at('03-14')).toEqual({ documents: [[si.id, m(10 * JT)]], opening: '0.00', adjustments: '0.00', difference: '0.00', gl: m(10 * JT), total: m(10 * JT) });
      expect(await at('03-16')).toMatchObject({ documents: [[si.id, m(6 * JT)]], gl: m(6 * JT), difference: '0.00' });
      expect(await at('03-21')).toMatchObject({ documents: [[si.id, m(7 * JT)]], gl: m(7 * JT), difference: '0.00' });
      const [doc] = (await customerAgingAsOf(tx, day('03-21'), { partyIds: [w.customerA.id] })).parties[0].documents;
      expect(s(doc.payments)).toBe(m(3 * JT));
      // No due date: aged from the invoice day, 20 days.
      expect(doc.age).toEqual({ from: day('03-01'), days: 20, bucket: 'd1to30' });
    });
  });

  it('a deposit application, a sales return and a closed remainder each count from their own date', async () => {
    await inRollback(async (tx, w) => {
      const b = w.customerB.id;
      const si = await submitSalesInvoiceInTx(tx, {
        date: day('04-01'), partyId: b, items: [{ itemName: 'IT-AG jasa', itemType: 'service', quantity: 10, rate: 100_000 }],
      }, w.userId);
      const { payment: deposit } = await customerDeposit(tx, w, { day: day('04-02'), amount: 200_000, partyId: b });
      await applyDepositInTx(tx, { side: 'CUSTOMER', depositId: deposit.id, invoiceId: si.id, amount: 200_000, date: day('04-05'), userId: w.userId });
      const line = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: si.id } });
      await submitSalesReturnInTx(tx, { salesInvoiceId: si.id, date: day('04-10'), items: [{ salesInvoiceItemId: line.id, quantity: 3, restock: false }] }, w.userId);
      await receive(tx, w, { day: day('04-12'), amount: 495_000, partyId: b });
      await closeInvoiceRemainderInTx(tx, si.id, { date: day('04-20'), amount: 5_000 }, w.userId);

      const left = async (md: string) => {
        const p = await partyAt(tx, b, day(md));
        expect(p?.difference ?? '0.00', md).toBe('0.00');
        return p?.documents ?? [];
      };
      expect(await left('04-04')).toEqual([[si.id, m(1_000_000)]]);
      expect(await left('04-05')).toEqual([[si.id, m(800_000)]]);
      expect(await left('04-10')).toEqual([[si.id, m(500_000)]]);
      expect(await left('04-12')).toEqual([[si.id, m(5_000)]]);
      expect(await left('04-19')).toEqual([[si.id, m(5_000)]]);
      // Closed: nothing left, and the party has no row at all (GL 0).
      expect(await partyAt(tx, b, day('04-20'))).toBeUndefined();
      const [settled] = await receivableDocumentsAsOf(tx, day('04-20'), { partyIds: [b], includeSettled: true });
      expect([s(settled.deposits), s(settled.returns), s(settled.payments), s(settled.adjustments), s(settled.outstanding)])
        .toEqual([m(200_000), m(300_000), m(495_000), m(5_000), '0.00']);
    });
  });

  it('an invoice cancelled now is in no aging and in no GL as of any date (#4)', async () => {
    await inRollback(async (tx, w) => {
      const kept = await salesInvoice(tx, w, { day: day('05-01'), amount: 2 * JT });
      const voided = await salesInvoice(tx, w, { day: day('05-01'), amount: 3 * JT });
      await cancelSalesInvoiceInTx(tx, voided.id);
      for (const asOf of [day('05-01'), day('05-15'), TODAY]) {
        const docs = await receivableDocumentsAsOf(tx, asOf, { partyIds: [w.customerA.id], includeSettled: true });
        expect(docs.map((x) => x.id), asOf).toEqual([kept.id]);
        expect(await partyAt(tx, w.customerA.id, asOf), asOf).toMatchObject({ gl: m(2 * JT), difference: '0.00' });
      }
    });
  });

  it('ages in WIB business days from the due date, or from the invoice date without one', async () => {
    await inRollback(async (tx, w) => {
      const due = await submitSalesInvoiceInTx(tx, {
        date: day('02-20'), dueDate: day('03-10'), partyId: w.customerA.id,
        items: [{ itemName: 'IT-AG jasa', itemType: 'service', quantity: 1, rate: 1 * JT }],
      }, w.userId);
      const undated = await salesInvoice(tx, w, { day: day('02-01'), amount: 1 * JT });
      const ages = async (md: string) => {
        const docs = await receivableDocumentsAsOf(tx, day(md), { partyIds: [w.customerA.id] });
        return Object.fromEntries(docs.map((x) => [x.id, [x.age.days, x.age.bucket]]));
      };
      expect(await ages('03-10')).toEqual({ [due.id]: [0, 'current'], [undated.id]: [37, 'd31to60'] });
      expect(await ages('03-11')).toEqual({ [due.id]: [1, 'd1to30'], [undated.id]: [38, 'd31to60'] });
      const march = await customerAgingAsOf(tx, day('03-10'), { partyIds: [w.customerA.id] });
      expect([s(march.totals.buckets.current), s(march.totals.buckets.d31to60)]).toEqual([m(1 * JT), m(1 * JT)]);
    });
  });

  it('a manual journal is an adjustment, a cash-book row on AR a difference (#5), a row without a party its own row', async () => {
    await inRollback(async (tx, w) => {
      const a = w.customerA.id;
      const b = w.customerB.id;
      await arJournal(tx, w, { md: '03-05', sourceType: 'MANUAL', amount: 2 * JT, partyId: a, side: 'debit' });
      await arJournal(tx, w, { md: '03-06', sourceType: 'CASH_BOOK', amount: 1_500_000, partyId: b, side: 'credit' });
      await arJournal(tx, w, { md: '03-07', sourceType: 'MANUAL', amount: 700_000, partyId: null, side: 'debit' });

      expect(await partyAt(tx, a, day('03-04'))).toBeUndefined();
      expect(await partyAt(tx, a, day('03-05'))).toEqual({ documents: [], opening: '0.00', adjustments: m(2 * JT), difference: '0.00', gl: m(2 * JT), total: m(2 * JT) });
      expect(await partyAt(tx, b, day('03-06'))).toMatchObject({ adjustments: '0.00', difference: m(-1_500_000), gl: m(-1_500_000), total: m(-1_500_000) });

      // The row without a party: compared before and after, other years may hold such rows.
      const noParty = async (md: string) => (row(await customerAgingAsOf(tx, day(md)), null)?.gl ?? new Prisma.Decimal(0));
      expect(s((await noParty('03-07')).sub(await noParty('03-06')))).toBe(m(700_000));
      const all = await customerAgingAsOf(tx, day('03-07'));
      expect(all.parties[all.parties.length - 1].partyId).toBeNull();
      // Customer B's subledger differs from the GL on purpose (the cash-book row): told it is clean,
      // the helper fails on its difference.
      await expect(assertReportsAgree(tx, { day: TODAY, fyStart: day('01-01'), agingParties: [b] }))
        .rejects.toThrow(`party ${b}: documents 0.00 + opening 0.00 + adjustment 0.00 differ from the GL -1500000.00 by -1500000.00`);
      return [a];
    });
  });

  it('without a stored cut-over date the opening counts from the earliest open fiscal year, else from today', async () => {
    await inRollback(async (tx, w) => {
      const c = await tx.party.create({ data: { name: `IT-AG Tanpa cut-over ${tag()}`, partyType: 'Customer', isActive: true } });
      await partyOpening(tx, { partyId: c.id, subledger: 'AR', amount: 50 * JT, userId: w.userId });
      await tx.$executeRaw`UPDATE company_settings SET cutover_date = NULL WHERE slug = 'default'`;
      const fy = await tx.fiscalYear.findFirstOrThrow({ where: { isClosed: false }, orderBy: { startDate: 'asc' } });
      const start = fiscalYearRange(fy).startDay;

      // The day before: no opening and no GL, so no row (not 50 jt over 90 days against a GL of 0).
      expect(await partyAt(tx, c.id, addDays(start, -1))).toBeUndefined();
      const march = row(await customerAgingAsOf(tx, day('03-31'), { partyIds: [c.id] }), c.id)!;
      expect([s(march.opening), s(march.gl), s(march.difference), march.openingDay]).toEqual([m(50 * JT), m(50 * JT), '0.00', start]);
      expect(s(march.buckets[ageFrom(day('03-31'), start).bucket])).toBe(m(50 * JT));

      // No open fiscal year: the opening counts from today only, not yet due.
      const open = await tx.fiscalYear.findMany({ where: { isClosed: false }, select: { id: true } });
      await tx.fiscalYear.updateMany({ where: { id: { in: open.map((f) => f.id) } }, data: { isClosed: true } });
      expect(await partyAt(tx, c.id, addDays(TODAY, -1))).toMatchObject({ opening: '0.00', gl: m(50 * JT), difference: m(50 * JT) });
      const today = row(await customerAgingAsOf(tx, TODAY, { partyIds: [c.id] }), c.id)!;
      expect([s(today.opening), today.openingDay, s(today.buckets.current)]).toEqual([m(50 * JT), TODAY, m(50 * JT)]);
      await tx.fiscalYear.updateMany({ where: { id: { in: open.map((f) => f.id) } }, data: { isClosed: false } });
      return [w.customerA.id, w.customerB.id, c.id];
    });
  });
});
