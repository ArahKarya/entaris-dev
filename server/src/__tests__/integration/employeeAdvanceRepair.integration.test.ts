/**
 * Integration test of scripts/repair/e11-employee-advance.ts (E8-R11, PR-11.A3), fixture year 2520. The tests of
 * a closed year use 2528 and the open year after it (reserves of plan §6.3). All of them exist only inside the
 * rolled-back transaction, and the plan is limited to the fixture's days and its own advance account.
 *
 * - Advances of 5 + 2 + 3 jt that nobody could account for: opened, named and registered, the sub-ledger is the
 *   ledger's 10 jt; the opened one is settled to 0.
 * - An advance closed by a manual journal, also of a closed year: review until its journal is named, then linked
 *   without a journal; that year keeps every row and the Journal menu no longer cancels the journal.
 * - One journal for two requests, a journal taken back by hand, an opening above the balance: review. A new advance
 *   after the closing takes nothing back. Links of one run hold over its batches and a resume.
 * - A return is written after the advance it needs, whatever the order of their ids.
 * - What is left of an account: a journal on decision only, retained earnings for the part of a closed year; it waits
 *   for the requests that still take a decision, and for no other.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import journalsRouter from '../../routes/journals';
import systemAccountsRouter from '../../routes/systemAccounts';
import { employeeAdvanceScript } from '../../scripts/repair/e11-employee-advance';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { assignCashBookRowEmployeeInTx } from '../../services/cashBookEmployee';
import { findEmployeeAdvanceDiffs } from '../../services/employeeAdvanceCheck';
import { advanceStandings, loadAdvanceFacts } from '../../services/employeeAdvanceLedger';
import { registerAdvanceOpeningInTx } from '../../services/employeeAdvanceOpening';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { postSettlementInTx, saveSettlementDraftInTx, submitSettlementInTx } from '../../services/paymentRequestSettlementService';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { voidJournalInTx } from '../../utils/journalCancel';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertRegistersMatchGl, createRegisterWorld, mapRegisterRole, paidAdvance, registerDifferences, type RegisterSnapshot, type RegisterWorld } from '../helpers/registerFixture';
import { closeFixtureYear, insertRow, legacyJournal } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions, type DryRunResult,
} from '../helpers/repairRun';
import { assertReportsAgree, leaf, postReportJournal, setCutoverDay, type ReportLine } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2520;
const CLOSED = 2528;
const JT = 1_000_000;
const T = 180_000;

let prisma: PrismaClient;
let pool: Pool;
let dir: string;
let files = 0;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'e11-a3-'));
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

interface User { id: string; username: string }
interface World extends RegisterWorld {
  now: Date;
  today: string;
  script: RepairScript;
  /** Id of the advance account. */
  advance: string;
  retained: string;
  budi: User;
  sari: User;
  before: RegisterSnapshot;
}

/** A rolled-back world of `year` (cut-over on its 1 January), at 10:00 WIB of 15 June of `year` or of the open year after it. */
async function inWorld(year: number, fn: (tx: Tx, w: World) => Promise<void>, { nextYear = false } = {}): Promise<void> {
  const today = `${nextYear ? year + 1 : year}-06-15`;
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, year);
      if (nextYear) await createFiscalYear(tx, { year: year + 1 });
      const retained = (await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING')).id;
      await mapRegisterRole(tx, 'RETAINED_EARNINGS', retained);
      await setCutoverDay(tx, `${year}-01-01`);
      const person = async (): Promise<User> => {
        const { userId } = await createCapUser(tx, []);
        return tx.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, username: true } });
      };
      const advance = base.registers.employeeAdvance.id;
      const w: World = {
        ...base, retained, advance, today, now: new Date(`${today}T03:00:00Z`), budi: await person(), sari: await person(),
        script: employeeAdvanceScript({ from: `${year}-01-01`, accountIds: [advance] }), before: await registerDifferences(tx, today, ['advances']),
      };
      await fn(tx, w);
      // (g) whatever the test repaired or left alone
      await assertReportsAgree(tx, { day: `${today.slice(0, 4)}-12-31`, fyStart: `${today.slice(0, 4)}-01-01` });
      throw new RollbackSentinel();
    }, { timeout: T });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  }
}

// ---- old data ----

/** A hand-made journal on the advance account, in jt; negative takes money off it. The other side is cash or `counter`. */
async function byHand(tx: Tx, w: World, at: string, jt: number, counter = w.accounts.cash.id) {
  const [debit, credit] = [Math.max(jt, 0) * JT, Math.max(-jt, 0) * JT];
  const lines: ReportLine[] = [{ accountId: w.advance, debit, credit }, { accountId: counter, debit: credit, credit: debit }];
  return (await postReportJournal(tx, w, { at, lines, accountRule: DOCUMENT_RULE, narration: 'IT-A3 jurnal manual' })).journal;
}

/** An advance request paid while its type asked for no settlement. */
async function oldAdvance(tx: Tx, w: World, day: string, jt: number) {
  const paid = await paidAdvance(tx, w, { day, amount: jt * JT });
  await tx.$executeRaw`UPDATE payment_requests SET settlement_status = NULL WHERE id = ${paid.request.id}`;
  return { ...paid, id: paid.request.id, number: paid.request.number, key: `PR-${paid.request.id}` };
}

