/**
 * Active ledger rows of cancelled and draft journals (plan step 11, PR-11.L1), fixture year 2504; the
 * closed year is 2529 (reserve of plan §6.3). Old data is written with raw SQL inside a rollback
 * transaction and the plan is limited to the fixture's journals. Letters are those of plan §1 rule 9.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { aleStaleVoidScript } from '../../scripts/repair/e11-ale-stale-void';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { findAleJournalMismatches } from '../../services/ledger/aleSyncCheck';
import { findUnbalancedAleGroups } from '../../services/ledger/ledgerAudit/sections/aleGroups';
import { loadRun, loadRunItems } from '../../services/repair/repairAudit';
import { checkRepairJournal } from '../../services/repair/repairJournal';
import type { RepairPlanRow } from '../../services/repair/repairPlan';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertRegistersMatchGl, createRegisterWorld, depositGuarantee, mapRegisterRole, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';
import { closeFixtureYear, insertRow, legacyJournal, legacyLedger, reversedJournal, type LegacyBook, type LegacyJournalInput } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx,
} from '../helpers/repairRun';
import { assertReportsAgree, leaf, type ReportLine } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2504;
const CLOSED = 2529;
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
  closed: FiscalYear;
  closedBook: LegacyBook;
}

/** The register world with AR and AP on its own leaves, and the year 2529 for the tests to close. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, Y);
      await mapRegisterRole(tx, 'AR', base.accounts.receivable.id);
      await mapRegisterRole(tx, 'AP', base.accounts.payable.id);
      const closed = await createFiscalYear(tx, { year: CLOSED });
      const { userId } = base;
      await fn(tx, { ...base, closed, book: { fyId: base.fy.id, userId }, closedBook: { fyId: closed.id, userId } });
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

const script = (...journalIds: string[]) => aleStaleVoidScript({ scope: { journalIds }, clock: () => NOW });
const dryRun = (tx: Tx, ids: string[], decisions?: Record<string, string>) => runRepairInTx(script(...ids), { mode: 'dry-run', now: NOW, decisions }, tx);
const key = (id: string) => `JE-${id}`;
const verdict = (r: RepairPlanRow) => `${r.cls} ${r.cause}`;
const verdicts = async (tx: Tx, ...ids: string[]) => {
  const { plan } = await dryRun(tx, ids);
  return ids.map((id) => verdict(plan.rows.find((r) => r.key === key(id))!));
};
const activeRows = (tx: Tx, id: string) => tx.accountingLedgerEntry.count({ where: { referenceId: id, isCancelled: false } });
const mismatches = async (tx: Tx, ...journalIds: string[]) => (await findAleJournalMismatches(tx, { journalIds })).total;

const sale = (w: World, amount: number): ReportLine[] => [
  { accountId: w.accounts.receivable.id, debit: amount, partyId: w.customer.id }, { accountId: w.accounts.revenue.id, credit: amount },
];

async function salesInvoice(tx: Tx, book: LegacyBook, w: World, on: string, amount: number, status: 'Cancelled' | 'Submitted') {
  const number = `SI-LAMA-${tag()}`;
  await insertRow(tx, 'sales_invoices', {
    status, updated_at: 'now', invoice_number: number, date: on, party_id: w.customer.id, grand_total: amount, outstanding: amount,
    fiscal_year_id: book.fyId, created_by: book.userId,
  });
  return number;
}

/** An invoice and its journal JV-<number>, whose ledger rows are active. */
async function saleJournal(tx: Tx, w: World, over: Partial<LegacyJournalInput> & { amount?: number; invoice?: 'Cancelled' | 'Submitted'; book?: LegacyBook } = {}) {
  const { amount = 100, invoice = 'Cancelled', book = w.book, ...input } = over;
  const on = input.day ?? day('03-10');
  const number = await salesInvoice(tx, book, w, on, amount, invoice);
  return legacyJournal(tx, book, { day: on, status: 'Cancelled', entryNumber: `JV-${number}`, lines: sale(w, amount), ...input });
}

/** A journal without a document. */
async function manualJournal(tx: Tx, w: World, lines: ReportLine[], status: 'Cancelled' | 'Draft' = 'Cancelled') {
  const journal = await legacyJournal(tx, w.book, { day: day('03-12'), status, lines });
  await tx.$executeRaw`UPDATE journal_entries SET source_type = 'MANUAL' WHERE id = ${journal.id}`;
  return journal;
}

const expenseOf = (w: World, amount: number, counter: string): ReportLine[] => [{ accountId: w.accounts.expense.id, debit: amount }, { accountId: counter, credit: amount }];

