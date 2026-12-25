/**
 * Ledger rows rebuilt from the journal lines (plan step 11, PR-11.L2), fixture year 2505; the second year,
 * closed by most tests that use it, is 2528 (reserve of plan §6.3). Old data is written with raw SQL inside
 * a rollback transaction and the plan is limited to the fixture's journals. Letters are those of plan §1 rule 9.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { aleResyncScript } from '../../scripts/repair/e11-ale-resync';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { findAleJournalMismatches } from '../../services/ledger/aleSyncCheck';
import { findArSubledgerDiffs } from '../../services/ledger/arSubledgerCheck';
import { findUnbalancedAleGroups } from '../../services/ledger/ledgerAudit/sections/aleGroups';
import { findApprovedRuns } from '../../services/repair/repairApproval';
import { loadRun, loadRunItems } from '../../services/repair/repairAudit';
import { postRepairJournal } from '../../services/repair/repairJournal';
import type { RepairPlanRow } from '../../services/repair/repairPlan';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { recalcPartyOutstanding } from '../../utils/accountBalance';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertRegistersMatchGl, createRegisterWorld, depositGuarantee, mapRegisterRole, paidAdvance, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';
import { closeFixtureYear, insertRow, legacyJournal, legacyLedger, type LegacyBook, type LegacyJournalInput } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx,
} from '../helpers/repairRun';
import { assertReportsAgree, leaf, type ReportLine } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2505;
const OTHER = 2528;
const NOW = new Date(`${Y}-06-15T03:00:00Z`);
const day = (md: string) => `${Y}-${md}`;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`.toUpperCase();

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

interface World extends RegisterWorld {
  book: LegacyBook;
  other: FiscalYear;
  otherBook: LegacyBook;
}

/** The register world with AR and AP on its own leaves, and the year 2528. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, Y);
      await mapRegisterRole(tx, 'AR', base.accounts.receivable.id);
      await mapRegisterRole(tx, 'AP', base.accounts.payable.id);
      const other = await createFiscalYear(tx, { year: OTHER });
      const { userId } = base;
      await fn(tx, { ...base, other, book: { fyId: base.fy.id, userId }, otherBook: { fyId: other.id, userId } });
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

const script = (...journalIds: string[]) => aleResyncScript({ scope: { journalIds }, clock: () => NOW });
const dryRun = (tx: Tx, ids: string[], decisions?: Record<string, string>) => runRepairInTx(script(...ids), { mode: 'dry-run', now: NOW, decisions }, tx);
const applyAll = async (tx: Tx, ids: string[], decisions?: Record<string, string>) =>
  runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved: await dryRun(tx, ids, decisions) }, tx);
const key = (id: string) => `JE-${id}`;
const verdict = (r: RepairPlanRow) => `${r.cls} ${r.cause}`;
const verdicts = async (tx: Tx, ...ids: string[]) => {
  const { plan } = await dryRun(tx, ids);
  return ids.map((id) => verdict(plan.rows.find((r) => r.key === key(id))!));
};
const impactText = (impact: readonly { role: string; before: { toFixed(n: number): string }; after: { toFixed(n: number): string } }[] | undefined) =>
  (impact ?? []).map((i) => `${i.role} ${i.before.toFixed(2)} -> ${i.after.toFixed(2)}`);
const mismatches = async (tx: Tx, ...journalIds: string[]) => (await findAleJournalMismatches(tx, { journalIds })).total;

/** Account, party, debit, credit and year of the journal's active ledger rows. */
const active = async (tx: Tx, id: string) => (await tx.accountingLedgerEntry.findMany({ where: { referenceId: id, isCancelled: false } }))
  .map((r) => [r.accountId, r.partyId, r.debit.toFixed(2), r.credit.toFixed(2), r.fiscalYearId].join(' ')).sort();
const rowsOf = (book: LegacyBook, lines: readonly ReportLine[]) =>
  lines.map((l) => [l.accountId, l.partyId ?? null, Number(l.debit ?? 0).toFixed(2), Number(l.credit ?? 0).toFixed(2), book.fyId].join(' ')).sort();

const sale = (w: World, amount: number, partyId: string | null = w.customer.id): ReportLine[] => [
  { accountId: w.accounts.receivable.id, debit: amount, partyId }, { accountId: w.accounts.revenue.id, credit: amount },
];
const expenseOf = (w: World, amount: number, counter: string): ReportLine[] => [{ accountId: w.accounts.expense.id, debit: amount }, { accountId: counter, credit: amount }];

/** A sales invoice and its submitted journal JV-<number>; without `ledgerLines` the journal has no ledger rows. */
async function saleJournal(tx: Tx, w: World, over: Partial<LegacyJournalInput> & { amount?: number; invoice?: 'Cancelled' | 'Submitted'; book?: LegacyBook } = {}) {
  const { amount = 100, invoice = 'Submitted', book = w.book, ...input } = over;
  const on = input.day ?? day('03-10');
  const number = `SI-LAMA-${tag()}`;
  const invoiceId = await insertRow(tx, 'sales_invoices', {
    status: invoice, updated_at: 'now', invoice_number: number, date: on, party_id: w.customer.id, grand_total: amount, outstanding: amount,
    fiscal_year_id: book.fyId, created_by: book.userId,
  });
  return { invoiceId, ...await legacyJournal(tx, book, { day: on, entryNumber: `JV-${number}`, lines: sale(w, amount), ledgerLines: [], ...input }) };
}