/** A posted cash book row from before the employee was asked for; negative for a return. */
async function oldCashRow(tx: Tx, w: World, day: string, jt: number, id: string = crypto.randomUUID()): Promise<{ id: string; key: string }> {
  const journal = await byHand(tx, w, day, jt);
  await tx.$executeRaw`UPDATE journal_entries SET source_type = 'CASH_BOOK' WHERE id = ${journal.id}`;
  const draftId = await insertRow(tx, 'cash_book_drafts', {
    draft_number: `DKB-LAMA-${id.slice(0, 13)}`, status: 'Posted', title: 'Kas lama', entry_date: day, cash_account_id: w.accounts.cash.id, created_by_id: w.userId, updated_at: 'now',
  });
  await insertRow(tx, 'cash_book_draft_rows', {
    id, draft_id: draftId, idx: 1, row_date: day, description: 'Kasbon lama', amount: Math.abs(jt) * JT, direction: jt > 0 ? 'keluar' : 'masuk',
    txn_type: jt > 0 ? 'uang_muka' : 'terima_kasbon', account_id: w.advance, journal_entry_id: journal.id,
  });
  return { id, key: `${jt > 0 ? 'ADV' : 'RET'}-${id}` };
}

// ---- script ----

/** The accountant's file: key, username, and for an OPENING line its amount in jt and day. */
function answersFile(lines: readonly (readonly [string, User, number?, string?])[]): Record<string, string> {
  const file = path.join(dir, `${++files}.csv`);
  const rows = lines.map(([key, user, jt, date]) => [key, user.username, jt === undefined ? '' : (jt * JT).toFixed(2), date ?? ''].join(','));
  writeFileSync(file, ['key,employee,amount,date', ...rows].join('\n'));
  return { answers: file };
}
const input = (w: World, options: Record<string, string> = {}, decisions: Decisions = {}) => ({ now: w.now, options, decisions });
const plan = (tx: Tx, w: World, options: Record<string, string> = {}, decisions: Decisions = {}): Promise<DryRunResult> =>
  runRepairInTx(w.script, { mode: 'dry-run', ...input(w, options, decisions) }, tx);
const apply = (tx: Tx, w: World, approved: DryRunResult, batchSize?: number) => runRepairInTx(w.script, { mode: 'apply', now: w.now, approved, batchSize }, tx);
const rowOf = ({ plan: { rows } }: DryRunResult, key: string) => rows.find((r) => r.key === key)!;
const verdicts = ({ plan: { rows } }: DryRunResult) => rows.map((r) => [r.key.split('-')[0], r.cls, r.cause]);
const statuses = (run: Awaited<ReturnType<typeof apply>>) => run.outcomes.map((o) => o.status);

const balance = async (tx: Tx, w: World, id = w.advance) => Number((await accountBalancesAsOf(tx, w.today, { accountIds: [id] })).get(id)?.balance ?? 0) / JT;
/** The health check on the fixture's account, in jt. */
const diff = async (tx: Tx, w: World) => Number((await findEmployeeAdvanceDiffs(tx, { asOf: w.today })).find((r) => r.accountId === w.advance)?.difference ?? 0) / JT;
const registersMatch = (tx: Tx, w: World) => assertRegistersMatchGl(tx, w.today, { registers: ['advances'], before: w.before });
/** What each employee owes, in jt. */
async function owed(tx: Tx, w: World): Promise<Map<string | null, number>> {
  return new Map(advanceStandings(await loadAdvanceFacts(tx), w.today).map((s) => [s.employeeId, s.balance.toNumber() / JT]));
}
const requestNow = (tx: Tx, id: string) => tx.paymentRequest.findUniqueOrThrow({
  where: { id }, select: { settlementStatus: true, settlementJournalId: true, settlementDate: true, journals: { select: { journalEntryId: true, advanceAmount: true, originDay: true } } },
});
const register = (w: World) => ({ partyIds: [], registers: { names: ['advances' as const], day: w.today } });

