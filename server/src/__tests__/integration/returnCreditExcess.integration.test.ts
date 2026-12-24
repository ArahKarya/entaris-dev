/**
 * Return credit above the money received (plan step 11, PR-11.S2), fixture year 2512: its first half is a
 * fiscal year of its own that the tests close. Invoices and payments go through the real services, the old
 * returns are written with raw SQL inside a rollback transaction, and the plan is limited to those invoices.
 * applyDepositInTx takes no clock, so Date stands still at NOW. Letters are those of plan §1 rule 9. (g) runs
 * after every test; the script touches no stock and no register account, so assertLedgerInvariant and
 * assertRegistersMatchGl have nothing to compare.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { inSavepoint, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { returnCreditExcessScript } from '../../scripts/repair/e11-return-credit-excess';
import { runSalesPaymentAudit } from '../../services/audit/salesPaymentAudit';
import { cancelApplicationInTx, refundDepositInTx } from '../../services/depositSettlement';
import { partyBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { REPAIR_RUN_ENTITY } from '../../services/repair/repairApproval';
import { returnKey } from '../../services/repair/returnCreditExcess';
import { agingAsOf } from '../../services/reports/agingAsOf';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { cancelTrail } from '../../utils/cancelClaim';
import { assertArApClean, createPaymentFlowWorld, customerDeposit, receive, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { closeFixtureYear, excessReturnCredit, legacyJournal, type LegacyBook } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { assertReportsAgree } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2512;
const NOW = new Date(`${Y}-09-15T03:00:00Z`);
const TODAY = `${Y}-09-15`;
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

interface World extends PaymentFlowWorld {
  ar: string;
  sales: string;
  /** July to December, the year of NOW. */
  book: LegacyBook;
  /** January to June. */
  oldBook: LegacyBook;
}

/** `clean: false` for a test that leaves the Customer's ledger apart from the documents, as its old data has it. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>, { clean = true } = {}) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
      const base = await createPaymentFlowWorld(tx, Y);
      await tx.fiscalYear.update({ where: { id: base.fyId }, data: { startDate: new Date(`${Y}-07-01`) } });
      const old = await tx.fiscalYear.create({ data: { name: `${Y} semester 1`, startDate: new Date(`${Y}-01-01`), endDate: new Date(`${Y}-06-30`) } });
      const { userId, customerA } = base;
      const [ar, sales] = [(await mappedAccount(tx, 'AR')).id, (await mappedAccount(tx, 'SALES')).id];
      await fn(tx, { ...base, ar, sales, book: { fyId: base.fyId, userId }, oldBook: { fyId: old.id, userId } });
      if (clean) await assertArApClean(tx, [customerA.id]);
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-07-01`, agingParties: clean ? [customerA.id] : [] });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    vi.useRealTimers();
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

/** Gives its writes back once `fn` is done, for several variants of one fixture. */
async function trial(tx: Tx, fn: () => Promise<void>): Promise<void> {
  await expect(inSavepoint(tx, async () => { await fn(); throw new RollbackSentinel(); })).rejects.toThrow(RollbackSentinel);
}

/** An invoice of Rp 10 jt that received `paid`. */
async function invoiceOf(tx: Tx, w: World, { day = `${Y}-07-10`, paid = 4 * JT } = {}) {
  const invoice = await salesInvoice(tx, w, { day, amount: 10 * JT });
  if (paid > 0) await receive(tx, w, { day, amount: paid });
  return invoice.id;
}

/** An old return of the invoice that credited its whole amount, to Uang Muka or to `creditAccountId`. */
async function oldReturn(tx: Tx, w: World, invoiceId: string, { day = `${Y}-07-20`, amount = 10 * JT, creditAccountId = w.accounts.customerDeposit.id } = {}) {
  const book = day < `${Y}-07` ? w.oldBook : w.book;
  const ret = await excessReturnCredit(tx, book, {
    partyId: w.customerA.id, invoiceId, day, amount, cashAccountId: w.accounts.cash.id, revenueAccountId: w.sales, creditAccountId,
  });
  return { ...ret, invoiceId, key: returnKey(ret.returnId) };
}
type OldReturn = Awaited<ReturnType<typeof oldReturn>>;
/** Rp 10 jt billed, Rp 4 jt received, Rp 10 jt credited: Rp 6 jt too much. */
const oldCase = async (tx: Tx, w: World, day?: string) => oldReturn(tx, w, await invoiceOf(tx, w, { day }), { day: day ?? `${Y}-07-20` });

