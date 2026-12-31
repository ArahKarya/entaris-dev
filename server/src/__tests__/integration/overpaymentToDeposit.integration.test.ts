/**
 * Old overpayments become deposits (plan step 11, PR-11.S1), fixture year 2513: its first half is a fiscal
 * year of its own that the tests close. Invoices go through the real services, the old payments are written
 * with raw SQL inside a rollback transaction, and the plan is limited to the fixture's parties. Date stands
 * still at NOW for the services without a clock. Letters are those of plan §1 rule 9. (g) runs after every
 * test; the script touches no stock and no register account, so assertLedgerInvariant and
 * assertRegistersMatchGl have nothing to compare.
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
import { overpaymentToDepositScript } from '../../scripts/repair/e11-overpayment-to-deposit';
import { runSalesPaymentAudit } from '../../services/audit/salesPaymentAudit';
import { applyDepositInTx, refundDepositInTx } from '../../services/depositSettlement';
import { partyBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { cancelPaymentInTx, overpaymentRepairKey } from '../../services/paymentCancel';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { paymentKey } from '../../services/repair/overpaymentToDeposit';
import { REPAIR_RUN_ENTITY, findUnfinishedRuns } from '../../services/repair/repairApproval';
import { loadRepairDecisions } from '../../services/repair/repairDecisions';
import { agingAsOf } from '../../services/reports/agingAsOf';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { recalcPartyOutstanding } from '../../utils/accountBalance';
import { cancelTrail } from '../../utils/cancelClaim';
import { assertArApClean, createPaymentFlowWorld, purchaseInvoice, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { closeFixtureYear, legacyJournal, overpaidPayment, type LegacyBook } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { assertReportsAgree } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2513;
const NOW = new Date(`${Y}-09-15T03:00:00Z`);
const TODAY = new Date(`${Y}-09-15T00:00:00Z`);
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

type Side = 'CUSTOMER' | 'VENDOR';
interface World extends PaymentFlowWorld {
  ar: string;
  ap: string;
  sales: string;
  /** July to December, the year of NOW. */
  book: LegacyBook;
  /** January to June. */
  oldBook: LegacyBook;
}

/** Gives what other rows of the database hold on the control accounts without a party to one of its own: the script reads the whole book for it. */
async function clearPartyless(tx: Tx, accountIds: readonly string[]): Promise<void> {
  const { id } = await tx.party.create({ data: { name: 'IT-S1 tanpa pihak', partyType: 'Both' } });
  await tx.$executeRaw`UPDATE accounting_ledger_entries SET party_id = ${id} WHERE party_id IS NULL AND account_id = ANY(${[...accountIds]}::text[])`;
}

