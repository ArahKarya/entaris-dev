/**
 * Integration test of scripts/repair/e11-guarantee-register.ts (E8-R7, E8-R8, PR-11.A2), fixture year 2519. The
 * tests of a closed cut-over year use 2527 and the open year after it (reserves of plan §6.3). All of them
 * exist only inside the rolled-back transaction, and the plan is limited to the fixture's own guarantee account.
 *
 * - An old guarantee of 200 jt is registered without a journal: cash unchanged, register = ledger, then settled.
 * - Two lines above the balance: the second is refused, and the rest of the account waits until it is corrected.
 * - Completed with something left: open again, no journal; a remainder of Rp 1 is rounded off in the menu.
 * - Paid from the cut-over date on, on a shared account, named twice or registered already: not written.
 * - What is left of an account: by the period it arose in, posted on decision only.
 * - A closed year keeps every row, one of an open journal stamped with that year included.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import projectGuaranteesRouter from '../../routes/projectGuarantees';
import systemAccountsRouter from '../../routes/systemAccounts';
import { guaranteeRegisterScript } from '../../scripts/repair/e11-guarantee-register';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import type { RawAuditRow } from '../../services/audit/registersAuditTypes';
import { guaranteesSql } from '../../services/audit/registersAuditMoneySql';
import { registerExistingGuaranteeInTx } from '../../services/guarantees/guaranteeOpening';
import { findGuaranteeRegisterDiffs } from '../../services/guarantees/guaranteeRegisterCheck';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { invalidatePermissionCache } from '../../services/permissionService';
import { LINE_COLUMNS, type GuaranteeLine } from '../../services/repair/guaranteeLines';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertRegistersMatchGl, createRegisterWorld, depositGuarantee, mapRegisterRole, registerDifferences, type RegisterSnapshot, type RegisterWorld,
} from '../helpers/registerFixture';
import { closeFixtureYear, legacyJournal } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions, type DryRunResult,
} from '../helpers/repairRun';
import { assertReportsAgree, leaf, postReportJournal, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2519;
const CLOSED = 2527;
const JT = 1_000_000;
const T = 180_000;

let prisma: PrismaClient;
let pool: Pool;
let dir: string;
let files = 0;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'e11-a2-'));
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

interface World extends RegisterWorld {
  now: Date;
  today: string;
  account: string;
  customerName: string;
  retained: string;
  script: RepairScript;
  /** Register differences before the fixture. */
  before: RegisterSnapshot;
}

/** Only the Date clock moves: a role move is dated and ordered by it. */
const clockAt = (day: string) => vi.setSystemTime(new Date(`${day}T10:00:00+07:00`));

/** A rolled-back world of `year` (cut-over on its 1 January), at 10:00 WIB of 15 June of `year` or of the open year after it. */
async function inWorld(year: number, fn: (tx: Tx, w: World) => Promise<void>, { nextYear = false } = {}): Promise<void> {
  const today = `${nextYear ? year + 1 : year}-06-15`;
  vi.useFakeTimers({ toFake: ['Date'] });
  clockAt(today);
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
      const account = base.registers.guarantee.id;
      const w: World = {
        ...base, retained, account, today, now: new Date(`${today}T03:00:00Z`), script: guaranteeRegisterScript({ accountIds: [account] }),
        customerName: (await tx.party.findUniqueOrThrow({ where: { id: base.customer.id } })).name, before: await registerDifferences(tx, today, ['guarantees']),
      };
      await fn(tx, w);
      // (g) whatever the test repaired or left alone
      await assertReportsAgree(tx, { day: `${today.slice(0, 4)}-12-31`, fyStart: `${today.slice(0, 4)}-01-01` });
      throw new RollbackSentinel();
    }, { timeout: T, maxWait: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  }
}

// ---- old data ----