const script = (...returns: OldReturn[]) => returnCreditExcessScript({ invoiceIds: returns.map((r) => r.invoiceId) });
const dryRun = (tx: Tx, returns: OldReturn[], decisions?: Decisions, now = NOW) => runRepairInTx(script(...returns), { mode: 'dry-run', now, decisions }, tx);
async function repair(tx: Tx, returns: OldReturn[], decisions?: Decisions, batchSize?: number) {
  const approved = await dryRun(tx, returns, decisions);
  return { approved, ...(await runRepairInTx(script(...returns), { mode: 'apply', now: NOW, approved, batchSize }, tx)) };
}
const verdict = async (tx: Tx, ret: OldReturn, now = NOW) => {
  const { plan } = await dryRun(tx, [ret], undefined, now);
  return plan.rows.filter((r) => r.key === ret.key).map((r) => `${r.cls} ${r.cause}`).join();
};

/** Amount section return-credit of the sales audit reports for the invoice. */
const reported = async (tx: Tx, { invoiceId }: OldReturn) =>
  (await runSalesPaymentAudit(tx, { only: ['return-credit'] })).flatMap((s) => s.rows).filter((r) => r.key === invoiceId).map((r) => r.amount);
const applicationsOf = (tx: Tx, ret: OldReturn, isCancelled = false) =>
  tx.customerDepositApplication.findMany({ where: { depositPaymentId: ret.creditId, isCancelled }, include: { journalEntry: { include: { items: true } } } });
/** Everything of the Customer the repair moves: ledger, invoices, applications in force, counters. */
const balances = async (tx: Tx, w: World) => {
  const gl = async (accountId: string) => (await partyBalancesAsOf(tx, `${Y}-12-31`, [accountId])).get(w.customerA.id)?.toFixed(2) ?? '0.00';
  const { receivableOutstanding, customerDepositBalance } = await tx.party.findUniqueOrThrow({ where: { id: w.customerA.id } });
  return {
    receivable: await gl(w.ar), deposit: await gl(w.accounts.customerDeposit.id),
    aging: (await agingAsOf(tx, 'RECEIVABLE', `${Y}-12-31`)).parties.find((p) => p.partyId === w.customerA.id)?.total.toFixed(2) ?? '0.00',
    invoices: (await tx.salesInvoice.findMany({ where: { partyId: w.customerA.id }, orderBy: { invoiceNumber: 'asc' } })).map((i) => [i.status, i.outstanding.toFixed(2)]),
    applied: (await tx.customerDepositApplication.findMany({ where: { salesInvoice: { partyId: w.customerA.id }, isCancelled: false } })).length,
    counters: [receivableOutstanding.toFixed(2), customerDepositBalance.toFixed(2)],
  };
};