/** Gives a journal an id of its own, so the test knows the order the rows are judged in. */
async function renamed(tx: Tx, journalId: string, name: string): Promise<string> {
  const id = `${name}-${tag()}`;
  await tx.$executeRaw`UPDATE journal_entries SET id = ${id} WHERE id = ${journalId}`;
  await tx.$executeRaw`UPDATE accounting_ledger_entries SET reference_id = ${id} WHERE reference_id = ${journalId}`;
  return id;
}

const numberOf = async (tx: Tx, accountId: string) => (await tx.account.findUniqueOrThrow({ where: { id: accountId } })).accountNumber;
const yearName = async (tx: Tx, id: string) => (await tx.fiscalYear.findUniqueOrThrow({ where: { id } })).name;
const impactText = (impact: RepairPlanRow['impact']) => (impact ?? []).map((i) => `${i.role} ${i.before.toFixed(2)} -> ${i.after.toFixed(2)}`);

/** Flags of the journals' ledger rows and the stored balances the void moves. */
const snapshot = (tx: Tx, w: World, ids: string[]) => async () => ({
  ledger: await tx.accountingLedgerEntry.findMany({ where: { referenceId: { in: ids } }, orderBy: { id: 'asc' } }),
  balances: await tx.account.findMany({ where: { id: { in: Object.values(w.accounts).map((a) => a.id) } }, orderBy: { id: 'asc' }, select: { id: true, balance: true } }),
});