d('advances nobody could account for', () => {
  it('5 + 2 + 3 jt: opened, named and registered, the sub-ledger is the 10 jt of the ledger (a, b, c, f, g)', async () => {
    await inWorld(Y, async (tx, w) => {
      await byHand(tx, w, `${Y}-01-01`, 3, w.accounts.capital.id);
      const { id, employeeId, finance } = await oldAdvance(tx, w, `${Y}-02-01`, 5);
      const cash = await oldCashRow(tx, w, `${Y}-02-10`, 2);
      expect([await balance(tx, w), await diff(tx, w)]).toEqual([10, 3]);

      const asked = await assertDryRunWritesNothing(w.script, input(w), tx);
      expect(verdicts(asked)).toEqual([['ADV', 'review', 'employee-needed'], ['PR', 'repair', 'no-closing-journal'], ['REST', 'review', 'unnamed-balance']]);
      expect(asked.plan.rows.filter((r) => r.choices)).toEqual([]);

      const answered = input(w, answersFile([[cash.key, w.budi], ['OPENING', w.sari, 3]]));
      const full = await assertDryRunWritesNothing(w.script, answered, tx);
      expect(verdicts(full)).toEqual([['ADV', 'repair', 'without-employee'], ['OPENING', 'repair', 'unnamed-balance'], ['PR', 'repair', 'no-closing-journal']]);
      expect(rowOf(full, `OPENING-${w.sari.id}-${Y}0101`).impact).toMatchObject([{ role: 'EMPLOYEE_ADVANCE', key: w.advance }]);
      const journals = await tx.journalEntry.count();
      const snapshot = async () => [await requestNow(tx, id), [...await owed(tx, w)], await diff(tx, w), await tx.employeeAdvanceOpening.count({ where: { cancelledAt: null } })];
      await assertUndoRestores(w.script, answered, tx, snapshot);

      const approved = await plan(tx, w, answered.options);
      await assertImpactNotWorse(tx, register(w), () => apply(tx, w, approved));
      expect(await owed(tx, w)).toEqual(new Map([[employeeId, 5], [w.budi.id, 2], [w.sari.id, 3]]));
      expect([await balance(tx, w), await diff(tx, w), await tx.journalEntry.count()]).toEqual([10, 0, journals]);
      await registersMatch(tx, w);
      await assertRepairIdempotent(w.script, answered, tx);
      expect((await plan(tx, w, answered.options)).plan.rows).toEqual([]);

      // The opened request goes through its settlement like any other.
      const requester = { id: employeeId, role: 'Staff', isSuperAdmin: false, isFinance: false };
      await saveSettlementDraftInTx(tx, id, requester, { lines: [{ description: 'Tiket', amount: 5 * JT, expenseDate: `${Y}-02-05`, expenseAccountId: w.accounts.expense.id }] } as never);
      await submitSettlementInTx(tx, id, requester);
      const [line] = await tx.paymentRequestSettlementLine.findMany({ where: { paymentRequestId: id } });
      await postSettlementInTx(tx, id, finance, { settlementDate: `${Y}-02-20`, lineAccounts: [{ id: line.id, expenseAccountId: w.accounts.expense.id }] }, { now: w.now });
      expect([(await requestNow(tx, id)).settlementStatus, (await owed(tx, w)).has(employeeId), await balance(tx, w)]).toEqual(['SETTLED', false, 5]);
      await registersMatch(tx, w);
    });
  }, T);

  it('a return is written after the advance it needs, whatever their ids and batches; above it, it stays review (i)', async () => {
    await inWorld(Y, async (tx, w) => {
      const back = await oldCashRow(tx, w, `${Y}-03-10`, -2, '00000000-0000-4000-8000-000000002520');
      const given = await oldCashRow(tx, w, `${Y}-03-01`, 5, 'ffffffff-ffff-4fff-8fff-ffffffff2520');
      const tooMuch = await oldCashRow(tx, w, `${Y}-03-20`, -4);
      expect(rowOf(await plan(tx, w, answersFile([[back.key, w.budi]])), back.key)).toMatchObject({ cls: 'review', cause: 'cash-book-advance-exceeded' });

      const answered = input(w, answersFile([[given.key, w.budi], [back.key, w.budi], [tooMuch.key, w.budi]]));
      const approved = await plan(tx, w, answered.options);
      expect([given, back, tooMuch].map((r) => [rowOf(approved, r.key).cls, rowOf(approved, r.key).cause]))
        .toEqual([['repair', 'without-employee'], ['repair', 'without-employee'], ['review', 'cash-book-advance-exceeded']]);
      const rowsNow = async () => (await tx.cashBookDraftRow.findMany({ where: { id: { in: [given.id, back.id, tooMuch.id] } }, orderBy: { id: 'asc' } })).map((r) => r.employeeId);
      await assertUndoRestores(w.script, answered, tx, rowsNow);

      const run = await apply(tx, w, await plan(tx, w, answered.options), 1);
      expect(statuses(run)).toEqual(['applied', 'applied']);
      expect(await owed(tx, w)).toEqual(new Map([[null, -4], [w.budi.id, 3]]));
      // A return entered since then needs the name the undo would take off.
      const later = await oldCashRow(tx, w, `${Y}-04-01`, -3);
      await assignCashBookRowEmployeeInTx(tx, later.id, w.budi.id);
      await expect(runRepairInTx(w.script, { mode: 'undo', now: w.now, runId: run.runId }, tx)).rejects.toThrow('sudah dikembalikan');
      await registersMatch(tx, w);
    });
  }, T);

  it('a return whose advance is skipped is refused in the dry run, not left alone by the apply', async () => {
    await inWorld(Y, async (tx, w) => {
      const [given, back] = [await oldCashRow(tx, w, `${Y}-03-01`, 5), await oldCashRow(tx, w, `${Y}-03-10`, -2)];
      const answers = answersFile([[given.key, w.budi], [back.key, w.budi]]);
      await expect(plan(tx, w, answers, { [given.key]: 'skip' })).rejects.toThrow(`${back.key} depends on rows that are not written: ${given.key}`);
      expect(statuses(await apply(tx, w, await plan(tx, w, answers, { [back.key]: 'skip' })))).toEqual(['applied']);
      expect(await owed(tx, w)).toEqual(new Map([[w.budi.id, 5], [null, -2]]));
    });
  }, T);

  it('an opening above the unnamed balance, alone or together, or in a closed year is not written (i)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await byHand(tx, w, `${CLOSED}-01-01`, 3, w.accounts.capital.id);
      await closeFixtureYear(tx, w.fy.id);
      const opening = async (...lines: [User, number, string?][]) => (await plan(tx, w, answersFile(lines.map(([u, jt, day]) => ['OPENING', u, jt, day] as const)))).plan.rows
        .filter((r) => r.key.startsWith('OPENING')).map((r) => [Number(r.amount) / JT, r.cls, r.cause]).sort();
      expect(await opening([w.budi, 3.1])).toEqual([[3.1, 'review', 'advance-opening-exceeded']]);
      expect(await opening([w.budi, 2], [w.sari, 1.5])).toEqual([[1.5, 'review', 'advance-opening-exceeded'], [2, 'repair', 'unnamed-balance']]);
      expect(await opening([w.budi, 2, `${CLOSED}-02-01`])).toEqual([[2, 'closed-year', 'closed-year']]);
      expect(await opening([w.budi, 2, `${CLOSED - 1}-02-01`])).toEqual([[2, 'review', 'advance-opening-day-invalid']]);
      await expect(plan(tx, w, answersFile([['OPENING', { id: '', username: 'tidak-ada' }, 1]]))).rejects.toThrow('users that do not exist');

      const answered = answersFile([['OPENING', w.budi, 2], ['OPENING', w.sari, 1]]);
      const approved = await plan(tx, w, answered);
      expect(statuses(await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, approved)))).toEqual(['applied', 'applied']);
      expect(await owed(tx, w)).toEqual(new Map([[w.budi.id, 2], [w.sari.id, 1]]));
      expect(await tx.employeeAdvanceOpening.count({ where: { employeeId: w.budi.id, asOf: new Date(`${CLOSED + 1}-01-01`) } })).toBe(1);
      await registersMatch(tx, w);
    }, { nextYear: true });
  }, T);
});

