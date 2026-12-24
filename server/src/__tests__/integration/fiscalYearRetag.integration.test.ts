/**
 * The fiscal year of journals follows their date (plan step 11, PR-11.L3), fixture year 2506; the wrong
 * and the closed year is 2525, a third one 2526 (reserves of plan §6.3). Old data is written with raw SQL
 * inside a rollback transaction and the plan is limited to the fixture's journals. Letters are those of
 * plan §1 rule 9.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { aleResyncScript } from '../../scripts/repair/e11-ale-resync';
import { fiscalYearRetagScript } from '../../scripts/repair/e11-fiscal-year-retag';
import { currentProfit, pnlPeriodBalances } from '../../services/coa/pnlPeriodBalances';
import { findAleFiscalYearMismatches, findMisdatedJournalIds } from '../../services/ledger/aleFiscalYearCheck';
import { findAleJournalMismatches } from '../../services/ledger/aleSyncCheck';
import { findUnbalancedAleGroups } from '../../services/ledger/ledgerAudit/sections/aleGroups';
import { accountMovements } from '../../services/ledger/ledgerQueries';
import { findNonJournalAle } from '../../services/ledger/nonJournalAle';
import { planSttCancelLegacy } from '../../services/ledger/sttCancelLegacy';
import { loadRun, loadRunItems } from '../../services/repair/repairAudit';
import type { RepairPlanRow } from '../../services/repair/repairPlan';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertRegistersMatchGl, createRegisterWorld, mapRegisterRole, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';
import { closeFixtureYear, insertRow, legacyJournal, legacyLedger, type LegacyBook, type LegacyJournalInput } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { assertReportsAgree, type ReportLine } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2506;
const WRONG = 2525;
const THIRD = 2526;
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
  /** Books to the year of the fixture dates, the right one. */
  book: LegacyBook;
  /** Books to 2525 whatever the date. */
  wrongBook: LegacyBook;
  wrong: FiscalYear;
  third: FiscalYear;
}

async function reportsAgree(tx: Tx) {
  for (const year of [Y, WRONG, THIRD]) await assertReportsAgree(tx, { day: `${year}-12-31`, fyStart: `${year}-01-01` });
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, Y);
      await mapRegisterRole(tx, 'AR', base.accounts.receivable.id);
      await mapRegisterRole(tx, 'AP', base.accounts.payable.id);
      const [wrong, third] = [await createFiscalYear(tx, { year: WRONG }), await createFiscalYear(tx, { year: THIRD })];
      const { userId } = base;
      await fn(tx, { ...base, wrong, third, book: { fyId: base.fy.id, userId }, wrongBook: { fyId: wrong.id, userId } });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

const script = (...journalIds: string[]) => fiscalYearRetagScript({ journalIds });
const dryRun = (tx: Tx, ids: string[], decisions?: Decisions) => runRepairInTx(script(...ids), { mode: 'dry-run', now: NOW, decisions }, tx);
const applyRun = async (tx: Tx, ids: string[], decisions?: Decisions) =>
  runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved: await dryRun(tx, ids, decisions) }, tx);
const key = (id: string) => `JE-${id}`;
const rowOf = (rows: readonly RepairPlanRow[], id: string) => rows.find((r) => r.key === key(id))!;
const verdicts = async (tx: Tx, ...ids: string[]) => {
  const { plan } = await dryRun(tx, ids);
  return ids.map((id) => `${rowOf(plan.rows, id)?.cls} ${rowOf(plan.rows, id)?.cause}`);
};
const mismatches = async (tx: Tx, ...journalIds: string[]) => (await findAleFiscalYearMismatches(tx, { journalIds })).total;
const profitOf = async (tx: Tx, fyId: string) => currentProfit(await pnlPeriodBalances(tx, fyId));