/** `amount` jt on the guarantee account against capital (negative: on the credit side), as an opening balance or a hand-made journal left it. */
const book = (tx: Tx, w: World, at: string, amount: number, accountId = w.account) => {
  const [debit, credit] = amount > 0 ? [accountId, w.accounts.capital.id] : [w.accounts.capital.id, accountId];
  const value = Math.abs(amount) * JT;
  return postReportJournal(tx, w, { at, accountRule: DOCUMENT_RULE, lines: [{ accountId: debit, debit: value }, { accountId: credit, credit: value }] });
};

const settle = (w: World, id: string, date: string, returnAmount: number, more: Record<string, unknown> = {}) =>
  callRoute(projectGuaranteesRouter, 'post', '/:id/settle', { userId: w.userId, params: { id }, body: { date, returnAmount, returnAccountId: w.accounts.cash.id, ...more } });

/** A deposit settled up to `left`, and completed all the same, as the old tolerance did. */
async function completedWith(tx: Tx, w: World, amount: number, left: number): Promise<string> {
  const { id } = await depositGuarantee(w, { day: `${w.year}-02-10`, amount });
  expect((await settle(w, id, `${w.year}-03-10`, amount - left)).status).toBe(201);
  await tx.$executeRaw`UPDATE project_guarantees SET status = 'Selesai' WHERE id = ${id}`;
  return id;
}

// ---- script ----

const lineOf = (w: World, over: Partial<GuaranteeLine> = {}): Partial<GuaranteeLine> => ({
  ref: 'A', party: w.customerName, guarantee_type: 'Pelaksanaan', project_name: 'IT-A2 Gudang', deposit_date: `${w.year - 1}-06-15`, amount: String(200 * JT), ...over,
});
/** The accountant's file. */
function linesFile(...lines: Partial<GuaranteeLine>[]): string {
  const file = path.join(dir, `${++files}.csv`);
  writeFileSync(file, [[...LINE_COLUMNS], ...lines.map((l) => LINE_COLUMNS.map((c) => l[c] ?? ''))].map((r) => r.join(',')).join('\n'));
  return file;
}
const input = (w: World, guarantees: string | null, decisions: Decisions = {}) => ({
  now: w.now, decisions, options: (guarantees ? { guarantees } : {}) as Record<string, string>,
});
const plan = (tx: Tx, w: World, guarantees: string | null = null, decisions: Decisions = {}): Promise<DryRunResult> =>
  runRepairInTx(w.script, { mode: 'dry-run', ...input(w, guarantees, decisions) }, tx);
const apply = (tx: Tx, w: World, approved: DryRunResult, batchSize?: number) => runRepairInTx(w.script, { mode: 'apply', now: w.now, approved, batchSize }, tx);
const rowOf = ({ plan: { rows } }: DryRunResult, key: string) => rows.find((r) => r.key === key);
const causes = ({ plan: { rows } }: DryRunResult) => rows.map((r) => [r.key.replace(/-.*/, r.key.startsWith('REG-') ? r.key.slice(3) : ''), r.cls, r.cause]);
const statuses = (run: { outcomes: { status: string }[] }) => run.outcomes.map((o) => o.status);

const balanceOf = async (tx: Tx, w: World, id: string) => Number((await accountBalancesAsOf(tx, w.today, { accountIds: [id] })).get(id)?.balance ?? 0) / JT;
/** The health check on the fixture's account, in jt. */
const diff = async (tx: Tx, w: World) => Number((await findGuaranteeRegisterDiffs(tx, { asOf: w.today })).find((r) => r.accountId === w.account)?.difference ?? 0) / JT;
const registersMatch = (tx: Tx, w: World) => assertRegistersMatchGl(tx, w.today, { registers: ['guarantees'], before: w.before });
/** Causes the 10.0 audit still names for a guarantee. */
const auditOf = async (tx: Tx, id: string) => (await tx.$queryRaw<RawAuditRow[]>(guaranteesSql())).filter((f) => f.key === id).map((f) => f.cause);
const active = (tx: Tx, w: World) => tx.projectGuarantee.findMany({
  where: { partyId: w.customer.id, status: { not: 'Dibatalkan' } }, orderBy: { createdAt: 'asc' },
  select: { projectName: true, amount: true, status: true, isOpening: true, journalEntryId: true, guaranteeAccountId: true, openingAsOf: true },
});
const journalCount = (tx: Tx, w: World) => tx.journalEntry.count({ where: { items: { some: { accountId: w.account } } } });