/** `clean: false` for a test that leaves a party's ledger apart from the documents, as its old data has it. */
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
      const { userId, customerA, supplierA } = base;
      const [ar, ap, sales] = [(await mappedAccount(tx, 'AR')).id, (await mappedAccount(tx, 'AP')).id, (await mappedAccount(tx, 'SALES')).id];
      const book = { fyId: base.fyId, userId };
      await clearPartyless(tx, [ar, ap]);
      await fn(tx, { ...base, ar, ap, sales, book, oldBook: { fyId: old.id, userId } });
      const parties = clean ? [customerA.id, supplierA.id] : [];
      await assertArApClean(tx, parties);
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-07-01`, agingParties: parties });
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

const partyOf = (w: World, side: Side) => (side === 'CUSTOMER' ? w.customerA : w.supplierA).id;

/** An invoice of `billed` that an old payment settled with `paid`, all of it posted to the receivable or payable. */
async function overpaid(tx: Tx, w: World, { side = 'CUSTOMER' as Side, day = `${Y}-07-10`, billed = 8 * JT, paid = 10 * JT, id = randomUUID() as string } = {}) {
  const partyId = partyOf(w, side);
  const book = day < `${Y}-07` ? w.oldBook : w.book;
  const invoiceId = (await (side === 'CUSTOMER' ? salesInvoice : purchaseInvoice)(tx, w, { day, amount: billed })).id;
  const { paymentId, journalId } = await overpaidPayment(tx, book, {
    id, type: side === 'CUSTOMER' ? 'Receive' : 'Pay', partyId, accountId: w.accounts.cash.id, controlAccountId: side === 'CUSTOMER' ? w.ar : w.ap,
    day, amount: paid, allocated: { invoiceId, amount: billed },
  });
  const settled = { where: { id: invoiceId }, data: { outstanding: 0, status: 'Paid' as const } };
  await (side === 'CUSTOMER' ? tx.salesInvoice.update(settled) : tx.purchaseInvoice.update(settled));
  await recalcPartyOutstanding(tx, partyId);
  return { side, invoiceId, paymentId, journalId, key: paymentKey(paymentId) };
}
type Overpaid = Awaited<ReturnType<typeof overpaid>>;

const script = (w: World) => overpaymentToDepositScript({ partyIds: [w.customerA.id, w.supplierA.id] });
const dryRun = (tx: Tx, w: World, decisions: Decisions = {}, now = NOW) => runRepairInTx(script(w), { mode: 'dry-run', now, decisions }, tx);
async function repair(tx: Tx, w: World, decisions?: Decisions, batchSize?: number) {
  const approved = await dryRun(tx, w, decisions);
  return { approved, ...(await runRepairInTx(script(w), { mode: 'apply', now: NOW, approved, batchSize }, tx)) };
}
const undoRun = (tx: Tx, w: World, runId: string) => runRepairInTx(script(w), { mode: 'undo', now: NOW, runId }, tx);

/** Class, cause and amount per payment, whatever the order of the ids. */
const verdicts = async (tx: Tx, w: World, payments: readonly Overpaid[], now = NOW) => {
  const rows = new Map((await dryRun(tx, w, {}, now)).plan.rows.map((r) => [r.key, `${r.cls} ${r.cause} ${r.amount?.div(JT).toString()}`]));
  return payments.map((p) => rows.get(p.key) ?? 'no row');
};
const reported = async (tx: Tx, { paymentId }: Overpaid) =>
  (await runSalesPaymentAudit(tx, { only: ['overpayment'] })).flatMap((s) => s.rows).filter((r) => r.key === paymentId).map((r) => [r.cause, r.amount]);
const depositsOf = (tx: Tx, { paymentId }: Overpaid) => tx.payment.findMany({ where: { sourcePaymentId: paymentId }, orderBy: { createdAt: 'asc' } });
const repairJournal = (tx: Tx, { paymentId }: Overpaid) =>
  tx.journalEntry.findFirstOrThrow({ where: { sourceKey: overpaymentRepairKey(paymentId) }, include: { items: true } });
/** Everything of the party the repair moves: ledger, unexplained aging, deposits in force, counters. */
const balances = async (tx: Tx, w: World, side: Side = 'CUSTOMER') => {
  const partyId = partyOf(w, side);
  const [control, deposit] = side === 'CUSTOMER' ? [w.ar, w.accounts.customerDeposit.id] : [w.ap, w.accounts.vendorDeposit.id];
  const gl = async (accountId: string) => (await partyBalancesAsOf(tx, `${Y}-12-31`, [accountId])).get(partyId)?.toFixed(2) ?? '0.00';
  const party = await tx.party.findUniqueOrThrow({ where: { id: partyId } });
  return {
    control: await gl(control), deposit: await gl(deposit),
    agingDifference: (await agingAsOf(tx, side === 'CUSTOMER' ? 'RECEIVABLE' : 'PAYABLE', `${Y}-12-31`)).parties.find((p) => p.partyId === partyId)?.difference.toFixed(2) ?? '0.00',
    deposits: (await tx.payment.findMany({ where: { partyId, paymentType: { in: ['CustomerDeposit', 'VendorDeposit'] }, status: 'Submitted' }, orderBy: { amount: 'asc' } })).map((p) => p.amount.toFixed(2)),
    counter: (side === 'CUSTOMER' ? party.customerDepositBalance : party.depositBalance).toFixed(2),
  };
};
/** The number of a journal no document made. */
const plainNumber = () => `JV-${Y}08-${randomUUID().slice(0, 8)}`;
const manual = async (tx: Tx, w: World, debit: string, credit: string, amount: number, sourceType: 'MANUAL' | 'CASH_BOOK' | null = 'MANUAL') => {
  const partyId = w.customerA.id;
  const { id } = await legacyJournal(tx, w.book, { day: `${Y}-08-01`, entryNumber: plainNumber(), lines: [{ accountId: debit, debit: amount, partyId }, { accountId: credit, credit: amount, partyId }] });
  await tx.journalEntry.update({ where: { id }, data: { sourceType } });
};
/** Rp `amount` more (below 0: less) on the receivable or payable of the party, or of nobody. */
const onControl = async (tx: Tx, w: World, side: Side, amount: number, {
  party = true, partyId = partyOf(w, side), narration = 'Jurnal lama uji', entryNumber = plainNumber(), sourceType = null as 'MANUAL' | 'CASH_BOOK' | null, counter = w.accounts.cogs.id,
} = {}) => {
  const [up, down] = (side === 'CUSTOMER') === (amount > 0) ? (['debit', 'credit'] as const) : (['credit', 'debit'] as const);
  const { id } = await legacyJournal(tx, w.book, { day: `${Y}-07-02`, narration, entryNumber, lines: [
    { accountId: side === 'CUSTOMER' ? w.ar : w.ap, [up]: Math.abs(amount), partyId: party ? partyId : undefined }, { accountId: counter, [down]: Math.abs(amount) },
  ] });
  await tx.journalEntry.update({ where: { id }, data: { sourceType } });
};
const OPENING = { narration: 'Saldo awal piutang: uji' };
/** The audit row of a payment as POST /payments wrote it: the party as it stood before the payment. */
const answeredWithOpening = (tx: Tx, w: World, { paymentId }: Overpaid, opening: number) => tx.auditLog.create({
  data: { userId: w.userId, action: 'CREATE', entityType: 'payments', entityId: paymentId, newValues: { id: paymentId, party: { openingOutstanding: String(opening) } } },
});
const refund = (tx: Tx, w: World, { paymentId, side }: Overpaid, amount: number) => submitPaymentInTx(tx, {
  date: `${Y}-08-01`, partyId: partyOf(w, side), paymentType: side === 'CUSTOMER' ? 'CustomerRefund' : 'VendorRefund', accountId: w.accounts.cash.id, amount,
  refundSourcePaymentId: paymentId,
}, w.userId);
const cancelByRoute = (actor: { userId: string; role: string }, { paymentId }: Overpaid) =>
  callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: paymentId }, body: { reason: 'uji' }, ...actor });

d('e11-overpayment-to-deposit', () => {
  it.each<[Side, string]>([['CUSTOMER', 'Receive'], ['VENDOR', 'Pay']])('(b)(g)(i) %s: Rp 8 jt owed, Rp 10 jt paid: Rp 2 jt becomes a deposit, and nothing is left on the control account', (side, type) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, { side });
    expect(await reported(tx, old)).toEqual([['unallocated-remainder', '2000000.00']]);
    expect(await balances(tx, w, side)).toEqual({ control: '-2000000.00', deposit: '0.00', agingDifference: '-2000000.00', deposits: [], counter: '0.00' });

    const run = await assertImpactNotWorse(tx, { partyIds: [partyOf(w, side)] }, () => repair(tx, w));

    expect(run.outcomes).toEqual([{ key: old.key, status: 'applied' }]);
    const [row] = run.approved.plan.rows;
    expect([row.cls, row.cause, row.amount?.toFixed(2), row.choices]).toEqual(['repair', 'overpaid', '2000000.00', ['reclass', 'leave', 'move:']]);
    expect(row.detail).toMatchObject({ payment_type: type, rest: '2000000.00', refunded: '0.00', party_credit: '2000000.00', party_gap: '2000000.00', party_budget: '2000000.00' });
    const [control, depositRole] = side === 'CUSTOMER' ? ['AR', 'CUSTOMER_DEPOSIT'] : ['AP', 'VENDOR_DEPOSIT'];
    expect(new Map(row.impact?.map((i) => [i.role, [i.before.toFixed(2), i.after.toFixed(2)]]))).toEqual(new Map([[control, ['-2000000.00', '0.00']], [depositRole, ['0.00', '0.00']]]));

    expect(await reported(tx, old)).toEqual([]);
    expect(await balances(tx, w, side)).toEqual({ control: '0.00', deposit: '2000000.00', agingDifference: '0.00', deposits: ['2000000.00'], counter: '2000000.00' });
    const [deposit] = await depositsOf(tx, old);
    const source = await tx.payment.findUniqueOrThrow({ where: { id: old.paymentId } });
    expect(deposit).toMatchObject({ paymentType: side === 'CUSTOMER' ? 'CustomerDeposit' : 'VendorDeposit', date: TODAY, fiscalYearId: w.fyId, journalEntryId: null, referenceNo: source.paymentNumber });
    expect(deposit.notes).toContain('Perbaikan data lama');
    // The journal of the repair holds it, so the audit that verifies this stage does not call it a deposit without one.
    const audited = (await runSalesPaymentAudit(tx, { only: ['deposits'] })).flatMap((s) => s.rows).filter((r) => r.key === deposit.id);
    expect(audited.map((r) => r.cause)).toEqual(['overpayment-credit-without-journal']);
    expect(audited[0].detail).toContain(source.paymentNumber);
    const journal = await repairJournal(tx, old);
    expect(journal).toMatchObject({ sourceType: 'SYSTEM_DOC', status: 'Submitted', date: TODAY, fiscalYearId: w.fyId });
    const [debit, credit] = side === 'CUSTOMER' ? [w.ar, w.accounts.customerDeposit.id] : [w.accounts.vendorDeposit.id, w.ap];
    expect(new Map(journal.items.map((l) => [l.accountId, [l.partyId, l.debit.toFixed(2), l.credit.toFixed(2)]]))).toEqual(new Map([
      [debit, [partyOf(w, side), '2000000.00', '0.00']], [credit, [partyOf(w, side), '0.00', '2000000.00']],
    ]));
    // The effective CSV shows the accountant the same journal.
    const numbers = await Promise.all([debit, credit].map(async (id) => (await tx.account.findUniqueOrThrow({ where: { id } })).accountNumber));
    expect(run.approved.effective.flatMap((e) => e.lines).map((l) => [l.accountNumber, l.debit.toFixed(2), l.credit.toFixed(2)])).toEqual([[numbers[0], '2000000.00', '0.00'], [numbers[1], '0.00', '2000000.00']]);
    const audit = await tx.auditLog.findFirstOrThrow({ where: { entityType: 'Payment', entityId: deposit.id, via: 'repair' } });
    expect(audit.viaMeta).toMatchObject({ runId: run.runId, approvedBy: 'Akuntan Uji', undo: { kind: 'release-credit', creditId: deposit.id, journalId: journal.id } });
  }), 180_000);

  it.each([1, 25])('rests of Rp 2 jt and Rp 3 jt with a party credit of Rp 4 jt: Rp 4 jt moves, the oldest payment first (batches of %d)', (batchSize) => inWorld(async (tx, w) => {
    const [younger, older] = [await overpaid(tx, w, { day: `${Y}-07-20`, paid: 11 * JT }), await overpaid(tx, w)];
    await manual(tx, w, w.ar, w.sales, 1 * JT, null);
    expect((await balances(tx, w)).control).toBe('-4000000.00');
    expect(await verdicts(tx, w, [older, younger])).toEqual(['repair overpaid 2', 'repair overpaid 2']);
    const run = await repair(tx, w, {}, batchSize);
    expect(run.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
    expect(await balances(tx, w)).toEqual({ control: '0.00', deposit: '4000000.00', agingDifference: '0.00', deposits: ['2000000.00', '2000000.00'], counter: '4000000.00' });
    // Rp 1 jt of the younger one has no money behind it: a person looks at it.
    expect(await verdicts(tx, w, [older, younger])).toEqual(['no row', 'review repaired-before 1']);
  }), 180_000);

  it('a hand-made journal lowers the budget once: the younger payment written in an earlier batch leaves the older one its share', () => inWorld(async (tx, w) => {
    // A run writes its rows in key order, not by age.
    const older = await overpaid(tx, w, { id: `f${randomUUID().slice(1)}` });
    const younger = await overpaid(tx, w, { day: `${Y}-07-20`, paid: 11 * JT, id: `0${randomUUID().slice(1)}` });
    await manual(tx, w, w.ar, w.sales, 1 * JT);
    const run = await repair(tx, w, {}, 1);
    expect(run.outcomes).toEqual([{ key: younger.key, status: 'applied' }, { key: older.key, status: 'applied' }]);
    expect(await balances(tx, w)).toMatchObject({ control: '0.00', deposits: ['2000000.00', '2000000.00'] });
  }, { clean: false }), 180_000);

  it('a resumed run counts a partly funded payment it wrote before the interruption as applied', () => inWorld(async (tx, w) => {
    const older = await overpaid(tx, w, { id: `f${randomUUID().slice(1)}` });
    const younger = await overpaid(tx, w, { day: `${Y}-07-20`, paid: 11 * JT, id: `0${randomUUID().slice(1)}` });
    await manual(tx, w, w.ar, w.sales, 1 * JT, null);
    const plain = script(w);
    const dying = { ...plain, step: { ...plain.step, apply: async (...args: Parameters<typeof plain.step.apply>) => {
      if (args[1].row.key === older.key) throw new Error('proses mati');
      return plain.step.apply(...args);
    } } };
    const approved = await dryRun(tx, w, {});
    await expect(runRepairInTx(dying, { mode: 'apply', now: NOW, approved, batchSize: 1, crash: true }, tx)).rejects.toThrow('proses mati');
    expect(await verdicts(tx, w, [older, younger])).toEqual(['repair overpaid 2', 'review repaired-before 1']);
    const [resumeRunId] = await findUnfinishedRuns(tx, plain.name);
    const run = await runRepairInTx(plain, { mode: 'apply', now: NOW, approved, resumeRunId }, tx);
    expect(run.matches.map((m) => [m.key, m.status])).toEqual([[younger.key, 'applied-before'], [older.key, 'apply']]);
    expect(run.outcomes).toEqual([{ key: older.key, status: 'applied' }]);
    expect(await balances(tx, w)).toMatchObject({ control: '0.00', deposits: ['2000000.00', '2000000.00'] });
  }), 180_000);

  it('(a) neither dry run writes a row', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w);
    const first = await assertDryRunWritesNothing(script(w), { now: NOW }, tx);
    expect(first.manifest.approvalHash).toBeNull(); // rows wait for a decision
    const second = await assertDryRunWritesNothing(script(w), { now: NOW, decisions: { [old.key]: 'leave' } }, tx);
    expect(second.effective.map((e) => [e.lines, e.impact])).toEqual([[[], []]]);
  }, { clean: false }), 180_000);

  it('(c) a second apply changes nothing', () => inWorld(async (tx, w) => {
    await overpaid(tx, w);
    await repair(tx, w);
    expect((await dryRun(tx, w)).plan.rows).toEqual([]);
    await assertRepairIdempotent(script(w), { now: NOW, decisions: {} }, tx);
  }), 180_000);

  it('(d) a payment changed after the dry run is skipped, also when it changes just before its lock', () => inWorld(async (tx, w) => {
    const [early, late] = [await overpaid(tx, w), await overpaid(tx, w, { side: 'VENDOR' })];
    const plain = script(w);
    const racing = { ...plain, step: { ...plain.step, lock: async (t: Tx, items: Parameters<typeof plain.step.lock>[1]) => { await refund(tx, w, late, 1 * JT); await plain.step.lock(t, items); } } };
    const approved = await dryRun(tx, w);
    await refund(tx, w, early, 1 * JT);
    const run = await runRepairInTx(racing, { mode: 'apply', now: NOW, approved }, tx);
    expect(run.matches.find((m) => m.key === early.key)?.status).toBe('changed-since-plan');
    expect(run.outcomes).toEqual([{ key: late.key, status: 'changed-since-plan' }]);
    expect([await depositsOf(tx, early), await depositsOf(tx, late)].map((r) => r.filter((p) => p.paymentType.endsWith('Deposit')))).toEqual([[], []]);
  }, { clean: false }), 180_000);

  it('a posting to the payable between the check and the journal rolls the batch back', () => inWorld(async (tx, w) => {
    await overpaid(tx, w, { side: 'VENDOR' });
    const plain = script(w);
    const corrections: [string, () => Promise<unknown>][] = [
      ['without a source type', () => onControl(tx, w, 'VENDOR', 2 * JT)],
      // The subledger follows this one, so the difference alone does not show it.
      ['MANUAL', () => onControl(tx, w, 'VENDOR', 2 * JT, { sourceType: 'MANUAL' })],
    ];
    // With another Rp 5 jt too much, the payable stays below zero after both.
    for (const more of [0, 5 * JT]) for (const [name, correct] of corrections) await trial(tx, async () => {
      if (more) await onControl(tx, w, 'VENDOR', -more);
      const racing = { ...plain, step: { ...plain.step, apply: async (...args: Parameters<typeof plain.step.apply>) => { await correct(); return plain.step.apply(...args); } } };
      const approved = await dryRun(tx, w);
      await expect(runRepairInTx(racing, { mode: 'apply', now: NOW, approved }, tx), `${name}, ${more}`).rejects.toThrow('More was moved than the party had too much');
      expect(await balances(tx, w, 'VENDOR')).toMatchObject({ control: `-${2 * JT + more}.00`, deposits: [] });
    });
  }, { clean: false }), 180_000);

  it('(e) a payment of a closed year is repaired by a journal of today; nothing of the closed year is touched', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, { day: `${Y}-03-10` });
    // An open-year journal with one ledger row stamped with the closed year belongs to the snapshot.
    await legacyJournal(tx, w.book, {
      day: `${Y}-08-01`, ledgerFyIds: [w.oldBook.fyId], lines: [{ accountId: w.accounts.expense.id, debit: 700 }, { accountId: w.accounts.cogs.id, credit: 700 }],
    });
    await closeFixtureYear(tx, w.oldBook.fyId);

    const { approved } = await assertClosedYearUntouched(tx, [w.oldBook.fyId], () => repair(tx, w));

    expect(approved.plan.rows.map((r) => [r.cls, r.yearClosed, r.originClosed, r.fiscalYear])).toEqual([['repair', true, true, `${Y} semester 1`]]);
    expect(await repairJournal(tx, old)).toMatchObject({ fiscalYearId: w.fyId, date: TODAY });
    expect(await reported(tx, old)).toEqual([]);
  }), 180_000);

  it('(e) nothing is written while the day of the run is closed or locked, and an approval of an open day no longer holds', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, { day: `${Y}-03-10` });
    const approved = await dryRun(tx, w);
    await trial(tx, async () => {
      await tx.$executeRaw`INSERT INTO period_lock (id, lock_date) VALUES (1, ${`${Y}-09-30`}::date) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      expect(await verdicts(tx, w, [old])).toEqual(['review today-closed 2']);
    });
    await closeFixtureYear(tx, w.fyId);
    expect(await verdicts(tx, w, [old])).toEqual(['review today-closed 2']);
    const run = await runRepairInTx(script(w), { mode: 'apply', now: NOW, approved }, tx);
    expect(run.matches.map((m) => m.status)).toEqual(['changed-since-plan']);
    expect((await balances(tx, w)).deposits).toEqual([]);
  }, { clean: false }), 180_000);

  it.each<[Side]>([['CUSTOMER'], ['VENDOR']])('(f) %s: undo takes back the deposit, the journal and the balances, and its approval is spent', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, { side });
    await assertUndoRestores(script(w), { now: NOW, decisions: {} }, tx, () => balances(tx, w, side));
    expect((await depositsOf(tx, old)).map((p) => p.status)).toEqual(['Cancelled']);
    expect((await repairJournal(tx, old)).status).toBe('Cancelled');
    expect(await reported(tx, old)).toEqual([['unallocated-remainder', '2000000.00']]);
    // A new approval may repair it again, with a journal of its own.
    await repair(tx, w);
    expect(await balances(tx, w, side)).toMatchObject({ control: '0.00', deposits: ['2000000.00'] });
  }), 180_000);

  it('(f) the undo is refused once the deposit was applied or refunded, or its period is closed', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w);
    const { runId } = await repair(tx, w);
    const [deposit] = await depositsOf(tx, old);
    await trial(tx, async () => {
      const next = await salesInvoice(tx, w, { day: `${Y}-09-01`, amount: 5 * JT });
      await applyDepositInTx(tx, { side: 'CUSTOMER', depositId: deposit.id, invoiceId: next.id, amount: '1000000.00', date: `${Y}-09-15`, userId: w.userId });
      await expect(undoRun(tx, w, runId)).rejects.toMatchObject({ code: 'CUSTOMER_CREDIT_APPLIED' });
    });
    await trial(tx, async () => {
      await refundDepositInTx(tx, { side: 'CUSTOMER', depositId: deposit.id, date: `${Y}-09-15`, cashAccountId: w.accounts.cash.id, amount: 1 * JT, userId: w.userId });
      await expect(undoRun(tx, w, runId)).rejects.toMatchObject({ code: 'CUSTOMER_CREDIT_REFUNDED' });
    });
    await trial(tx, async () => {
      await closeFixtureYear(tx, w.fyId);
      await expect(undoRun(tx, w, runId)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    });
    expect(await balances(tx, w)).toMatchObject({ control: '0.00', deposits: ['2000000.00'] });
  }), 180_000);

  it('(h) a decision changed after the second dry run is refused; leave touches nothing and is recorded', () => inWorld(async (tx, w) => {
    const [left, moved] = [await overpaid(tx, w), await overpaid(tx, w, { side: 'VENDOR' })];
    const before = await balances(tx, w);
    const approved = await dryRun(tx, w, { [left.key]: 'leave' });
    await expect(runRepairInTx(script(w), { mode: 'apply', now: NOW, approved, decisions: { [left.key]: 'reclass' } }, tx)).rejects.toThrow('Refused');
    expect(await tx.auditLog.count({ where: { entityType: REPAIR_RUN_ENTITY } })).toBe(0);
    await runRepairInTx(script(w), { mode: 'apply', now: NOW, approved }, tx);
    expect(await balances(tx, w)).toEqual(before);
    expect((await balances(tx, w, 'VENDOR')).deposits).toEqual(['2000000.00']);
    const decisions = await loadRepairDecisions(tx, script(w).name);
    expect([left, moved].map((p) => decisions.get(p.key)?.decision)).toEqual(['leave', 'reclass']);
    // It can still be refunded from the payment.
    await refund(tx, w, left, 2 * JT);
  }), 180_000);

  it.each<[Side]>([['CUSTOMER'], ['VENDOR']])('(27) %s: move:<number>=<amount> takes the rest off an open Invoice of the party without a journal, its closed year stays as it was, and undo gives it back', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, { side, day: `${Y}-03-10` });
    const open = await (side === 'CUSTOMER' ? salesInvoice : purchaseInvoice)(tx, w, { day: `${Y}-08-01`, amount: 5 * JT });
    const outstanding = async () => Number((side === 'CUSTOMER' ? await tx.salesInvoice.findUniqueOrThrow({ where: { id: open.id } }) : await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: open.id } })).outstanding);
    await closeFixtureYear(tx, w.oldBook.fyId);
    const before = await balances(tx, w, side);
    // Left alone unless somebody names the Invoice.
    expect(await verdicts(tx, w, [old])).toEqual(['repair open-invoices 2']);
    expect((await repair(tx, w)).runId).toBeTruthy();
    expect(await outstanding()).toBe(5 * JT);
    await expect(dryRun(tx, w, { [old.key]: 'move:TIDAK-ADA=2000000' })).rejects.toThrow('there is no such invoice');

    const journals = await tx.journalEntry.count();
    const run = await assertClosedYearUntouched(tx, [w.oldBook.fyId], () => repair(tx, w, { [old.key]: `move:${open.invoiceNumber}=2000000` }));
    expect(run.outcomes).toEqual([{ key: old.key, status: 'applied' }]);
    expect([await outstanding(), await tx.journalEntry.count()]).toEqual([3 * JT, journals]);
    expect(await balances(tx, w, side)).toEqual({ ...before, agingDifference: '0.00' });
    expect(await tx.paymentRestDecision.findMany({ where: { paymentId: old.paymentId } })).toMatchObject([{ decision: 'move', targetInvoiceId: open.id, repairRunId: run.runId, cancelledAt: null }]);
    await assertArApClean(tx, [partyOf(w, side)]);

    await undoRun(tx, w, run.runId);
    expect(await outstanding()).toBe(5 * JT);
    expect(await balances(tx, w, side)).toEqual(before);
    expect((await tx.paymentRestDecision.findFirstOrThrow({ where: { paymentId: old.paymentId } })).cancelledAt).not.toBeNull();
    await repair(tx, w, { [old.key]: `move:${open.invoiceNumber}=2000000` });
  }), 180_000);

  it('(27) the approved amount of a move is what moves, whatever the Invoice has open at the apply', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w);
    // The other Invoice keeps the party in debt, so all of the rest may move.
    await salesInvoice(tx, w, { day: `${Y}-08-01`, amount: 5 * JT });
    const open = await salesInvoice(tx, w, { day: `${Y}-08-01`, amount: 3 * JT });
    const pay = (amount: number) => submitPaymentInTx(tx, {
      date: `${Y}-08-02`, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount,
      allocations: [{ invoiceType: 'SalesInvoice', invoiceId: open.id, amount }],
    }, w.userId);
    const outstanding = async () => Number((await tx.salesInvoice.findUniqueOrThrow({ where: { id: open.id } })).outstanding);
    const move = (amount: string) => ({ [old.key]: `move:${open.invoiceNumber}${amount}` });
    const { payment: paid } = await pay(2 * JT);
    // Without an amount, or with more than fits, nothing can be approved.
    for (const amount of ['', '=0', '=1.000.000']) await expect(dryRun(tx, w, move(amount))).rejects.toThrow(`move:${open.invoiceNumber}=1000000.00`);
    await expect(dryRun(tx, w, move('=1500000'))).rejects.toThrow('the invoice has only 1000000.00 open');
    const approved = await dryRun(tx, w, move('=1000000'));
    expect(approved.effective).toMatchObject([{ item: { decision: `move:${open.invoiceNumber}=1000000` }, lines: [] }]);
    const apply = () => runRepairInTx(script(w), { mode: 'apply', now: NOW, approved }, tx);

    await trial(tx, async () => {
      await cancelPaymentInTx(tx, paid.id, cancelTrail(w.userId, 'uji'));
      expect((await apply()).outcomes).toEqual([{ key: old.key, status: 'applied' }]);
      expect(await outstanding()).toBe(2 * JT);
      expect(Number((await tx.paymentRestDecision.findFirstOrThrow({ where: { paymentId: old.paymentId } })).amount)).toBe(1 * JT);
    });
    for (const amount of [0.5 * JT, 1 * JT]) {
      await trial(tx, async () => {
        await pay(amount);
        expect((await apply()).outcomes).toEqual([{ key: old.key, status: 'changed-since-plan' }]);
        expect(await outstanding()).toBe(1 * JT - amount);
        expect(await tx.paymentRestDecision.count({ where: { paymentId: old.paymentId } })).toBe(0);
      });
    }
  }, { clean: false }), 180_000);

  it('(27) two moves to one Invoice count together, in the list and at the apply', () => inWorld(async (tx, w) => {
    const [first, second] = [await overpaid(tx, w), await overpaid(tx, w, { day: `${Y}-07-20` })];
    await salesInvoice(tx, w, { day: `${Y}-08-01`, amount: 9 * JT });
    const open = await salesInvoice(tx, w, { day: `${Y}-08-01`, amount: 6 * JT });
    const number = open.invoiceNumber;
    const outstanding = async () => Number((await tx.salesInvoice.findUniqueOrThrow({ where: { id: open.id } })).outstanding);
    const { payment } = await submitPaymentInTx(tx, {
      date: `${Y}-08-02`, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount: 3 * JT,
      allocations: [{ invoiceType: 'SalesInvoice', invoiceId: open.id, amount: 3 * JT }],
    }, w.userId);
    await expect(dryRun(tx, w, { [first.key]: `move:${number}=2000000`, [second.key]: `move:${number}=2000000` })).rejects.toThrow('the invoice has only 1000000.00 open');
    const approved = await dryRun(tx, w, { [first.key]: `move:${number}=2000000`, [second.key]: `move:${number}=1000000` });
    await trial(tx, async () => {
      await submitPaymentInTx(tx, {
        date: `${Y}-08-03`, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount: 1 * JT,
        allocations: [{ invoiceType: 'SalesInvoice', invoiceId: open.id, amount: 1 * JT }],
      }, w.userId);
      const { outcomes } = await runRepairInTx(script(w), { mode: 'apply', now: NOW, approved }, tx);
      expect(outcomes.map((o) => o.status).sort()).toEqual(['applied', 'changed-since-plan']);
    });
    await cancelPaymentInTx(tx, payment.id, cancelTrail(w.userId, 'uji'));
    const run = await runRepairInTx(script(w), { mode: 'apply', now: NOW, approved }, tx);
    expect(run.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
    expect(await outstanding()).toBe(3 * JT);
  }, { clean: false }), 180_000);

  it('a payment whose rest a moved amount of another one used cannot be cancelled before the undo of the run', () => inWorld(async (tx, w) => {
    const [older, younger] = [await overpaid(tx, w), await overpaid(tx, w, { day: `${Y}-07-20` })];
    await manual(tx, w, w.ar, w.accounts.cash.id, 2 * JT, 'CASH_BOOK');
    const open = await salesInvoice(tx, w, { day: `${Y}-08-02`, amount: 5 * JT });
    const { runId } = await repair(tx, w, { [older.key]: `move:${open.invoiceNumber}=2000000` });
    const actor = await createCapUser(tx, ['doc.cancel']);
    const refused = await cancelByRoute(actor, younger);
    expect([refused.status, refused.body.code]).toEqual([400, 'PAYMENT_HAS_REST_DECISION']);
    expect(refused.body.error).toContain('meng-undo run');
    await undoRun(tx, w, runId);
    expect((await cancelByRoute(actor, younger)).status).toBe(200);
  }, { clean: false }), 180_000);

  it('(27) what somebody decided on the screen drops out of an approved plan', () => inWorld(async (tx, w) => {
    const [left, partly] = [await overpaid(tx, w), await overpaid(tx, w, { side: 'VENDOR' })];
    const approved = await dryRun(tx, w);
    const decide = (p: Overpaid, body: object) => tx.paymentRestDecision.create({ data: { paymentId: p.paymentId, decidedBy: w.userId, decidedAt: NOW, decision: 'leave', reason: 'uji', amount: 2 * JT, ...body } });
    await decide(left, {});
    await decide(partly, { amount: 0.5 * JT });
    const run = await runRepairInTx(script(w), { mode: 'apply', now: NOW, approved }, tx);
    expect(run.matches.map((m) => m.status)).toEqual(['changed-since-plan', 'changed-since-plan']);
    expect(await verdicts(tx, w, [left, partly])).toEqual(['handled-elsewhere left-by-decision 0', 'repair overpaid 1.5']);
  }, { clean: false }), 180_000);

  it('a refund of the payment lowers its rest; refunded in full it is handled elsewhere', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w);
    await trial(tx, async () => { await refund(tx, w, old, 0.5 * JT); expect(await verdicts(tx, w, [old])).toEqual(['repair overpaid 1.5']); });
    await refund(tx, w, old, 2 * JT);
    expect(await verdicts(tx, w, [old])).toEqual(['handled-elsewhere refunded 0']);
    expect((await repair(tx, w)).outcomes).toEqual([]);
  }), 180_000);

  it('(i) a party whose ledger does not show the money is left to a person', () => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w);
    const variants: [string, () => Promise<unknown>][] = [
      // The payment may have settled the opening balance.
      ['review opening-unused 2', () => tx.party.update({ where: { id: w.customerA.id }, data: { openingReceivable: 1 * JT, openingOutstanding: 1 * JT } })],
      // Another credit on the receivable hides the correction from the balance.
      ['review corrected-before 2', async () => { await manual(tx, w, w.ar, w.accounts.customerDeposit.id, 2 * JT); await manual(tx, w, w.sales, w.ar, 5 * JT, null); }],
      ['review corrected-before 2', async () => { await manual(tx, w, w.ar, w.accounts.customerDeposit.id, 2 * JT, null); await manual(tx, w, w.sales, w.ar, 5 * JT, null); }],
      // Paid back by hand: another credit of the party must not hide it, whatever the journal is called.
      ...(['MANUAL', 'CASH_BOOK', null] as const).map((source): [string, () => Promise<unknown>] => (
        ['review corrected-before 2', async () => { await manual(tx, w, w.ar, w.accounts.cash.id, 2 * JT, source); await manual(tx, w, w.accounts.cash.id, w.ar, 5 * JT, source); }])),
      // The credit is hidden by an open Invoice, which can take the money.
      ['repair open-invoices 2', () => salesInvoice(tx, w, { day: `${Y}-08-01`, amount: 3 * JT })],
      // The ledger follows the documents: moving the rest would part them.
      ['review subledger-agrees 2', () => tx.party.update({ where: { id: w.customerA.id }, data: { openingReceivable: -2 * JT, openingOutstanding: -2 * JT } })],
      ['review journal-missing 2', () => tx.journalEntry.update({ where: { id: old.journalId }, data: { status: 'Cancelled' } })],
      ['review journal-differs 2', () => tx.journalItem.updateMany({ where: { journalEntryId: old.journalId, accountId: w.ar }, data: { credit: 8 * JT } })],
      ['review refund-unsourced 2', async () => { const { payment } = await refund(tx, w, old, 1 * JT); await tx.payment.update({ where: { id: payment.id }, data: { sourcePaymentId: null } }); }],
      ['review posting-refused 2', () => tx.account.update({ where: { id: w.accounts.customerDeposit.id }, data: { isActive: false } })],
      ['review after-today 2', () => tx.payment.update({ where: { id: old.paymentId }, data: { date: new Date(`${Y}-10-01`) } })],
      ['repair overpaid 2', async () => undefined],
      // The receivable moved to another account since: the credit on the former one still counts.
      ['repair overpaid 2', async () => {
        const next = await tx.account.create({ data: { name: 'IT-S1 AR baru', accountNumber: 'IT-S1-AR', accountType: 'ASSET', rootType: 'ASSET' } });
        await tx.systemAccountMapping.updateMany({ where: { role: 'AR' }, data: { accountId: next.id } });
        await tx.systemAccountRoleMove.create({ data: { role: 'AR', fromAccountId: w.ar, toAccountId: next.id, movedBy: w.userId } });
      }],
    ];
    for (const [expected, change] of variants) await trial(tx, async () => { await change(); expect(await verdicts(tx, w, [old]), expected).toEqual([expected]); });
    await trial(tx, async () => {
      await manual(tx, w, w.ar, w.accounts.customerDeposit.id, 2 * JT);
      const before = await balances(tx, w);
      expect((await repair(tx, w)).outcomes).toEqual([]);
      expect(await balances(tx, w)).toEqual(before);
    });
  }, { clean: false }), 180_000);

  it.each<[Side]>([['CUSTOMER'], ['VENDOR']])('(i) %s: an opening balance that an old payment used up without a row is not an overpayment', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, { side, paid: 13 * JT });
    const party = { where: { id: partyOf(w, side) } };
    const column = side === 'CUSTOMER' ? 'openingReceivable' : 'openingPayable';
    const variants: [string, () => Promise<unknown>][] = [
      // The opening of Rp 5 jt was imported without a party, or only typed into the party.
      ['review partyless-balance 5', () => onControl(tx, w, side, 5 * JT, { ...OPENING, party: false })],
      ['review opening-untraced 5', () => answeredWithOpening(tx, w, old, 5 * JT)],
      ['review opening-untraced 5', () => tx.auditLog.create({ data: { userId: w.userId, action: 'UPDATE', entityType: 'parties', entityId: partyOf(w, side), oldValues: { openingOutstanding: '5000000' } } })],
      ['review opening-untraced 5', () => tx.party.update({ ...party, data: { [column]: 5 * JT } })],
      // Given to the party by hand since (runbook R6a). With a trace, nothing says that the journal is that opening.
      ['review corrected-before 5', () => onControl(tx, w, side, 5 * JT, { sourceType: 'MANUAL' })],
      ['review opening-untraced 5', async () => { await answeredWithOpening(tx, w, old, 5 * JT); await onControl(tx, w, side, 5 * JT, { sourceType: 'MANUAL' }); }],
      // An opening of Rp 3 jt that the ledger holds under the party: Rp 2 jt was too much, also next to another credit.
      ['repair overpaid 2', () => onControl(tx, w, side, 3 * JT, OPENING)],
      ['repair overpaid 2', async () => { await onControl(tx, w, side, 3 * JT, OPENING); await onControl(tx, w, side, -4 * JT); }],
      // A balance without a party on the other side of the account is no opening.
      ['repair overpaid 5', () => onControl(tx, w, side, -5 * JT, { party: false })],
      // Such a balance hides an opening without a party, until a journal gives that opening to its party.
      ['repair partyless-offset 5', async () => { await onControl(tx, w, side, 5 * JT, { ...OPENING, party: false }); await onControl(tx, w, side, -5 * JT, { party: false }); }],
      ['repair overpaid 2', async () => {
        await onControl(tx, w, side, 3 * JT, { ...OPENING, party: false });
        await onControl(tx, w, side, -5 * JT, { party: false });
        await onControl(tx, w, side, 3 * JT, { sourceType: 'MANUAL', counter: side === 'CUSTOMER' ? w.ar : w.ap });
      }],
    ];
    for (const [expected, change] of variants) await trial(tx, async () => { await change(); expect(await verdicts(tx, w, [old]), expected).toEqual([expected]); });
    await trial(tx, async () => {
      // Left alone unless the accountant says that the opening was not of this party.
      await onControl(tx, w, side, 5 * JT, { ...OPENING, party: false });
      await onControl(tx, w, side, -5 * JT, { party: false });
      const [row] = (await dryRun(tx, w)).plan.rows;
      expect(row.choices).toEqual(['leave', 'reclass', 'move:']);
      expect(row.detail).toMatchObject({ balance_without_party: '0.00', balance_without_party_gross: '5000000.00' });
      await trial(tx, async () => { await repair(tx, w); expect((await balances(tx, w, side)).deposits).toEqual([]); });
      await repair(tx, w, { [old.key]: 'reclass' });
      expect((await balances(tx, w, side)).deposits).toEqual(['5000000.00']);
    });
    await onControl(tx, w, side, 5 * JT, { ...OPENING, party: false });
    expect((await dryRun(tx, w)).plan.rows[0].detail).toMatchObject({ balance_without_party: '5000000.00', opening_untraced: '0.00' });
    expect((await repair(tx, w)).outcomes).toEqual([]);
    expect((await balances(tx, w, side)).deposits).toEqual([]);
  }, { clean: false }), 180_000);

  it.each<[Side]>([['CUSTOMER'], ['VENDOR']])('(i) %s: a refund by hand does not stand for an opening that went without a row', (side) => inWorld(async (tx, w) => {
    // Rp 12 jt paid Rp 8 jt billed and Rp 2 jt of opening; the other Rp 2 jt went back by hand.
    const old = await overpaid(tx, w, { side, paid: 12 * JT });
    await answeredWithOpening(tx, w, old, 2 * JT);
    for (const sourceType of ['CASH_BOOK', 'MANUAL', null] as const) await trial(tx, async () => {
      await onControl(tx, w, side, 2 * JT, { sourceType, counter: w.accounts.cash.id });
      expect(await verdicts(tx, w, [old]), String(sourceType)).toEqual(['review opening-untraced 4']);
    });
  }, { clean: false }), 180_000);

  it.each<[Side]>([['CUSTOMER'], ['VENDOR']])('(i) %s of type Both: an opening on the other side does not explain one that went without a row', (side) => inWorld(async (tx, w) => {
    const old = await overpaid(tx, w, { side, paid: 13 * JT });
    const partyId = partyOf(w, side);
    const [other, column] = side === 'CUSTOMER' ? (['VENDOR', 'openingPayable'] as const) : (['CUSTOMER', 'openingReceivable'] as const);
    await tx.party.update({ where: { id: partyId }, data: { partyType: 'Both', [column]: 5 * JT, openingOutstanding: 5 * JT } });
    await onControl(tx, w, other, 5 * JT, { partyId, narration: side === 'CUSTOMER' ? 'Saldo awal hutang: uji' : OPENING.narration });
    // An audit row with the side columns says whose opening it was.
    await tx.auditLog.create({ data: { userId: w.userId, action: 'UPDATE', entityType: 'parties', entityId: partyId, newValues: { openingOutstanding: '5000000', [column]: '5000000' } } });
    expect(await verdicts(tx, w, [old])).toEqual(['repair overpaid 5']);
    // One from before those columns does not.
    await answeredWithOpening(tx, w, old, 5 * JT);
    expect(await verdicts(tx, w, [old])).toEqual(['review opening-untraced 5']);
  }, { clean: false }), 180_000);

  it.each<[Side, 'MANUAL' | null]>([['CUSTOMER', null], ['VENDOR', null], ['CUSTOMER', 'MANUAL'], ['VENDOR', 'MANUAL']])('%s: a payment whose rest went into the deposit of an older one cannot be cancelled either (opening journal: %s)', (side, sourceType) => inWorld(async (tx, w) => {
    // The older payment settled an opening of Rp 5 jt without a row, the younger one was Rp 2 jt too much. The subledger follows a MANUAL journal (runbook R6a).
    await onControl(tx, w, side, 5 * JT, sourceType ? { sourceType } : OPENING);
    const { paymentId } = await overpaidPayment(tx, w.book, {
      type: side === 'CUSTOMER' ? 'Receive' : 'Pay', partyId: partyOf(w, side), accountId: w.accounts.cash.id, controlAccountId: side === 'CUSTOMER' ? w.ar : w.ap, day: `${Y}-07-05`, amount: 5 * JT,
    });
    const younger = await overpaid(tx, w, { side });
    const older: Overpaid = { ...younger, paymentId, key: paymentKey(paymentId) };
    expect(await verdicts(tx, w, [older, younger])).toEqual(['repair overpaid 2', 'review budget-spent 2']);
    const actor = await createCapUser(tx, ['doc.cancel']);
    const { runId } = await repair(tx, w);
    const refused = await cancelByRoute(actor, younger);
    expect([refused.status, refused.body.code]).toEqual([400, 'PAYMENT_HAS_REPAIR_CREDIT']);
    for (const named of [(await repairJournal(tx, older)).entryNumber, (await tx.payment.findUniqueOrThrow({ where: { id: paymentId } })).paymentNumber]) expect(refused.body.error).toContain(named);
    await undoRun(tx, w, runId);
    expect((await cancelByRoute(actor, younger)).status).toBe(200);
    expect(await balances(tx, w, side)).toEqual({ control: '8000000.00', deposit: '0.00', agingDifference: sourceType ? '-5000000.00' : '0.00', deposits: [], counter: '0.00' });
  }, { clean: sourceType === null }), 180_000);

  it('a payment left as it is still has its own rest, so its cancel goes through beside the deposit of another one', () => inWorld(async (tx, w) => {
    const [moved, left] = [await overpaid(tx, w), await overpaid(tx, w, { day: `${Y}-07-20`, paid: 11 * JT })];
    await repair(tx, w, { [left.key]: 'leave' });
    expect((await cancelByRoute(await createCapUser(tx, ['doc.cancel']), left)).status).toBe(200);
    expect(await balances(tx, w)).toEqual({ control: '8000000.00', deposit: '2000000.00', agingDifference: '0.00', deposits: ['2000000.00'], counter: '2000000.00' });
    expect((await depositsOf(tx, moved)).map((p) => p.status)).toEqual(['Submitted']);
  }), 180_000);

  it('the payment cannot be cancelled while its overpayment is a repair deposit; after the undo it can, and the subledgers agree', () => inWorld(async (tx, w) => {
    const [customer, supplier] = [await overpaid(tx, w), await overpaid(tx, w, { side: 'VENDOR' })];
    const actor = await createCapUser(tx, ['doc.cancel']);
    const { runId } = await repair(tx, w);
    for (const old of [customer, supplier]) {
      const refused = await cancelByRoute(actor, old);
      expect([refused.status, refused.body.code]).toEqual([400, 'PAYMENT_HAS_REPAIR_CREDIT']);
      expect(refused.body.error).toContain((await repairJournal(tx, old)).entryNumber);
      // The cancel of a payment request calls the service.
      await expect(inSavepoint(tx, () => cancelPaymentInTx(tx, old.paymentId, cancelTrail(w.userId, 'uji')))).rejects.toMatchObject({ code: 'PAYMENT_HAS_REPAIR_CREDIT' });
    }
    expect(await balances(tx, w)).toMatchObject({ control: '0.00', deposits: ['2000000.00'] });
    await undoRun(tx, w, runId);
    for (const old of [customer, supplier]) expect((await cancelByRoute(actor, old)).status).toBe(200);
    expect(await balances(tx, w)).toEqual({ control: '8000000.00', deposit: '0.00', agingDifference: '0.00', deposits: [], counter: '0.00' });
    expect(await balances(tx, w, 'VENDOR')).toEqual({ control: '8000000.00', deposit: '0.00', agingDifference: '0.00', deposits: [], counter: '0.00' });
  }), 180_000);
});