d('advances closed by a manual journal', () => {
  it('of a closed year: review until its journal is named, then linked; that year keeps every row (a, b, c, e, f, g)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      // 3 jt of opening money stay unnamed: they were there before the closing journal, so linking it is still right.
      await byHand(tx, w, `${CLOSED}-01-01`, 3, w.accounts.capital.id);
      const { id, key, number } = await oldAdvance(tx, w, `${CLOSED}-02-01`, 5);
      const closing = await byHand(tx, w, `${CLOSED}-11-05`, -5, w.accounts.expense.id);
      await closeFixtureYear(tx, w.fy.id);
      expect(await diff(tx, w)).toBe(-2);

      const link = `link-closing:${closing.entryNumber}`;
      const asked = await assertDryRunWritesNothing(w.script, input(w), tx);
      expect(rowOf(asked, key)).toMatchObject({ cls: 'review', cause: 'closed-by-hand', yearClosed: true, choices: ['skip', 'open', link], detail: { document: number, reason: expect.stringContaining('credits the account again') } });
      expect(rowOf(asked, `REST-${w.advance}`)).toMatchObject({ cls: 'review', cause: 'requests-open', choices: undefined });
      // Without a decision nothing is written (question #22).
      expect(asked.matches).toMatchObject([{ key, status: 'skipped-by-decision', decision: 'skip' }]);

      const decided = input(w, {}, { [key]: link });
      expect((await assertDryRunWritesNothing(w.script, decided, tx)).effective).toMatchObject([{ lines: [], impact: [{ key: w.advance }] }]);
      const snapshot = async () => [await requestNow(tx, id), await diff(tx, w)];
      await assertClosedYearUntouched(tx, [w.fy.id], () => assertUndoRestores(w.script, decided, tx, snapshot));

      const journals = await tx.journalEntry.count();
      const run = await assertClosedYearUntouched(tx, [w.fy.id], async () => apply(tx, w, await plan(tx, w, {}, { [key]: link })));
      expect(statuses(run)).toEqual(['applied']);
      expect(await requestNow(tx, id)).toMatchObject({
        settlementStatus: 'SETTLED', settlementJournalId: closing.id, settlementDate: new Date(`${CLOSED}-11-05`), journals: [{ journalEntryId: closing.id, originDay: new Date(`${CLOSED}-11-05`) }],
      });
      expect([await diff(tx, w), await tx.journalEntry.count()]).toEqual([3, journals]);
      await assertRepairIdempotent(w.script, decided, tx);

      // The rest is the opening money; once it is named, the link cannot be undone beneath it.
      const opening = answersFile([['OPENING', w.sari, 3]]);
      await apply(tx, w, await plan(tx, w, opening));
      expect([await diff(tx, w), await owed(tx, w)]).toEqual([0, new Map([[w.sari.id, 3]])]);
      await registersMatch(tx, w);
      await expect(runRepairInTx(w.script, { mode: 'undo', now: w.now, runId: run.runId }, tx)).rejects.toThrow('kasbon yang terdaftar per karyawan');

      const control = await createCapUser(tx, ['journal.control', 'doc.cancel'], { perms: { journal: 'edit' } });
      const cancel = () => callRoute(journalsRouter, 'patch', '/:id/cancel', { ...control, params: { id: closing.id }, body: { reason: 'Salah catat' } });
      expect((await cancel()).status).toBe(400);
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false } });
      expect(await cancel()).toMatchObject({ status: 400, body: { error: expect.stringContaining('Pengajuan Pembayaran') } });
    }, { nextYear: true });
  }, T);

  it('an open-year journal with one ledger row of a closed year keeps that row (e)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      const next = (await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(`${CLOSED + 1}-01-01`) } })).id;
      const open = { ...w, fy: { ...w.fy, id: next } };
      const { key } = await oldAdvance(tx, open, `${CLOSED + 1}-02-01`, 5);
      const closing = await legacyJournal(tx, { fyId: next, userId: w.userId }, {
        day: `${CLOSED + 1}-03-01`, lines: [{ accountId: w.accounts.expense.id, debit: 5 * JT }, { accountId: w.advance, credit: 5 * JT }], ledgerFyIds: [w.fy.id, undefined],
      });
      await tx.$executeRaw`UPDATE journal_entries SET source_type = 'MANUAL' WHERE id = ${closing.id}`;
      await closeFixtureYear(tx, w.fy.id);
      const approved = await plan(tx, w, {}, { [key]: `link-closing:${closing.entryNumber}` });
      expect(statuses(await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, approved)))).toEqual(['applied']);
      await registersMatch(tx, w);
      // Both rows of the test journal in one year again, for the reports.
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET fiscal_year_id = ${next} WHERE reference_id = ${closing.id}`;
    }, { nextYear: true });
  }, T);

  it('one journal for two requests is no link: not for its sum, and not twice for one amount', async () => {
    await inWorld(Y, async (tx, w) => {
      const [a, b] = [await oldAdvance(tx, w, `${Y}-02-01`, 5), await oldAdvance(tx, w, `${Y}-02-02`, 3)];
      const both = await byHand(tx, w, `${Y}-03-01`, -8, w.accounts.expense.id);
      const asked = await plan(tx, w);
      for (const { key } of [a, b]) expect(rowOf(asked, key)).toMatchObject({ cls: 'review', cause: 'closing-unclear', choices: ['skip', 'open'] });
      await expect(plan(tx, w, {}, { [a.key]: `link-closing:${both.entryNumber}` })).rejects.toThrow('does not take the decision');
      await expect(plan(tx, w, {}, { [a.key]: { decision: 'open', counter: '6.1' } })).rejects.toThrow('rows take a counter account');

      const c = await oldAdvance(tx, w, `${Y}-04-01`, 4);
      const e = await oldAdvance(tx, w, `${Y}-04-02`, 4);
      const one = `link-closing:${(await byHand(tx, w, `${Y}-04-10`, -4, w.accounts.expense.id)).entryNumber}`;
      await expect(plan(tx, w, {}, { [c.key]: one, [e.key]: one })).rejects.toThrow('can settle only one request');
      expect(statuses(await apply(tx, w, await plan(tx, w, {}, { [c.key]: one })))).toEqual(['applied']);
      expect((await requestNow(tx, e.id)).settlementStatus).toBeNull();
      // The journal settles the other request now, so nothing is left that may have closed this one.
      expect(rowOf(await plan(tx, w), e.key)).toMatchObject({ cls: 'repair', cause: 'no-closing-journal' });
    });
  }, T);

  it('a new advance after the closing journal takes nothing back: the link is offered and its employee is named next', async () => {
    await inWorld(Y, async (tx, w) => {
      const { key, id, employeeId } = await oldAdvance(tx, w, `${Y}-02-01`, 5);
      const link = `link-closing:${(await byHand(tx, w, `${Y}-03-01`, -5, w.accounts.expense.id)).entryNumber}`;
      await byHand(tx, w, `${Y}-04-01`, 5);
      const asked = await plan(tx, w);
      expect(rowOf(asked, key)).toMatchObject({ cls: 'review', cause: 'closed-by-hand', choices: ['skip', 'open', link], detail: { reason: expect.stringContaining('now 0.00 off the register, is then 5000000.00 off') } });
      expect(asked.matches).toMatchObject([{ key, decision: 'skip' }]);
      const decided = await plan(tx, w, {}, { [key]: link });
      expect(decided.effective[0].impact?.map((i) => [Number(i.before) / JT, Number(i.after) / JT])).toEqual([[0, 5]]);
      expect(statuses(await apply(tx, w, decided))).toEqual(['applied']);
      expect((await requestNow(tx, id)).settlementStatus).toBe('SETTLED');
      await apply(tx, w, await plan(tx, w, answersFile([['OPENING', w.sari, 5, `${Y}-04-01`]])));
      expect([await owed(tx, w), (await owed(tx, w)).has(employeeId)]).toEqual([new Map([[w.sari.id, 5]]), false]);
      await registersMatch(tx, w);
    });
  }, T);

  it('links of one run hold over its batches, and over a resume after the first one', async () => {
    await inWorld(Y, async (tx, w) => {
      const requests = [await oldAdvance(tx, w, `${Y}-02-01`, 5), await oldAdvance(tx, w, `${Y}-02-02`, 5), await oldAdvance(tx, w, `${Y}-02-03`, 5)].sort((a, b) => (a.key < b.key ? -1 : 1));
      const links: string[] = [];
      for (const day of ['05', '06']) links.push(`link-closing:${(await byHand(tx, w, `${Y}-03-${day}`, -5, w.accounts.expense.id)).entryNumber}`);
      // The third was never closed; it is opened after both journals were linked.
      const decisions = { [requests[0].key]: links[0], [requests[1].key]: links[1], [requests[2].key]: 'open' };
      const now = () => Promise.all(requests.map(async (r) => (await requestNow(tx, r.id)).settlementStatus));
      const run = await apply(tx, w, await plan(tx, w, {}, decisions), 1);
      expect([statuses(run), await now(), await diff(tx, w)]).toEqual([Array(3).fill('applied'), ['SETTLED', 'SETTLED', 'OPEN'], 0]);
      await registersMatch(tx, w);
      await runRepairInTx(w.script, { mode: 'undo', now: w.now, runId: run.runId }, tx);
      expect(await now()).toEqual([null, null, null]);

      // The process dies in the second batch: the run keeps no end.
      const approved = await plan(tx, w, {}, decisions);
      let written = 0;
      const dying: RepairScript = { ...w.script, step: { ...w.script.step, apply: async (...args) => { written += 1; if (written === 2) throw new Error('proses mati'); return w.script.step.apply(...args); } } };
      await expect(runRepairInTx(dying, { mode: 'apply', now: w.now, approved, batchSize: 1 }, tx)).rejects.toThrow('proses mati');
      const end = await tx.auditLog.findFirstOrThrow({ where: { action: 'REPAIR_RUN_END', viaMeta: { path: ['approvalHash'], equals: approved.manifest.approvalHash! } } });
      await tx.$executeRaw`SELECT set_config('entaris.audit_purge', 'on', true)`;
      await tx.auditLog.delete({ where: { id: end.id } });
      expect(await now()).toEqual(['SETTLED', null, null]);
      // A new plan still shows the linked journal while the run has no end, and cannot use it.
      await expect(plan(tx, w, {}, { [requests[1].key]: links[0] })).rejects.toThrow('it can settle only one request');

      const resumed = await runRepairInTx(w.script, { mode: 'apply', now: w.now, approved, resumeRunId: end.entityId!, batchSize: 1 }, tx);
      expect([statuses(resumed), await now()]).toEqual([['applied', 'applied'], ['SETTLED', 'SETTLED', 'OPEN']]);
      await registersMatch(tx, w);
    });
  }, T);

  it('an advance that came back through the cash book in parts, without a name, is not opened by itself (i)', async () => {
    await inWorld(Y, async (tx, w) => {
      const { key, id } = await oldAdvance(tx, w, `${Y}-02-01`, 5);
      const parts = [await oldCashRow(tx, w, `${Y}-03-01`, -2), await oldCashRow(tx, w, `${Y}-03-20`, -3)];
      expect([await balance(tx, w), await diff(tx, w)]).toEqual([0, 0]);
      const asked = await plan(tx, w);
      expect(rowOf(asked, key)).toMatchObject({ cls: 'review', cause: 'closing-unclear', choices: ['skip', 'open'] });
      for (const { key: part } of parts) expect(rowOf(asked, key).detail.reason).toContain(`cash book ${rowOf(asked, part).detail.document}`);
      await apply(tx, w, await plan(tx, w, {}, {}));
      expect((await requestNow(tx, id)).settlementStatus).toBeNull();
    });
  }, T);

  it('a journal taken back by hand, or of another source, is not offered; the return in the cash book is named (i)', async () => {
    await inWorld(Y, async (tx, w) => {
      const { key, id } = await oldAdvance(tx, w, `${Y}-02-01`, 5);
      const closing = await byHand(tx, w, `${Y}-03-01`, -5, w.accounts.expense.id);
      const back = await byHand(tx, w, `${Y}-03-02`, 5, w.accounts.expense.id);
      expect(rowOf(await plan(tx, w), key)).toMatchObject({ cls: 'review', cause: 'closing-taken-back', choices: ['skip', 'open'] });
      // Marked as its reversal, the pair is no closing journal at all.
      await tx.journalEntry.update({ where: { id: closing.id }, data: { reversedById: back.id } });
      expect(rowOf(await plan(tx, w), key)).toMatchObject({ cls: 'repair', cause: 'no-closing-journal' });

      const returned = await oldCashRow(tx, w, `${Y}-04-01`, -5);
      const asked = await plan(tx, w);
      expect(rowOf(asked, key)).toMatchObject({ cls: 'review', cause: 'closing-unclear', detail: { reason: expect.stringContaining(`cash book ${rowOf(asked, returned.key).detail.document}`) } });
      await apply(tx, w, await plan(tx, w, {}, { [key]: 'open' }));
      expect((await requestNow(tx, id)).settlementStatus).toBe('OPEN');

      const other = await oldAdvance(tx, w, `${Y}-05-01`, 6);
      const untagged = await byHand(tx, w, `${Y}-05-02`, -6, w.accounts.expense.id);
      await tx.$executeRaw`UPDATE journal_entries SET source_type = NULL WHERE id = ${untagged.id}`;
      expect(rowOf(await plan(tx, w), other.key)).toMatchObject({ cls: 'review', cause: 'closing-unclear', choices: ['skip', 'open'] });
    });
  }, T);
});

d('approval and undo', () => {
  it('rows changed after the dry run are left alone, and so is a run whose decisions changed (d, h)', async () => {
    await inWorld(Y, async (tx, w) => {
      await byHand(tx, w, `${Y}-01-01`, 3, w.accounts.capital.id);
      const opened = await oldAdvance(tx, w, `${Y}-03-01`, 5);
      const cash = await oldCashRow(tx, w, `${Y}-02-10`, 2);
      const answers = answersFile([[cash.key, w.budi], ['OPENING', w.sari, 3]]);
      const approved = await plan(tx, w, answers);
      await tx.paymentRequest.update({ where: { id: opened.id }, data: { settlementStatus: 'OPEN' } });
      await assignCashBookRowEmployeeInTx(tx, cash.id, w.sari.id);
      await registerAdvanceOpeningInTx(tx, { employeeId: w.budi.id, amount: 1 * JT } as never, w.userId, w.now);
      const run = await apply(tx, w, approved);
      expect([run.outcomes, run.matches.map((m) => m.status)]).toEqual([[], Array(3).fill('changed-since-plan')]);
      expect(await owed(tx, w)).toEqual(new Map([[opened.employeeId, 5], [w.sari.id, 2], [w.budi.id, 1]]));

      const closed = await oldAdvance(tx, w, `${Y}-04-01`, 4);
      const closing = await byHand(tx, w, `${Y}-04-05`, -4, w.accounts.expense.id);
      const decided = await plan(tx, w, {}, { [closed.key]: 'open' });
      await expect(runRepairInTx(w.script, { mode: 'apply', now: w.now, approved: decided, decisions: { [closed.key]: `link-closing:${closing.entryNumber}` } }, tx)).rejects.toThrow('the decisions differ');
      expect((await requestNow(tx, closed.id)).settlementStatus).toBeNull();
    });
  }, T);

  it('an opened request whose settlement was started is not taken back', async () => {
    await inWorld(Y, async (tx, w) => {
      const { id, employeeId } = await oldAdvance(tx, w, `${Y}-02-01`, 5);
      const { runId } = await apply(tx, w, await plan(tx, w));
      await saveSettlementDraftInTx(tx, id, { id: employeeId, role: 'Staff', isSuperAdmin: false, isFinance: false }, { lines: [{ description: 'Tiket', amount: 5 * JT }] } as never);
      await expect(runRepairInTx(w.script, { mode: 'undo', now: w.now, runId }, tx)).rejects.toThrow('changed-since-repair');
      expect((await requestNow(tx, id)).settlementStatus).toBe('OPEN');
    });
  }, T);
});

d('what is left of the account', () => {
  it('short since an open year: a journal only on the counter account that is named (a, b, c, f, g)', async () => {
    await inWorld(Y, async (tx, w) => {
      // The settlement credits 4 jt that no document explains.
      await byHand(tx, w, `${Y}-02-01`, -4, w.accounts.expense.id);
      const key = `REST-${w.advance}`;
      const asked = await assertDryRunWritesNothing(w.script, input(w), tx);
      expect(rowOf(asked, key)).toMatchObject({ cls: 'review', cause: 'from-open-year', choices: ['skip', 'counter:'], originClosed: false });
      expect((await plan(tx, w)).matches).toMatchObject([{ key, status: 'skipped-by-decision' }]);
      const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.expense.id } });
      const cash = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cash.id } });
      await expect(plan(tx, w, {}, { [key]: `counter:${cash.accountNumber}` })).rejects.toThrow('akun kas atau bank');
      const guarantee = await tx.account.findUniqueOrThrow({ where: { id: w.registers.guarantee.id } });
      await expect(plan(tx, w, {}, { [key]: `counter:${guarantee.accountNumber}` })).rejects.toThrow('away from its own register');

      const decided = input(w, {}, { [key]: `counter:${accountNumber}` });
      expect((await plan(tx, w, {}, decided.decisions)).effective[0].lines.map((l) => [Number(l.debit) / JT, Number(l.credit) / JT])).toEqual([[4, 0], [0, 4]]);
      const snapshot = async () => [await balance(tx, w), await balance(tx, w, w.accounts.expense.id)];
      await assertUndoRestores(w.script, decided, tx, snapshot);
      const approved = await plan(tx, w, {}, decided.decisions);
      await assertImpactNotWorse(tx, register(w), () => apply(tx, w, approved));
      expect(await snapshot()).toEqual([0, 0]);
      await registersMatch(tx, w);
      await assertRepairIdempotent(w.script, decided, tx);
    });
  }, T);

  it('short since both: retained earnings for the closed year, the named account for what came since (question #17)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await byHand(tx, w, `${CLOSED}-02-01`, -4, w.accounts.expense.id);
      await closeFixtureYear(tx, w.fy.id);
      const next = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(`${CLOSED + 1}-01-01`) } });
      const { name } = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } });
      await byHand(tx, { ...w, fy: { ...w.fy, id: next.id } }, `${CLOSED + 1}-02-01`, -1, w.accounts.expense.id);
      const [open, closed] = [`REST-${w.advance}`, `REST-${w.advance}-closed`];
      const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.expense.id } });
      const decisions = { [open]: `counter:${accountNumber}`, [closed]: 'apply' };
      const approved = await plan(tx, w, {}, decisions);
      expect([open, closed].map((k) => rowOf(approved, k)).map((r) => [Number(r.amount) / JT, r.cause, r.originClosed, r.originFiscalYear, r.choices]))
        .toEqual([[-1, 'from-open-year', false, next.name, ['skip', 'counter:']], [-4, 'from-closed-year', true, name, ['skip', 'apply', 'counter:']]]);
      await expect(plan(tx, w, {}, { [open]: 'apply' })).rejects.toThrow('does not take the decision');

      const balances = async () => [await balance(tx, w), await balance(tx, w, w.retained)];
      await assertClosedYearUntouched(tx, [w.fy.id], () => assertUndoRestores(w.script, input(w, {}, decisions), tx, balances));
      // The closed part alone: what is left then still comes from the open year.
      await apply(tx, w, await plan(tx, w, {}, { [closed]: 'apply' }));
      const rest = await plan(tx, w, {}, { [open]: `counter:${accountNumber}` });
      expect(verdicts(rest)).toEqual([['REST', 'review', 'from-open-year']]);
      expect(statuses(await apply(tx, w, rest))).toEqual(['applied']);
      expect(await balances()).toEqual([0, 4]);
      await registersMatch(tx, w);
    }, { nextYear: true });
  }, T);

  it('waits for the requests that take a decision until they get one, and for no other', async () => {
    await inWorld(Y, async (tx, w) => {
      await byHand(tx, w, `${Y}-01-05`, -4, w.accounts.expense.id);
      const key = `REST-${w.advance}`;
      const cancel = async (id: string) => voidJournalInTx(tx, await tx.journalEntry.findUniqueOrThrow({ where: { id }, include: { items: true } }), 'jurnal');
      // Paid, and its payment journal cancelled from the Journal menu of an old release.
      const lost = await oldAdvance(tx, w, `${Y}-02-01`, 5);
      await cancel(lost.journal.id);
      // Paid as an expense, before its type became an advance type.
      const expense = await oldAdvance(tx, w, `${Y}-02-02`, 2);
      await cancel(expense.journal.id);
      const lines: ReportLine[] = [{ accountId: w.accounts.expense.id, debit: 2 * JT, credit: 0 }, { accountId: w.accounts.cash.id, debit: 0, credit: 2 * JT }];
      const { journal } = await postReportJournal(tx, w, { at: `${Y}-02-02`, lines, narration: 'IT-A3 beban' });
      await tx.$executeRaw`UPDATE payment_requests SET journal_entry_id = ${journal.id} WHERE id = ${expense.id}`;
      await tx.$executeRaw`UPDATE payment_request_lines SET expense_account_id = ${w.accounts.expense.id} WHERE payment_request_id = ${expense.id}`;
      const part = await oldAdvance(tx, w, `${Y}-02-03`, 1);
      await tx.$executeRaw`UPDATE payment_requests SET total_amount = total_amount + 1 WHERE id = ${part.id}`;

      const free = await plan(tx, w);
      expect([rowOf(free, lost.key), rowOf(free, expense.key), rowOf(free, part.key)].map((r) => r?.cause)).toEqual(['no-advance-payment', undefined, 'advance-not-whole']);
      expect(rowOf(free, key)).toMatchObject({ cause: 'from-open-year', choices: ['skip', 'counter:'], detail: { reason: expect.stringContaining(`${part.number} (advance-not-whole)`) } });

      const closed = await oldAdvance(tx, w, `${Y}-03-01`, 5);
      const link = `link-closing:${(await byHand(tx, w, `${Y}-03-02`, -5, w.accounts.expense.id)).entryNumber}`;
      expect(rowOf(await plan(tx, w), key)).toMatchObject({ cause: 'requests-open', choices: undefined, detail: { reason: expect.stringContaining(closed.number) } });
      await apply(tx, w, await plan(tx, w, {}, { [closed.key]: 'skip' }));
      const after = await plan(tx, w);
      expect(rowOf(after, key)).toMatchObject({ cause: 'from-open-year', amount: expect.anything(), choices: ['skip', 'counter:'], detail: { reason: expect.stringContaining(`${closed.number} (closed-by-hand)`) } });
      const { accountNumber } = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.expense.id } });
      await expect(plan(tx, w, {}, { [closed.key]: link, [key]: `counter:${accountNumber}` })).rejects.toThrow('changes this rest');
      await apply(tx, w, await plan(tx, w, {}, { [closed.key]: link }));
      expect(await diff(tx, w)).toBe(-4);
      await apply(tx, w, await plan(tx, w, {}, { [key]: `counter:${accountNumber}` }));
      await registersMatch(tx, w);
    });
  }, T);

  it('short since a closed year: apply puts it on retained earnings, and that year keeps every row (e)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await byHand(tx, w, `${CLOSED}-02-01`, -4, w.accounts.expense.id);
      await closeFixtureYear(tx, w.fy.id);
      const key = `REST-${w.advance}-closed`;
      const approved = await plan(tx, w, {}, { [key]: 'apply' });
      expect(rowOf(approved, key)).toMatchObject({ cls: 'review', cause: 'from-closed-year', choices: ['skip', 'apply', 'counter:'], originClosed: true });
      expect(statuses(await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, approved)))).toEqual(['applied']);
      expect([await balance(tx, w), await balance(tx, w, w.retained)]).toEqual([0, 4]);
      await registersMatch(tx, w);
    }, { nextYear: true });
  }, T);

  it('what a role move left behind is swept, not repaired', async () => {
    await inWorld(Y, async (tx, w) => {
      const paid = await paidAdvance(tx, w, { day: `${Y}-02-01`, amount: 5 * JT });
      const to = (await leaf(tx, 'KASBON-BARU', 'ASSET', 'CURRENT_ASSET', 'OPERATING')).id;
      vi.useFakeTimers({ toFake: ['Date'], now: w.now });
      try {
        const moved = await callRoute(systemAccountsRouter, 'put', '/', { userId: w.userId, role: 'Admin', body: { mappings: [{ role: 'EMPLOYEE_ADVANCE', accountId: to }], transferBalance: true, reason: 'Pindah akun kasbon' } });
        expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      } finally {
        vi.useRealTimers();
      }
      await voidJournalInTx(tx, await tx.journalEntry.findUniqueOrThrow({ where: { id: paid.journal.id }, include: { items: true } }), 'jurnal');
      const found = await runRepairInTx(employeeAdvanceScript({ from: `${Y}-01-01`, accountIds: [w.advance, to] }), { mode: 'dry-run', ...input(w) }, tx);
      expect(verdicts(found)).toEqual([['REST', 'handled-elsewhere', 'remap-residue'], ['REST', 'handled-elsewhere', 'remap-residue']]);
    });
  }, T);
});
