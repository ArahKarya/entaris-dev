/**
 * Integration test: the routes that serve the one aging reconstruction (plan step 9 §2.3, PR-9.A3,
 * E2-R18; services/reports/agingViews.ts): GET /reports/aging?asOf=, GET /dashboard/aging-summary,
 * the receivable / payable schedules and the party book (GET /parties/dashboard).
 *
 * Fixture year 2411 (unique to this file), cut-over 1 January 2411, business day "today" pinned to
 * 10 January 2412, so 31 December 2411 is a past date. Everything runs in a rollback transaction
 * through the real services; the routes see it through the lib/prisma proxy. The widget, the party
 * book and the GL cover every row in the database, so they are compared with each other and as
 * before/after deltas, never as absolute totals.
 * - the aging as of 30 November and 31 December 2411 is available after the fact, per party id;
 * - widget total = report total = party book total = GL AR (and the same for AP);
 * - an invoice without a due date ages from its invoice date in the widget, the report and the
 *   schedules (no longer "not yet due");
 * - a bad asOf is a 400;
 * - the open-now lists (schedules, upcoming-due, overdue) read the stored outstanding: an invoice
 *   dated after today is listed, one a payment dated after today settled is not; the aging as of
 *   today leaves both as the GL has them;
 * - volume: 5,000 ledger lines on AR without a party come back as the row without a party.
 * Every test ends with assertArApClean and assertReportsAgree over the fixture parties.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { txPrismaProxy, callRoute, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import reportsRouter from '../../routes/reports';
import operationalRouter from '../../routes/reports/operational';
import dashboardRouter from '../../routes/dashboard';
import partiesRouter from '../../routes/parties';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { postJournal } from '../../services/ledger/postJournal';
import { manualJournalRule } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { roleAccountIds } from '../../services/ledger/partyRules';
import { addDays } from '../../utils/businessDate';
import {
  assertArApClean, createPaymentFlowWorld, purchaseInvoice, receive, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2411;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const TODAY = `${Y + 1}-01-10`;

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

async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${TODAY}T05:00:00Z`));
      try {
        await setCutoverDay(tx, day('01-01'));
        const w = await createPaymentFlowWorld(tx, Y);
        await fn(tx, w);
        const clean = [w.customerA.id, w.customerB.id, w.supplierA.id];
        await assertArApClean(tx, clean);
        await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties: clean });
      } finally {
        vi.useRealTimers();
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const c = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const m = (n: number) => n.toFixed(2);

async function get(router: Parameters<typeof callRoute>[0], path: string, query: Record<string, string> = {}) {
  const r = await callRoute(router, 'get', path, { query });
  expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
}

/** GL balance of the side's accounts (AR or AP, former role accounts included) at the end of `asOf`. */
async function gl(tx: Tx, role: 'AR' | 'AP', asOf: string): Promise<Decimal> {
  const ids = await roleAccountIds(tx, role, { includeFormer: true });
  const balances = await accountBalancesAsOf(tx, asOf, { accountIds: ids });
  return [...balances.values()].reduce((s, b) => s.add(b.balance.toString()), new Decimal(0));
}

const bucket = (rows: Array<{ label: string; amount: number }>, label: string) => new Decimal(rows.find((b) => b.label === label)?.amount ?? 0);
const sumAmounts = (rows: Array<{ amount: number }>) => rows.reduce((s, b) => s.add(b.amount), new Decimal(0));