/** A journal without a document. */
async function manualJournal(tx: Tx, w: World, lines: ReportLine[], ledgerLines: ReportLine[] = [], { on = day('03-12'), book = w.book } = {}) {
  const journal = await legacyJournal(tx, book, { day: on, lines, ledgerLines });
  await tx.$executeRaw`UPDATE journal_entries SET source_type = 'MANUAL' WHERE id = ${journal.id}`;
  return journal;
}

/** The active ledger rows of the journals and the stored balances the resync moves. */
const snapshot = (tx: Tx, w: World, ids: string[]) => async () => ({
  ledger: await tx.accountingLedgerEntry.findMany({ where: { referenceId: { in: ids }, isCancelled: false }, orderBy: { id: 'asc' } }),
  balances: await tx.account.findMany({ where: { id: { in: Object.values(w.accounts).map((a) => a.id) } }, orderBy: { id: 'asc' }, select: { id: true, balance: true } }),
  parties: await tx.party.findMany({ where: { id: { in: [w.customer.id, w.supplier.id] } }, orderBy: { id: 'asc' }, select: { id: true, outstandingAmount: true, receivableOutstanding: true } }),
});
const owed = async (tx: Tx, partyId: string) => {
  const p = await tx.party.findUniqueOrThrow({ where: { id: partyId } });
  return [p.receivableOutstanding.toFixed(2), p.outstandingAmount.toFixed(2)];
};
const balanceOf = async (tx: Tx, accountId: string) => (await tx.account.findUniqueOrThrow({ where: { id: accountId } })).balance;
const numberOf = async (tx: Tx, accountId: string) => (await tx.account.findUniqueOrThrow({ where: { id: accountId } })).accountNumber;