d('guarantees from before the cut-over date', () => {
  it('200 jt in the opening balance is registered without a journal, taken back, registered again and settled (a, b, c, f)', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-01-01`, 200);
      expect(await diff(tx, w)).toBe(200);
      const alone = await assertDryRunWritesNothing(w.script, input(w, null), tx);
      expect(causes(alone)).toEqual([['GL', 'review', 'from-opening']]);

      const file = linesFile(lineOf(w));
      const named = input(w, file);
      const approved = await assertDryRunWritesNothing(w.script, named, tx);
      expect(causes(approved)).toEqual([['REG-A', 'repair', 'unregistered']]);
      expect(rowOf(approved, 'REG-A')).toMatchObject({ detail: { counts_from: `${Y}-01-01`, account_id: w.account } });
      expect(approved.effective[0].lines).toEqual([]);
      expect(approved.corrections).toEqual([]);

      const journals = await journalCount(tx, w);
      const undone = await assertUndoRestores(w.script, named, tx, async () => [await diff(tx, w), await active(tx, w)]);
      expect(statuses(undone)).toEqual(['applied']);
      const cancelled = await tx.projectGuarantee.findFirstOrThrow({ where: { partyId: w.customer.id } });
      expect(cancelled).toMatchObject({ status: 'Dibatalkan', cancelReason: expect.stringContaining('MEMO-UJI-UNDO') });

      await assertImpactNotWorse(tx, { partyIds: [w.customer.id], registers: { names: ['guarantees'], day: w.today } }, async () => apply(tx, w, await plan(tx, w, file)));
      expect(await diff(tx, w)).toBe(0);
      await registersMatch(tx, w);
      expect(await active(tx, w)).toEqual([{
        projectName: 'IT-A2 Gudang', amount: new Prisma.Decimal(200 * JT), status: 'Disetor', isOpening: true, journalEntryId: null, guaranteeAccountId: w.account,
        openingAsOf: new Date(`${Y}-01-01T00:00:00.000Z`),
      }]);
      expect([await journalCount(tx, w), await balanceOf(tx, w, w.accounts.cash.id)]).toEqual([journals, 0]);
      await assertRepairIdempotent(w.script, named, tx);
      const again = await plan(tx, w, file);
      expect(causes(again)).toEqual([['REG-A', 'handled-elsewhere', 'already-registered']]);

      const { id } = await tx.projectGuarantee.findFirstOrThrow({ where: { partyId: w.customer.id, status: 'Disetor' } });
      expect((await settle(w, id, w.today, 200 * JT)).body).toMatchObject({ outstanding: 0, status: 'Selesai' });
      expect([await balanceOf(tx, w, w.account), await balanceOf(tx, w, w.accounts.cash.id)]).toEqual([0, 200]);
      await registersMatch(tx, w);
    });
  }, T);

  it('two lines above the balance: the second is refused and holds the rest of the account back (i)', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-01-01`, 205);
      const [a, b] = [lineOf(w, { ref: 'A', amount: String(150 * JT) }), lineOf(w, { ref: 'B', project_name: 'IT-A2 Jalan', amount: String(60 * JT) })];
      const over = await plan(tx, w, linesFile(b, a));
      expect(causes(over)).toEqual([['GL', 'review', 'lines-open'], ['REG-A', 'repair', 'unregistered'], ['REG-B', 'review', 'balance-unavailable']]);
      expect(rowOf(over, 'REG-B')).toMatchObject({ detail: { reason: expect.stringContaining('55000000.00') } });
      expect(rowOf(over, `GL-${w.account}`)).toMatchObject({ detail: { reason: expect.stringContaining('REG-B') } });
      expect(over.plan.rows.filter((r) => r.choices)).toEqual([]);

      // Corrected, with the 5 jt left written off on decision; one row per batch.
      const key = `GL-${w.account}`;
      const equity = await mappedAccount(tx, 'OPENING_EQUITY');
      const file = linesFile(a, { ...b, amount: String(50 * JT) });
      const approved = await plan(tx, w, file, { [key]: 'apply' });
      expect(rowOf(approved, key)).toMatchObject({
        cause: 'from-opening', choices: ['skip', 'apply', 'counter:'], detail: { counter: equity.accountNumber, registered_by_other_rows: '200000000.00' },
      });
      expect(Number(rowOf(approved, key)!.amount)).toBe(5 * JT);
      expect(statuses(await apply(tx, w, approved, 1))).toEqual(['applied', 'applied', 'applied']);
      expect((await active(tx, w)).map((g) => Number(g.amount) / JT)).toEqual([150, 50]);
      expect(await balanceOf(tx, w, w.account)).toBe(200);
      await registersMatch(tx, w);
      expect((await plan(tx, w)).plan.rows).toEqual([]);
    });
  }, T);

  it('paid from the cut-over date on: the way out is the menu, and its hand-made journal gets no proposed counter', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-02-01`, 30);
      const late = await plan(tx, w, linesFile(lineOf(w, { deposit_date: `${Y}-02-01`, amount: String(30 * JT) })));
      expect(causes(late)).toEqual([['GL', 'review', 'lines-open'], ['REG-A', 'review', 'not-before-cutover']]);
      expect(rowOf(late, 'REG-A')).toMatchObject({ detail: { reason: expect.stringContaining('cancel the journal') } });
      // Dated before it, the money still was not there on the opening day.
      expect(rowOf(await plan(tx, w, linesFile(lineOf(w, { amount: String(30 * JT) }))), 'REG-A')).toMatchObject({ cls: 'review', cause: 'balance-unavailable' });
      const row = rowOf(await plan(tx, w), `GL-${w.account}`);
      expect(row).toMatchObject({ cause: 'from-open-year', choices: ['skip', 'counter:'], detail: { counter: null } });
      await expect(plan(tx, w, null, { [row!.key]: 'apply' })).rejects.toThrow('does not take the decision');
      // Without a decision the default is skip.
      expect((await plan(tx, w)).matches).toMatchObject([{ status: 'skipped-by-decision', decision: 'skip' }]);
    });
  }, T);

  it('named twice, registered in the menu already, or an unknown party: review until the accountant tells them apart', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-01-01`, 200);
      const [a, b] = [lineOf(w, { amount: String(50 * JT) }), lineOf(w, { ref: 'B', amount: String(50 * JT) })];
      expect(causes(await plan(tx, w, linesFile(a, b))).slice(1)).toEqual([['REG-A', 'review', 'listed-twice'], ['REG-B', 'review', 'listed-twice']]);
      const other = { ...b, project_name: 'IT-A2 Jalan' };
      expect(causes(await plan(tx, w, linesFile(a, other))).slice(1)).toEqual([['REG-A', 'review', 'looks-registered'], ['REG-B', 'review', 'looks-registered']]);
      expect(rowOf(await plan(tx, w, linesFile({ ...a, party: 'Tidak Ada' })), 'REG-A')).toMatchObject({ cls: 'review', cause: 'party-unknown' });

      const file = linesFile({ ...a, not_a_duplicate: 'yes' }, { ...other, not_a_duplicate: 'yes' });
      expect(statuses(await apply(tx, w, await plan(tx, w, file), 1))).toEqual(['applied', 'applied']);
      await assertRepairIdempotent(w.script, input(w, file), tx);
      expect(causes(await plan(tx, w, file)).slice(1)).toEqual([['REG-A', 'handled-elsewhere', 'already-registered'], ['REG-B', 'handled-elsewhere', 'already-registered']]);
      // The same one under another name, against what is registered now.
      const third = lineOf(w, { ref: 'C', project_name: 'IT-A2 Gudang Baru', amount: String(50 * JT) });
      expect(rowOf(await plan(tx, w, linesFile(third)), 'REG-C')).toMatchObject({ cause: 'looks-registered', detail: { reason: expect.stringContaining('UJ-') } });
    });
  }, T);

  it('a line edited, or a balance taken, after the dry run is not written; another decision is refused (d, h)', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-01-01`, 200);
      const key = `GL-${w.account}`;
      const file = linesFile(lineOf(w, { amount: String(120 * JT) }));
      const approved = await plan(tx, w, file, { [key]: 'apply' });
      await expect(runRepairInTx(w.script, { mode: 'apply', now: w.now, approved, decisions: { [key]: 'skip' } }, tx)).rejects.toThrow('the decisions differ');

      const user = { partyId: w.customer.id, guaranteeType: 'Penawaran' as const, projectName: 'IT-A2 dari menu', date: `${Y - 1}-05-01`, amount: 100 * JT };
      await registerExistingGuaranteeInTx(tx, user, w.userId, w.now);
      const run = await apply(tx, w, approved);
      expect(run.matches.map((m) => m.status)).toEqual(['changed-since-plan', 'changed-since-plan']);
      expect((await active(tx, w)).map((g) => g.projectName)).toEqual(['IT-A2 dari menu']);

      const second = linesFile(lineOf(w, { ref: 'D', amount: String(40 * JT) }));
      const fresh = await plan(tx, w, second);
      writeFileSync(second, [[...LINE_COLUMNS], LINE_COLUMNS.map((c) => lineOf(w, { ref: 'D', amount: String(90 * JT) })[c] ?? '')].map((r) => r.join(',')).join('\n'));
      expect((await apply(tx, w, fresh)).matches.find((m) => m.key === 'REG-D')?.status).toBe('changed-since-plan');
      expect(await diff(tx, w)).toBe(100);
    });
  }, T);

  it('settled after the run, or its year closed: the undo is refused (f)', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-01-01`, 200);
      const { runId } = await apply(tx, w, await plan(tx, w, linesFile(lineOf(w))));
      const { id } = await tx.projectGuarantee.findFirstOrThrow({ where: { partyId: w.customer.id } });
      expect((await settle(w, id, w.today, 10 * JT)).status).toBe(201);
      await expect(runRepairInTx(w.script, { mode: 'undo', now: w.now, runId }, tx)).rejects.toThrow('changed-since-repair: REG-A');
      expect(await tx.projectGuarantee.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Disetor' });

      // The settlement is cancelled, but the year the guarantee counts from is closed by now.
      const canceller = await createCapUser(tx, ['doc.cancel']);
      const { id: settlementId } = await tx.projectGuaranteeSettlement.findFirstOrThrow({ where: { guaranteeId: id } });
      expect((await callRoute(projectGuaranteesRouter, 'post', '/settlements/:id/cancel', { ...canceller, params: { id: settlementId }, body: {} })).status).toBe(200);
      await closeFixtureYear(tx, w.fy.id);
      await expect(runRepairInTx(w.script, { mode: 'undo', now: w.now, runId }, tx)).rejects.toThrow('sudah ditutup');
      expect(await diff(tx, w)).toBe(0);
    });
  }, T);
});

