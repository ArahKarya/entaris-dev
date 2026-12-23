/**
 * Integration test of scripts/repair/e11-fixed-asset-register.ts (E8-R1, E8-R3, E8-R4, PR-11.A1), fixture year
 * 2518. The tests of a closed disposal year use 2527 and the open year after it (reserves of plan §6.3). All
 * of them exist only inside the rolled-back transaction, and the plan is limited to the fixture's own asset
 * and contra account.
 *
 * - Old machine of 100 jt, 60 jt accumulated, sold for 50 jt: gain 10 jt, both accounts empty; undone, caught up again.
 * - Proceeds booked before: no proceeds line, the two journals together leave the gain of 10 jt.
 * - Closed disposal year: retained earnings, nothing of that year moves.
 * - Unanswered, not in the ledger, claimed twice, or away from the register: review, nothing is written.
 * - Months owed (closed ones too) are posted along, and the row is irreversible then.
 * - Double depreciation: voided in an open year, only proposed for a closed one.
 * - What is left of an account: proposed counter by the period it arose in, posted on decision only.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type FixedAsset } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { fixedAssetRegisterScript } from '../../scripts/repair/e11-fixed-asset-register';
import { findFixedAssetRegisterDiffs, findOrphanDepreciationJournals } from '../../services/assets/fixedAssetRegisterCheck';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { invalidatePermissionCache } from '../../services/permissionService';
import { ANSWER_COLUMNS, type AssetAnswers } from '../../services/repair/fixedAssetAnswers';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { createFiscalYear } from '../helpers/periodFixture';
import { createAsset, buyAsset, createRegisterWorld, depreciate, mapRegisterRole, registerDifferences, assertRegistersMatchGl, type RegisterSnapshot, type RegisterWorld } from '../helpers/registerFixture';
import { closeFixtureYear } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions, type DryRunResult,
} from '../helpers/repairRun';
import { assertReportsAgree, leaf, postReportJournal, setCutoverDay, type ReportAccount, type ReportLine } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2518;
const CLOSED = 2527;
const JT = 1_000_000;
const T = 180_000;

let prisma: PrismaClient;
let pool: Pool;
let dir: string;
let files = 0;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'e11-a1-'));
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

type Named = ReportAccount & { accountNumber: string };
interface World extends RegisterWorld {
  now: Date;
  today: string;
  script: RepairScript;
  /** Other receivables, other income, retained earnings. */
  other: Record<'receivable' | 'income' | 'retained', Named>;
  /** Register differences before the fixture. */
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
      const named = async (a: ReportAccount): Promise<Named> => ({ ...a, accountNumber: (await tx.account.findUniqueOrThrow({ where: { id: a.id } })).accountNumber });
      const other = {
        receivable: await named(await leaf(tx, 'PIUTANG-LAIN', 'ASSET', 'CURRENT_ASSET', 'OPERATING')),
        income: await named(await leaf(tx, 'PENDAPATAN-LAIN', 'REVENUE', 'OTHER_INCOME', 'OPERATING')),
        retained: await named(await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING')),
      };
      await mapRegisterRole(tx, 'RETAINED_EARNINGS', other.retained.id);
      await setCutoverDay(tx, `${year}-01-01`);
      const script = fixedAssetRegisterScript({ accountIds: [base.registers.fixedAsset.id, base.registers.accumulated.id] });
      const before = await registerDifferences(tx, today, ['assets']);
      const w: World = { ...base, other, script, today, now: new Date(`${today}T03:00:00Z`), before };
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

const accountsOf = (w: World) => ({ asset: w.registers.fixedAsset, accum: w.registers.accumulated, expense: w.registers.depreciationExpense });
const book = (tx: Tx, w: World, at: string, lines: ReportLine[]) => postReportJournal(tx, w, { at, lines });

/** The machine in the opening balance: cost 100 jt, accumulated 60 jt. */
const inOpening = (tx: Tx, w: World) => book(tx, w, `${w.year}-01-01`, [
  { accountId: w.registers.fixedAsset.id, debit: 100 * JT }, { accountId: w.registers.accumulated.id, credit: 60 * JT }, { accountId: w.accounts.capital.id, credit: 40 * JT },
]);

const addMonths = (tx: Tx, assetId: string, periods: readonly string[], amount = 10 * JT, firstSeq = 100) => tx.depreciationEntry.createMany({
  data: periods.map((p, i) => ({ fixedAssetId: assetId, seq: firstSeq + i, periodDate: new Date(`${p}-01T00:00:00.000Z`), amount })),
});
/** What the old disposal wrote: status, date and amount. */
const dispose = (tx: Tx, id: string, day: string, amount: number) =>
  tx.fixedAsset.update({ where: { id }, data: { status: 'Disposed', disposalDate: new Date(`${day}T00:00:00.000Z`), disposalAmount: amount } });

/** A LEGACY machine of 100 jt bought the year before the cut-over, disposed of on `day` with months still in its schedule. */
async function oldMachine(tx: Tx, w: World, day: string, amount: number, months: readonly string[] = [`${w.today.slice(0, 4)}-07`, `${w.today.slice(0, 4)}-08`]): Promise<FixedAsset> {
  const asset = await createAsset(tx, w, accountsOf(w), { acquired: `${w.year - 1}-01-15`, cost: 100 * JT });
  await addMonths(tx, asset.id, months);
  return dispose(tx, asset.id, day, amount);
}

// ---- script ----

/** The accountant's file: the answers of each asset. */
function answersFile(answers: Record<string, Partial<AssetAnswers>>, file = path.join(dir, `${++files}.csv`)): string {
  const rows = Object.entries(answers).map(([id, a]) => [`ASSET-${id}`, ...ANSWER_COLUMNS.map((c) => a[c] ?? '')]);
  writeFileSync(file, [['key', ...ANSWER_COLUMNS], ...rows].map((r) => r.join(',')).join('\n'));
  return file;
}
const input = (w: World, answers: string | null, decisions: Decisions = {}) => ({
  now: w.now, decisions, options: (answers ? { answers } : {}) as Record<string, string>,
});
const plan = (tx: Tx, w: World, answers: string | null, decisions: Decisions = {}): Promise<DryRunResult> =>
  runRepairInTx(w.script, { mode: 'dry-run', ...input(w, answers, decisions) }, tx);
const apply = (tx: Tx, w: World, approved: DryRunResult) => runRepairInTx(w.script, { mode: 'apply', now: w.now, approved }, tx);
const rowOf = ({ plan: { rows } }: DryRunResult, key: string) => rows.find((r) => r.key === key);
const causes = ({ plan: { rows } }: DryRunResult) => rows.map((r) => [r.cls, r.cause]);

/** Balances in jt: asset, accumulated, gain/loss (loss positive), depreciation expense, retained earnings. */
async function gl(tx: Tx, w: World): Promise<number[]> {
  const { fixedAsset, accumulated, disposal, depreciationExpense } = w.registers;
  const ids = [fixedAsset, accumulated, disposal, depreciationExpense, w.other.retained].map((a) => a.id);
  const balances = await accountBalancesAsOf(tx, w.today, { accountIds: ids });
  return ids.map((id) => Number(balances.get(id)?.balance ?? 0) / JT);
}
const balanceOf = async (tx: Tx, w: World, id: string) => Number((await accountBalancesAsOf(tx, w.today, { accountIds: [id] })).get(id)?.balance ?? 0) / JT;
/** The health check on the fixture's accounts, in jt. */
const diffs = async (tx: Tx, w: World) => (await findFixedAssetRegisterDiffs(tx, { asOf: w.today }))
  .filter((r) => [w.registers.fixedAsset.id, w.registers.accumulated.id].includes(r.accountId)).map((r) => Number(r.difference) / JT).sort((a, b) => b - a);
const registersMatch = (tx: Tx, w: World) => assertRegistersMatchGl(tx, w.today, { registers: ['assets'], before: w.before });

const SOLD = (w: World): Partial<AssetAnswers> => ({ kind: 'SALE', opening_accumulated: '60000000', proceeds: `account:${w.other.receivable.accountNumber}` });

d('old disposals get their journal', () => {
  it('100 less 60 sold for 50: review until the proceeds are answered, then a gain of 10 (a, b, c, f, i)', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-02-20`, 50 * JT);
      const key = `ASSET-${id}`;
      expect(await diffs(tx, w)).toEqual([100, -60]);

      const asked = await assertDryRunWritesNothing(w.script, input(w, null), tx);
      expect(causes(asked)).toEqual([['review', 'proceeds-unknown'], ['review', 'assets-open'], ['review', 'assets-open']]);
      expect(asked.plan.rows.filter((r) => r.choices)).toEqual([]);
      const noProceeds = answersFile({ [id]: { ...SOLD(w), proceeds: '' } });
      expect(rowOf(await plan(tx, w, noProceeds), key)).toMatchObject({ cls: 'review', cause: 'proceeds-unknown' });
      await expect(plan(tx, w, noProceeds, { [key]: 'catch-up' })).rejects.toThrow('does not take the decision');

      const cash = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cash.id } });
      const toCash = (bank_proof: string) => plan(tx, w, answersFile({ [id]: { ...SOLD(w), proceeds: `account:${cash.accountNumber}`, bank_proof } }));
      expect(rowOf(await toCash(''), key)).toMatchObject({ cls: 'review', cause: 'answers-needed' });
      expect(rowOf(await toCash('RK-UJI-02'), key)).toMatchObject({ cls: 'repair' });

      const file = answersFile({ [id]: SOLD(w) });
      const decided = input(w, file, { [key]: 'catch-up' });
      const effective = await assertDryRunWritesNothing(w.script, decided, tx);
      expect(rowOf(effective, key)).toMatchObject({ cls: 'repair', choices: ['skip', 'catch-up'], originClosed: false, detail: { gain_loss: '10000000.00', accumulated: '60000000.00' } });
      expect(effective.effective[0].lines.map((l) => [Number(l.debit) / JT, Number(l.credit) / JT])).toEqual([[50, 0], [60, 0], [0, 100], [0, 10]]);
      // Without a decision the default is skip.
      expect((await plan(tx, w, file)).matches).toMatchObject([{ key, status: 'skipped-by-decision', decision: 'skip' }]);

      const snapshot = async () => [await gl(tx, w), await balanceOf(tx, w, w.other.receivable.id), await tx.fixedAsset.findUniqueOrThrow({
        where: { id }, select: { status: true, disposalDate: true, disposalAmount: true, disposalJournalEntryId: true, disposalKind: true },
      })];
      await assertUndoRestores(w.script, decided, tx, snapshot);
      expect(await diffs(tx, w)).toEqual([100, -60]);

      // Caught up again after the undo: the asset is confirmed by now, its answers still fit.
      const approved = await plan(tx, w, file, { [key]: 'catch-up' });
      await assertImpactNotWorse(tx, { partyIds: [], registers: { names: ['assets'], day: w.today } }, () => apply(tx, w, approved));
      expect(await gl(tx, w)).toEqual([0, 0, -10, 0, 0]);
      expect(await balanceOf(tx, w, w.other.receivable.id)).toBe(50);
      expect(await diffs(tx, w)).toEqual([]);
      await registersMatch(tx, w);
      expect(await tx.fixedAsset.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Disposed', acquisitionSource: 'OPENING', disposalKind: 'SALE', disposalDate: new Date(`${Y}-02-20`) });
      await assertRepairIdempotent(w.script, decided, tx);
      expect((await plan(tx, w, file)).plan.rows).toEqual([]);
    });
  }, T);

  it('proceeds booked to other income then: no proceeds line, the two journals leave a gain of 10', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-02-20`, 50 * JT);
      await book(tx, w, `${Y}-02-21`, [{ accountId: w.accounts.cash.id, debit: 50 * JT }, { accountId: w.other.income.id, credit: 50 * JT }]);
      const file = answersFile({ [id]: { ...SOLD(w), proceeds: `booked:${w.other.income.accountNumber}` } });
      await apply(tx, w, await plan(tx, w, file, { [`ASSET-${id}`]: 'catch-up' }));

      const asset = await tx.fixedAsset.findUniqueOrThrow({ where: { id }, include: { disposalJournalEntry: { include: { items: true } } } });
      const lines = Object.fromEntries(asset.disposalJournalEntry!.items.map((i) => [i.accountId, (Number(i.debit) - Number(i.credit)) / JT]));
      expect(lines).toEqual({ [w.registers.accumulated.id]: 60, [w.registers.fixedAsset.id]: -100, [w.other.income.id]: 40 });
      expect([Number(asset.disposalAmount), asset.proceedsAccountId]).toEqual([50 * JT, null]);
      expect(await balanceOf(tx, w, w.other.income.id)).toBe(10);
      expect(await balanceOf(tx, w, w.accounts.cash.id)).toBe(50);
      expect(await gl(tx, w)).toEqual([0, 0, 0, 0, 0]);
      await registersMatch(tx, w);
    });
  }, T);

  it('disposed of in a closed year: the gain goes to retained earnings and that year keeps every row (e)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${CLOSED}-03-10`, 50 * JT);
      await closeFixtureYear(tx, w.fy.id);
      const approved = await plan(tx, w, answersFile({ [id]: SOLD(w) }), { [`ASSET-${id}`]: 'catch-up' });
      expect(rowOf(approved, `ASSET-${id}`)).toMatchObject({ cls: 'repair', originClosed: true, detail: { gain_loss_goes_to: 'retained earnings' } });
      const run = await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, approved));
      expect(run.outcomes.map((o) => o.status)).toEqual(['applied']);
      expect(await gl(tx, w)).toEqual([0, 0, 0, 0, 10]);
      await registersMatch(tx, w);
    }, { nextYear: true });
  }, T);

  it('months owed are posted along, those of a closed year against retained earnings; such a run cannot be undone (f)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      const { journal } = await book(tx, w, `${CLOSED}-10-05`, [{ accountId: w.registers.fixedAsset.id, debit: 100 * JT }, { accountId: w.accounts.cash.id, credit: 100 * JT }]);
      const asset = await createAsset(tx, w, accountsOf(w), { acquired: `${CLOSED}-10-05`, cost: 100 * JT });
      const next = CLOSED + 1;
      await addMonths(tx, asset.id, [`${CLOSED}-11`, `${CLOSED}-12`, `${next}-01`, `${next}-02`, `${next}-03`], 20 * JT);
      await dispose(tx, asset.id, `${next}-02-20`, 0);
      await closeFixtureYear(tx, w.fy.id);
      const key = `ASSET-${asset.id}`;
      const linked: Partial<AssetAnswers> = { kind: 'SCRAP', journal: journal.entryNumber };
      expect(rowOf(await plan(tx, w, answersFile({ [asset.id]: linked })), key)).toMatchObject({ cls: 'review', cause: 'arrears-undecided' });

      const file = answersFile({ [asset.id]: { ...linked, closed_months: 'ARREARS' } });
      const blank = await plan(tx, w, file);
      expect(rowOf(blank, key)).toMatchObject({ cls: 'irreversible', detail: { months_posted_along: `${CLOSED}-11 ${CLOSED}-12 ${next}-01 ${next}-02`, gain_loss: '-20000000.00' } });
      expect(blank.matches).toMatchObject([{ status: 'skipped-by-decision', decision: '' }]);

      const { runId } = await assertClosedYearUntouched(tx, [w.fy.id], async () => apply(tx, w, await plan(tx, w, file, { [key]: 'catch-up' })));
      expect(await gl(tx, w)).toEqual([0, 0, 20, 40, -40]);
      await registersMatch(tx, w);
      await expect(runRepairInTx(w.script, { mode: 'undo', now: w.now, runId }, tx)).rejects.toThrow('irreversible');
    }, { nextYear: true });
  }, T);

  it('closed months: charged in the ledger already, caught up for a confirmed asset, or acknowledged', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      const next = CLOSED + 1;
      const [nov, dec, ...open] = [`${CLOSED}-11`, `${CLOSED}-12`, `${next}-01`, `${next}-02`, `${next}-03`];
      const machine = async (asset: FixedAsset, day: string) => {
        await addMonths(tx, asset.id, [nov, dec, ...open], 20 * JT);
        return dispose(tx, asset.id, day, 0);
      };
      const { journal } = await book(tx, w, `${CLOSED}-10-05`, [{ accountId: w.registers.fixedAsset.id, debit: 100 * JT }, { accountId: w.accounts.cash.id, credit: 100 * JT }]);
      await book(tx, w, `${CLOSED}-12-31`, [{ accountId: w.accounts.expense.id, debit: 40 * JT }, { accountId: w.registers.accumulated.id, credit: 40 * JT }]);
      const charged = await machine(await createAsset(tx, w, accountsOf(w), { acquired: `${CLOSED}-10-05`, cost: 100 * JT }), `${next}-02-20`);
      const bought = () => buyAsset(tx, w, accountsOf(w), { acquired: `${CLOSED}-10-05`, cost: 100 * JT });
      const [late, left] = [await machine(await bought(), `${CLOSED}-12-20`), await machine(await bought(), `${CLOSED}-12-20`)];
      await closeFixtureYear(tx, w.fy.id);

      const file = answersFile({
        [charged.id]: { kind: 'LOST', journal: journal.entryNumber, closed_months: 'IN_OPENING' },
        [late.id]: { kind: 'SCRAP', closed_months: 'ARREARS' }, [left.id]: { kind: 'SCRAP', acknowledge_unposted: 'yes' },
      });
      const approved = await plan(tx, w, file, Object.fromEntries([charged, late, left].map((a) => [`ASSET-${a.id}`, 'catch-up'])));
      const shown = (id: string) => { const r = rowOf(approved, `ASSET-${id}`)!; return [r.cls, r.detail.accumulated, r.detail.gain_loss]; };
      expect([shown(charged.id), shown(late.id), shown(left.id)]).toEqual([
        ['irreversible', '80000000.00', '-20000000.00'], ['irreversible', '40000000.00', '-60000000.00'], ['repair', '0.00', '-100000000.00'],
      ]);
      await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, approved));
      expect(await gl(tx, w)).toEqual([0, 0, 20, 40, -200]);
      await registersMatch(tx, w);
    }, { nextYear: true });
  }, T);

  it('not in the ledger, claimed twice, or away from the register: review, and nothing is offered (i)', async () => {
    await inWorld(Y, async (tx, w) => {
      const gone = await oldMachine(tx, w, `${Y - 1}-06-10`, 0);
      const both = answersFile({ [gone.id]: { kind: 'SCRAP', opening_accumulated: '60000000' } });
      for (const file of [null, both]) expect(causes(await plan(tx, w, file))).toEqual([['review', 'not-in-ledger']]);

      // One balance, two machines that each fit it.
      await inOpening(tx, w);
      const twin = await oldMachine(tx, w, `${Y}-02-20`, 0);
      const answers = { kind: 'SCRAP', opening_accumulated: '60000000' } as const;
      const contested = await plan(tx, w, answersFile({ [gone.id]: answers, [twin.id]: answers }));
      expect(causes(contested).filter(([, cause]) => cause === 'register-worsens')).toHaveLength(2);
      expect(contested.plan.rows.filter((r) => r.choices)).toEqual([]);
      const settled = answersFile({ [gone.id]: { kind: 'JOURNALLED' }, [twin.id]: answers });
      expect(rowOf(await plan(tx, w, settled), `ASSET-${twin.id}`)).toMatchObject({ cls: 'repair', detail: { gain_loss: '-40000000.00' } });

      // A manual journal took a confirmed asset off already: its catch-up would open a difference.
      await tx.fixedAsset.update({ where: { id: twin.id }, data: { acquisitionSource: 'OPENING', openingAccumulated: 60 * JT, openingAsOf: new Date(`${Y}-01-01`) } });
      await book(tx, w, `${Y}-03-01`, [
        { accountId: w.registers.accumulated.id, debit: 60 * JT }, { accountId: w.accounts.expense.id, debit: 40 * JT }, { accountId: w.registers.fixedAsset.id, credit: 100 * JT },
      ]);
      expect(rowOf(await plan(tx, w, settled), `ASSET-${twin.id}`)).toMatchObject({ cls: 'review', cause: 'register-worsens' });
    });
  }, T);

  it('a row or an answer changed after the dry run is not written; another decision is refused (d, h)', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-02-20`, 50 * JT);
      const key = `ASSET-${id}`;
      const file = answersFile({ [id]: SOLD(w) });
      const approved = await plan(tx, w, file, { [key]: 'catch-up' });
      const before = await gl(tx, w);
      await expect(runRepairInTx(w.script, { mode: 'apply', now: w.now, approved, decisions: { [key]: 'skip' } }, tx)).rejects.toThrow('the decisions differ');

      answersFile({ [id]: { ...SOLD(w), opening_accumulated: '50000000' } }, file);
      expect((await apply(tx, w, approved)).matches.find((m) => m.key === key)).toMatchObject({ status: 'changed-since-plan' });

      answersFile({ [id]: SOLD(w) }, file);
      const again = await plan(tx, w, file, { [key]: 'catch-up' });
      await tx.fixedAsset.update({ where: { id }, data: { disposalAmount: 45 * JT } });
      expect((await apply(tx, w, again)).matches).toMatchObject([{ key, status: 'changed-since-plan' }]);
      // The same check under the locks of the batch, for a change after the plan was read again.
      const items = [{ row: rowOf(again, key)!, decision: 'catch-up', counter: '' }];
      expect((await w.script.step.current(tx, items)).get(key)).not.toBe(items[0].row.fingerprint);
      expect(await gl(tx, w)).toEqual(before);
    });
  }, T);
});

d('depreciation posted twice', () => {
  /** A second journal of a month the asset has posted, as the old code left it. */
  const twice = async (tx: Tx, w: World, asset: FixedAsset, period: string): Promise<string> => {
    const { journalId } = await depreciate(tx, w, asset, { period, amount: 5 * JT });
    const { narration } = await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId } });
    const { journal } = await postReportJournal(tx, w, {
      at: `${period}-01`, sourceType: 'DEPRECIATION', narration: narration!,
      lines: [{ accountId: asset.depreciationAccountId!, debit: 5 * JT }, { accountId: asset.accumulatedDepAccountId!, credit: 5 * JT }],
    });
    return journal.id;
  };

  it('March twice: one is voided on an explicit decision, and the void stays (b, c, f)', async () => {
    await inWorld(Y, async (tx, w) => {
      const asset = await buyAsset(tx, w, accountsOf(w), { acquired: `${Y}-01-15`, cost: 100 * JT });
      const double = await twice(tx, w, asset, `${Y}-03`);
      const key = `DEP-${double}`;
      expect(await diffs(tx, w)).toEqual([-5]);
      const blank = await plan(tx, w, null);
      expect(causes(blank)).toEqual([['irreversible', 'double']]);
      expect(blank.matches).toMatchObject([{ status: 'skipped-by-decision', decision: '' }]);

      const { runId } = await apply(tx, w, await assertDryRunWritesNothing(w.script, input(w, null, { [key]: 'apply' }), tx));
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: double } })).toMatchObject({ status: 'Cancelled', cancelReason: expect.stringContaining('penyusutan dobel') });
      expect(await gl(tx, w)).toEqual([100, -5, 0, 5, 0]);
      expect((await findOrphanDepreciationJournals(tx)).filter((o) => o.journalId === double)).toEqual([]);
      await registersMatch(tx, w);
      await assertRepairIdempotent(w.script, input(w, null), tx);
      await expect(runRepairInTx(w.script, { mode: 'undo', now: w.now, runId }, tx)).rejects.toThrow('irreversible');
    });
  }, T);

  it('without a twin it waits for an explicit decision; a month that lost its journal is not voided', async () => {
    await inWorld(Y, async (tx, w) => {
      const asset = await buyAsset(tx, w, accountsOf(w), { acquired: `${Y}-01-15`, cost: 100 * JT });
      const { entryId } = await depreciate(tx, w, asset, { period: `${Y}-02`, amount: 5 * JT });
      const { entryId: undone } = await depreciate(tx, w, asset, { period: `${Y}-04`, amount: 7 * JT });
      await tx.depreciationEntry.update({ where: { id: entryId }, data: { journalEntryId: null } });
      await tx.depreciationEntry.delete({ where: { id: undone } });
      const found = await plan(tx, w, null);
      expect(causes(found)).toEqual(expect.arrayContaining([['review', 'link-lost'], ['irreversible', 'no-twin']]));
      expect((await apply(tx, w, found)).outcomes).toEqual([]);
    });
  }, T);

  it('of a closed year, or with one ledger row stamped with it: a correction is proposed, nothing is voided (e)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      const next = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(`${CLOSED + 1}-01-01`) } });
      const asset = await buyAsset(tx, w, accountsOf(w), { acquired: `${CLOSED}-01-15`, cost: 100 * JT });
      const [old, stamped] = [await twice(tx, w, asset, `${CLOSED}-03`), await twice(tx, { ...w, fy: { ...w.fy, id: next.id } }, asset, `${CLOSED + 1}-03`)];
      const [ledgerRow] = await tx.accountingLedgerEntry.findMany({ where: { referenceId: stamped }, take: 1 });
      await tx.accountingLedgerEntry.update({ where: { id: ledgerRow.id }, data: { fiscalYearId: w.fy.id } });
      await closeFixtureYear(tx, w.fy.id);

      const found = await plan(tx, w, null);
      expect(causes(found)).toEqual([['closed-year', 'double'], ['closed-year', 'double']]);
      await expect(plan(tx, w, null, { [`DEP-${stamped}`]: 'apply' })).rejects.toThrow('does not take the decision');
      const accumulated = (await tx.account.findUniqueOrThrow({ where: { id: w.registers.accumulated.id } })).accountNumber;
      expect(found.corrections.filter((c) => c.key === `DEP-${old}`).map((c) => [c.accountNumber, Number(c.debit) / JT, Number(c.credit) / JT, c.status]))
        .toEqual(expect.arrayContaining([[accumulated, 5, 0, 'proposed'], [w.other.retained.accountNumber, 0, 5, 'proposed']]));
      const run = await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, found));
      expect(run.outcomes).toEqual([]);
    }, { nextYear: true });
  }, T);
});

d('what is left of an account', () => {
  it('waits for the answers, is proposed against the period it arose in, posted on decision and undone (b, c, f)', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-02-20`, 0);
      const stray = (at: string, accountId: string, sign = 1) => book(tx, w, at, sign > 0
        ? [{ accountId, debit: 3 * JT }, { accountId: w.accounts.capital.id, credit: 3 * JT }] : [{ accountId, credit: 3 * JT }, { accountId: w.accounts.capital.id, debit: 3 * JT }]);
      await stray(`${Y}-01-01`, w.registers.fixedAsset.id);
      await stray(`${Y}-04-01`, w.registers.accumulated.id, -1);
      const [asset, accum] = [w.registers.fixedAsset.id, w.registers.accumulated.id].map((a) => `GL-${a}`);
      expect(rowOf(await plan(tx, w, null), asset)).toMatchObject({ cls: 'review', cause: 'assets-open' });

      const file = answersFile({ [id]: { kind: 'SCRAP', opening_accumulated: '60000000' } });
      const equity = await mappedAccount(tx, 'OPENING_EQUITY');
      const waiting = await plan(tx, w, file);
      expect(rowOf(waiting, asset)).toMatchObject({ cause: 'from-opening', choices: ['skip', 'apply', 'counter:'], detail: { counter: equity.accountNumber, in_other_rows: `ASSET-${id}=100000000.00` } });
      expect(Number(rowOf(waiting, asset)!.amount)).toBe(3 * JT);
      expect(rowOf(waiting, accum)).toMatchObject({ cause: 'from-open-year', detail: { counter: (await mappedAccount(tx, 'ASSET_DISPOSAL_GAIN_LOSS')).accountNumber } });
      // An asset in use that nobody confirmed may explain it: nothing is offered then.
      const inUse = await createAsset(tx, w, accountsOf(w), { acquired: `${Y - 1}-05-01`, cost: 1 });
      expect(rowOf(await plan(tx, w, file), asset)).toMatchObject({ cause: 'assets-open', detail: { reason: expect.stringContaining(inUse.assetNumber) } });
      await tx.fixedAsset.delete({ where: { id: inUse.id } });

      // In one run with the disposal, each row on its own decision.
      const decisions = { [`ASSET-${id}`]: 'catch-up', [asset]: 'apply', [accum]: `counter:${w.other.income.accountNumber}` };
      await assertUndoRestores(w.script, input(w, file, decisions), tx, async () => [await gl(tx, w), await balanceOf(tx, w, w.other.income.id)]);
      const run = await apply(tx, w, await plan(tx, w, file, decisions));
      expect(run.outcomes.map((o) => o.status)).toEqual(['applied', 'applied', 'applied']);
      expect(await gl(tx, w)).toEqual([0, 0, 40, 0, 0]);
      expect(await balanceOf(tx, w, w.other.income.id)).toBe(3);
      expect(await diffs(tx, w)).toEqual([]);
      await registersMatch(tx, w);
      await assertRepairIdempotent(w.script, input(w, file), tx);
    });
  }, T);
});