d('e11-ale-stale-void', () => {
  it('(a) (b) (g) voids the ledger rows of a cancelled journal with a cancelled document, and every report agrees', async () => {
    await inWorld(async (tx, w) => {
      const { id, ledgerIds } = await saleJournal(tx, w);
      expect(await mismatches(tx, id)).toBe(1);
      await expect(assertArApClean(tx, [w.customer.id])).rejects.toThrow();

      const approved = await assertDryRunWritesNothing(script(id), { now: NOW }, tx);
      const [row] = approved.plan.rows;
      expect(verdict(row)).toBe('repair cancelled-active-ale');
      expect(row.impact?.map((i) => [i.role, i.before.toFixed(2), i.after.toFixed(2)])).toEqual([['AR', '100.00', '0.00']]);
      expect(row.detail).toMatchObject({ status: 'Cancelled', counterparts: null, bank_effect: null, source: expect.stringMatching(/^SalesInvoice SI-LAMA-\S+ Cancelled$/) });
      expect(approved.effective[0].lines.map((l) => [l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual([['0.00', '100.00'], ['100.00', '0.00']]);
      expect(approved.corrections).toEqual([]);

      const balanceOf = async (accountId: string) => (await tx.account.findUniqueOrThrow({ where: { id: accountId } })).balance;
      const [receivable, revenue] = [await balanceOf(w.accounts.receivable.id), await balanceOf(w.accounts.revenue.id)];
      const run = await assertImpactNotWorse(tx, { partyIds: [w.customer.id] }, () => runRepairInTx(script(id), { mode: 'apply', now: NOW, approved }, tx));
      expect(run.outcomes).toEqual([{ key: key(id), status: 'applied' }]);
      expect(await activeRows(tx, id)).toBe(0);
      expect(await mismatches(tx, id)).toBe(0);
      expect(await findUnbalancedAleGroups(tx, { journalIds: [id] })).toEqual([]);
      expect((await balanceOf(w.accounts.receivable.id)).minus(receivable).toFixed(2)).toBe('-100.00');
      expect((await balanceOf(w.accounts.revenue.id)).minus(revenue).toFixed(2)).toBe('-100.00');
      await assertArApClean(tx, [w.customer.id]);
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties: [w.customer.id] });
      const [item] = await loadRunItems(tx, (await loadRun(tx, run.runId))!);
      expect(item).toMatchObject({ action: 'void-ale', entityType: 'JournalEntry', entityId: id, undo: { kind: 'reactivate-ale', ids: [...ledgerIds].sort() } });
    });
  });

  it('voids a draft journal whose document is cancelled, and a cancelled manual journal', async () => {
    await inWorld(async (tx, w) => {
      const draft = await saleJournal(tx, w, { status: 'Draft' });
      const manual = await manualJournal(tx, w, expenseOf(w, 40, w.accounts.capital.id));
      expect(await verdicts(tx, draft.id, manual.id)).toEqual(['repair draft-with-ale', 'repair cancelled-active-ale']);
      const approved = await dryRun(tx, [draft.id, manual.id]);
      await runRepairInTx(script(draft.id, manual.id), { mode: 'apply', now: NOW, approved }, tx);
      expect(await mismatches(tx, draft.id, manual.id)).toBe(0);
    });
  });

  it('(c) a second dry run and apply change nothing', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await saleJournal(tx, w);
      await runRepairInTx(script(id), { mode: 'apply', now: NOW, approved: await dryRun(tx, [id]) }, tx);
      expect((await dryRun(tx, [id])).plan.rows).toEqual([]);
      await assertRepairIdempotent(script(id), { now: NOW }, tx);
    });
  });

  it('(d) skips a journal whose ledger rows changed after the dry run', async () => {
    await inWorld(async (tx, w) => {
      const [changed, same] = [await saleJournal(tx, w), await saleJournal(tx, w)];
      const ids = [changed.id, same.id];
      const approved = await dryRun(tx, ids);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET debit = debit * 2, credit = credit * 2 WHERE reference_id = ${changed.id}`;
      const { matches } = await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx);
      expect(Object.fromEntries(matches.map((m) => [m.key, m.status]))).toEqual({ [key(changed.id)]: 'changed-since-plan', [key(same.id)]: 'apply' });
      expect([await activeRows(tx, changed.id), await activeRows(tx, same.id)]).toEqual([2, 0]);
    });
  });

  it('(e) leaves closed years alone, also an open-year journal with one ledger row stamped with a closed year, and proposes the reversal', async () => {
    await inWorld(async (tx, w) => {
      const mixed = await saleJournal(tx, w, { ledgerFyIds: [undefined, w.closed.id] });
      const old = await saleJournal(tx, w, { day: `${CLOSED}-02-01`, book: w.closedBook, amount: 70 });
      const open = await saleJournal(tx, w);
      await closeFixtureYear(tx, w.closed.id);
      const ids = [mixed.id, old.id, open.id];
      const approved = await dryRun(tx, ids);
      expect(await verdicts(tx, ...ids)).toEqual(['closed-year cancelled-active-ale', 'closed-year cancelled-active-ale', 'repair cancelled-active-ale']);

      const retained = (await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber;
      const [receivable, revenue] = [await numberOf(tx, w.accounts.receivable.id), await numberOf(tx, w.accounts.revenue.id)];
      const proposed = approved.corrections.filter((c) => c.key === key(old.id));
      expect(proposed.map((c) => [c.accountNumber, c.debit.toFixed(2), c.credit.toFixed(2), c.partyCode, c.counter]).sort()).toEqual([
        [receivable, '0.00', '70.00', w.customer.id, null], [retained, '70.00', '0.00', null, revenue],
      ].sort());
      expect(new Set(approved.corrections.map((c) => `${c.key} ${c.kind} ${c.status} ${c.originFiscalYear} ${c.originClosed}`))).toEqual(new Set(
        [mixed.id, old.id].map((id) => `${key(id)} doc proposed ${w.closed.name} true`),
      ));

      await assertClosedYearUntouched(tx, [w.closed.id], () => runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx));
      expect(await activeRows(tx, open.id)).toBe(0);
    });
  });

  it('(e) an income row in an open year keeps its account in the proposal; one in an open and one in a closed year get none', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await saleJournal(tx, w, { ledgerFyIds: [w.closed.id, undefined] });
      const lines = [...sale(w, 60), { accountId: w.accounts.receivable.id, debit: 40, partyId: w.customer.id }, { accountId: w.accounts.revenue.id, credit: 40 }];
      const split = await saleJournal(tx, w, { lines, ledgerFyIds: [undefined, undefined, undefined, w.closed.id] });
      await closeFixtureYear(tx, w.closed.id);
      const { plan, corrections } = await dryRun(tx, [id, split.id]);
      expect(plan.rows.map((r) => r.cls)).toEqual(['closed-year', 'closed-year']);
      const [receivable, revenue] = [await numberOf(tx, w.accounts.receivable.id), await numberOf(tx, w.accounts.revenue.id)];
      const year = await yearName(tx, w.fy.id);
      expect(corrections.map((c) => [c.key, c.accountNumber, c.debit.toFixed(2), c.credit.toFixed(2), c.counter, c.originFiscalYear, c.originClosed, c.status]).sort()).toEqual([
        [key(id), receivable, '0.00', '100.00', null, year, false, 'proposed'], [key(id), revenue, '100.00', '0.00', null, year, false, 'proposed'],
      ].sort());
      expect(plan.rows.find((r) => r.key === key(split.id))?.detail.note).toContain('per year by hand');
    });
  });

  it('(e) proposes only what can be posted: no party on an account without a party role, no origin line on Retained Earnings', async () => {
    await inWorld(async (tx, w) => {
      const lines = [{ accountId: w.accounts.expense.id, debit: 100, partyId: w.supplier.id }, { accountId: w.accounts.payable.id, credit: 100, partyId: w.supplier.id }];
      const { id } = await legacyJournal(tx, w.closedBook, { day: `${CLOSED}-02-01`, status: 'Cancelled', lines });
      await tx.$executeRaw`UPDATE journal_entries SET source_type = 'MANUAL' WHERE id = ${id}`;
      await tx.$executeRaw`UPDATE accounts SET "isActive" = false WHERE id = ${w.accounts.expense.id}`;
      await closeFixtureYear(tx, w.closed.id);
      const { corrections } = await dryRun(tx, [id]);
      const [retained, payable] = [await mappedAccount(tx, 'RETAINED_EARNINGS'), await numberOf(tx, w.accounts.payable.id)];
      expect(corrections.map((c) => [c.accountNumber, c.partyCode, c.from, c.status]).sort()).toEqual([
        [payable, w.supplier.id, false, 'proposed'], [retained.accountNumber, null, false, 'proposed'],
      ].sort());
      const idOf = new Map([[retained.accountNumber, retained.id], [payable, w.accounts.payable.id]]);
      const problem = await checkRepairJournal(tx, {
        now: NOW, origin: { fiscalYearId: w.closed.id, closed: true },
        lines: corrections.map((c) => ({ accountId: idOf.get(c.accountNumber)!, debit: c.debit.toFixed(2), credit: c.credit.toFixed(2), partyId: c.partyCode, from: c.from })),
      });
      expect(problem).toBeNull();
    });
  });

  it('(e) (i) proposals for one party do not overshoot together, nor with a row this script writes', async () => {
    await inWorld(async (tx, w) => {
      await salesInvoice(tx, w.book, w, day('02-01'), 100, 'Submitted');
      const old = () => saleJournal(tx, w, { day: `${CLOSED}-02-01`, book: w.closedBook });
      const ids = [(await old()).id, (await old()).id].sort();
      await closeFixtureYear(tx, w.closed.id);
      expect(await verdicts(tx, ...ids)).toEqual(['closed-year cancelled-active-ale', 'closed-year impact-worse']);
      expect(new Set((await dryRun(tx, ids)).corrections.map((c) => c.key))).toEqual(new Set([key(ids[0])]));

      // With an open journal the difference is 200: the void takes 100 whatever the order of the ids, one proposal the rest.
      const open = await renamed(tx, (await saleJournal(tx, w)).id, 'z');
      const { plan, corrections } = await dryRun(tx, [...ids, open]);
      expect(plan.rows.map(verdict)).toEqual(['closed-year cancelled-active-ale', 'closed-year impact-worse', 'repair cancelled-active-ale']);
      expect(plan.rows.map((r) => impactText(r.impact))).toEqual([['AR 100.00 -> 0.00'], ['AR 0.00 -> -100.00'], ['AR 200.00 -> 100.00']]);
      expect(new Set(corrections.map((c) => c.key))).toEqual(new Set([key(ids[0])]));
    });
  });

  it('(e) a year closed after the dry run, or a date behind the lock, is not written', async () => {
    await inWorld(async (tx, w) => {
      const late = await saleJournal(tx, w, { day: `${CLOSED}-02-01`, book: w.closedBook });
      const locked = await saleJournal(tx, w, { day: day('01-20') });
      const approved = await dryRun(tx, [late.id, locked.id]);
      expect(approved.matches.map((m) => m.status)).toEqual(['apply', 'apply']);
      await closeFixtureYear(tx, w.closed.id);
      await tx.$executeRaw`INSERT INTO period_lock (id, lock_date, updated_at) VALUES (1, ${day('01-31')}::date, now()) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      expect(await verdicts(tx, late.id, locked.id)).toEqual(['closed-year cancelled-active-ale', 'period-locked cancelled-active-ale']);
      const { matches } = await runRepairInTx(script(late.id, locked.id), { mode: 'apply', now: NOW, approved }, tx);
      expect(matches.map((m) => m.status)).toEqual(['changed-since-plan', 'changed-since-plan']);
      expect([await activeRows(tx, late.id), await activeRows(tx, locked.id)]).toEqual([2, 2]);
    });
  });

  it('(f) the undo reactivates the same rows and balances, and the old approval cannot be used again', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await saleJournal(tx, w);
      await assertUndoRestores(script(id), { now: NOW }, tx, snapshot(tx, w, [id]));
      expect(await mismatches(tx, id)).toBe(1);
    });
  });

  it('(f) the undo is refused once the journal changed or its year closed', async () => {
    await inWorld(async (tx, w) => {
      const draft = await manualJournal(tx, w, expenseOf(w, 40, w.accounts.capital.id), 'Draft');
      const approved = await dryRun(tx, [draft.id], { [key(draft.id)]: 'void-ale' });
      const { runId } = await runRepairInTx(script(draft.id), { mode: 'apply', now: NOW, approved }, tx);
      expect(await activeRows(tx, draft.id)).toBe(0);
      const undo = () => runRepairInTx(script(draft.id), { mode: 'undo', now: NOW, runId }, tx);
      await tx.$executeRaw`UPDATE journal_entry_accounts SET debit = debit * 2, credit = credit * 2 WHERE journal_entry_id = ${draft.id}`;
      await expect(undo()).rejects.toThrow('changed-since-repair');
      await tx.$executeRaw`UPDATE journal_entry_accounts SET debit = debit / 2, credit = credit / 2 WHERE journal_entry_id = ${draft.id}`;
      await tx.$executeRaw`UPDATE fiscal_years SET is_closed = true WHERE id = ${w.fy.id}`;
      await expect(undo()).rejects.toThrow('sudah ditutup');
      await tx.$executeRaw`UPDATE fiscal_years SET is_closed = false WHERE id = ${w.fy.id}`;
      await undo();
      expect(await activeRows(tx, draft.id)).toBe(2);
    });
  });

  it('(h) refuses decisions that differ from those of the dry run; cash rows and manual drafts wait for one', async () => {
    await inWorld(async (tx, w) => {
      const bank = await manualJournal(tx, w, expenseOf(w, 25, w.accounts.cash.id));
      const draft = await manualJournal(tx, w, expenseOf(w, 40, w.accounts.capital.id), 'Draft');
      const ids = [bank.id, draft.id];
      await insertRow(tx, 'bank_reconciliations', {
        account_id: w.accounts.cash.id, statement_date: day('03-31'), statement_balance: 0, status: 'Completed', created_by: w.userId, updated_at: 'now',
      });
      const first = await dryRun(tx, ids);
      expect(await verdicts(tx, ...ids)).toEqual(['review cash-lines', 'review manual-draft']);
      expect(first.manifest.approvalHash).toBeNull();
      expect(first.plan.rows.find((r) => r.key === key(bank.id))?.detail.bank_effect).toMatch(new RegExp(`^IT-RF-KAS-\\S+ 25\\.00 up to ${day('03-31')}$`));

      const approved = await dryRun(tx, ids, { [key(bank.id)]: 'skip', [key(draft.id)]: 'void-ale' });
      await expect(runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved, decisions: { [key(bank.id)]: 'apply', [key(draft.id)]: 'void-ale' } }, tx))
        .rejects.toThrow('the decisions differ');
      await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx);
      expect([await activeRows(tx, bank.id), await activeRows(tx, draft.id)]).toEqual([2, 0]);

      await runRepairInTx(script(bank.id), { mode: 'apply', now: NOW, approved: await dryRun(tx, [bank.id], { [key(bank.id)]: 'apply' }) }, tx);
      expect(await activeRows(tx, bank.id)).toBe(0);
    });
  });

  it('(i) a party that would end further from its subledger becomes review, and two voids do not overshoot together', async () => {
    await inWorld(async (tx, w) => {
      // An invoice in force without a journal: the subledger is 100 above the ledger, one stale journal hides it.
      await salesInvoice(tx, w.book, w, day('02-01'), 100, 'Submitted');
      const first = await saleJournal(tx, w);
      expect(await verdicts(tx, first.id)).toEqual(['review impact-worse']);
      expect((await dryRun(tx, [first.id])).plan.rows[0].choices).toEqual(['skip', 'apply']);

      const ids = [first.id, (await saleJournal(tx, w)).id].sort();
      expect(await verdicts(tx, ...ids)).toEqual(['repair cancelled-active-ale', 'review impact-worse']);
      // The second one waits for the accountant; left blank it is skipped.
      expect((await dryRun(tx, ids)).manifest.approvalHash).toBeNull();
      const approved = await dryRun(tx, ids, {});
      await assertImpactNotWorse(tx, { partyIds: [w.customer.id] }, () => runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx));
      expect([await activeRows(tx, ids[0]), await activeRows(tx, ids[1])]).toEqual([0, 2]);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(h) (i) a cancelled invoice and its cancelled payment hide each other: the decision on the payment frees the invoice', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await saleJournal(tx, w);
      const number = `PAY-LAMA-${tag()}`;
      const payment = await legacyJournal(tx, w.book, {
        day: day('03-20'), status: 'Cancelled', entryNumber: `JV-${number}`,
        lines: [{ accountId: w.accounts.cash.id, debit: 100 }, { accountId: w.accounts.receivable.id, credit: 100, partyId: w.customer.id }],
      });
      await insertRow(tx, 'payments', {
        status: 'Cancelled', updated_at: 'now', payment_number: number, date: day('03-20'), payment_type: 'Receive', party_id: w.customer.id,
        account_id: w.accounts.cash.id, amount: 100, journal_entry_id: payment.id, fiscal_year_id: w.fy.id, created_by: w.userId,
      });
      const ids = [invoice.id, payment.id];
      expect(await verdicts(tx, ...ids)).toEqual(['review impact-worse', 'review cash-lines']);
      const approved = await dryRun(tx, ids, { [key(payment.id)]: 'apply' });
      const row = approved.plan.rows.find((r) => r.key === key(payment.id));
      expect([row?.choices, impactText(row?.impact)]).toEqual([['skip', 'apply'], ['AR 0.00 -> 100.00']]);
      expect(row?.detail.note).toContain('widens the difference');
      expect(impactText([...(approved.effective[0].impact ?? [])])).toEqual(['AR 0.00 -> 100.00']);

      const run = await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx);
      expect(run.outcomes).toEqual([{ key: key(payment.id), status: 'applied' }]);
      const next = await dryRun(tx, ids);
      expect(next.plan.rows.map((r) => [r.key, verdict(r), impactText(r.impact)])).toEqual([[key(invoice.id), 'repair cancelled-active-ale', ['AR 100.00 -> 0.00']]]);
      await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved: next }, tx);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(h) (i) the effective figures follow the decisions, and decisions that make a repair row overshoot are refused', async () => {
    await inWorld(async (tx, w) => {
      const [first, second] = [await saleJournal(tx, w), await saleJournal(tx, w)].map((j) => j.id).sort();
      const approved = await dryRun(tx, [first, second], { [key(first)]: 'skip' });
      expect(approved.plan.rows.map((r) => impactText(r.impact))).toEqual([['AR 200.00 -> 100.00'], ['AR 100.00 -> 0.00']]);
      expect(approved.effective.map((e) => [e.item.row.key, impactText([...(e.impact ?? [])])])).toEqual([[key(second), ['AR 200.00 -> 100.00']]]);

      // An invoice in force without a journal leaves 100 to take off; the cash journal and the sale each would.
      await salesInvoice(tx, w.book, w, day('02-01'), 100, 'Submitted');
      await runRepairInTx(script(first), { mode: 'apply', now: NOW, approved: await dryRun(tx, [first]) }, tx);
      const cash = await renamed(tx, (await manualJournal(tx, w, [
        { accountId: w.accounts.receivable.id, debit: 100, partyId: w.customer.id }, { accountId: w.accounts.cash.id, credit: 100 },
      ])).id, '0');
      const ids = [cash, second];
      expect(await verdicts(tx, ...ids)).toEqual(['review cash-lines', 'repair cancelled-active-ale']);
      await expect(dryRun(tx, ids, { [key(cash)]: 'apply' })).rejects.toThrow(`decide skip for: ${key(second)}`);
      const decided = await dryRun(tx, ids, { [key(cash)]: 'apply', [key(second)]: 'skip' });
      const { outcomes } = await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved: decided }, tx);
      expect(outcomes).toEqual([{ key: key(cash), status: 'applied' }]);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(h) a bank that left the CASH role still waits for a decision, with what the void does to its reconciliation', async () => {
    await inWorld(async (tx, w) => {
      const bank = await leaf(tx, 'BANK LAMA', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
      await insertRow(tx, 'bank_reconciliations', {
        account_id: bank.id, statement_date: day('03-31'), statement_balance: 0, status: 'Completed', created_by: w.userId, updated_at: 'now',
      });
      const stale = await manualJournal(tx, w, expenseOf(w, 25, bank.id));
      const { plan, matches } = await dryRun(tx, [stale.id], {});
      expect(plan.rows.map((r) => [verdict(r), r.choices])).toEqual([['review cash-lines', ['skip', 'apply']]]);
      expect(plan.rows[0].detail.bank_effect).toBe(`${await numberOf(tx, bank.id)} 25.00 up to ${day('03-31')}`);
      expect(matches.map((m) => m.status)).toEqual(['skipped-by-decision']);
    });
  });

  it('(i) (g) a register account: repaired when the void brings it back to its register, review when it would leave it', async () => {
    await inWorld(async (tx, w) => {
      const before = await registerDifferences(tx, day('06-15'), ['guarantees']);
      const stale = await manualJournal(tx, w, [{ accountId: w.registers.guarantee.id, debit: 50 }, { accountId: w.accounts.capital.id, credit: 50 }]);
      const row = (await dryRun(tx, [stale.id])).plan.rows[0];
      expect(verdict(row)).toBe('repair cancelled-active-ale');
      expect(row.impact?.map((i) => [i.scope, i.role, i.before.toFixed(2), i.after.toFixed(2)])).toEqual([['register', 'PROJECT_GUARANTEE', '50.00', '0.00']]);

      // The same journal hides a guarantee whose own ledger rows are missing.
      const { journalEntryId } = await depositGuarantee(w, { day: day('03-01'), amount: 50 });
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = true WHERE reference_id = ${String(journalEntryId)}`;
      expect(await verdicts(tx, stale.id)).toEqual(['review impact-worse']);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = false WHERE reference_id = ${String(journalEntryId)}`;

      await runRepairInTx(script(stale.id), { mode: 'apply', now: NOW, approved: await dryRun(tx, [stale.id]) }, tx);
      await assertRegistersMatchGl(tx, day('06-15'), { registers: ['guarantees'], before });
    });
  });

  it('(g) an inventory account goes back to its value book', async () => {
    await inWorld(async (tx, w) => {
      const stock = await leaf(tx, 'STOK', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
      const item = await tx.inventoryItem.create({ data: { code: `IT-L1-${tag()}`, name: 'Barang uji', unit: 'kg', accountId: stock.id } });
      const warehouse = await tx.warehouse.create({ data: { code: `IT-L1-${tag()}`, name: `Gudang uji ${tag()}` } });
      await seedStock(tx, { itemId: item.id, warehouseId: warehouse.id, qty: 10, avg: 5, date: day('01-10'), fiscalYearId: w.fy.id, userId: w.userId });
      await legacyJournal(tx, w.book, { day: day('01-10'), lines: [{ accountId: stock.id, debit: 50 }, { accountId: w.accounts.capital.id, credit: 50 }] });
      const stale = await manualJournal(tx, w, [{ accountId: stock.id, debit: 30 }, { accountId: w.accounts.capital.id, credit: 30 }]);
      const difference = async () => (await findInventoryGlDiffs(tx, { accountIds: [stock.id] })).accounts[0]?.difference.toFixed(2) ?? '0.00';
      expect(await difference()).toBe('30.00');
      await runRepairInTx(script(stale.id), { mode: 'apply', now: NOW, approved: await dryRun(tx, [stale.id]) }, tx);
      expect(await difference()).toBe('0.00');
      await assertLedgerInvariant(tx, [item.id]);

      // Its value row was never reversed: the ledger agrees with the book now and leaves it with the void.
      await seedStock(tx, { itemId: item.id, warehouseId: warehouse.id, qty: 6, avg: 5, date: day('02-10'), fiscalYearId: w.fy.id, userId: w.userId });
      const held = await manualJournal(tx, w, [{ accountId: stock.id, debit: 30 }, { accountId: w.accounts.capital.id, credit: 30 }]);
      expect(await difference()).toBe('0.00');
      const [row] = (await dryRun(tx, [held.id])).plan.rows;
      expect([verdict(row), row.detail.inventory_effect]).toEqual(['repair cancelled-active-ale', `${await numberOf(tx, stock.id)} 0.00 -> -30.00`]);
      expect(row.detail.note).toContain('e11-inventory-gl-align');
    });
  });

  it('leaves a journal whose document also has ledger rows of its own type, also when they appear after the dry run', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await saleJournal(tx, w);
      const approved = await dryRun(tx, [id]);
      expect(approved.plan.rows.map(verdict)).toEqual(['repair cancelled-active-ale']);
      const { id: invoiceId } = await tx.salesInvoice.findFirstOrThrow({ where: { partyId: w.customer.id }, select: { id: true } });
      const back = sale(w, 100).map((l) => ({ ...l, debit: l.credit, credit: l.debit }));
      await legacyLedger(tx, w.book, { day: day('03-11'), lines: back, referenceType: 'SalesInvoice', referenceId: invoiceId });
      const { matches } = await runRepairInTx(script(id), { mode: 'apply', now: NOW, approved }, tx);
      expect(matches.map((m) => m.status)).toEqual(['changed-since-plan']);
      const [row] = (await dryRun(tx, [id])).plan.rows;
      expect([verdict(row), row.choices]).toEqual(['review doc-typed-ale', undefined]);
      expect(row.detail.document_ledger).toBe(`SalesInvoice ${await yearName(tx, w.fy.id)} 2 rows D 100.00 C 100.00`);
      expect(await activeRows(tx, id)).toBe(2);
    });
  });

  it('leaves what another journal already took back: a linked reversal, a journal of the same document, an old -CXL', async () => {
    await inWorld(async (tx, w) => {
      const linked = await reversedJournal(tx, w.book, { day: day('03-10'), lines: sale(w, 100) });
      const original = await saleJournal(tx, w);
      const sibling = await legacyJournal(tx, w.book, {
        day: day('03-11'), status: 'Cancelled', entryNumber: `${original.entryNumber}-CORR`, lines: sale(w, 100).map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
      });
      const pair = await saleJournal(tx, w);
      await legacyJournal(tx, w.book, { day: day('03-11'), entryNumber: `${pair.entryNumber}-CXL`, lines: sale(w, 100).map((l) => ({ ...l, debit: l.credit, credit: l.debit })) });
      const partly = await saleJournal(tx, w);
      const less = await legacyJournal(tx, w.book, { day: day('03-11'), lines: sale(w, 90).map((l) => ({ ...l, debit: l.credit, credit: l.debit })) });
      await tx.$executeRaw`UPDATE journal_entries SET reversed_by_id = ${less.id} WHERE id = ${partly.id}`;

      // The sibling is found although only the original is asked for.
      expect(await verdicts(tx, original.id)).toEqual(['review already-neutral']);
      const ids = [linked.id, original.id, sibling.id, pair.id, partly.id];
      expect(await verdicts(tx, ...ids)).toEqual([
        'review already-neutral', 'review already-neutral', 'review already-neutral', 'review legacy-cxl-other', 'review reversal-differs',
      ]);
      const { matches } = await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved: await dryRun(tx, ids) }, tx);
      expect(matches).toEqual([]);
      expect(await Promise.all(ids.map((id) => activeRows(tx, id)))).toEqual([2, 2, 2, 2, 2]);
    });
  });

  it('proposes no correction for a closed year when another journal already took the rows back', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await reversedJournal(tx, w.closedBook, { day: `${CLOSED}-02-01`, lines: sale(w, 100) });
      await closeFixtureYear(tx, w.closed.id);
      const { plan, corrections } = await dryRun(tx, [id]);
      expect(plan.rows.map(verdict)).toEqual(['closed-year already-neutral']);
      expect(corrections).toEqual([]);
    });
  });

  it('leaves the STT pair to e1-stt-cancel-model, and a document in force or unknown to a person', async () => {
    await inWorld(async (tx, w) => {
      const number = `STT-LAMA-${tag()}`;
      await insertRow(tx, 'goods_receipts', {
        status: 'Cancelled', updated_at: 'now', stt_number: number, date: day('03-10'), party_id: w.supplier.id, fiscal_year_id: w.fy.id, created_by: w.userId,
      });
      const lines = expenseOf(w, 60, w.accounts.capital.id);
      const stt = await legacyJournal(tx, w.book, { day: day('03-10'), status: 'Cancelled', entryNumber: `JV-${number}`, lines });
      await legacyJournal(tx, w.book, { day: day('03-11'), entryNumber: `JV-${number}-CXL`, lines: lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })) });
      const inForce = await saleJournal(tx, w, { invoice: 'Submitted' });
      const unknown = await legacyJournal(tx, w.book, { day: day('03-10'), status: 'Cancelled', lines });
      expect(await verdicts(tx, stt.id, inForce.id, unknown.id)).toEqual(['handled-elsewhere legacy-stt-pair', 'review source-active', 'review source-unknown']);
    });
  });

  it('does not touch ledger rows of another reference type, nor a journal in force', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await saleJournal(tx, w);
      const good = await saleJournal(tx, w, { status: 'Submitted', invoice: 'Submitted' });
      const [other] = await legacyLedger(tx, w.book, { day: day('03-10'), lines: expenseOf(w, 5, w.accounts.capital.id), referenceType: 'SalesInvoice', referenceId: id });
      const ids = [id, good.id];
      const approved = await dryRun(tx, ids);
      expect(approved.plan.rows.map((r) => r.key)).toEqual([key(id)]);
      await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx);
      expect((await tx.accountingLedgerEntry.findUniqueOrThrow({ where: { id: other } })).isCancelled).toBe(false);
      expect(await activeRows(tx, good.id)).toBe(2);
    });
  });
});