/** Stored year of the journal, then of its ledger rows in `ledgerIds` order. */
async function yearsOf(tx: Tx, journal: { id: string; ledgerIds: string[] }): Promise<string[]> {
  const { fiscalYearId } = await tx.journalEntry.findUniqueOrThrow({ where: { id: journal.id } });
  const rows = new Map((await tx.accountingLedgerEntry.findMany({ where: { referenceId: journal.id } })).map((r) => [r.id, r.fiscalYearId]));
  return [fiscalYearId, ...journal.ledgerIds.map((id) => rows.get(id)!)];
}

/** An upward price revision of a purchase invoice whose stock is gone: expense against the payable of the Supplier. */
const revision = (w: World, amount: number): ReportLine[] => [
  { accountId: w.accounts.expense.id, debit: amount }, { accountId: w.accounts.payable.id, credit: amount, partyId: w.supplier.id },
];
/** Dated February 2506 and, unless `book` says otherwise, booked to 2525, the year of its invoice. */
const revisionJournal = (tx: Tx, w: World, { amount = 100, book = w.wrongBook, ...over }: Partial<LegacyJournalInput> & { amount?: number; book?: LegacyBook } = {}) =>
  legacyJournal(tx, book, { day: day('02-10'), lines: revision(w, amount), ...over });

/** Journals and ledger rows with the stored balances of the fixture accounts. */
const snapshot = (tx: Tx, w: World, ids: string[]) => async () => ({
  journals: await tx.journalEntry.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' }, select: { id: true, date: true, status: true, fiscalYearId: true } }),
  ledger: await tx.accountingLedgerEntry.findMany({ where: { referenceId: { in: ids } }, orderBy: { id: 'asc' } }),
  balances: await tx.account.findMany({ where: { id: { in: Object.values(w.accounts).map((a) => a.id) } }, orderBy: { id: 'asc' }, select: { id: true, balance: true } }),
});

/** An old goods receipt cancel: the original cancelled in 2525, its -CXL dated 2506 but booked to 2525. */
async function sttPair(tx: Tx, w: World) {
  const number = `STT-LAMA-${tag()}`;
  await insertRow(tx, 'goods_receipts', {
    status: 'Cancelled', updated_at: 'now', stt_number: number, date: `${WRONG}-12-20`, party_id: w.supplier.id, fiscal_year_id: w.wrong.id, created_by: w.userId,
  });
  const lines: ReportLine[] = [{ accountId: w.accounts.capital.id, debit: 60 }, { accountId: w.accounts.payable.id, credit: 60, partyId: w.supplier.id }];
  const original = await legacyJournal(tx, w.wrongBook, { day: `${WRONG}-12-20`, status: 'Cancelled', entryNumber: `JV-${number}`, lines });
  const cxl = await legacyJournal(tx, w.wrongBook, {
    day: day('02-05'), entryNumber: `JV-${number}-CXL`, lines: lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
  });
  return { number, original, cxl };
}