d('e11-return-credit-excess', () => {
  it('(b)(g)(i) the excess is applied to the invoice of the return: receivable, Uang Muka and aging go down by it', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w);
    expect(await reported(tx, ret)).toEqual(['6000000.00']);
    expect(await balances(tx, w)).toEqual({
      receivable: '6000000.00', deposit: '10000000.00', aging: '6000000.00', invoices: [['PartiallyPaid', '6000000.00']], applied: 0, counters: ['6000000.00', '10000000.00'],
    });

    const run = await assertImpactNotWorse(tx, { partyIds: [w.customerA.id] }, () => repair(tx, [ret]));

    expect(run.outcomes).toEqual([{ key: ret.key, status: 'applied' }]);
    const [row] = run.approved.plan.rows;
    expect([row.cls, row.cause, row.amount?.toFixed(2)]).toEqual(['repair', 'credit-above-received', '6000000.00']);
    expect(row.detail).toMatchObject({ received: '4000000.00', credit_created: '10000000.00', credit_left: '10000000.00', invoice_outstanding: '6000000.00' });
    const deposit = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.customerDeposit.id } });
    expect(row.detail.accounts).toBe(deposit.accountNumber);
    expect(row.impact?.map((i) => [i.role, i.before.toFixed(2), i.after.toFixed(2)])).toEqual([['CUSTOMER_DEPOSIT', '0.00', '0.00'], ['AR', '0.00', '0.00']]);

    expect(await reported(tx, ret)).toEqual([]);
    expect(await balances(tx, w)).toEqual({
      receivable: '0.00', deposit: '4000000.00', aging: '0.00', invoices: [['Paid', '0.00']], applied: 1, counters: ['0.00', '4000000.00'],
    });
    const [application] = await applicationsOf(tx, ret);
    expect(application).toMatchObject({ salesInvoiceId: ret.invoiceId, appliedAt: new Date(`${TODAY}T00:00:00Z`) });
    const journal = application.journalEntry!;
    expect(journal).toMatchObject({ sourceType: 'DEPOSIT_OFFSET', sourceKey: `DEPOSIT_APPLICATION:${application.id}`, date: new Date(`${TODAY}T00:00:00Z`), fiscalYearId: w.fyId });
    expect(new Map(journal.items.map((l) => [l.accountId, [l.partyId, l.debit.toFixed(2), l.credit.toFixed(2)]]))).toEqual(new Map([
      [w.accounts.customerDeposit.id, [w.customerA.id, '6000000.00', '0.00']], [w.ar, [w.customerA.id, '0.00', '6000000.00']],
    ]));
    // The effective CSV shows the accountant the same journal.
    const receivable = await tx.account.findUniqueOrThrow({ where: { id: w.ar } });
    expect(run.approved.effective.flatMap((e) => e.lines).map((l) => [l.accountNumber, l.debit.toFixed(2), l.credit.toFixed(2)])).toEqual([
      [deposit.accountNumber, '6000000.00', '0.00'], [receivable.accountNumber, '0.00', '6000000.00'],
    ]);
    const audit = await tx.auditLog.findFirstOrThrow({ where: { entityType: 'CustomerDepositApplication', entityId: application.id, via: 'repair' } });
    expect(audit.oldValues).toMatchObject({ reason: expect.stringContaining('above the money received'), invoiceOutstanding: '6000000.00' });
    expect(audit.viaMeta).toMatchObject({ runId: run.runId, approvedBy: 'Akuntan Uji', undo: { kind: 'cancel-deposit-application', id: application.id } });
  }), 180_000);

  it('(a) neither dry run writes a row', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w);
    const first = await assertDryRunWritesNothing(script(ret), { now: NOW }, tx);
    // A plan of repair rows only needs no decisions CSV.
    expect(first.manifest.approvalHash).toMatch(/^[0-9a-f]{64}$/);
    await assertDryRunWritesNothing(script(ret), { now: NOW, decisions: { [ret.key]: 'skip' } }, tx);
  }), 180_000);

  it('(c) a second apply changes nothing', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w);
    await repair(tx, [ret]);
    expect((await dryRun(tx, [ret])).plan.rows).toEqual([]);
    await assertRepairIdempotent(script(ret), { now: NOW }, tx);
  }), 180_000);

  it('(d) a return changed after the dry run is skipped, also when it changes just before its lock', () => inWorld(async (tx, w) => {
    const [early, late] = [await oldCase(tx, w, `${Y}-07-10`), await oldCase(tx, w, `${Y}-07-11`)];
    const plain = script(early, late);
    const refund = (r: OldReturn) => refundDepositInTx(tx, {
      side: 'CUSTOMER', depositId: r.creditId, date: `${Y}-08-01`, cashAccountId: w.accounts.cash.id, amount: 1 * JT, userId: w.userId,
    });
    const racing = { ...plain, step: { ...plain.step, lock: async (t: Tx, items: Parameters<typeof plain.step.lock>[1]) => { await refund(late); await plain.step.lock(t, items); } } };
    const approved = await runRepairInTx(plain, { mode: 'dry-run', now: NOW }, tx);
    await refund(early);
    const run = await runRepairInTx(racing, { mode: 'apply', now: NOW, approved }, tx);
    expect(run.matches.find((m) => m.key === early.key)?.status).toBe('changed-since-plan');
    expect(run.outcomes).toEqual([{ key: late.key, status: 'changed-since-plan' }]);
    expect((await balances(tx, w)).applied).toBe(0);
  }), 180_000);

  it('(e) a return of a closed year is repaired by a journal of today; nothing of the closed year is touched', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w, `${Y}-03-10`);
    // An open-year journal with one ledger row stamped with the closed year belongs to the snapshot.
    await legacyJournal(tx, w.book, {
      day: `${Y}-08-01`, ledgerFyIds: [w.oldBook.fyId], lines: [{ accountId: w.accounts.expense.id, debit: 700 }, { accountId: w.accounts.cogs.id, credit: 700 }],
    });
    await closeFixtureYear(tx, w.oldBook.fyId);

    const { approved } = await assertClosedYearUntouched(tx, [w.oldBook.fyId], () => repair(tx, [ret]));

    expect(approved.plan.rows.map((r) => [r.cls, r.yearClosed, r.originClosed, r.fiscalYear])).toEqual([['repair', true, true, `${Y} semester 1`]]);
    const [application] = await applicationsOf(tx, ret);
    expect(application.journalEntry).toMatchObject({ fiscalYearId: w.fyId, date: new Date(`${TODAY}T00:00:00Z`) });
    expect(await reported(tx, ret)).toEqual([]);
  }), 180_000);

  it('(e) nothing is written while the day of the run is closed or locked, and an approval of an open day no longer holds', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w, `${Y}-03-10`);
    const approved = await dryRun(tx, [ret]);
    await trial(tx, async () => {
      await tx.$executeRaw`INSERT INTO period_lock (id, lock_date) VALUES (1, ${`${Y}-09-30`}::date) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      expect(await verdict(tx, ret)).toBe('review today-closed');
    });
    await closeFixtureYear(tx, w.fyId);
    expect(await verdict(tx, ret)).toBe('review today-closed');
    const run = await runRepairInTx(script(ret), { mode: 'apply', now: NOW, approved }, tx);
    expect(run.matches.map((m) => m.status)).toEqual(['changed-since-plan']);
    expect((await balances(tx, w)).applied).toBe(0);
  }), 180_000);

  it('(f) undo gives back the invoice, the credit, the balances and the journal, and its approval is spent', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w);
    await assertUndoRestores(script(ret), { now: NOW }, tx, () => balances(tx, w));
    const [application] = await applicationsOf(tx, ret, true);
    expect(application.journalEntry?.status).toBe('Cancelled');
    expect(await reported(tx, ret)).toEqual(['6000000.00']);
    expect(await verdict(tx, ret)).toBe('repair credit-above-received');
  }), 180_000);

  it('(f) the undo is refused once the application was cancelled from the menu, or its period is closed', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w);
    const { runId } = await repair(tx, [ret]);
    const undo = () => runRepairInTx(script(ret), { mode: 'undo', now: NOW, runId }, tx);
    const [application] = await applicationsOf(tx, ret);
    await trial(tx, async () => {
      await cancelApplicationInTx(tx, { side: 'CUSTOMER', applicationId: application.id, trail: cancelTrail(w.userId, 'uji') });
      await expect(undo()).rejects.toThrow('changed-since-repair');
    });
    await trial(tx, async () => {
      await closeFixtureYear(tx, w.fyId);
      await expect(undo()).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    });
    expect((await balances(tx, w)).applied).toBe(1);
  }), 180_000);

  it('(h) a decision changed after the second dry run is refused; a skipped return stays as it is', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w);
    const before = await balances(tx, w);
    const approved = await dryRun(tx, [ret], { [ret.key]: 'skip' });
    await expect(runRepairInTx(script(ret), { mode: 'apply', now: NOW, approved, decisions: { [ret.key]: 'apply' } }, tx)).rejects.toThrow('Refused');
    expect(await tx.auditLog.count({ where: { entityType: REPAIR_RUN_ENTITY } })).toBe(0);
    const run = await runRepairInTx(script(ret), { mode: 'apply', now: NOW, approved }, tx);
    expect(run.matches.map((m) => m.status)).toEqual(['skipped-by-decision']);
    expect(await balances(tx, w)).toEqual(before);
  }), 180_000);

  it('(i) a return whose journal credited the receivable is left to a person: applying it would push the receivable further into credit', () => inWorld(async (tx, w) => {
    const ret = await oldReturn(tx, w, await invoiceOf(tx, w), { creditAccountId: w.ar });
    const before = await balances(tx, w);
    expect(before).toMatchObject({ receivable: '-4000000.00', deposit: '0.00' });
    const run = await repair(tx, [ret]);
    expect(run.approved.plan.rows.map((r) => [r.key, r.cls, r.cause])).toEqual([[ret.key, 'review', 'deposit-not-credited']]);
    expect(run.outcomes).toEqual([]);
    expect(await balances(tx, w)).toEqual(before);
  }, { clean: false }), 180_000);

  it('(i) a return that a journal corrected already is not corrected twice, whatever the source of that journal', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w);
    const correct = async (sourceType: 'MANUAL' | null, creditAccountId = w.ar) => {
      const { id } = await legacyJournal(tx, w.book, { day: `${Y}-08-01`, lines: [
        { accountId: w.accounts.customerDeposit.id, debit: 6 * JT, partyId: w.customerA.id }, { accountId: creditAccountId, credit: 6 * JT, partyId: w.customerA.id },
      ] });
      await tx.journalEntry.update({ where: { id }, data: { sourceType } });
    };
    await trial(tx, async () => { await correct('MANUAL'); expect(await verdict(tx, ret)).toBe('review receivable-adjusted'); });
    await trial(tx, async () => { await correct(null); expect(await verdict(tx, ret)).toBe('review deposit-balance-short'); });
    // Another Uang Muka of the Customer covers the amount, but Uang Muka is below the documents.
    await customerDeposit(tx, w, { day: `${Y}-08-02`, amount: 20 * JT });
    expect(await verdict(tx, ret)).toBe('repair credit-above-received');
    await trial(tx, async () => { await correct('MANUAL'); expect(await verdict(tx, ret)).toBe('review receivable-adjusted'); });
    await trial(tx, async () => { await correct(null); expect(await verdict(tx, ret)).toBe('review deposit-lower'); });
    await trial(tx, async () => { await correct('MANUAL', w.sales); expect(await verdict(tx, ret)).toBe('review deposit-lower'); });
  }), 180_000);

  it('(i) a corrected return is not corrected twice while its invoice owes more than the excess', () => inWorld(async (tx, w) => {
    // Rp 4 jt too much, Rp 10 jt owed, and another Uang Muka of Rp 20 jt.
    const ret = await oldReturn(tx, w, await invoiceOf(tx, w, { paid: 0 }), { amount: 4 * JT });
    await customerDeposit(tx, w, { day: `${Y}-08-02`, amount: 20 * JT });
    expect(await verdict(tx, ret)).toBe('repair credit-above-received');
    const manual = async (debit: string, credit: string, amount = 4 * JT) => {
      const { id } = await legacyJournal(tx, w.book, { day: `${Y}-08-01`, lines: [
        { accountId: debit, debit: amount, partyId: w.customerA.id }, { accountId: credit, credit: amount, partyId: w.customerA.id },
      ] });
      await tx.journalEntry.update({ where: { id }, data: { sourceType: 'MANUAL' } });
    };
    const deposit = w.accounts.customerDeposit.id;
    await trial(tx, async () => {
      const approved = await dryRun(tx, [ret]);
      await manual(deposit, w.ar);
      const before = await balances(tx, w);
      expect(before).toMatchObject({ receivable: '6000000.00', deposit: '20000000.00' });
      expect(await verdict(tx, ret)).toBe('review deposit-lower');
      const run = await runRepairInTx(script(ret), { mode: 'apply', now: NOW, approved }, tx);
      expect(run.matches.map((m) => m.status)).toEqual(['changed-since-plan']);
      expect(await balances(tx, w)).toEqual(before);
    });
    await trial(tx, async () => { await manual(deposit, w.sales); expect(await verdict(tx, ret)).toBe('review deposit-lower'); });
    // A larger manual receivable hides the correction in the net adjustment.
    await trial(tx, async () => { await manual(deposit, w.ar); await manual(w.ar, w.sales, 9 * JT); expect(await verdict(tx, ret)).toBe('review deposit-lower'); });
    // The cancelled credit of another return leaves the ledger above the documents by more than the correction.
    await trial(tx, async () => {
      const gone = await oldReturn(tx, w, await invoiceOf(tx, w, { paid: 0 }), { amount: 9 * JT });
      await tx.payment.update({ where: { id: gone.creditId }, data: { status: 'Cancelled' } });
      expect(await verdict(tx, ret)).toBe('repair credit-above-received');
      await manual(deposit, w.ar);
      expect(await verdict(tx, ret)).toBe('review deposit-lower');
    });
  }), 180_000);

  it('an invoice marked Paid that still owes money is left to a person, also when its status changes after the dry run', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w);
    await trial(tx, async () => {
      const approved = await dryRun(tx, [ret]);
      await tx.salesInvoice.update({ where: { id: ret.invoiceId }, data: { status: 'Paid' } });
      expect(await verdict(tx, ret)).toBe('review invoice-status-drift');
      const run = await runRepairInTx(script(ret), { mode: 'apply', now: NOW, approved }, tx);
      expect(run.matches.map((m) => m.status)).toEqual(['changed-since-plan']);
      expect((await balances(tx, w)).applied).toBe(0);
    });
  }), 180_000);

  it('a used credit, a settled or cancelled invoice and a missing journal are left to a person', () => inWorld(async (tx, w) => {
    const ret = await oldCase(tx, w);
    const refund = (amount: number) => refundDepositInTx(tx, {
      side: 'CUSTOMER', depositId: ret.creditId, date: `${Y}-08-01`, cashAccountId: w.accounts.cash.id, amount, userId: w.userId,
    });
    const invoice = (data: { status?: 'Cancelled'; outstanding?: number }) => tx.salesInvoice.update({ where: { id: ret.invoiceId }, data });
    const variants: [string, () => Promise<unknown>][] = [
      ['review credit-used', () => refund(5 * JT)],
      ['review invoice-settled', () => invoice({ outstanding: 5 * JT })],
      ['review invoice-cancelled', () => invoice({ status: 'Cancelled' })],
      ['review journal-missing', () => tx.journalEntry.update({ where: { id: ret.journalId }, data: { status: 'Cancelled' } })],
      ['review credit-gone', () => tx.payment.update({ where: { id: ret.creditId }, data: { status: 'Cancelled' } })],
      ['review after-today', () => tx.payment.update({ where: { id: ret.creditId }, data: { date: new Date(`${Y}-10-01`) } })],
      // The Rp 4 jt the Customer did pay went back: the rest of the credit is the excess.
      ['repair credit-above-received', () => refund(4 * JT)],
    ];
    for (const [expected, change] of variants) await trial(tx, async () => { await change(); expect(await verdict(tx, ret)).toBe(expected); });
  }), 180_000);

  it('the cancelled credit of one return takes no money from the live credit of another', () => inWorld(async (tx, w) => {
    const rowsOf = async (amounts: [gone: number, live: number]) => {
      const invoiceId = await invoiceOf(tx, w);
      const [gone, live] = [await oldReturn(tx, w, invoiceId, { amount: amounts[0] }), await oldReturn(tx, w, invoiceId, { day: `${Y}-07-21`, amount: amounts[1] })];
      await tx.payment.update({ where: { id: gone.creditId }, data: { status: 'Cancelled' } });
      const { approved, outcomes } = await repair(tx, [gone]);
      const names = new Map([[gone.key, 'gone'], [live.key, 'live']]);
      // The plan lists rows by key, and the ids are random: compare them by name.
      const rows = approved.plan.rows.map((r) => [names.get(r.key), r.cause, r.amount?.toFixed(2)]).sort();
      return { rows, outcomes: outcomes.map((o) => names.get(o.key)) };
    };
    // The Rp 4 jt received cover the live credit of Rp 3 jt.
    await trial(tx, async () => expect(await rowsOf([5 * JT, 3 * JT])).toEqual({ rows: [['gone', 'credit-gone', '4000000.00']], outcomes: [] }));
    await trial(tx, async () => expect(await rowsOf([3 * JT, 5 * JT])).toEqual({
      rows: [['gone', 'credit-gone', '3000000.00'], ['live', 'credit-above-received', '1000000.00']], outcomes: ['live'],
    }));
  }), 180_000);

  it('two returns of one invoice share the money received, also when each is a batch of its own', () => inWorld(async (tx, w) => {
    const invoiceId = await invoiceOf(tx, w);
    const [first, second] = [await oldReturn(tx, w, invoiceId, { amount: 5 * JT }), await oldReturn(tx, w, invoiceId, { day: `${Y}-07-21`, amount: 5 * JT })];
    expect(await reported(tx, first)).toEqual(['6000000.00']);
    const run = await repair(tx, [first, second], undefined, 1);
    expect(new Map(run.approved.plan.rows.map((r) => [r.key, r.amount?.toFixed(2)]))).toEqual(new Map([[first.key, '1000000.00'], [second.key, '5000000.00']]));
    expect(run.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
    expect(await reported(tx, first)).toEqual([]);
    expect(await balances(tx, w)).toMatchObject({ receivable: '0.00', deposit: '4000000.00', invoices: [['Paid', '0.00']], applied: 2 });
  }), 180_000);
});