/** Widget, party book and report totals as of today, each checked against the GL. */
async function totalsToday(tx: Tx) {
  const widget = await get(dashboardRouter, '/aging-summary');
  const book = await get(partiesRouter, '/dashboard');
  const ar = await get(reportsRouter, '/aging', { type: 'Customer' });
  const ap = await get(reportsRouter, '/aging', { type: 'Supplier', asOf: TODAY });
  const [glAr, glAp] = [await gl(tx, 'AR', TODAY), await gl(tx, 'AP', TODAY)];
  expect([c(widget.totalReceivable), c(book.agingPiutang.total), c(ar.glTotal), c(ar.total)]).toEqual(Array(4).fill(c(glAr)));
  expect([c(widget.totalPayable), c(book.agingHutang.total), c(ap.glTotal), c(ap.total)]).toEqual(Array(4).fill(c(glAp)));
  // The widget's buckets add up to its totals.
  expect(c(sumAmounts(widget.receivable))).toBe(c(glAr));
  expect(c(sumAmounts(widget.payable))).toBe(c(glAp));
  // Its needs-review figures are the report's: the net GL difference and the parties that have one.
  const withDifference = (body: { parties: Array<{ difference: number }> }) => body.parties.filter((p) => p.difference !== 0).length;
  expect([c(widget.differenceReceivable), c(widget.differencePayable)]).toEqual([c(ar.difference), c(ap.difference)]);
  expect([widget.partiesWithDifferenceReceivable, widget.partiesWithDifferencePayable]).toEqual([withDifference(ar), withDifference(ap)]);
  return { widget, book };
}