d('completed with something left', () => {
  it('is open again without a journal, taken back, and settled in the menu (a, b, c, d, f)', async () => {
    await inWorld(Y, async (tx, w) => {
      const id = await completedWith(tx, w, 200 * JT, 50 * JT);
      expect(await auditOf(tx, id)).toEqual(['completed-with-remainder']);
      expect((await settle(w, id, w.today, 50 * JT)).status).toBe(400);
      const found = await assertDryRunWritesNothing(w.script, input(w, null), tx);
      expect(causes(found)).toEqual([['UJ', 'repair', 'completed-with-remainder']]);
      expect(Number(rowOf(found, `UJ-${id}`)!.amount)).toBe(50 * JT);

      const journals = await journalCount(tx, w);
      await assertUndoRestores(w.script, input(w, null), tx, async () => [await auditOf(tx, id), await tx.projectGuarantee.findUniqueOrThrow({ where: { id }, select: { status: true } })]);

      // The settlement differs from the dry run: the remainder is not the approved one.
      const approved = await plan(tx, w);
      await tx.projectGuaranteeSettlement.updateMany({ where: { guaranteeId: id }, data: { returnAmount: 149 * JT } });
      const short = await plan(tx, w);
      expect(rowOf(short, `UJ-${id}`)).toMatchObject({ cls: 'repair', detail: { reason: expect.stringContaining('the ledger holds less than the register') } });
      expect((await apply(tx, w, approved)).matches.find((m) => m.key === `UJ-${id}`)?.status).toBe('changed-since-plan');
      expect(await auditOf(tx, id)).toEqual(['completed-with-remainder']);
      await tx.projectGuaranteeSettlement.updateMany({ where: { guaranteeId: id }, data: { returnAmount: 150 * JT } });

      expect(statuses(await apply(tx, w, await plan(tx, w)))).toEqual(['applied']);
      expect(await auditOf(tx, id)).toEqual([]);
      expect(await journalCount(tx, w)).toBe(journals);
      await registersMatch(tx, w);
      await assertRepairIdempotent(w.script, input(w, null), tx);
      expect((await settle(w, id, w.today, 50 * JT)).body).toMatchObject({ outstanding: 0, status: 'Selesai' });
      await registersMatch(tx, w);
    });
  }, T);

  it('by a cent: the menu rounds it off afterwards', async () => {
    await inWorld(Y, async (tx, w) => {
      const id = await completedWith(tx, w, 200 * JT, 0.01);
      const approved = await plan(tx, w);
      expect(rowOf(approved, `UJ-${id}`)).toMatchObject({ detail: { reason: expect.stringContaining('rounding option') } });
      await apply(tx, w, approved);
      expect((await settle(w, id, w.today, 0, { returnAccountId: null, roundRemainder: true })).body).toMatchObject({ outstanding: 0, status: 'Selesai' });
      await registersMatch(tx, w);
    });
  }, T);

  it('settled above the amount or before the deposit: review, nothing is offered', async () => {
    await inWorld(Y, async (tx, w) => {
      const id = await completedWith(tx, w, 200 * JT, 0);
      const { id: settlementId } = await tx.projectGuaranteeSettlement.findFirstOrThrow({ where: { guaranteeId: id } });
      const change = (data: Prisma.ProjectGuaranteeSettlementUpdateInput) => tx.projectGuaranteeSettlement.update({ where: { id: settlementId }, data });
      await change({ returnAmount: 200 * JT + 1, date: new Date(`${Y}-02-01`) });
      const found = await plan(tx, w);
      expect(causes(found)).toEqual([['GL', 'review', 'from-open-year'], ['SET', 'review', 'settled-before-deposit'], ['UJ', 'review', 'settled-above-amount']]);
      expect(found.plan.rows.filter((r) => r.choices).map((r) => r.key)).toEqual([`GL-${w.account}`]);
      await change({ returnAmount: 200 * JT, date: new Date(`${Y}-03-10`) });
      expect((await plan(tx, w)).plan.rows).toEqual([]);
    });
  }, T);
});