d('e11-ale-resync', () => {
  it('(a) (b) (g) writes the ledger rows of a journal without any, equal to its lines, and every report agrees', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await saleJournal(tx, w);
      expect(await mismatches(tx, id)).toBe(1);
      await expect(assertArApClean(tx, [w.customer.id])).rejects.toThrow();

      const approved = await assertDryRunWritesNothing(script(id), { now: NOW }, tx);
      const [row] = approved.plan.rows;
      expect([verdict(row), row.amount?.toFixed(2), impactText(row.impact)]).toEqual(['repair no-ledger', '200.00', ['AR -100.00 -> 0.00']]);
      expect(row.detail).toMatchObject({ ledger: null, ledger_years: null, note: null, source: expect.stringMatching(/^SalesInvoice SI-LAMA-\S+ Submitted$/) });
      expect(approved.effective[0].lines.map((l) => [l.rootType, l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual([['ASSET', '100.00', '0.00'], ['REVENUE', '0.00', '100.00']]);
      expect(approved.corrections).toEqual([]);

      const [receivable, revenue] = [await balanceOf(tx, w.accounts.receivable.id), await balanceOf(tx, w.accounts.revenue.id)];
      const run = await assertImpactNotWorse(tx, { partyIds: [w.customer.id] }, () => runRepairInTx(script(id), { mode: 'apply', now: NOW, approved }, tx));
      expect(run.outcomes).toEqual([{ key: key(id), status: 'applied' }]);
      expect(await active(tx, id)).toEqual(rowsOf(w.book, sale(w, 100)));
      expect(await mismatches(tx, id)).toBe(0);
      expect(await findUnbalancedAleGroups(tx, { journalIds: [id] })).toEqual([]);
      expect((await balanceOf(tx, w.accounts.receivable.id)).minus(receivable).toFixed(2)).toBe('100.00');
      expect((await balanceOf(tx, w.accounts.revenue.id)).minus(revenue).toFixed(2)).toBe('100.00');
      await assertArApClean(tx, [w.customer.id]);
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties: [w.customer.id] });
      const [item] = await loadRunItems(tx, (await loadRun(tx, run.runId))!);
      expect(item).toMatchObject({ action: 'resync-ale', entityType: 'JournalEntry', entityId: id, undo: { kind: 'cancel-ale', ids: [expect.any(String), expect.any(String)], reactivate: [] } });
    });
  });

  it('(b) ledger rows of 90 against lines of 100 become 100, also when they were stamped with another open year', async () => {
    await inWorld(async (tx, w) => {
      const { id, ledgerIds } = await saleJournal(tx, w, { ledgerLines: sale(w, 90) });
      const stamped = await saleJournal(tx, w, { ledgerLines: sale(w, 90), ledgerFyIds: [w.other.id, w.other.id] });
      const before = await balanceOf(tx, w.accounts.receivable.id);
      expect(await verdicts(tx, id, stamped.id)).toEqual(['repair amount-differs', 'repair amount-differs']);
      await applyAll(tx, [id, stamped.id]);
      expect(await active(tx, id)).toEqual(rowsOf(w.book, sale(w, 100)));
      expect(await active(tx, stamped.id)).toEqual(rowsOf(w.book, sale(w, 100)));
      expect(await tx.accountingLedgerEntry.count({ where: { id: { in: ledgerIds }, isCancelled: true } })).toBe(2);
      expect((await balanceOf(tx, w.accounts.receivable.id)).minus(before).toFixed(2)).toBe('20.00');
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('a line without a party keeps the one party of the ledger rows; several, or one on only some rows, wait for a person', async () => {
    await inWorld(async (tx, w) => {
      const kept = await saleJournal(tx, w, { lines: sale(w, 100, null), ledgerLines: sale(w, 90) });
      const mixed = await saleJournal(tx, w, { lines: sale(w, 100, null), ledgerLines: [...sale(w, 60), ...sale(w, 30, null)] });
      const none = await saleJournal(tx, w, { lines: sale(w, 100, null) });
      expect(await verdicts(tx, kept.id, mixed.id, none.id)).toEqual(['repair amount-differs', 'review party-unclear', 'review impact-worse']);
      await applyAll(tx, [kept.id]);
      expect(await active(tx, kept.id)).toEqual(rowsOf(w.book, sale(w, 100)));
    });
  });

  it('(g) (h) a payment request journal gets ledger rows without a party, once its cash rows are decided', async () => {
    await inWorld(async (tx, w) => {
      const before = await registerDifferences(tx, day('06-15'), ['advances']);
      const { journal } = await paidAdvance(tx, w, { day: day('03-05'), amount: 50 });
      const posted = await active(tx, journal.id);
      await tx.$executeRaw`UPDATE journal_entry_accounts SET party_id = ${w.supplier.id} WHERE journal_entry_id = ${journal.id}`;
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = true WHERE reference_id = ${journal.id}`;

      const first = await dryRun(tx, [journal.id]);
      expect([verdict(first.plan.rows[0]), first.plan.rows[0].choices, first.manifest.approvalHash]).toEqual(['review cash-lines', ['skip', 'apply'], null]);
      expect(impactText(first.plan.rows[0].impact)).toEqual(['EMPLOYEE_ADVANCE -50.00 -> 0.00']);
      const skipped = await dryRun(tx, [journal.id], { [key(journal.id)]: 'skip' });
      await expect(runRepairInTx(script(journal.id), { mode: 'apply', now: NOW, approved: skipped, decisions: { [key(journal.id)]: 'apply' } }, tx))
        .rejects.toThrow('the decisions differ');
      await runRepairInTx(script(journal.id), { mode: 'apply', now: NOW, approved: skipped }, tx);
      expect(await active(tx, journal.id)).toEqual([]);

      await applyAll(tx, [journal.id], { [key(journal.id)]: 'apply' });
      expect(await active(tx, journal.id)).toEqual(posted);
      expect(await tx.accountingLedgerEntry.count({ where: { referenceId: journal.id, partyId: { not: null } } })).toBe(0);
      await assertRegistersMatchGl(tx, day('06-15'), { registers: ['advances'], before });
    });
  });

  it('(c) a second dry run and apply change nothing', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await saleJournal(tx, w, { ledgerLines: sale(w, 90) });
      await applyAll(tx, [id]);
      expect((await dryRun(tx, [id])).plan.rows).toEqual([]);
      await assertRepairIdempotent(script(id), { now: NOW }, tx);
    });
  });

  it('(d) skips a journal whose lines or ledger rows changed after the dry run', async () => {
    await inWorld(async (tx, w) => {
      const [ledger, lines, same] = [await saleJournal(tx, w, { ledgerLines: sale(w, 90) }), await saleJournal(tx, w), await saleJournal(tx, w)];
      const ids = [ledger.id, lines.id, same.id];
      const approved = await dryRun(tx, ids);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET debit = debit / 2, credit = credit / 2 WHERE reference_id = ${ledger.id}`;
      await tx.$executeRaw`UPDATE journal_entry_accounts SET debit = debit / 2, credit = credit / 2 WHERE journal_entry_id = ${lines.id}`;
      const { matches } = await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx);
      expect(Object.fromEntries(matches.map((m) => [m.key, m.status]))).toEqual({
        [key(ledger.id)]: 'changed-since-plan', [key(lines.id)]: 'changed-since-plan', [key(same.id)]: 'apply',
      });
      expect([await active(tx, ledger.id), await active(tx, lines.id), await active(tx, same.id)])
        .toEqual([rowsOf(w.book, sale(w, 45)), [], rowsOf(w.book, sale(w, 100))]);
    });
  });

  it('(e) leaves closed years alone, also an open-year journal with one ledger row stamped with a closed year, and proposes the difference', async () => {
    await inWorld(async (tx, w) => {
      const mixed = await saleJournal(tx, w, { ledgerLines: sale(w, 90), ledgerFyIds: [w.other.id, undefined] });
      const split = await saleJournal(tx, w, { ledgerLines: sale(w, 90), ledgerFyIds: [undefined, w.other.id] });
      const old = await saleJournal(tx, w, { day: `${OTHER}-02-01`, book: w.otherBook, amount: 70 });
      const open = await saleJournal(tx, w);
      await closeFixtureYear(tx, w.other.id);
      const ids = [mixed.id, split.id, old.id, open.id];
      const approved = await dryRun(tx, ids);
      expect(await verdicts(tx, ...ids)).toEqual(['closed-year amount-differs', 'closed-year amount-differs', 'closed-year no-ledger', 'repair no-ledger']);

      const retained = (await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber;
      const [receivable, revenue] = [await numberOf(tx, w.accounts.receivable.id), await numberOf(tx, w.accounts.revenue.id)];
      const proposed = (id: string) => approved.corrections.filter((c) => c.key === key(id))
        .map((c) => [c.accountNumber, c.debit.toFixed(2), c.credit.toFixed(2), c.partyCode, c.counter, c.originClosed, c.status]).sort();
      expect(proposed(old.id)).toEqual([[receivable, '70.00', '0.00', w.customer.id, null, true, 'proposed'], [retained, '0.00', '70.00', null, revenue, true, 'proposed']].sort());
      // The income that is missing belongs to the open year, so it keeps its account.
      expect(proposed(mixed.id)).toEqual([[receivable, '10.00', '0.00', w.customer.id, null, false, 'proposed'], [revenue, '0.00', '10.00', null, null, false, 'proposed']].sort());
      expect(proposed(split.id)).toEqual([]);
      expect(approved.plan.rows.find((r) => r.key === key(split.id))?.detail.note).toContain('by hand');

      await assertClosedYearUntouched(tx, [w.other.id], () => runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx));
      expect(await active(tx, open.id)).toEqual(rowsOf(w.book, sale(w, 100)));
    });
  });

  it('(e) (i) a manual journal of a closed year proposes a party adjustment: posted as proposed, ledger and subledger move together', async () => {
    await inWorld(async (tx, w) => {
      await recalcPartyOutstanding(tx, w.customer.id);
      const old = { on: `${OTHER}-02-01`, book: w.otherBook };
      const { id } = await manualJournal(tx, w, sale(w, 100), [], old);
      const partyless = await manualJournal(tx, w, expenseOf(w, 40, w.accounts.capital.id), [], old);
      await closeFixtureYear(tx, w.other.id);
      const { plan, corrections } = await dryRun(tx, [id, partyless.id]);
      expect(impactText(plan.rows.find((r) => r.key === key(id))?.impact)).toEqual(['AR 0.00 -> 0.00']);
      const kinds = (journalId: string) => corrections.filter((c) => c.key === key(journalId)).map((c) => `${c.kind} ${c.status}`);
      expect([kinds(id), kinds(partyless.id)]).toEqual([['party-adjust proposed', 'party-adjust proposed'], ['doc proposed', 'doc proposed']]);

      const accountId = async (accountNumber: string) => (await tx.account.findUniqueOrThrow({ where: { accountNumber } })).id;
      const lines = await Promise.all(corrections.filter((c) => c.key === key(id)).map(async (c) => (
        { accountId: await accountId(c.accountNumber), debit: c.debit, credit: c.credit, partyId: c.partyCode, from: c.from })));
      await postRepairJournal(tx, { script: 'e11-correction-journals' }, {
        kind: 'party-adjust', id: key(id), narration: 'uji', origin: { fiscalYearId: w.other.id, closed: true }, partyAdjust: true, lines, createdBy: w.userId, now: NOW,
      });
      expect(await findArSubledgerDiffs(tx, { partyIds: [w.customer.id] })).toEqual([]);
      expect(await owed(tx, w.customer.id)).toEqual(['100.00', '100.00']);

      const document = await saleJournal(tx, w, { day: old.on, book: old.book });
      expect((await dryRun(tx, [document.id])).corrections.map((c) => c.kind)).toEqual(['doc', 'doc']);
    });
  });

  it('(e) a year closed after the dry run, or a date behind the lock, is not written', async () => {
    await inWorld(async (tx, w) => {
      const late = await saleJournal(tx, w, { day: `${OTHER}-02-01`, book: w.otherBook });
      const locked = await saleJournal(tx, w, { day: day('01-20') });
      const approved = await dryRun(tx, [late.id, locked.id]);
      expect(approved.matches.map((m) => m.status)).toEqual(['apply', 'apply']);
      await closeFixtureYear(tx, w.other.id);
      await tx.$executeRaw`INSERT INTO period_lock (id, lock_date, updated_at) VALUES (1, ${day('01-31')}::date, now()) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      expect(await verdicts(tx, late.id, locked.id)).toEqual(['closed-year no-ledger', 'period-locked no-ledger']);
      const { matches } = await runRepairInTx(script(late.id, locked.id), { mode: 'apply', now: NOW, approved }, tx);
      expect(matches.map((m) => m.status)).toEqual(['changed-since-plan', 'changed-since-plan']);
      expect([await active(tx, late.id), await active(tx, locked.id)]).toEqual([[], []]);
    });
  });

  it('(f) the undo takes the new rows off and the old ones back on, and the old approval cannot be used again', async () => {
    await inWorld(async (tx, w) => {
      const [differs, missing] = [await saleJournal(tx, w, { ledgerLines: sale(w, 90) }), await saleJournal(tx, w)];
      const ids = [differs.id, missing.id];
      await assertUndoRestores(script(...ids), { now: NOW }, tx, snapshot(tx, w, ids));
      expect(await mismatches(tx, ...ids)).toBe(2);
    });
  });

  it('(f) the undo is refused once a new row is matched in a bank reconciliation or its year closed', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await manualJournal(tx, w, expenseOf(w, 25, w.accounts.cash.id));
      const { runId } = await applyAll(tx, [id], { [key(id)]: 'apply' });
      const undo = () => runRepairInTx(script(id), { mode: 'undo', now: NOW, runId }, tx);
      const { id: rowId } = await tx.accountingLedgerEntry.findFirstOrThrow({ where: { referenceId: id, accountId: w.accounts.cash.id } });
      const reconciliationId = await insertRow(tx, 'bank_reconciliations', {
        account_id: w.accounts.cash.id, statement_date: day('03-31'), statement_balance: 0, status: 'Draft', created_by: w.userId, updated_at: 'now',
      });
      const matchId = await insertRow(tx, 'bank_reconciliation_items', { reconciliation_id: reconciliationId, ledger_entry_id: rowId, is_matched: true });
      await expect(undo()).rejects.toThrow('changed-since-repair');
      await tx.bankReconciliationItem.delete({ where: { id: matchId } });
      await tx.$executeRaw`UPDATE fiscal_years SET is_closed = true WHERE id = ${w.fy.id}`;
      await expect(undo()).rejects.toThrow('sudah ditutup');
      await tx.$executeRaw`UPDATE fiscal_years SET is_closed = false WHERE id = ${w.fy.id}`;
      await undo();
      expect(await active(tx, id)).toEqual([]);
    });
  });

  it('(i) a party that would end further from its subledger becomes review, and two resyncs do not overshoot together', async () => {
    await inWorld(async (tx, w) => {
      // A journal of another number already carries the receivable of the first invoice.
      const first = await saleJournal(tx, w);
      await legacyJournal(tx, w.book, { day: day('03-10'), lines: sale(w, 100) });
      expect(await verdicts(tx, first.id)).toEqual(['review impact-worse']);
      const ids = [first.id, (await saleJournal(tx, w)).id].sort();
      // The second one waits for the accountant; left blank it is skipped.
      const approved = await dryRun(tx, ids, {});
      expect(approved.plan.rows.map((r) => [verdict(r), impactText(r.impact)])).toEqual([
        ['repair no-ledger', ['AR -100.00 -> 0.00']], ['review impact-worse', ['AR 0.00 -> 100.00']],
      ]);
      await assertImpactNotWorse(tx, { partyIds: [w.customer.id] }, () => runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx));
      expect([(await active(tx, ids[0])).length, (await active(tx, ids[1])).length]).toEqual([2, 0]);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(h) (i) an invoice and its payment without ledger rows hide each other: the decision on the payment frees the invoice', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await saleJournal(tx, w);
      const number = `PAY-LAMA-${tag()}`;
      const lines = [{ accountId: w.accounts.cash.id, debit: 100 }, { accountId: w.accounts.receivable.id, credit: 100, partyId: w.customer.id }];
      const payment = await legacyJournal(tx, w.book, { day: day('03-20'), entryNumber: `JV-${number}`, lines, ledgerLines: [] });
      await insertRow(tx, 'payments', {
        status: 'Submitted', updated_at: 'now', payment_number: number, date: day('03-20'), payment_type: 'Receive', party_id: w.customer.id,
        account_id: w.accounts.cash.id, amount: 100, journal_entry_id: payment.id, fiscal_year_id: w.fy.id, created_by: w.userId,
      });
      await tx.$executeRaw`UPDATE sales_invoices SET outstanding = 0 WHERE id = ${invoice.invoiceId}`;
      const ids = [invoice.id, payment.id];
      expect(await verdicts(tx, ...ids)).toEqual(['review impact-worse', 'review cash-lines']);
      const approved = await dryRun(tx, ids, { [key(payment.id)]: 'apply' });
      expect(approved.plan.rows.find((r) => r.key === key(payment.id))?.detail.note).toContain('widens the difference');
      expect(impactText(approved.effective[0].impact ?? undefined)).toEqual(['AR 0.00 -> -100.00']);
      await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx);
      expect(await verdicts(tx, invoice.id)).toEqual(['repair no-ledger']);
      await applyAll(tx, ids);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  /** Two cash journals of the customer that hide each other, both decided `apply`. */
  const hiddenPair = async (tx: Tx, w: World) => {
    const cashLine = (side: 'debit' | 'credit') => ({ accountId: w.accounts.cash.id, [side]: 100 });
    const owes = (side: 'debit' | 'credit') => ({ accountId: w.accounts.receivable.id, [side]: 100, partyId: w.customer.id });
    const made: string[] = [];
    for (const lines of [[cashLine('debit'), owes('credit')], [owes('debit'), cashLine('credit')]]) {
      const { id } = await legacyJournal(tx, w.book, { day: day('03-12'), lines, ledgerLines: [] });
      await tx.$executeRaw`UPDATE journal_entries SET source_type = 'OPENING' WHERE id = ${id}`;
      made.push(id);
    }
    return { ids: made, decisions: Object.fromEntries(made.map((id) => [key(id), 'apply'])) };
  };

  it('(d) (h) a run that stopped after its first batch resumes with a cash row that no longer widens the difference', async () => {
    await inWorld(async (tx, w) => {
      const { ids, decisions } = await hiddenPair(tx, w);
      const approved = await dryRun(tx, ids, decisions);
      expect(approved.effective.map((r) => impactText(r.impact ?? undefined)[0].split(' -> ')[1])).toEqual([expect.stringMatching(/^-?100\.00$/), '0.00']);
      const whole = script(...ids);
      let written = 0;
      const dying = {
        ...whole,
        step: { ...whole.step, apply: async (...args: Parameters<typeof whole.step.apply>) => {
          written += 1;
          if (written === 2) throw new Error('proses mati');
          return whole.step.apply(...args);
        } },
      };
      await expect(runRepairInTx(dying, { mode: 'apply', now: NOW, approved, batchSize: 1 }, tx)).rejects.toThrow('proses mati');
      const [{ runId }] = await findApprovedRuns(tx, approved.manifest.approvalHash!);
      // A process that dies writes no end; the helper wrote one.
      await tx.$executeRaw`SELECT set_config('entaris.audit_purge', 'on', true)`;
      await tx.auditLog.deleteMany({ where: { entityId: runId, action: 'REPAIR_RUN_END' } });
      await tx.$executeRaw`SELECT set_config('entaris.audit_purge', '', true)`;

      const { outcomes } = await runRepairInTx(whole, { mode: 'apply', now: NOW, approved, resumeRunId: runId, batchSize: 1 }, tx);
      expect(outcomes.map((o) => o.status)).toEqual(['applied']);
      expect(await mismatches(tx, ...ids)).toBe(0);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(d) (i) a decided cash row that widens the difference only since the dry run is skipped', async () => {
    await inWorld(async (tx, w) => {
      const { ids: [receipt] } = await hiddenPair(tx, w);
      // A receivable without a document: the receipt takes it down.
      const { id: extra } = await legacyJournal(tx, w.book, { day: day('03-10'), lines: sale(w, 100) });
      const approved = await dryRun(tx, [receipt], { [key(receipt)]: 'apply' });
      expect(impactText(approved.plan.rows[0].impact)).toEqual(['AR 100.00 -> 0.00']);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = true WHERE reference_id = ${extra}`;
      const { matches } = await runRepairInTx(script(receipt), { mode: 'apply', now: NOW, approved }, tx);
      expect(matches.map((m) => m.status)).toEqual(['changed-since-plan']);
      expect(await active(tx, receipt)).toEqual([]);
    });
  });

  it('(h) (i) decisions that make a repair row overshoot are refused', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await saleJournal(tx, w);
      const cash = `0-${tag()}`;
      const { id: made } = await legacyJournal(tx, w.book, {
        day: day('03-12'), lines: [{ accountId: w.accounts.receivable.id, debit: 100, partyId: w.customer.id }, { accountId: w.accounts.cash.id, credit: 100 }], ledgerLines: [],
      });
      await tx.$executeRaw`UPDATE journal_entries SET id = ${cash}, source_type = 'OPENING' WHERE id = ${made}`;
      await expect(dryRun(tx, [cash, id], { [key(cash)]: 'apply' })).rejects.toThrow(`decide skip for: ${key(id)}`);
      const { outcomes } = await applyAll(tx, [cash, id], { [key(cash)]: 'apply', [key(id)]: 'skip' });
      expect(outcomes).toEqual([{ key: key(cash), status: 'applied' }]);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(i) a manual journal adjusts its party: ledger and subledger move together, and so does the stored outstanding', async () => {
    await inWorld(async (tx, w) => {
      await recalcPartyOutstanding(tx, w.customer.id);
      const { id } = await manualJournal(tx, w, sale(w, 100));
      const [row] = (await dryRun(tx, [id])).plan.rows;
      expect([verdict(row), impactText(row.impact), await owed(tx, w.customer.id)]).toEqual(['repair no-ledger', ['AR 0.00 -> 0.00'], ['0.00', '0.00']]);
      await assertUndoRestores(script(id), { now: NOW }, tx, snapshot(tx, w, [id]));
      expect(await owed(tx, w.customer.id)).toEqual(['0.00', '0.00']);
      await assertImpactNotWorse(tx, { partyIds: [w.customer.id] }, () => applyAll(tx, [id]));
      expect(await owed(tx, w.customer.id)).toEqual(['100.00', '100.00']);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(f) older drift of the stored outstanding goes with the resync: the plan and the audit row show it, and the undo brings it back', async () => {
    await inWorld(async (tx, w) => {
      const drift = () => tx.party.update({ where: { id: w.customer.id }, data: { receivableOutstanding: 500, outstandingAmount: 500 } });
      const ids = [(await manualJournal(tx, w, sale(w, 100))).id, (await manualJournal(tx, w, sale(w, 100))).id].sort();
      await drift();
      const { name } = await tx.party.findUniqueOrThrow({ where: { id: w.customer.id } });
      expect((await dryRun(tx, ids)).plan.rows.map((r) => r.detail.party_outstanding)).toEqual([
        `${name} receivable 500.00 -> 100.00`, `${name} receivable 100.00 -> 200.00`,
      ]);
      const { runId } = await assertUndoRestores(script(...ids), { now: NOW }, tx, snapshot(tx, w, ids));
      expect(await owed(tx, w.customer.id)).toEqual(['500.00', '500.00']);
      const [first] = await loadRunItems(tx, (await loadRun(tx, runId))!);
      const sides = (amount: string) => ({ [w.customer.id]: { receivable: amount, payable: '0.00', outstanding: amount } });
      expect(first).toMatchObject({ before: { outstanding: sides('500.00') }, after: { outstanding: sides('100.00') } });

      // An invoice since the run has recalculated the party: the undo recalculates as well instead of bringing the drift back.
      const again = await applyAll(tx, ids);
      await insertRow(tx, 'sales_invoices', {
        status: 'Submitted', updated_at: 'now', invoice_number: `SI-LAMA-${tag()}`, date: day('04-01'), party_id: w.customer.id, grand_total: 50, outstanding: 50,
        fiscal_year_id: w.fy.id, created_by: w.userId,
      });
      await recalcPartyOutstanding(tx, w.customer.id);
      await runRepairInTx(script(...ids), { mode: 'undo', now: NOW, runId: again.runId }, tx);
      expect(await owed(tx, w.customer.id)).toEqual(['50.00', '50.00']);
      const undone = await tx.auditLog.findMany({ where: { entityType: 'Party', entityId: w.customer.id, action: 'resync-ale-undo' }, orderBy: { createdAt: 'asc' } });
      expect(undone.map((r) => [r.oldValues, r.newValues])).toEqual([[sides('250.00'), sides('150.00')], [sides('150.00'), sides('50.00')]].map((pair) => pair.map((s) => s[w.customer.id])));
    });
  });

  it('(i) an account that was a bank stays one after it leaves the CASH role; a deposit account named by a credit payment is none', async () => {
    await inWorld(async (tx, w) => {
      const [reconciled, paidFrom, deposit] = [
        await leaf(tx, 'BANK A', 'ASSET', 'CURRENT_ASSET', 'OPERATING'), await leaf(tx, 'BANK B', 'ASSET', 'CURRENT_ASSET', 'OPERATING'),
        await leaf(tx, 'UM', 'ASSET', 'CURRENT_ASSET', 'OPERATING'),
      ];
      await mapRegisterRole(tx, 'VENDOR_DEPOSIT', deposit.id);
      await insertRow(tx, 'bank_reconciliations', {
        account_id: reconciled.id, statement_date: day('02-28'), statement_balance: 0, status: 'Completed', created_by: w.userId, updated_at: 'now',
      });
      for (const account of [paidFrom, deposit]) {
        await insertRow(tx, 'payments', {
          status: 'Submitted', updated_at: 'now', payment_number: `PAY-LAMA-${tag()}`, date: day('02-10'), payment_type: 'VendorDeposit', party_id: w.supplier.id,
          account_id: account.id, amount: 1, fiscal_year_id: w.fy.id, created_by: w.userId,
        });
      }
      const [a, b] = [await manualJournal(tx, w, expenseOf(w, 25, reconciled.id)), await manualJournal(tx, w, expenseOf(w, 25, paidFrom.id))];
      const c = await manualJournal(tx, w, [{ accountId: deposit.id, debit: 25, partyId: w.supplier.id }, { accountId: w.accounts.capital.id, credit: 25 }]);
      const old = await manualJournal(tx, w, expenseOf(w, 25, reconciled.id), [], { on: `${OTHER}-02-01`, book: w.otherBook });
      await closeFixtureYear(tx, w.other.id);
      expect(await verdicts(tx, a.id, b.id, c.id, old.id)).toEqual(['review cash-lines', 'review cash-lines', 'review impact-worse', 'closed-year cash-lines']);
      const { plan, corrections, matches } = await dryRun(tx, [a.id, b.id, old.id], {});
      expect(plan.rows.find((r) => r.key === key(a.id))?.detail.reconciled_until).toBe(day('02-28'));
      expect(matches.map((m) => m.status)).toEqual(['skipped-by-decision', 'skipped-by-decision']);
      expect(corrections.map((l) => [l.key, l.status, l.finding.includes('cash account')])).toEqual([[key(old.id), 'review', true], [key(old.id), 'review', true]]);
    });
  });

  it('(i) (g) a register account: repaired when the rows bring it back to its register, review when they would leave it', async () => {
    await inWorld(async (tx, w) => {
      const before = await registerDifferences(tx, day('06-15'), ['guarantees']);
      const lines = [{ accountId: w.registers.guarantee.id, debit: 50 }, { accountId: w.accounts.capital.id, credit: 50 }];
      const { id } = await manualJournal(tx, w, lines);
      const [row] = (await dryRun(tx, [id])).plan.rows;
      expect([verdict(row), impactText(row.impact)]).toEqual(['review impact-worse', ['PROJECT_GUARANTEE 0.00 -> 50.00']]);

      // A guarantee whose own journal lost its rows: the manual one brings the account back to the register.
      const { journalEntryId } = await depositGuarantee(w, { day: day('03-01'), amount: 50 });
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = true WHERE reference_id = ${String(journalEntryId)}`;
      expect(await verdicts(tx, id)).toEqual(['repair no-ledger']);
      await applyAll(tx, [id]);
      await assertRegistersMatchGl(tx, day('06-15'), { registers: ['guarantees'], before });
    });
  });

  it('(g) an inventory account goes back to its value book', async () => {
    await inWorld(async (tx, w) => {
      const stock = await leaf(tx, 'STOK', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
      const item = await tx.inventoryItem.create({ data: { code: `IT-L2-${tag()}`, name: 'Barang uji', unit: 'kg', accountId: stock.id } });
      const warehouse = await tx.warehouse.create({ data: { code: `IT-L2-${tag()}`, name: `Gudang uji ${tag()}` } });
      await seedStock(tx, { itemId: item.id, warehouseId: warehouse.id, qty: 10, avg: 5, date: day('01-10'), fiscalYearId: w.fy.id, userId: w.userId });
      const { id } = await manualJournal(tx, w, [{ accountId: stock.id, debit: 50 }, { accountId: w.accounts.capital.id, credit: 50 }]);
      expect((await dryRun(tx, [id])).plan.rows[0].detail.inventory_effect).toBe(`${await numberOf(tx, stock.id)} -50.00 -> 0.00`);
      await applyAll(tx, [id]);
      expect((await findInventoryGlDiffs(tx, { accountIds: [stock.id] })).accounts[0]?.difference.toFixed(2) ?? '0.00').toBe('0.00');
      await assertLedgerInvariant(tx, [item.id]);
    });
  });

  it('leaves a journal whose document has ledger rows of its own type, also when they appear after the dry run', async () => {
    await inWorld(async (tx, w) => {
      const { id, invoiceId } = await saleJournal(tx, w);
      const approved = await dryRun(tx, [id]);
      expect(approved.plan.rows.map(verdict)).toEqual(['repair no-ledger']);
      await legacyLedger(tx, w.book, { day: day('03-10'), lines: sale(w, 100), referenceType: 'SalesInvoice', referenceId: invoiceId });
      const { matches } = await runRepairInTx(script(id), { mode: 'apply', now: NOW, approved }, tx);
      expect(matches.map((m) => m.status)).toEqual(['changed-since-plan']);
      const [row] = (await dryRun(tx, [id])).plan.rows;
      expect([verdict(row), row.choices]).toEqual(['review doc-typed-ale', undefined]);
      expect(row.detail.document_ledger).toMatch(/^SalesInvoice .* 2 rows D 100\.00 C 100\.00$/);
      expect(await active(tx, id)).toEqual([]);
    });
  });

  it('leaves what the lines cannot settle, and hands a journal of another year to e11-fiscal-year-retag', async () => {
    await inWorld(async (tx, w) => {
      const unbalanced = await saleJournal(tx, w, { lines: [sale(w, 100)[0], { accountId: w.accounts.revenue.id, credit: 99.99 }], ledgerLines: sale(w, 90) });
      const cancelled = await saleJournal(tx, w, { invoice: 'Cancelled' });
      const unknown = await legacyJournal(tx, w.book, { day: day('03-10'), lines: expenseOf(w, 60, w.accounts.capital.id), ledgerLines: [] });
      const original = await manualJournal(tx, w, expenseOf(w, 60, w.accounts.capital.id));
      const pair = await legacyJournal(tx, w.book, { day: day('03-11'), entryNumber: `${original.entryNumber}-CXL`, lines: expenseOf(w, 60, w.accounts.capital.id), ledgerLines: [] });
      const wrongYear = await saleJournal(tx, w, { book: w.otherBook });
      const matched = await manualJournal(tx, w, expenseOf(w, 25, w.accounts.cash.id), expenseOf(w, 20, w.accounts.cash.id));
      const reconciliationId = await insertRow(tx, 'bank_reconciliations', {
        account_id: w.accounts.cash.id, statement_date: day('03-31'), statement_balance: 0, status: 'Completed', created_by: w.userId, updated_at: 'now',
      });
      await insertRow(tx, 'bank_reconciliation_items', { reconciliation_id: reconciliationId, ledger_entry_id: matched.ledgerIds[1], is_matched: true });
      const ids = [unbalanced.id, cancelled.id, unknown.id, original.id, pair.id, wrongYear.id, matched.id];
      expect(await verdicts(tx, ...ids)).toEqual([
        'review lines-unbalanced', 'review source-inactive', 'review source-unknown', 'review reversal-pair', 'review reversal-pair',
        'handled-elsewhere journal-year-differs', 'review cash-reconciled',
      ]);
      const before = await snapshot(tx, w, ids)();
      const { matches } = await applyAll(tx, ids);
      expect(matches).toEqual([]);
      expect(await snapshot(tx, w, ids)()).toEqual(before);
    });
  });
});