d('aging routes as of a date (PR-9.A3)', () => {
  it('aging as of 31 Dec is available; widget = report = party book = GL; no due date ages from the invoice date', async () => {
    await inRollback(async (tx, w) => {
      const before = await totalsToday(tx);

      // Customer A: 10 jt on 1 Nov without a due date, 4 jt received 15 Dec. Customer B: 3 jt due 31 Jan.
      const undated = await salesInvoice(tx, w, { day: day('11-01'), amount: 10 * JT });
      await receive(tx, w, { day: day('12-15'), amount: 4 * JT });
      const dated = await submitSalesInvoiceInTx(tx, {
        date: day('12-01'), dueDate: `${Y + 1}-01-31`, partyId: w.customerB.id,
        items: [{ itemName: 'IT-AR jasa', itemType: 'service', quantity: 1, rate: 3 * JT }],
      }, w.userId);
      // Supplier A: 2 jt on 20 Dec without a due date.
      const pi = await purchaseInvoice(tx, w, { day: day('12-20'), amount: 2 * JT });

      // The report as of past dates, per party id: 29 days on 30 Nov, 60 days on 31 Dec.
      const row = (body: any, partyId: string) => body.parties.find((p: any) => p.partyId === partyId);
      const nov = await get(reportsRouter, '/aging', { type: 'Customer', asOf: day('11-30') });
      expect(nov.asOf).toBe(day('11-30'));
      expect(row(nov, w.customerA.id)).toMatchObject({ d1to30: 10 * JT, opening: 0, adjustments: 0, difference: 0, total: 10 * JT });
      expect(row(nov, w.customerB.id)).toBeUndefined();
      const dec = await get(reportsRouter, '/aging', { type: 'Customer', asOf: day('12-31') });
      expect(row(dec, w.customerA.id)).toMatchObject({ d1to30: 0, d31to60: 6 * JT, difference: 0, total: 6 * JT });
      expect(row(dec, w.customerB.id)).toMatchObject({ current: 3 * JT, total: 3 * JT });
      expect(c(dec.glTotal)).toBe(c(await gl(tx, 'AR', day('12-31'))));
      expect(dec.legacy).toContainEqual({ name: w.customerA.name, current: 0, 1: 0, 31: 6 * JT, 61: 0, 91: 0, total: 6 * JT });
      // The payable side, today: 21 days.
      const ap = await get(reportsRouter, '/aging', { type: 'Supplier' });
      expect(ap.type).toBe('Supplier');
      expect(row(ap, w.supplierA.id)).toMatchObject({ d1to30: 2 * JT, total: 2 * JT, difference: 0 });

      // Widget and party book today: 70 days -> 61-90, not "not yet due".
      const after = await totalsToday(tx);
      const delta = (label: string, side: 'receivable' | 'payable') => c(bucket(after.widget[side], label).sub(bucket(before.widget[side], label)));
      expect([delta('61-90 hari', 'receivable'), delta('Belum JT', 'receivable'), delta('1-30 hari', 'payable')]).toEqual([m(6 * JT), m(3 * JT), m(2 * JT)]);
      expect(c(new Decimal(after.widget.totalReceivable).sub(before.widget.totalReceivable))).toBe(m(9 * JT));
      expect(c(new Decimal(after.book.agingPiutang.d90).sub(before.book.agingPiutang.d90))).toBe(m(6 * JT));
      expect(c(new Decimal(after.book.agingHutang.d30).sub(before.book.agingHutang.d30))).toBe(m(2 * JT));

      // Schedules: the undated invoices are overdue from their invoice date.
      const receivable = await get(operationalRouter, '/receivable-schedule');
      const byId = (body: any, id: string) => body.invoices.find((i: any) => i.id === id);
      expect(byId(receivable, undated.id)).toMatchObject({
        customerId: w.customerA.id, date: day('11-01'), dueDate: null, outstanding: 6 * JT, daysUntilDue: -70, status: 'overdue',
      });
      expect(byId(receivable, dated.id)).toMatchObject({ dueDate: `${Y + 1}-01-31`, outstanding: 3 * JT, daysUntilDue: 21, status: 'on_track' });
      const payable = await get(operationalRouter, '/payable-schedule');
      expect(byId(payable, pi.id)).toMatchObject({ supplierId: w.supplierA.id, dueDate: null, outstanding: 2 * JT, daysUntilDue: -21, status: 'overdue' });
    });
  });

  it('a purchase invoice with a due date ages from it; a bad asOf is a 400', async () => {
    await inRollback(async (tx, w) => {
      const pi = await submitPurchaseInvoiceInTx(tx, {
        date: day('12-01'), dueDate: day('12-20'), partyId: w.supplierA.id,
        items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-AR jasa', rate: 5 * JT, timbanganDiterima: 1 })],
      }, w.userId);
      const ap = await get(reportsRouter, '/aging', { type: 'Supplier', asOf: day('12-31') });
      expect(ap.parties.find((p: any) => p.partyId === w.supplierA.id)).toMatchObject({ d1to30: 5 * JT, total: 5 * JT });
      const payable = await get(operationalRouter, '/payable-schedule');
      expect(payable.invoices.find((i: any) => i.id === pi.id)).toMatchObject({ dueDate: day('12-20'), daysUntilDue: -21, status: 'overdue' });

      expect((await callRoute(reportsRouter, 'get', '/aging', { query: { asOf: 'kemarin' } })).status).toBe(400);
      expect((await callRoute(reportsRouter, 'get', '/aging', { query: { asOf: day('02-30') } })).status).toBe(400);
      expect((await callRoute(dashboardRouter, 'get', '/aging-summary', { query: { asOf: 'kemarin' } })).status).toBe(400);
      // The widget as of a past date.
      const widget = await get(dashboardRouter, '/aging-summary', { asOf: day('12-31') });
      expect(widget.asOf).toBe(day('12-31'));
      expect(c(widget.totalPayable)).toBe(c(await gl(tx, 'AP', day('12-31'))));
    });
  });

  it('open-now lists: a future-dated invoice is listed, one settled by a post-dated payment is not; the aging as of today follows the GL', async () => {
    await inRollback(async (tx, w) => {
      const today = day('12-22');
      vi.setSystemTime(new Date(`${today}T05:00:00Z`));
      try {
        const line = (rate: number) => [{ itemName: 'IT-AR jasa', itemType: 'service' as const, quantity: 1, rate }];
        // Customer B: 10 jt due 1 Dec, settled in full by a Receive dated 30 Dec (after today).
        const settled = await submitSalesInvoiceInTx(tx, {
          date: day('11-01'), dueDate: day('12-01'), partyId: w.customerB.id, items: line(10 * JT),
        }, w.userId);
        await receive(tx, w, { day: day('12-30'), amount: 10 * JT, partyId: w.customerB.id });
        // Dated 28 Dec (after today): Customer A 4 jt due 5 Jan, Supplier B 50 jt due 27 Jan.
        const future = await submitSalesInvoiceInTx(tx, {
          date: day('12-28'), dueDate: `${Y + 1}-01-05`, partyId: w.customerA.id, items: line(4 * JT),
        }, w.userId);
        const futurePi = await submitPurchaseInvoiceInTx(tx, {
          date: day('12-28'), dueDate: `${Y + 1}-01-27`, partyId: w.supplierB.id,
          items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-AR jasa', rate: 50 * JT, timbanganDiterima: 1 })],
        }, w.userId);

        const receivable = await get(operationalRouter, '/receivable-schedule');
        expect(receivable.invoices.map((i: any) => i.id)).not.toContain(settled.id);
        expect(receivable.invoices.find((i: any) => i.id === future.id)).toMatchObject({
          date: day('12-28'), outstanding: 4 * JT, daysUntilDue: 14, status: 'on_track',
        });
        const payable = await get(operationalRouter, '/payable-schedule');
        expect(payable.invoices.find((i: any) => i.id === futurePi.id)).toMatchObject({ outstanding: 50 * JT, daysUntilDue: 36, status: 'on_track' });
        expect(await get(dashboardRouter, '/upcoming-due')).toContainEqual({
          type: 'sales', invoiceNumber: future.invoiceNumber, partyName: w.customerA.name, amount: 4 * JT, dueDate: `${Y + 1}-01-05`, daysLeft: 14,
        });
        expect((await get(dashboardRouter, '/overdue')).map((o: any) => o.invoiceNumber)).not.toContain(settled.invoiceNumber);

        // The aging as of today is the position at the end of today, as in the GL: the settled invoice
        // is still open, the future-dated ones are not there yet.
        const ar = await get(reportsRouter, '/aging', { type: 'Customer' });
        const row = (body: any, partyId: string) => body.parties.find((p: any) => p.partyId === partyId);
        expect(row(ar, w.customerB.id)).toMatchObject({ d1to30: 10 * JT, total: 10 * JT, difference: 0 });
        expect(row(ar, w.customerA.id)).toBeUndefined();
        expect(c(ar.glTotal)).toBe(c(await gl(tx, 'AR', today)));
      } finally {
        vi.setSystemTime(new Date(`${TODAY}T05:00:00Z`));
      }
    });
  });

  it('volume: 5,000 ledger lines on AR without a party are the row without a party, total = GL', async () => {
    await inRollback(async (tx, w) => {
      const ar = await systemAccounts.getAccount('AR');
      const asOf = day('06-30');
      const noParty = async () => {
        const body = await get(reportsRouter, '/aging', { type: 'Customer', asOf });
        expect(c(body.glTotal)).toBe(c(await gl(tx, 'AR', asOf)));
        const row = body.parties.find((p: any) => p.partyId === null);
        return { gl: new Decimal(row?.total ?? 0), difference: new Decimal(body.difference), name: row?.name };
      };
      const start = await noParty();
      let total = new Decimal(0);
      for (let j = 0; j < 25; j += 1) {
        const lines = [];
        for (let i = 0; i < 100; i += 1) {
          const amount = new Decimal(1000 + j * 100 + i).div(100).toFixed(2);
          total = total.add(amount);
          lines.push({ accountId: ar.id, partyId: null, debit: amount, credit: '0.00' }, { accountId: w.accounts.rounding.id, partyId: null, debit: '0.00', credit: amount });
        }
        await postJournal(tx, {
          date: new Date(`${addDays(day('05-01'), j)}T10:00:00.000+07:00`), narration: `IT-AR volume ${j}`, lines,
          sourceType: 'MANUAL', createdBy: w.userId, accountRule: manualJournalRule(true), partyRule: 'off',
        });
      }
      const end = await noParty();
      expect(end.name).toBe('Tanpa pihak');
      expect([c(end.gl.sub(start.gl)), c(end.difference.sub(start.difference))]).toEqual([c(total), c(total)]);
    });
  }, 240_000);
});