d('what is left of the guarantee account', () => {
  it('of a closed year goes to retained earnings, and that year keeps every row (e, f)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await book(tx, w, `${CLOSED}-01-01`, 200);
      await book(tx, w, `${CLOSED}-05-10`, 7);
      const reopened = await completedWith(tx, w, 80 * JT, 20 * JT);
      await closeFixtureYear(tx, w.fy.id);
      const next = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(`${CLOSED + 1}-01-01`) } });
      // A journal of the open year with one ledger row stamped with the closed one.
      const stamped = [{ accountId: w.account, debit: 4 * JT }, { accountId: w.accounts.capital.id, credit: 4 * JT }];
      await legacyJournal(tx, { fyId: next.id, userId: w.userId }, { day: `${CLOSED + 1}-02-01`, lines: stamped, ledgerFyIds: [w.fy.id] });
      await legacyJournal(tx, { fyId: next.id, userId: w.userId }, { day: `${CLOSED + 1}-02-02`, lines: stamped.map(({ accountId, debit, credit }) => ({ accountId, debit: credit, credit: debit })) });

      const key = `GL-${w.account}`;
      const file = linesFile(lineOf(w));
      const approved = await assertDryRunWritesNothing(w.script, input(w, file, { [key]: 'apply' }), tx);
      expect(rowOf(approved, 'REG-A')).toMatchObject({ cls: 'repair', detail: { counts_from: `${CLOSED + 1}-01-01` } });
      const retained = await tx.account.findUniqueOrThrow({ where: { id: w.retained } });
      expect(rowOf(approved, key)).toMatchObject({ cause: 'from-closed-year', originClosed: true, detail: { counter: retained.accountNumber } });
      expect(Number(rowOf(approved, key)!.amount)).toBe(7 * JT);
      expect(rowOf(approved, `UJ-${reopened}`)).toMatchObject({ cls: 'repair', yearClosed: true });

      const state = async () => [await balanceOf(tx, w, w.account), await balanceOf(tx, w, w.retained), await active(tx, w), await diff(tx, w)];
      await assertClosedYearUntouched(tx, [w.fy.id], async () => {
        await assertUndoRestores(w.script, input(w, file, { [key]: 'apply' }), tx, state);
        expect(statuses(await apply(tx, w, await plan(tx, w, file, { [key]: 'apply' })))).toEqual(['applied', 'applied', 'applied']);
      });
      expect(await state()).toMatchObject([220, -7, { length: 2 }, 0]);
      await registersMatch(tx, w);
      await assertRepairIdempotent(w.script, input(w, file, {}), tx);
    }, { nextYear: true });
  }, T);

  it('less than the register: debited on decision; a counter of another register or of a party is refused (i)', async () => {
    await inWorld(Y, async (tx, w) => {
      await depositGuarantee(w, { day: `${Y}-02-10`, amount: 50 * JT });
      await book(tx, w, `${Y}-04-01`, -8);
      const key = `GL-${w.account}`;
      const numberOf = async (id: string) => (await tx.account.findUniqueOrThrow({ where: { id } })).accountNumber;
      const refusedWith = async (accountId: string, message: string) =>
        expect(plan(tx, w, null, { [key]: `counter:${await numberOf(accountId)}` })).rejects.toThrow(message);
      await refusedWith(w.registers.employeeAdvance.id, 'away from its own register');
      await refusedWith((await mappedAccount(tx, 'AR')).id, 'wajib menyebut pihaknya');
      await refusedWith(w.accounts.cash.id, 'akun kas atau bank');
      await refusedWith(w.account, 'is the account itself');
      const expense = await numberOf(w.accounts.expense.id);
      await expect(plan(tx, w, null, { [key]: { decision: `counter:${expense}`, counter: '9.9' } })).rejects.toThrow('the column counter');

      const decided = input(w, null, { [key]: `counter:${expense}` });
      await assertUndoRestores(w.script, decided, tx, async () => [await balanceOf(tx, w, w.account), await balanceOf(tx, w, w.accounts.expense.id)]);
      await assertImpactNotWorse(tx, { partyIds: [w.customer.id], registers: { names: ['guarantees', 'advances'], day: w.today } }, async () => apply(tx, w, await runRepairInTx(w.script, { mode: 'dry-run', ...decided }, tx)));
      expect([await balanceOf(tx, w, w.account), await balanceOf(tx, w, w.accounts.expense.id)]).toEqual([50, -8]);
      await registersMatch(tx, w);
    });
  }, T);

  it('that changes between the check of the batch and the posting rolls the batch back (d)', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-01-01`, 80);
      const approved = await plan(tx, w, null, { [`GL-${w.account}`]: 'apply' });
      const { step } = w.script;
      const raced: RepairScript = { ...w.script, step: { ...step, current: async (t, items) => {
        const seen = await step.current(t, items);
        await registerExistingGuaranteeInTx(t, { partyId: w.customer.id, guaranteeType: 'Lainnya', projectName: 'IT-A2 bersamaan', date: `${Y - 1}-05-01`, amount: 30 * JT }, w.userId, w.now);
        return seen;
      } } };
      await expect(runRepairInTx(raced, { mode: 'apply', now: w.now, approved }, tx)).rejects.toThrow(/would move account|the difference changed/);
      expect([await balanceOf(tx, w, w.account), await active(tx, w)]).toEqual([80, []]);
    });
  }, T);

  it('on a shared account is review, and what a role move left behind belongs to the sweep', async () => {
    await inWorld(Y, async (tx, w) => {
      const { account } = w;
      // Written before the move: a sweep leaves what a person books on the account after it.
      clockAt(`${Y}-01-05`);
      await book(tx, w, `${Y}-01-01`, 200);
      clockAt(w.today);
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', account);
      const shared = await plan(tx, w, linesFile(lineOf(w)));
      expect(causes(shared)).toEqual([['GL', 'review', 'shared-account'], ['REG-A', 'review', 'account-shared']]);
      expect(shared.plan.rows.filter((r) => r.choices)).toEqual([]);
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', w.registers.employeeAdvance.id);

      // A deposit cancelled after the role took its balance to B leaves its amount there.
      clockAt(`${Y}-02-10`);
      const { id } = await depositGuarantee(w, { day: `${Y}-02-10`, amount: 3 * JT });
      clockAt(`${Y}-04-01`);
      const b = (await leaf(tx, 'JAMINAN-B', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING')).id;
      const moved = await callRoute(systemAccountsRouter, 'put', '/', {
        userId: w.userId, role: 'Admin', body: { mappings: [{ role: 'PROJECT_GUARANTEE', accountId: b }], transferBalance: true, reason: 'Pindah akun jaminan' },
      });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      clockAt(`${Y}-04-02`);
      const canceller = await createCapUser(tx, ['doc.cancel']);
      expect((await callRoute(projectGuaranteesRouter, 'patch', '/:id/cancel', { ...canceller, params: { id }, body: { reason: 'Salah input' } })).status).toBe(200);
      clockAt(w.today);

      const both: World = { ...w, script: guaranteeRegisterScript({ accountIds: [account, b] }) };
      const left = await plan(tx, both);
      expect(causes(left)).toEqual([['GL', 'handled-elsewhere', 'remap-residue'], ['GL', 'handled-elsewhere', 'remap-residue']]);
      const swept = await callRoute(systemAccountsRouter, 'post', '/:role/sweep', {
        params: { role: 'PROJECT_GUARANTEE' }, body: { reason: 'Sisa akun bekas peran' }, userId: w.userId, role: 'Admin',
      });
      expect(swept.status, JSON.stringify(swept.body)).toBe(200);

      // The 200 jt opened on the old account and stand on B now.
      const file = linesFile(lineOf(w));
      const approved = await plan(tx, both, file);
      expect(causes(approved)).toEqual([['REG-A', 'repair', 'unregistered']]);
      expect(rowOf(approved, 'REG-A')).toMatchObject({ detail: { account_id: account }, impact: [{ key: b }] });
      await apply(tx, both, approved);
      await registersMatch(tx, w);
    });
  }, T);
});