d('e11-fiscal-year-retag', () => {
  it('(a) (b) (g) moves a February revision out of the year of its invoice; both years change by the figures of the CSV', async () => {
    await inWorld(async (tx, w) => {
      const journal = await revisionJournal(tx, w);
      expect(await mismatches(tx, journal.id)).toBe(1);
      const before = { state: await snapshot(tx, w, [journal.id])(), wrong: await profitOf(tx, w.wrong.id), right: await profitOf(tx, w.fy.id) };

      const approved = await assertDryRunWritesNothing(script(journal.id), { now: NOW }, tx);
      const [row] = approved.plan.rows;
      const { name } = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } });
      expect(row).toMatchObject({ key: key(journal.id), cls: 'repair', cause: 'journal-year-differs', fiscalYear: w.wrong.name, yearClosed: false });
      expect(row.amount?.toFixed(2)).toBe('100.00');
      expect(row.detail).toMatchObject({
        document: journal.entryNumber, date: day('02-10'), stored_year: w.wrong.name, expected_year: name, profit_effect: `${w.wrong.name} 100.00, ${name} -100.00`,
      });
      expect(row.detail.accounts).toContain(`D 100.00 @ ${w.wrong.name}`);
      const profitIn = (year: string) => approved.effective[0].lines
        .filter((l) => l.fiscalYear === year && ['REVENUE', 'EXPENSE'].includes(l.rootType)).map((l) => l.credit.minus(l.debit).toFixed(2));
      expect([profitIn(w.wrong.name), profitIn(name)]).toEqual([['100.00'], ['-100.00']]);

      const run = await runRepairInTx(script(journal.id), { mode: 'apply', now: NOW, approved }, tx);
      expect(run.outcomes).toEqual([{ key: key(journal.id), status: 'applied' }]);
      expect(await yearsOf(tx, journal)).toEqual([w.fy.id, w.fy.id, w.fy.id]);
      expect(await mismatches(tx, journal.id)).toBe(0);
      expect(await findUnbalancedAleGroups(tx, { journalIds: [journal.id] })).toEqual([]);
      expect((await profitOf(tx, w.wrong.id)).minus(before.wrong).toFixed(2)).toBe('100.00');
      expect((await profitOf(tx, w.fy.id)).minus(before.right).toFixed(2)).toBe('-100.00');
      const after = await snapshot(tx, w, [journal.id])();
      expect(after.balances).toEqual(before.state.balances);
      expect(after.ledger).toEqual(before.state.ledger.map((r) => ({ ...r, fiscalYearId: w.fy.id })));
      await reportsAgree(tx);
      const [item] = await loadRunItems(tx, (await loadRun(tx, run.runId))!);
      expect(item).toMatchObject({
        action: 'retag-fy', entityType: 'JournalEntry', entityId: journal.id, undo: { kind: 'restore-columns', fiscalYearId: w.wrong.id, aleIds: [...journal.ledgerIds].sort() },
      });
    });
  });

  it('moves the journal alone when its ledger rows are missing or already right, and takes cancelled rows along', async () => {
    await inWorld(async (tx, w) => {
      const bare = await revisionJournal(tx, w, { ledgerLines: [] });
      const right = await revisionJournal(tx, w, { ledgerFyIds: [w.fy.id, w.fy.id] });
      const cancelledRow = await revisionJournal(tx, w);
      await legacyLedger(tx, w.wrongBook, { day: day('02-10'), lines: revision(w, 90), referenceType: 'JournalEntry', referenceId: cancelledRow.id });
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = true WHERE reference_id = ${cancelledRow.id} AND GREATEST(debit, credit) = 90`;
      const ids = [bare.id, right.id, cancelledRow.id];
      expect(await mismatches(tx, bare.id, right.id)).toBe(0);
      expect(await findMisdatedJournalIds(tx, { journalIds: ids })).toEqual([...ids].sort());
      expect(await verdicts(tx, ...ids)).toEqual(ids.map(() => 'repair journal-year-differs'));
      await applyRun(tx, ids);
      expect(await findMisdatedJournalIds(tx, { journalIds: ids })).toEqual([]);
      expect(await tx.accountingLedgerEntry.count({ where: { referenceId: { in: ids }, fiscalYearId: { not: w.fy.id } } })).toBe(0);
      expect(await tx.accountingLedgerEntry.count({ where: { referenceId: cancelledRow.id, isCancelled: true, fiscalYearId: w.fy.id } })).toBe(2);
    });
  });

  it('(c) a second dry run and apply change nothing', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await revisionJournal(tx, w);
      await applyRun(tx, [id]);
      expect((await dryRun(tx, [id])).plan.rows).toEqual([]);
      await assertRepairIdempotent(script(id), { now: NOW }, tx);
    });
  });

  it('(d) skips a journal whose ledger rows changed after the dry run', async () => {
    await inWorld(async (tx, w) => {
      const [changed, same] = [await revisionJournal(tx, w), await revisionJournal(tx, w)];
      const ids = [changed.id, same.id];
      const approved = await dryRun(tx, ids);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET debit = debit * 2, credit = credit * 2 WHERE reference_id = ${changed.id}`;
      const { matches } = await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx);
      expect(Object.fromEntries(matches.map((m) => [m.key, m.status]))).toEqual({ [key(changed.id)]: 'changed-since-plan', [key(same.id)]: 'apply' });
      expect([(await yearsOf(tx, changed))[0], (await yearsOf(tx, same))[0]]).toEqual([w.wrong.id, w.fy.id]);
    });
  });

  it('(e) leaves closed years alone, also an open-year journal with one ledger row stamped with a closed year', async () => {
    await inWorld(async (tx, w) => {
      const openBook = { fyId: w.third.id, userId: w.userId };
      const stray = await revisionJournal(tx, w, { book: w.book, ledgerFyIds: [undefined, w.wrong.id] });
      const mixed = await revisionJournal(tx, w, { book: openBook, ledgerFyIds: [undefined, w.wrong.id] });
      const fromClosed = await revisionJournal(tx, w);
      const intoClosed = await revisionJournal(tx, w, { book: w.book, day: `${WRONG}-02-10` });
      const open = await revisionJournal(tx, w, { book: openBook });
      await tx.$executeRaw`UPDATE fiscal_years SET is_closed = true, closed_at = now() + interval '1 day' WHERE id = ${w.wrong.id}`;
      const ids = [stray.id, mixed.id, fromClosed.id, intoClosed.id, open.id];
      const approved = await dryRun(tx, ids);
      expect(await verdicts(tx, ...ids)).toEqual([
        'closed-year ledger-year-differs', 'closed-year ledger-year-differs', 'closed-year journal-year-differs', 'closed-year journal-year-differs', 'repair journal-year-differs',
      ]);
      expect(rowOf(approved.plan.rows, stray.id).detail.accounts).toContain(`C 100.00 @ ${w.wrong.name} (closed)`);
      // Nothing moves, so no effect is announced: only the amount that stays in the wrong year.
      expect(rowOf(approved.plan.rows, fromClosed.id).detail).toMatchObject({ profit_effect: null, profit_in_wrong_year: `${w.wrong.name} -100.00` });
      expect(rowOf(approved.plan.rows, open.id).detail).toMatchObject({ profit_effect: expect.stringContaining(w.third.name), profit_in_wrong_year: null });
      expect(approved.corrections).toEqual([]);
      await assertClosedYearUntouched(tx, [w.wrong.id], () => runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx));
      expect(await yearsOf(tx, open)).toEqual([w.fy.id, w.fy.id, w.fy.id]);
      expect(await yearsOf(tx, stray)).toEqual([w.fy.id, w.fy.id, w.wrong.id]);
    });
  });

  it('(e) a year closed after the dry run, or a date behind the lock, is not written', async () => {
    await inWorld(async (tx, w) => {
      const late = await revisionJournal(tx, w);
      const locked = await revisionJournal(tx, w, { book: { fyId: w.third.id, userId: w.userId }, day: day('01-20') });
      const approved = await dryRun(tx, [late.id, locked.id]);
      expect(approved.matches.map((m) => m.status)).toEqual(['apply', 'apply']);
      await closeFixtureYear(tx, w.wrong.id);
      await tx.$executeRaw`INSERT INTO period_lock (id, lock_date, updated_at) VALUES (1, ${day('01-31')}::date, now()) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      expect(await verdicts(tx, late.id, locked.id)).toEqual(['closed-year journal-year-differs', 'period-locked journal-year-differs']);
      const { matches } = await runRepairInTx(script(late.id, locked.id), { mode: 'apply', now: NOW, approved }, tx);
      expect(matches.map((m) => m.status)).toEqual(['changed-since-plan', 'changed-since-plan']);
      expect([(await yearsOf(tx, late))[0], (await yearsOf(tx, locked))[0]]).toEqual([w.wrong.id, w.third.id]);
    });
  });

  it('(e) post-close-misbooked: reported only, its profit and loss proposed against Retained Earnings but held for the accountant', async () => {
    await inWorld(async (tx, w) => {
      const on = `${THIRD}-02-10`;
      const lines: ReportLine[] = [
        { accountId: w.accounts.receivable.id, debit: 130, partyId: w.customer.id }, { accountId: w.accounts.revenue.id, credit: 130 },
        { accountId: w.accounts.expense.id, debit: 30 }, { accountId: w.accounts.capital.id, credit: 30 },
      ];
      const misbooked = await legacyJournal(tx, w.wrongBook, { day: on, lines });
      const noProfit = await legacyJournal(tx, w.wrongBook, { day: on, lines: [{ accountId: w.accounts.cash.id, debit: 5 }, { accountId: w.accounts.capital.id, credit: 5 }] });
      const earlier = await legacyJournal(tx, w.wrongBook, { day: on, lines });
      await tx.$executeRaw`UPDATE journal_entries SET created_at = now() - interval '2 days' WHERE id = ${earlier.id}`;
      await tx.$executeRaw`UPDATE fiscal_years SET is_closed = true, closed_at = now() - interval '1 day' WHERE id = ${w.wrong.id}`;

      const ids = [misbooked.id, noProfit.id, earlier.id];
      const approved = await dryRun(tx, ids);
      expect(await verdicts(tx, ...ids)).toEqual(['closed-year post-close-misbooked', 'closed-year post-close-misbooked', 'closed-year journal-year-differs']);
      const numbers = await tx.account.findMany({ where: { id: { in: [w.accounts.revenue.id, w.accounts.expense.id] } } });
      const numberOf = (id: string) => numbers.find((a) => a.id === id)!.accountNumber;
      const retained = (await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber;
      expect(approved.corrections.map((c) => [c.key, c.accountNumber, c.debit.toFixed(2), c.credit.toFixed(2), c.counter, c.originFiscalYear, c.originClosed, c.status]).sort()).toEqual([
        [key(misbooked.id), numberOf(w.accounts.revenue.id), '0.00', '130.00', null, w.third.name, false, 'review'],
        [key(misbooked.id), numberOf(w.accounts.expense.id), '30.00', '0.00', null, w.third.name, false, 'review'],
        [key(misbooked.id), retained, '100.00', '0.00', null, w.third.name, false, 'review'],
      ].sort());

      // Why it is held: the report by date has the journal already, the close by stored year does not.
      for (const { finding } of approved.corrections) expect(finding).toContain('would count it twice');
      expect(rowOf(approved.plan.rows, misbooked.id).detail).toMatchObject({ profit_effect: null, note: expect.stringContaining('would count it twice') });
      const byDate = await accountMovements(tx, { start: `${THIRD}-01-01`, end: `${THIRD}-12-31` }, { accountIds: [w.accounts.revenue.id] });
      expect(byDate.get(w.accounts.revenue.id)?.credit.toFixed(2)).toBe('260.00');
      expect((await profitOf(tx, w.third.id)).toFixed(2)).toBe('0.00');

      await assertClosedYearUntouched(tx, [w.wrong.id], () => runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved }, tx));
      await reportsAgree(tx);
    });
  });

  it('(f) the undo restores the old year, and the old approval cannot be used again', async () => {
    await inWorld(async (tx, w) => {
      const plain = await revisionJournal(tx, w);
      const partly = await revisionJournal(tx, w, { ledgerFyIds: [w.fy.id, undefined] });
      const ids = [plain.id, partly.id];
      await assertUndoRestores(script(...ids), { now: NOW }, tx, snapshot(tx, w, ids));
      expect(await yearsOf(tx, partly)).toEqual([w.wrong.id, w.fy.id, w.wrong.id]);
      expect(await mismatches(tx, ...ids)).toBe(2);
    });
  });

  it('(f) the undo is refused once the journal changed or the old year closed', async () => {
    await inWorld(async (tx, w) => {
      const journal = await revisionJournal(tx, w);
      const { runId } = await applyRun(tx, [journal.id]);
      const undo = () => runRepairInTx(script(journal.id), { mode: 'undo', now: NOW, runId }, tx);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = true WHERE id = ${journal.ledgerIds[0]}`;
      await expect(undo()).rejects.toThrow('changed-since-repair');
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = false WHERE id = ${journal.ledgerIds[0]}`;
      await closeFixtureYear(tx, w.wrong.id);
      await expect(undo()).rejects.toThrow('sudah ditutup');
      await tx.$executeRaw`UPDATE fiscal_years SET is_closed = false WHERE id = ${w.wrong.id}`;
      await undo();
      expect((await yearsOf(tx, journal))[0]).toBe(w.wrong.id);
    });
  });

  it('(h) the -CXL of an old goods receipt cancel moves only with apply, and other decisions than those of the dry run are refused', async () => {
    await inWorld(async (tx, w) => {
      const { number, original, cxl } = await sttPair(tx, w);
      const legacyClass = async () => (await planSttCancelLegacy(tx, { sttNumbers: [number] })).map((r) => r.cls);
      expect(await legacyClass()).toEqual(['C']);
      const ids = [original.id, cxl.id];
      const first = await dryRun(tx, ids);
      expect(first.plan.rows.map((r) => [r.key, r.cls, r.cause, r.choices])).toEqual([[key(cxl.id), 'repair', 'legacy-stt-pair', ['skip', 'apply']]]);
      expect(first.manifest.approvalHash).toBeNull();

      const undecided = await dryRun(tx, ids, {});
      await expect(runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved: undecided, decisions: { [key(cxl.id)]: 'apply' } }, tx)).rejects.toThrow('the decisions differ');
      const { matches } = await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved: undecided }, tx);
      expect(matches.map((m) => m.status)).toEqual(['skipped-by-decision']);
      expect(await yearsOf(tx, cxl)).toEqual([w.wrong.id, w.wrong.id, w.wrong.id]);

      await applyRun(tx, ids, { [key(cxl.id)]: 'apply' });
      expect(await yearsOf(tx, cxl)).toEqual([w.fy.id, w.fy.id, w.fy.id]);
      expect(await yearsOf(tx, original)).toEqual([w.wrong.id, w.wrong.id, w.wrong.id]);
      // e1-stt-cancel-model can finish the pair now.
      expect(await legacyClass()).toEqual(['A']);
    });
  });

  // No partyImpact or registerImpact here: a retag changes no account, party, date or amount, so no such difference can grow and no row turns to review for it.
  it('(i) (g) parties and registers differ from the ledger exactly as before', async () => {
    await inWorld(async (tx, w) => {
      const party = await revisionJournal(tx, w);
      const register = await legacyJournal(tx, w.wrongBook, { day: day('02-10'), lines: [{ accountId: w.registers.guarantee.id, debit: 50 }, { accountId: w.accounts.capital.id, credit: 50 }] });
      const registers = ['guarantees'] as const;
      const before = await registerDifferences(tx, day('06-15'), registers);
      expect(before.size).toBeGreaterThan(0);
      await assertImpactNotWorse(tx, { partyIds: [w.supplier.id], registers: { names: registers, day: day('06-15') } }, () => applyRun(tx, [party.id, register.id]));
      await assertRegistersMatchGl(tx, day('06-15'), { registers, before });
      expect(await mismatches(tx, party.id, register.id)).toBe(0);
    });
  });

  it('(f) the undo waits for the undo of e11-ale-resync, which rebuilt a moved journal, and works after it', async () => {
    await inWorld(async (tx, w) => {
      const [differs, plain] = [await revisionJournal(tx, w, { ledgerLines: revision(w, 60) }), await revisionJournal(tx, w)];
      await tx.$executeRaw`UPDATE journal_entries SET source_type = 'MANUAL' WHERE id = ${differs.id}`;
      const ids = [differs.id, plain.id];
      const before = await snapshot(tx, w, ids)();
      const { runId } = await applyRun(tx, ids);
      const undo = () => runRepairInTx(script(...ids), { mode: 'undo', now: NOW, runId }, tx);

      const resync = aleResyncScript({ scope: { journalIds: ids }, clock: () => NOW });
      const rebuilt = await runRepairInTx(resync, { mode: 'apply', now: NOW, approved: await runRepairInTx(resync, { mode: 'dry-run', now: NOW }, tx) }, tx);
      expect(rebuilt.outcomes).toEqual([{ key: key(differs.id), status: 'applied' }]);
      await expect(undo()).rejects.toThrow(`changed-since-repair: ${key(differs.id)}`);

      await runRepairInTx(resync, { mode: 'undo', now: NOW, runId: rebuilt.runId }, tx);
      await undo();
      const after = await snapshot(tx, w, ids)();
      const kept = new Set(before.ledger.map((r) => r.id));
      expect({ ...after, ledger: after.ledger.filter((r) => kept.has(r.id)) }).toEqual(before);
      expect(after.ledger.filter((r) => !kept.has(r.id)).map((r) => r.isCancelled)).toEqual([true, true]);
    });
  });

  it('leaves a journal whose document has ledger rows of its own, so the close check keeps seeing the double', async () => {
    await inWorld(async (tx, w) => {
      const number = `INV-LAMA-${tag()}`;
      const document = { status: 'Submitted', updated_at: 'now', date: day('02-10'), party_id: w.customer.id, fiscal_year_id: w.wrong.id, created_by: w.userId };
      const invoiceId = await insertRow(tx, 'sales_invoices', { ...document, invoice_number: number, grand_total: '100.00', outstanding: '100.00' });
      const sale: ReportLine[] = [{ accountId: w.accounts.receivable.id, debit: 100, partyId: w.customer.id }, { accountId: w.accounts.revenue.id, credit: 100 }];
      const receipt: ReportLine[] = [{ accountId: w.accounts.cash.id, debit: 40 }, { accountId: w.accounts.receivable.id, credit: 40, partyId: w.customer.id }];
      const own = await legacyJournal(tx, w.wrongBook, { day: day('02-10'), entryNumber: `JV-${number}`, lines: sale });
      const satellite = await revisionJournal(tx, w, { entryNumber: `JV-${number}-CORR` });
      const paid = await legacyJournal(tx, w.wrongBook, { day: day('02-10'), lines: receipt });
      const paymentId = await insertRow(tx, 'payments', {
        ...document, payment_number: `PAY-LAMA-${tag()}`, payment_type: 'Receive', account_id: w.accounts.cash.id, amount: '40.00', journal_entry_id: paid.id,
      });
      const plain = await revisionJournal(tx, w, { entryNumber: `JV-${number}0` });
      const ids = [own.id, satellite.id, paid.id, plain.id];
      const early = await dryRun(tx, ids);
      expect(early.matches.map((m) => m.status)).toEqual(ids.map(() => 'apply'));

      await legacyLedger(tx, w.wrongBook, { day: day('02-10'), lines: sale, referenceType: 'SalesInvoice', referenceId: invoiceId });
      // Already in the right year: the move would join the two there.
      await legacyLedger(tx, w.book, { day: day('02-10'), lines: receipt, referenceType: 'Payment', referenceId: paymentId });
      const doubles = async () => (await findNonJournalAle(tx, { fiscalYearId: w.wrong.id, referenceIds: [invoiceId], duplicatesOnly: true })).rows.map((g) => g.linkedJournal);
      expect(await doubles()).toEqual([`JV-${number}`]);
      const approved = await dryRun(tx, ids);
      expect(await verdicts(tx, ...ids)).toEqual([...[1, 2, 3].map(() => 'review doc-typed-ale'), 'repair journal-year-differs']);
      expect(rowOf(approved.plan.rows, own.id).detail).toMatchObject({
        document_ledger: `SalesInvoice ${number} ${w.wrong.name} D 100.00 C 100.00`, profit_effect: null, profit_in_wrong_year: `${w.wrong.name} 100.00`,
      });

      // An approval from before those rows does not move them either.
      const { matches } = await runRepairInTx(script(...ids), { mode: 'apply', now: NOW, approved: early }, tx);
      expect(Object.fromEntries(matches.map((m) => [m.key, m.status]))).toEqual({
        [key(own.id)]: 'changed-since-plan', [key(satellite.id)]: 'changed-since-plan', [key(paid.id)]: 'changed-since-plan', [key(plain.id)]: 'apply',
      });
      expect((await yearsOf(tx, own))[0]).toBe(w.wrong.id);
      expect((await yearsOf(tx, plain))[0]).toBe(w.fy.id);
      expect(await doubles()).toEqual([`JV-${number}`]);
    });
  });

  it('says that a difference with the lines moves along and blocks the close of the other year', async () => {
    await inWorld(async (tx, w) => {
      const [differs, bare, same] = [await revisionJournal(tx, w, { ledgerLines: revision(w, 60) }), await revisionJournal(tx, w, { ledgerLines: [] }), await revisionJournal(tx, w)];
      const ids = [differs.id, bare.id, same.id];
      const { plan } = await dryRun(tx, ids);
      expect(await verdicts(tx, ...ids)).toEqual(ids.map(() => 'repair journal-year-differs'));
      const { name } = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } });
      expect(rowOf(plan.rows, differs.id).detail).toMatchObject({ ledger_difference: 'amount-differs 80.00', note: expect.stringContaining(`blocks the close of ${name}`) });
      expect(rowOf(plan.rows, bare.id).detail).toMatchObject({ ledger_difference: 'no-ledger 200.00', note: expect.stringContaining('until e11-ale-resync settles it') });
      expect(rowOf(plan.rows, same.id).detail).toMatchObject({ ledger_difference: null, note: null });
      const blocking = async (fyId: string) => (await findAleJournalMismatches(tx, fyId)).map((m) => m.journalId).filter((id) => ids.includes(id)).sort();
      expect([await blocking(w.wrong.id), await blocking(w.fy.id)]).toEqual([[differs.id, bare.id].sort(), []]);
      await applyRun(tx, ids);
      expect([await blocking(w.wrong.id), await blocking(w.fy.id)]).toEqual([[], [differs.id, bare.id].sort()]);
    });
  });

  it('leaves to a person: rows in a third year, rows dated in another year, rows that do not balance', async () => {
    await inWorld(async (tx, w) => {
      const third = await revisionJournal(tx, w, { ledgerFyIds: [undefined, w.third.id] });
      const strayOnly = await revisionJournal(tx, w, { book: w.book, ledgerFyIds: [undefined, w.third.id] });
      const dated = await revisionJournal(tx, w);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET date = ${`${WRONG}-12-30`}::timestamp WHERE id = ${dated.ledgerIds[1]}`;
      const unbalanced = await revisionJournal(tx, w, { ledgerLines: [{ accountId: w.accounts.expense.id, debit: 100 }] });
      const ids = [third.id, strayOnly.id, dated.id, unbalanced.id];
      expect(await verdicts(tx, ...ids)).toEqual(['review ledger-year-differs', 'review ledger-year-differs', 'review ledger-date-differs', 'review ledger-unbalanced']);
      const before = await snapshot(tx, w, ids)();
      expect((await applyRun(tx, ids)).matches).toEqual([]);
      expect(await snapshot(tx, w, ids)()).toEqual(before);

      // The way out the CSV names: cancelled, they are clean for this script and for the sync check.
      for (const row of (await dryRun(tx, ids)).plan.rows) expect(row.detail.note).toContain('cancel the journal or its document in the menu');
      for (const id of ids) expect(await voidJournalByIdInTx(tx, id)).toBe(true);
      expect((await dryRun(tx, ids)).plan.rows).toEqual([]);
      expect((await findAleJournalMismatches(tx, { journalIds: ids })).total).toBe(0);
    });
  });

  it('names a date without a fiscal year and ledger rows without a journal, and ignores journals in the right year', async () => {
    await inWorld(async (tx, w) => {
      const undated = await revisionJournal(tx, w, { day: `${Y + 1}-02-10` });
      const right = await revisionJournal(tx, w, { book: w.book });
      const gone = `hilang-${tag()}`;
      await legacyLedger(tx, w.wrongBook, { day: day('02-10'), lines: revision(w, 10), referenceType: 'JournalEntry', referenceId: gone });
      expect(await verdicts(tx, undated.id, gone)).toEqual(['no-fiscal-year journal-year-differs', 'handled-elsewhere journal-gone']);
      expect((await dryRun(tx, [right.id])).plan.rows).toEqual([]);
    });
  });
});
