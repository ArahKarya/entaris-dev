/**
 * Integration test of scripts/repair/e11-fixed-asset-register.ts (E8-R1, E8-R3, E8-R4, PR-11.A1), fixture year
 * 2518. The tests of a closed disposal year use 2527 and the open year after it (reserves of plan §6.3). All
 * of them exist only inside the rolled-back transaction, and the plan is limited to the fixture's own asset
 * and contra account.
 *
 * - Old machine of 100 jt, 60 jt accumulated, sold for 50 jt: gain 10 jt, both accounts empty; undone, caught up again.
 * - Proceeds booked before, by the journal the accountant names: no proceeds line, the two journals together leave the gain of 10 jt.
 * - Every sale needs a proof; a journal of the same amount around the sale holds the row until it is ruled out.
 * - The journal is dated on the disposal while its year can be corrected, else against retained earnings in the oldest open year.
 * - Closed disposal year: retained earnings, nothing of that year moves.
 * - Unanswered, not in the ledger, claimed twice, or away from the register: review, nothing is written.
 * - Cost short of the ledger, or booked after the opening day: the asset stays open and holds the rest back.
 * - Months owed (closed ones too) are posted along, and the row is irreversible then.
 * - Double depreciation: voided in an open year, only proposed for a closed one; an asset of the same name is no twin.
 *   Whether it was corrected is read from the correction journal or a decision, never from the balance.
 * - What is left of an account: proposed counter by the period it arose in, posted on decision only.
 * - Answers the apply would refuse (purchase journal, opening balance claimed twice) are review in the dry run.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type FixedAsset } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { inSavepoint, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { fixedAssetRegisterScript } from '../../scripts/repair/e11-fixed-asset-register';
import { findFixedAssetRegisterDiffs, findOrphanDepreciationJournals } from '../../services/assets/fixedAssetRegisterCheck';
import { JOURNAL_LINKED_FIXED_ASSET } from '../../services/assets/assetJournalLink';
import { journalMenuCancelBlockReason } from '../../services/journalCancelGuard';
import { translateMessage } from '../../i18n/translateMessage';
import type { BusinessError } from '../../utils/errors';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { invalidatePermissionCache } from '../../services/permissionService';
import { ANSWER_COLUMNS, type AssetAnswers } from '../../services/repair/fixedAssetAnswers';
import type { RepairRunContext } from '../../services/repair/repairBatch';
import { postRepairJournal, voidRepairJournal } from '../../services/repair/repairJournal';
import { rowFingerprint } from '../../services/repair/repairPlan';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { cancelTrail } from '../../utils/cancelClaim';
import { businessDayOf } from '../../utils/businessDate';
import { voidJournalInTx } from '../../utils/journalCancel';
import { createFiscalYear } from '../helpers/periodFixture';
import { createAsset, createAssetAccounts, buyAsset, createRegisterWorld, depreciate, mapRegisterRole, registerDifferences, assertRegistersMatchGl, type RegisterSnapshot, type RegisterWorld } from '../helpers/registerFixture';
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

/** A rolled-back world of `year` (cut-over on its 1 January), at 10:00 WIB of 15 June, or the day `on`, of `year` or of the open year after it. */
async function inWorld(year: number, fn: (tx: Tx, w: World) => Promise<void>, { nextYear = false, on = '06-15' } = {}): Promise<void> {
  const today = `${nextYear ? year + 1 : year}-${on}`;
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

const disposalDay = async (tx: Tx, id: string) =>
  businessDayOf((await tx.fixedAsset.findUniqueOrThrow({ where: { id }, include: { disposalJournalEntry: true } })).disposalJournalEntry!.date);

const SOLD = (w: World): Partial<AssetAnswers> => ({ kind: 'SALE', opening_accumulated: '60000000', proceeds: `account:${w.other.receivable.accountNumber}`, bank_proof: 'RK-UJI-01' });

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
      const unproven = await plan(tx, w, answersFile({ [id]: { ...SOLD(w), bank_proof: '' } }));
      expect(rowOf(unproven, key)).toMatchObject({ cls: 'review', cause: 'answers-needed', detail: { reason: expect.stringContaining('bank_proof') } });
      expect(unproven.plan.rows.filter((r) => r.choices)).toEqual([]);
      expect(rowOf(await toCash('RK-UJI-02'), key)).toMatchObject({ cls: 'repair' });

      const file = answersFile({ [id]: SOLD(w) });
      const decided = input(w, file, { [key]: 'catch-up' });
      const effective = await assertDryRunWritesNothing(w.script, decided, tx);
      expect(rowOf(effective, key)).toMatchObject({ cls: 'repair', choices: ['skip', 'catch-up'], originClosed: false, detail: { gain_loss: '10000000.00', accumulated: '60000000.00', journal_day: `${Y}-02-20` } });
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
      expect(await tx.fixedAsset.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Disposed', acquisitionSource: 'OPENING', disposalKind: 'SALE', disposalDate: new Date(`${Y}-02-20`), disposalProof: 'RK-UJI-01' });
      expect(await disposalDay(tx, id)).toBe(`${Y}-02-20`);
      await assertRepairIdempotent(w.script, decided, tx);
      expect((await plan(tx, w, file)).plan.rows).toEqual([]);
    });
  }, T);

  it('the undo names what it leaves: the asset stays confirmed; an asset confirmed before the run has nothing left (f)', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-02-20`, 50 * JT);
      const file = answersFile({ [id]: SOLD(w) });
      const catchUpAndBack = async () => {
        const { runId } = await apply(tx, w, await plan(tx, w, file, { [`ASSET-${id}`]: 'catch-up' }));
        return (await runRepairInTx(w.script, { mode: 'undo', now: w.now, runId }, tx)).kept;
      };
      expect(await catchUpAndBack()).toEqual([expect.stringContaining(`ASSET-${id}: the asset stays confirmed as OPENING`)]);
      expect(await catchUpAndBack()).toEqual([]);
    });
  }, T);

  it('J7: proceeds booked to other income then: no cash line, that account gives them back and the gain of 10 is on 8.6', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-02-20`, 50 * JT);
      const { journal } = await book(tx, w, `${Y}-02-21`, [{ accountId: w.accounts.cash.id, debit: 50 * JT }, { accountId: w.other.income.id, credit: 50 * JT }]);
      const booked = { ...SOLD(w), proceeds: `booked:${journal.entryNumber}` };
      expect(rowOf(await plan(tx, w, answersFile({ [id]: { ...booked, bank_proof: '' } })), `ASSET-${id}`)).toMatchObject({ cls: 'review', cause: 'answers-needed' });
      const file = answersFile({ [id]: booked });
      await apply(tx, w, await plan(tx, w, file, { [`ASSET-${id}`]: 'catch-up' }));

      const asset = await tx.fixedAsset.findUniqueOrThrow({ where: { id }, include: { disposalJournalEntry: { include: { items: true } } } });
      const lines = Object.fromEntries(asset.disposalJournalEntry!.items.map((i) => [i.accountId, (Number(i.debit) - Number(i.credit)) / JT]));
      expect(lines).toEqual({ [w.registers.accumulated.id]: 60, [w.registers.fixedAsset.id]: -100, [w.other.income.id]: 50, [w.registers.disposal.id]: -10 });
      expect([Number(asset.disposalAmount), asset.proceedsAccountId, asset.disposalProof]).toEqual([50 * JT, null, `RK-UJI-01 (${journal.entryNumber}@${w.other.income.accountNumber})`]);
      expect(await disposalDay(tx, id)).toBe(`${Y}-02-20`);
      expect(await balanceOf(tx, w, w.other.income.id)).toBe(0);
      expect(await balanceOf(tx, w, w.accounts.cash.id)).toBe(50);
      expect(await gl(tx, w)).toEqual([0, 0, -10, 0, 0]);
      await registersMatch(tx, w);
    });
  }, T);

  // Booked then, the 50 jt are income of the closed year already: only the book value of 40 jt is left for retained earnings.
  it.each([['received now', false, 10, 50], ['booked then', true, -40, 0]] as const)('disposed of in a closed year, proceeds %s: retained earnings take the result and that year keeps every row (e)', async (_name, booked, retained, receivable) => {
    await inWorld(CLOSED, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${CLOSED}-03-10`, 50 * JT);
      const income50 = booked && await book(tx, w, `${CLOSED}-03-11`, [{ accountId: w.accounts.cash.id, debit: 50 * JT }, { accountId: w.other.income.id, credit: 50 * JT }]);
      await closeFixtureYear(tx, w.fy.id);
      const income = await balanceOf(tx, w, w.other.income.id);
      const file = answersFile({ [id]: income50 ? { ...SOLD(w), proceeds: `booked:${income50.journal.entryNumber}` } : SOLD(w) });
      const approved = await plan(tx, w, file, { [`ASSET-${id}`]: 'catch-up' });
      expect(rowOf(approved, `ASSET-${id}`)).toMatchObject({ cls: 'repair', originClosed: true, detail: { gain_loss: '10000000.00', gain_loss_goes_to: 'retained earnings', proceeds_given_back_by: booked ? 'retained earnings' : null } });
      expect(rowOf(approved, `ASSET-${id}`)!.detail.reason).toBeUndefined();
      const run = await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, approved));
      expect(run.outcomes.map((o) => o.status)).toEqual(['applied']);
      expect(await gl(tx, w)).toEqual([0, 0, 0, 0, retained]);
      expect([await balanceOf(tx, w, w.other.receivable.id), await balanceOf(tx, w, w.other.income.id)]).toEqual([receivable, income]);
      await registersMatch(tx, w);
    }, { nextYear: true });
  }, T);

  it('disposed of in a closed year, the money booked as income of the open year after it: that income gives it back', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${CLOSED}-12-20`, 50 * JT);
      await closeFixtureYear(tx, w.fy.id);
      const { accountNumber } = w.other.income;
      const next = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(`${CLOSED + 1}-01-01`) } });
      const { journal } = await book(tx, { ...w, fy: { ...w.fy, id: next.id } }, `${CLOSED + 1}-01-05`, [{ accountId: w.accounts.cash.id, debit: 50 * JT }, { accountId: w.other.income.id, credit: 50 * JT }]);
      const late = rowOf(await plan(tx, w, answersFile({ [id]: { ...SOLD(w), proceeds: `booked:${journal.entryNumber}` } })), `ASSET-${id}`)!;
      expect(late).toMatchObject({ cls: 'repair', detail: { gain_loss: '10000000.00', gain_loss_goes_to: 'retained earnings', proceeds_given_back_by: accountNumber } });
    }, { nextYear: true });
  }, T);

  it('sold in December, the money booked as income in January, both years open: each year keeps its own result through a receivable', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-12-20`, 50 * JT);
      const next = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(`${Y + 1}-01-01`) } });
      const january = { ...w, fy: { ...w.fy, id: next.id } };
      const { journal } = await book(tx, january, `${Y + 1}-01-05`, [{ accountId: w.accounts.cash.id, debit: 50 * JT }, { accountId: w.other.income.id, credit: 50 * JT }]);
      const { income, receivable } = w.other;
      const row = rowOf(await plan(tx, w, answersFile({ [id]: { ...SOLD(w), proceeds: `booked:${journal.entryNumber}` } })), `ASSET-${id}`)!;
      expect([row.cls, row.cause, row.choices]).toEqual(['review', 'proceeds-other-year', undefined]);
      for (const part of [journal.entryNumber, next.name, 'account:', `DR ${income.accountNumber}`]) expect(row.detail.reason).toContain(part);

      // The way the row names: a receivable at the sale, cleared against the income in the year of the receipt.
      await apply(tx, w, await plan(tx, w, answersFile({ [id]: SOLD(w) }), { [`ASSET-${id}`]: 'catch-up' }));
      await book(tx, january, `${Y + 1}-01-05`, [{ accountId: income.id, debit: 50 * JT }, { accountId: receivable.id, credit: 50 * JT }]);
      const at = async (day: string) => {
        const ids = [w.registers.disposal.id, income.id, receivable.id];
        const balances = await accountBalancesAsOf(tx, day, { accountIds: ids });
        return ids.map((a) => Number(balances.get(a)?.balance ?? 0) / JT);
      };
      expect(await at(`${Y}-12-31`)).toEqual([-10, 0, 50]);
      expect((await at(w.today)).slice(1)).toEqual([0, 0]);
      expect(await disposalDay(tx, id)).toBe(`${Y}-12-20`);
    }, { nextYear: true, on: '02-15' });
  }, T);

  it('the same sale once the year of the sale can no longer be corrected: both land in the year of the receipt, so its income is given back there', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-12-20`, 50 * JT);
      const next = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(`${Y + 1}-01-01`) } });
      const { journal } = await book(tx, { ...w, fy: { ...w.fy, id: next.id } }, `${Y + 1}-01-05`, [{ accountId: w.accounts.cash.id, debit: 50 * JT }, { accountId: w.other.income.id, credit: 50 * JT }]);
      await apply(tx, w, await plan(tx, w, answersFile({ [id]: { ...SOLD(w), proceeds: `booked:${journal.entryNumber}` } }), { [`ASSET-${id}`]: 'catch-up' }));
      expect(await balanceOf(tx, w, w.other.income.id)).toBe(0);
      expect(await gl(tx, w)).toEqual([0, 0, 0, 0, 10]);
    }, { nextYear: true });
  }, T);

  it('two machines sold in one journal with a line each on the same account: it pays for both and not for a third', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-01-01`, [
        { accountId: w.registers.fixedAsset.id, debit: 300 * JT }, { accountId: w.registers.accumulated.id, credit: 180 * JT }, { accountId: w.accounts.capital.id, credit: 120 * JT },
      ]);
      const [a, b, c] = [await oldMachine(tx, w, `${Y}-02-20`, 50 * JT), await oldMachine(tx, w, `${Y}-02-20`, 50 * JT), await oldMachine(tx, w, `${Y}-02-20`, 50 * JT)];
      const credit = (...amounts: number[]) => book(tx, w, `${Y}-02-21`, [
        { accountId: w.accounts.cash.id, debit: amounts.reduce((s, n) => s + n, 0) * JT }, ...amounts.map((n) => ({ accountId: w.other.income.id, credit: n * JT })),
      ]).then((r) => `booked:${r.journal.entryNumber}`);
      const shown = async (proceeds: string, assets: FixedAsset[]) => {
        const { plan: { rows } } = await plan(tx, w, answersFile(Object.fromEntries(assets.map((x) => [x.id, { ...SOLD(w), proceeds }]))));
        return assets.map((x) => rows.find((r) => r.key === `ASSET-${x.id}`)!.cls);
      };
      const both = await credit(50, 50);
      expect(await shown(both, [a])).toEqual(['repair']);
      expect(await shown(`${both}@${w.other.income.accountNumber}`, [a, b])).toEqual(['repair', 'repair']);
      expect(await shown(both, [a, b, c])).toEqual(['review', 'review', 'review']);
      // One price booked in two parts on one account.
      expect(await shown(await credit(20, 30), [c])).toEqual(['repair']);

      const file = answersFile({ [a.id]: { ...SOLD(w), proceeds: both }, [b.id]: { ...SOLD(w), proceeds: both } });
      await apply(tx, w, await plan(tx, w, file, { [`ASSET-${a.id}`]: 'catch-up', [`ASSET-${b.id}`]: 'catch-up' }));
      expect(await shown(both, [c])).toEqual(['review']);
      expect((await gl(tx, w)).slice(0, 3)).toEqual([100, -60, -20]);
    });
  }, T);

  it('the journal that received the money is held by the apply, and cannot be cancelled while the catch-up is in force', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id, assetNumber } = await oldMachine(tx, w, `${Y}-02-20`, 50 * JT);
      const receipt = () => book(tx, w, `${Y}-02-21`, [{ accountId: w.accounts.cash.id, debit: 50 * JT }, { accountId: w.other.income.id, credit: 50 * JT }]);
      const cancel = async (journalId: string) => voidJournalInTx(
        tx, await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId }, include: { items: true } }), 'jurnal', cancelTrail(w.userId, 'uji'),
      );
      const planned = (entryNumber: string) =>
        plan(tx, w, answersFile({ [id]: { ...SOLD(w), proceeds: `booked:${entryNumber}` } }), { [`ASSET-${id}`]: 'catch-up' });

      // Cancelled between the dry run and the apply: the row is left alone.
      const { journal: first } = await receipt();
      const stale = await planned(first.entryNumber);
      expect(await cancel(first.id)).toBe(true);
      expect((await apply(tx, w, stale)).outcomes).toEqual([]);

      const { journal } = await receipt();
      const approved = await planned(journal.entryNumber);
      // xmax is set by the row lock of this transaction.
      const lockedBy = async () => (await tx.$queryRaw<{ xmax: string }[]>`SELECT xmax::text FROM journal_entries WHERE id = ${journal.id}`)[0].xmax;
      const before = await lockedBy();
      await inSavepoint(tx, async () => {
        await w.script.step.lock(tx, [{ row: rowOf(approved, `ASSET-${id}`)!, decision: 'catch-up', counter: '' }]);
        expect(await lockedBy()).not.toBe(before);
      });
      const { runId } = await apply(tx, w, approved);
      const refusal = await inSavepoint(tx, () => cancel(journal.id)).then(() => null, (e: BusinessError) => e);
      expect(refusal).toMatchObject({ code: JOURNAL_LINKED_FIXED_ASSET, message: expect.stringContaining(assetNumber) });
      expect(translateMessage(refusal!.message, 'en')).toMatch(/records the sale money of fixed asset/);
      await expect(journalMenuCancelBlockReason(tx, journal.id)).rejects.toMatchObject({ code: JOURNAL_LINKED_FIXED_ASSET });
      expect(await balanceOf(tx, w, w.accounts.cash.id)).toBe(50);

      await runRepairInTx(w.script, { mode: 'undo', now: w.now, runId }, tx);
      expect(await cancel(journal.id)).toBe(true);
    });
  }, T);

  it('J7: scrapped, the book value is the loss, dated on the day it left; no proof is asked', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-02-20`, 0);
      const approved = await plan(tx, w, answersFile({ [id]: { kind: 'SCRAP', opening_accumulated: '60000000' } }), { [`ASSET-${id}`]: 'catch-up' });
      expect(approved.effective[0].lines.map((l) => [Number(l.debit) / JT, Number(l.credit) / JT])).toEqual([[60, 0], [0, 100], [40, 0]]);
      await apply(tx, w, approved);
      expect(await disposalDay(tx, id)).toBe(`${Y}-02-20`);
      expect(await gl(tx, w)).toEqual([0, 0, 40, 0, 0]);
      await registersMatch(tx, w);
    });
  }, T);

  it('a journal of the same amount on the account around the sale holds the row until it is named or ruled out', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-03-10`, 50 * JT);
      const { accountNumber } = w.other.receivable;
      const row = async (proceeds: string) => rowOf(await plan(tx, w, answersFile({ [id]: { ...SOLD(w), proceeds: `"${proceeds}"` } })), `ASSET-${id}`)!;
      const receive = async (day: string, amount = 50 * JT) =>
        (await book(tx, w, day, [{ accountId: w.other.receivable.id, debit: amount }, { accountId: w.other.income.id, credit: amount }])).journal.entryNumber;
      const account = `account:${accountNumber}`;
      // 8 days before, 61 days after, or another amount: not this money.
      await receive(`${Y}-03-02`);
      await receive(`${Y}-05-10`);
      await receive(`${Y}-03-12`, 50 * JT + 1);
      expect((await row(account)).cls).toBe('repair');

      const [first, last] = [await receive(`${Y}-03-03`), await receive(`${Y}-05-09`)];
      const held = await row(account);
      expect([held.cls, held.cause, held.choices]).toEqual(['review', 'maybe-booked', undefined]);
      expect(held.detail.reason).toContain(`${first}, ${last} debit 50000000.00 on ${accountNumber}`);
      expect((await row(`${account} not:${first}`)).detail.reason).toContain(`${last} debit`);
      expect((await row(`${account} not:${first},${last}`)).cls).toBe('repair');
      expect((await row(`booked:${last}`)).cls).toBe('repair');
    });
  }, T);

  it('the journal named for booked proceeds: active, with the money and the price on one line, and not used for more than it credits', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-01-01`, [
        { accountId: w.registers.fixedAsset.id, debit: 200 * JT }, { accountId: w.registers.accumulated.id, credit: 120 * JT }, { accountId: w.accounts.capital.id, credit: 80 * JT },
      ]);
      const [a, b] = [await oldMachine(tx, w, `${Y}-02-20`, 50 * JT), await oldMachine(tx, w, `${Y}-02-20`, 50 * JT)];
      const refusal = async (proceeds: string, assets = [a]) => {
        const { plan: { rows } } = await plan(tx, w, answersFile(Object.fromEntries(assets.map((x) => [x.id, { ...SOLD(w), proceeds }]))));
        return assets.map((x) => rows.find((r) => r.key === `ASSET-${x.id}`)!).map((r) => [r.cls, r.cause, String(r.detail.reason ?? '')]);
      };
      const journal = (debitId: string, credits: ReportLine[]) => book(tx, w, `${Y}-02-21`, [{ accountId: debitId, debit: credits.reduce((s, l) => s + Number(l.credit), 0) }, ...credits]);
      const cash = w.accounts.cash.id;
      const income = w.other.income.id;

      expect(await refusal('booked:JV-TIDAK-ADA')).toEqual([['review', 'answers-invalid', expect.stringContaining('no such journal')]]);
      const small = (await journal(cash, [{ accountId: income, credit: 50 * JT - 1 }])).journal;
      expect(await refusal(`booked:${small.entryNumber}`)).toEqual([['review', 'answers-invalid', expect.stringContaining('less than the price')]]);
      const noMoney = (await journal(w.accounts.expense.id, [{ accountId: income, credit: 50 * JT }])).journal;
      expect(await refusal(`booked:${noMoney.entryNumber}`)).toEqual([['review', 'answers-invalid', expect.stringContaining('it debits 0.00 on cash')]]);
      const halves = (await journal(cash, [{ accountId: income, credit: 25 * JT }, { accountId: w.accounts.revenue.id, credit: 25 * JT }])).journal;
      expect(await refusal(`booked:${halves.entryNumber}`)).toEqual([['review', 'answers-invalid', expect.stringContaining('no account is credited with the price')]]);
      const twoLines = (await journal(cash, [{ accountId: income, credit: 50 * JT }, { accountId: w.accounts.revenue.id, credit: 50 * JT }])).journal;
      expect(await refusal(`booked:${twoLines.entryNumber}`)).toEqual([['review', 'answers-needed', expect.stringContaining('@<account>')]]);
      expect((await refusal(`booked:${twoLines.entryNumber}@${w.other.income.accountNumber}`))[0][0]).toBe('repair');
      const voided = (await journal(cash, [{ accountId: income, credit: 50 * JT }])).journal;
      await tx.journalEntry.update({ where: { id: voided.id }, data: { status: 'Cancelled' } });
      expect(await refusal(`booked:${voided.entryNumber}`)).toEqual([['review', 'answers-invalid', expect.stringContaining('cancelled or reversed')]]);
      await tx.journalEntry.update({ where: { id: voided.id }, data: { status: 'Submitted' } });

      // One receipt of 50 jt pays one machine: neither together, nor after the first was caught up.
      const one = `booked:${voided.entryNumber}`;
      expect((await refusal(one, [a, b])).map(([cls, cause]) => [cls, cause])).toEqual([['review', 'answers-invalid'], ['review', 'answers-invalid']]);
      await apply(tx, w, await plan(tx, w, answersFile({ [a.id]: { ...SOLD(w), proceeds: one } }), { [`ASSET-${a.id}`]: 'catch-up' }));
      expect(await refusal(one, [b])).toEqual([['review', 'answers-invalid', expect.stringContaining('0.00 is left')]]);
      const both = (await journal(cash, [{ accountId: income, credit: 100 * JT }])).journal;
      expect((await refusal(`booked:${both.entryNumber}`, [b]))[0][0]).toBe('repair');
    });
  }, T);

  it('dated on the first open day of its own year behind the lock, and never before the depreciation it clears', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-02-20`, 0);
      const file = answersFile({ [id]: { kind: 'SCRAP', opening_accumulated: '60000000' } });
      const day = async () => rowOf(await plan(tx, w, file), `ASSET-${id}`)!.detail.journal_day;
      await tx.$executeRaw`INSERT INTO period_lock (id, lock_date, updated_at) VALUES (1, ${`${Y}-03-31`}::date, now()) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      expect(await day()).toBe(`${Y}-04-01`);
      await tx.$executeRaw`UPDATE period_lock SET lock_date = NULL WHERE id = 1`;
      await depreciate(tx, w, await tx.fixedAsset.findUniqueOrThrow({ where: { id } }), { period: `${Y}-05`, amount: 1 * JT });
      const cleared = await tx.depreciationEntry.findFirstOrThrow({ where: { fixedAssetId: id, isPosted: true }, include: { journalEntry: true } });
      expect(await day()).toBe(businessDayOf(cleared.journalEntry!.date));
    });
  }, T);

  it('a closed disposal year before its deadline of 30 April is reopened first; after it, retained earnings on the day of the run', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${CLOSED}-11-10`, 0);
      await closeFixtureYear(tx, w.fy.id);
      const file = answersFile({ [id]: { kind: 'SCRAP', opening_accumulated: '60000000' } });
      const on = async (day: string) => rowOf(await plan(tx, { ...w, now: new Date(`${day}T03:00:00Z`) }, file), `ASSET-${id}`)!;
      expect(await on(`${CLOSED + 1}-04-30`)).toMatchObject({ cls: 'review', cause: 'reopen-first', detail: { reason: expect.stringContaining('Buka kembali') } });
      expect(await on(`${CLOSED + 1}-05-01`)).toMatchObject({
        cls: 'repair', originClosed: true, fiscalYear: expect.stringContaining(String(CLOSED + 1)), detail: { journal_day: `${CLOSED + 1}-05-01`, gain_loss: '-40000000.00', gain_loss_goes_to: 'retained earnings' },
      });
    }, { nextYear: true });
  }, T);

  it('a purchase journal the link would refuse is review in the dry run already', async () => {
    await inWorld(Y, async (tx, w) => {
      const { fixedAsset, accumulated } = w.registers;
      const { journal } = await book(tx, w, `${Y}-01-05`, [{ accountId: fixedAsset.id, debit: 150 * JT }, { accountId: w.accounts.cash.id, credit: 150 * JT }]);
      // The account holds both machines, the journal only one of them and a half.
      await book(tx, w, `${Y}-01-06`, [{ accountId: fixedAsset.id, debit: 50 * JT }, { accountId: w.accounts.cash.id, credit: 50 * JT }]);
      const machine = async () => {
        const { id } = await createAsset(tx, w, accountsOf(w), { acquired: `${Y}-01-05`, cost: 100 * JT });
        await addMonths(tx, id, [`${Y}-07`]);
        return dispose(tx, id, `${Y}-02-20`, 0);
      };
      const [a, b] = [await machine(), await machine()];
      const linked: Partial<AssetAnswers> = { kind: 'SCRAP', journal: journal.entryNumber };
      const rowsOf = async (...assets: FixedAsset[]) => {
        const { plan: { rows } } = await plan(tx, w, answersFile(Object.fromEntries(assets.map((x) => [x.id, linked]))));
        return assets.map((x) => rows.find((r) => r.key === `ASSET-${x.id}`)!);
      };
      expect((await rowsOf(a)).map((r) => r.cls)).toEqual(['repair']);
      const together = await rowsOf(a, b);
      expect(together.map((r) => [r.cls, r.cause, r.choices])).toEqual([['review', 'answers-invalid', undefined], ['review', 'answers-invalid', undefined]]);
      for (const { assetNumber } of [a, b]) expect(together[0].detail.reason).toContain(assetNumber);

      for (const sourceType of ['SYSTEM_DOC', null] as const) {
        await tx.journalEntry.update({ where: { id: journal.id }, data: { sourceType } });
        expect((await rowsOf(a)).map((r) => [r.cls, r.cause, r.choices])).toEqual([['review', 'answers-invalid', undefined]]);
      }
      const { journal: used } = await book(tx, w, `${Y}-01-05`, [
        { accountId: fixedAsset.id, debit: 100 * JT }, { accountId: accumulated.id, credit: 60 * JT }, { accountId: w.accounts.cash.id, credit: 40 * JT },
      ]);
      const second = await plan(tx, w, answersFile({ [a.id]: { ...linked, journal: used.entryNumber } }));
      expect(rowOf(second, `ASSET-${a.id}`)).toMatchObject({ cls: 'review', cause: 'answers-invalid', detail: { reason: expect.stringContaining('akumulasi penyusutan') } });
    });
  }, T);

  it.each([['cost', 'not-in-opening'], ['accumulated depreciation', 'accumulated-not-in-ledger']])('two assets that take the same opening %s: review, though today the account covers both (i)', async (what, cause) => {
    await inWorld(Y, async (tx, w) => {
      const { fixedAsset, accumulated } = w.registers;
      const half = (at: string, cost: number, accum: number) => book(tx, w, at, [
        { accountId: fixedAsset.id, debit: cost * JT }, { accountId: accumulated.id, credit: accum * JT }, { accountId: w.accounts.capital.id, credit: (cost - accum) * JT },
      ]);
      const [first, later] = what === 'cost' ? [[100, 80], [100, 40]] : [[120, 60], [80, 60]];
      await half(`${Y}-01-01`, first[0], first[1]);
      await half(`${Y}-03-01`, later[0], later[1]);
      const [a, b] = [await oldMachine(tx, w, `${Y}-04-10`, 0), await oldMachine(tx, w, `${Y}-04-10`, 0)];
      const answers = what === 'cost' ? { kind: 'SCRAP', opening_accumulated: '40000000' } as const : { kind: 'SCRAP', opening_accumulated: '60000000' } as const;
      // Then only the accumulated depreciation is short on the opening day.
      if (what !== 'cost') await tx.fixedAsset.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { acquisitionCost: 60 * JT } });
      const both = await plan(tx, w, answersFile({ [a.id]: answers, [b.id]: answers }));
      for (const { id } of [a, b]) {
        const row = rowOf(both, `ASSET-${id}`)!;
        expect([row.cls, row.cause, row.choices]).toEqual(['review', cause, undefined]);
        expect(row.detail.reason).toContain(`${what} together, and on ${Y}-01-01`);
      }
      expect(both.plan.rows.filter((r) => r.key.startsWith('GL-')).map((r) => r.cause)).toEqual(['assets-open', 'assets-open']);
      expect(rowOf(await plan(tx, w, answersFile({ [a.id]: answers })), `ASSET-${a.id}`)).toMatchObject({ cls: 'repair' });
    });
  }, T);

  it('two linked purchases on an account whose opening day another asset took a part of are added up as well (i)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      const next = CLOSED + 1;
      const buy = (at: string) => book(tx, w, at, [{ accountId: w.registers.fixedAsset.id, debit: 100 * JT }, { accountId: w.accounts.cash.id, credit: 100 * JT }]);
      const journals = [(await buy(`${CLOSED}-10-05`)).journal, (await buy(`${CLOSED}-10-06`)).journal];
      const assets: FixedAsset[] = [];
      for (const day of ['05', '06']) {
        const { id } = await createAsset(tx, w, accountsOf(w), { acquired: `${CLOSED}-10-${day}`, cost: 100 * JT });
        await addMonths(tx, id, [`${next}-07`]);
        assets.push(await dispose(tx, id, `${next}-02-20`, 0));
      }
      // In use, confirmed after the close with a cost that is only in the ledger since the next year.
      await createAsset(tx, w, accountsOf(w), { acquired: `${CLOSED - 1}-01-15`, cost: 100 * JT, source: 'OPENING', opening: { asOf: `${next}-01-01`, accumulated: 0 } });
      await closeFixtureYear(tx, w.fy.id);
      const year = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(`${next}-01-01`) } });
      await book(tx, { ...w, fy: { ...w.fy, id: year.id } }, `${next}-03-01`, [{ accountId: w.registers.fixedAsset.id, debit: 100 * JT }, { accountId: w.accounts.cash.id, credit: 100 * JT }]);
      const answers = assets.map((a, i): [string, Partial<AssetAnswers>] => [a.id, { kind: 'SCRAP', journal: journals[i].entryNumber }]);
      const shown = async (given: typeof answers) => {
        const { plan: { rows } } = await plan(tx, w, answersFile(Object.fromEntries(given)));
        return given.map(([id]) => { const r = rows.find((x) => x.key === `ASSET-${id}`)!; return [r.cls, r.cause]; });
      };
      expect(await shown(answers)).toEqual([['review', 'not-in-opening'], ['review', 'not-in-opening']]);
      expect(await shown(answers.slice(0, 1))).toEqual([['repair', 'disposed-without-journal']]);
    }, { nextYear: true });
  }, T);

  it('a purchase another user books on a different account while the row is written does not stop the run', async () => {
    await inWorld(Y, async (tx, w) => {
      await inOpening(tx, w);
      const { id } = await oldMachine(tx, w, `${Y}-02-20`, 0);
      const approved = await plan(tx, w, answersFile({ [id]: { kind: 'SCRAP', opening_accumulated: '60000000' } }), { [`ASSET-${id}`]: 'catch-up' });
      const vehicles = await createAssetAccounts(tx);
      const { step } = w.script;
      let bought = 0;
      /** The asset row is first read after the accounts were measured: the purchase lands in between. */
      const interrupted = (t: Tx): Tx => Object.create(t, { fixedAsset: { value: new Proxy(t.fixedAsset, { get: (target, name) => (name !== 'findUniqueOrThrow' ? Reflect.get(target, name) : async (args: Parameters<Tx['fixedAsset']['findUniqueOrThrow']>[0]) => {
        if (bought++ === 0) await book(t, w, w.today, [{ accountId: vehicles.asset.id, debit: 30 * JT }, { accountId: w.accounts.cash.id, credit: 30 * JT }]);
        return target.findUniqueOrThrow(args);
      }) }) } }) as Tx;
      const raced: RepairScript = { ...w.script, step: { ...step, apply: (t, item, ctx) => step.apply(interrupted(t), item, ctx) } };
      const run = await runRepairInTx(raced, { mode: 'apply', now: w.now, approved }, tx);
      expect([bought > 0, run.outcomes.map((o) => o.status)]).toEqual([true, ['applied']]);
      expect(await gl(tx, w)).toEqual([0, 0, 40, 0, 0]);
      expect(await balanceOf(tx, w, vehicles.asset.id)).toBe(30);
    });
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
      await createFiscalYear(tx, { year: Y - 1 });
      const gone = await oldMachine(tx, w, `${Y - 1}-06-10`, 0);
      const both = answersFile({ [gone.id]: { kind: 'SCRAP', opening_accumulated: '60000000' } });
      for (const file of [null, both]) expect(causes(await plan(tx, w, file))).toEqual([['review', 'not-in-ledger']]);
      // Nothing to post, only the decision that says so.
      expect(rowOf(await plan(tx, w, null), `ASSET-${gone.id}`)!.choices).toEqual(['skip', 'accept']);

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

  it('a balance that holds the first asset but not all of the second is claimed twice as well (i)', async () => {
    await inWorld(Y, async (tx, w) => {
      await book(tx, w, `${Y}-01-01`, [{ accountId: w.registers.fixedAsset.id, debit: 150 * JT }, { accountId: w.accounts.capital.id, credit: 150 * JT }]);
      const a = await oldMachine(tx, w, `${Y}-02-20`, 0);
      const b = await dispose(tx, (await createAsset(tx, w, accountsOf(w), { acquired: `${Y - 1}-01-15`, cost: 80 * JT })).id, `${Y}-02-20`, 0);
      await addMonths(tx, b.id, [`${Y}-07`]);
      const scrapped = { kind: 'SCRAP', opening_accumulated: '0' } as const;
      const both = answersFile({ [a.id]: scrapped, [b.id]: scrapped });
      const contested = async () => {
        const { plan: { rows } } = await plan(tx, w, both);
        expect(rows.filter((r) => r.key.startsWith('ASSET-')).map((r) => [r.cls, r.cause])).toEqual([['review', 'register-worsens'], ['review', 'register-worsens']]);
        expect(rows.filter((r) => r.choices)).toEqual([]);
      };
      await contested();
      // Confirmed before, by a run that was undone: 150 -> 50 -> -30 is still too much.
      await tx.fixedAsset.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { acquisitionSource: 'OPENING', openingAsOf: new Date(`${Y}-01-01`) } });
      await contested();
      await tx.fixedAsset.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { acquisitionSource: 'LEGACY', openingAsOf: null } });
      await tx.fixedAsset.update({ where: { id: b.id }, data: { acquisitionCost: 100 * JT } });
      await contested();
      expect(rowOf(await plan(tx, w, answersFile({ [a.id]: scrapped })), `ASSET-${a.id}`)).toMatchObject({ cls: 'repair' });
    });
  }, T);

  it.each([
    ['cost-not-in-ledger', 90, '01-01', 'lacks 10000000.00'], ['not-in-opening', 100, '01-05', 'booked later'],
  ])('sold after the cut-over date, %s: asked about the proceeds first, and the rest of the accounts waits', async (cause, cost, day, reason) => {
    await inWorld(Y, async (tx, w) => {
      const { journal } = await book(tx, w, `${Y}-${day}`, [
        { accountId: w.registers.fixedAsset.id, debit: cost * JT }, { accountId: w.registers.accumulated.id, credit: 60 * JT }, { accountId: w.accounts.capital.id, credit: (cost - 60) * JT },
      ]);
      const asset = await oldMachine(tx, w, `${Y}-02-20`, 50 * JT);
      expect(causes(await plan(tx, w, null))).toEqual([['review', 'proceeds-unknown'], ['review', 'assets-open'], ['review', 'assets-open']]);
      const answered = await plan(tx, w, answersFile({ [asset.id]: SOLD(w) }));
      expect(causes(answered)).toEqual([['review', cause], ['review', 'assets-open'], ['review', 'assets-open']]);
      expect(answered.plan.rows.filter((r) => r.choices)).toEqual([]);
      const text = rowOf(answered, `ASSET-${asset.id}`)!.detail.reason;
      expect(text).toContain(asset.assetNumber);
      expect(text).toContain(reason);
      if (cause === 'not-in-opening') expect(text).toContain(journal.entryNumber);
    });
  }, T);

  it('disposed of in a closed year with depreciation of the open year after it: the row names the expense left there', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await inOpening(tx, w);
      const asset = await oldMachine(tx, w, `${CLOSED}-11-10`, 50 * JT);
      await depreciate(tx, w, asset, { period: `${CLOSED}-12`, amount: 1 * JT });
      for (const month of ['01', '02', '03']) await depreciate(tx, w, asset, { period: `${CLOSED + 1}-${month}`, amount: 2 * JT });
      await closeFixtureYear(tx, w.fy.id);
      const row = rowOf(await plan(tx, w, answersFile({ [asset.id]: SOLD(w) })), `ASSET-${asset.id}`)!;
      const expense = await tx.account.findUniqueOrThrow({ where: { id: w.registers.depreciationExpense.id } });
      expect(row).toMatchObject({ cls: 'repair', detail: { gain_loss: '17000000.00', expense_left_in_open_year: '6000000.00' } });
      expect(row.detail.reason).toContain(`CR ${expense.accountNumber}`);
    }, { nextYear: true });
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
      expect((await w.script.step.current(tx, items, { now: w.now } as RepairRunContext)).get(key)).not.toBe(items[0].row.fingerprint);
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

  const strayOn = (tx: Tx, w: World, at: string, amount: number) => {
    const [debit, credit] = amount > 0 ? [w.registers.accumulated.id, w.accounts.capital.id] : [w.accounts.capital.id, w.registers.accumulated.id];
    return book(tx, w, at, [{ accountId: debit, debit: Math.abs(amount) * JT }, { accountId: credit, credit: Math.abs(amount) * JT }]);
  };

  it('of a closed year, corrected by its journal while the account has another difference: not proposed or taken off again (c, e)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      const asset = await buyAsset(tx, w, accountsOf(w), { acquired: `${CLOSED}-01-15`, cost: 100 * JT });
      const double = await twice(tx, w, asset, `${CLOSED}-03`);
      await strayOn(tx, w, `${CLOSED}-05-10`, -20);
      await closeFixtureYear(tx, w.fy.id);
      const { accumulated } = w.registers;
      const [dep, rest] = [`DEP-${double}`, `GL-${accumulated.id}`];
      const proposed = await plan(tx, w, null);
      expect(rowOf(proposed, dep)).toMatchObject({ cls: 'closed-year', cause: 'double' });
      expect(rowOf(proposed, rest)).toMatchObject({ detail: { in_other_rows: `${dep}=-5000000.00` } });
      expect(Number(rowOf(proposed, rest)!.amount)).toBe(-20 * JT);

      // What 11.G1 posts for the proposal in corrections.csv.
      const correct = () => postRepairJournal(tx, { script: 'e11-correction-journals' }, {
        kind: 'correction', id: dep, narration: `koreksi ${dep}`, origin: { fiscalYearId: w.fy.id, closed: true }, allowRegister: true, createdBy: w.userId, now: w.now,
        lines: [{ accountId: accumulated.id, debit: 5 * JT }, { accountId: w.other.retained.id, credit: 5 * JT }],
      });
      const first = await correct();
      await voidRepairJournal(tx, first.journalId, cancelTrail(w.userId, 'uji'));
      expect(rowOf(await plan(tx, w, null), dep)).toMatchObject({ cls: 'closed-year', cause: 'double' });
      const { entryNumber } = await correct();

      const approved = await plan(tx, w, null, { [rest]: `counter:${w.other.retained.accountNumber}` });
      expect(rowOf(approved, dep)).toMatchObject({ cls: 'handled-elsewhere', cause: 'already-corrected', detail: { reason: `corrected by ${entryNumber}` } });
      expect(approved.corrections).toEqual([]);
      expect(rowOf(approved, rest)).toMatchObject({ detail: { in_other_rows: null } });
      expect(Number(rowOf(approved, rest)!.amount)).toBe(-20 * JT);
      await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, approved));
      expect(await diffs(tx, w)).toEqual([]);
      await registersMatch(tx, w);
      expect(causes(await plan(tx, w, null))).toEqual([['handled-elsewhere', 'already-corrected']]);
    }, { nextYear: true });
  }, T);

  it('next to an opposite difference: it is not taken for corrected, and the rest waits until it is decided (a, c, f, i)', async () => {
    await inWorld(Y, async (tx, w) => {
      const asset = await buyAsset(tx, w, accountsOf(w), { acquired: `${Y}-01-15`, cost: 100 * JT });
      const double = await twice(tx, w, asset, `${Y}-03`);
      await strayOn(tx, w, `${Y}-04-10`, 3);
      const [dep, rest] = [`DEP-${double}`, `GL-${w.registers.accumulated.id}`];
      const { entryNumber } = await tx.journalEntry.findUniqueOrThrow({ where: { id: double } });
      const stuck = async () => {
        const found = await plan(tx, w, null);
        expect(rowOf(found, dep)).toMatchObject({ cls: 'review', cause: 'register-worsens', choices: ['skip', 'accept'] });
        expect(rowOf(found, rest)).toMatchObject({ cause: 'assets-open', detail: { reason: expect.stringContaining(entryNumber) } });
        expect(rowOf(found, rest)!.choices).toBeUndefined();
      };
      await stuck();
      await expect(plan(tx, w, null, { [dep]: 'apply' })).rejects.toThrow('does not take the decision');

      const accepted = await assertDryRunWritesNothing(w.script, input(w, null, { [dep]: 'accept' }), tx);
      expect(accepted.effective.flatMap((e) => e.lines)).toEqual([]);
      const before = await gl(tx, w);
      const { runId } = await apply(tx, w, accepted);
      expect(await gl(tx, w)).toEqual(before);
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: double } })).toMatchObject({ status: 'Submitted' });
      const open = await plan(tx, w, null);
      expect(rowOf(open, dep)).toMatchObject({ cls: 'handled-elsewhere', cause: 'accepted' });
      expect(rowOf(open, rest)).toMatchObject({ cause: 'from-open-year', choices: ['skip', 'apply', 'counter:'] });
      expect(Number(rowOf(open, rest)!.amount)).toBe(-2 * JT);
      await runRepairInTx(w.script, { mode: 'undo', now: w.now, runId }, tx);
      await stuck();
    });
  }, T);

  it('of a closed year, its proposal skipped in the corrections file: the amount goes to the GL- row', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      const asset = await buyAsset(tx, w, accountsOf(w), { acquired: `${CLOSED}-01-15`, cost: 100 * JT });
      const dep = `DEP-${await twice(tx, w, asset, `${CLOSED}-03`)}`;
      await closeFixtureYear(tx, w.fy.id);
      expect(rowOf(await plan(tx, w, null), `GL-${w.registers.accumulated.id}`)).toBeUndefined();
      const row = { key: dep, cls: 'review' as const, action: 'post-correction', cause: 'skipped-in-file', fingerprint: rowFingerprint('review', 'post-correction', dep), fiscalYear: null, yearClosed: false, originFiscalYear: null, originClosed: true, amount: null, detail: {}, choices: ['skip'] };
      const corrections: RepairScript = { ...w.script, name: 'e11-correction-journals', plan: async () => [row] };
      await apply(tx, { ...w, script: corrections }, await plan(tx, { ...w, script: corrections }, null, { [dep]: 'skip' }));

      const found = await plan(tx, w, null);
      expect(rowOf(found, dep)).toMatchObject({ cls: 'handled-elsewhere', cause: 'correction-skipped' });
      expect(found.corrections).toEqual([]);
      expect(rowOf(found, `GL-${w.registers.accumulated.id}`)).toMatchObject({ cause: 'from-closed-year', detail: { in_other_rows: null } });
    }, { nextYear: true });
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

  it('two assets of one name: the charge of the other one is no twin, and a lost link comes first', async () => {
    await inWorld(Y, async (tx, w) => {
      const [a, b] = [await buyAsset(tx, w, accountsOf(w), { acquired: `${Y}-01-15`, cost: 100 * JT }), await buyAsset(tx, w, accountsOf(w), { acquired: `${Y}-01-15`, cost: 100 * JT })];
      await tx.fixedAsset.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { name: 'IT-A1 Laptop' } });
      await depreciate(tx, w, a, { period: `${Y}-03`, amount: 5 * JT });
      const orphan = await twice(tx, w, b, `${Y}-03`);
      const found = async () => { const { cls, cause, choices } = rowOf(await plan(tx, w, null), `DEP-${orphan}`)!; return [cls, cause, choices]; };
      expect(await found()).toEqual(['irreversible', 'double', undefined]);

      // The journal the row points at was voided in the Journal menu: the orphan is the only charge of b.
      const entry = await tx.depreciationEntry.findFirstOrThrow({ where: { fixedAssetId: b.id }, include: { journalEntry: { include: { items: true } } } });
      await voidJournalInTx(tx, entry.journalEntry!, 'jurnal', cancelTrail(w.userId, 'uji'));
      expect(await found()).toEqual(['review', 'link-lost', undefined]);
      await tx.depreciationEntry.update({ where: { id: entry.id }, data: { journalEntryId: null } });
      expect(await found()).toEqual(['review', 'link-lost', undefined]);
      await tx.depreciationEntry.update({ where: { id: entry.id }, data: { isPosted: false } });
      expect(await found()).toEqual(['review', 'ambiguous-twin', undefined]);
      // Bought after that month, b cannot have been charged for it.
      await tx.fixedAsset.update({ where: { id: b.id }, data: { acquisitionDate: new Date(`${Y}-04-02`) } });
      expect(await found()).toEqual(['irreversible', 'double', undefined]);
    });
  }, T);

  it('of a closed year without a twin: its amount is decided in the GL- row of the account (e)', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      const asset = await buyAsset(tx, w, accountsOf(w), { acquired: `${CLOSED}-01-15`, cost: 100 * JT });
      const { entryId, journalId } = await depreciate(tx, w, asset, { period: `${CLOSED}-03`, amount: 5 * JT });
      await tx.depreciationEntry.delete({ where: { id: entryId } });
      await closeFixtureYear(tx, w.fy.id);
      const key = `GL-${w.registers.accumulated.id}`;
      const approved = await plan(tx, w, null, { [key]: 'apply' });
      expect(rowOf(approved, `DEP-${journalId}`)).toMatchObject({ cls: 'closed-year', cause: 'no-twin', detail: { reason: expect.stringContaining('GL- row') } });
      expect(approved.corrections).toEqual([]);
      expect(rowOf(approved, key)).toMatchObject({ cause: 'from-closed-year', originClosed: true, detail: { counter: w.other.retained.accountNumber, in_other_rows: null } });
      await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, approved));
      expect(await gl(tx, w)).toEqual([100, 0, 0, 5, 5]);
      await registersMatch(tx, w);
      expect(causes(await plan(tx, w, null))).toEqual([['handled-elsewhere', 'already-corrected']]);
    }, { nextYear: true });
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

  /** `amount` jt that no asset accounts for, booked on `accountId` (negative: on the credit side). */
  const stray = (tx: Tx, w: World, at: string, accountId: string, amount: number) => {
    const [debit, credit] = amount > 0 ? [accountId, w.accounts.capital.id] : [w.accounts.capital.id, accountId];
    return book(tx, w, at, [{ accountId: debit, debit: Math.abs(amount) * JT }, { accountId: credit, credit: Math.abs(amount) * JT }]);
  };

  it('that arose on the cut-over date and again later: the accountant names the account, in either column (h)', async () => {
    await inWorld(Y, async (tx, w) => {
      const [{ id }, key] = [w.registers.fixedAsset, `GL-${w.registers.fixedAsset.id}`];
      await stray(tx, w, `${Y}-01-01`, id, 50);
      await stray(tx, w, `${Y}-03-10`, id, 30);
      expect(rowOf(await plan(tx, w, null), key)).toMatchObject({ cause: 'from-several-periods', choices: ['skip', 'counter:'] });
      await expect(plan(tx, w, null, { [key]: 'apply' })).rejects.toThrow('does not take the decision');

      const { income, receivable } = w.other;
      await expect(plan(tx, w, null, { [key]: { decision: `counter:${income.accountNumber}`, counter: receivable.accountNumber } })).rejects.toThrow('the column counter');
      await stray(tx, w, `${Y}-01-01`, id, -50);
      const approved = await plan(tx, w, null, { [key]: { decision: 'apply', counter: income.accountNumber } });
      expect(rowOf(approved, key)).toMatchObject({ cause: 'from-open-year' });
      expect(approved.effective[0].lines.map((l) => l.accountNumber)).toContain(income.accountNumber);
      await apply(tx, w, approved);
      expect([await balanceOf(tx, w, income.id), (await gl(tx, w))[2]]).toEqual([-30, 0]);
      await registersMatch(tx, w);

      await inOpening(tx, w);
      const asset = await oldMachine(tx, w, `${Y}-02-20`, 0);
      const file = answersFile({ [asset.id]: { kind: 'SCRAP', opening_accumulated: '60000000' } });
      await expect(plan(tx, w, file, { [`ASSET-${asset.id}`]: { decision: 'catch-up', counter: income.accountNumber } })).rejects.toThrow('take a counter account');
    });
  }, T);

  it('in a closed cut-over year, with an asset in use confirmed after the close: the period is still found', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await inOpening(tx, w);
      const { fixedAsset, accumulated } = w.registers;
      // 10 jt charged by hand during the closed year is part of what the accountant confirmed.
      await book(tx, w, `${CLOSED}-12-31`, [{ accountId: w.accounts.expense.id, debit: 10 * JT }, { accountId: accumulated.id, credit: 10 * JT }]);
      await createAsset(tx, w, accountsOf(w), { acquired: `${CLOSED - 1}-01-15`, cost: 100 * JT, source: 'OPENING', opening: { asOf: `${CLOSED + 1}-01-01`, accumulated: 70 * JT } });
      await stray(tx, w, `${CLOSED}-05-10`, fixedAsset.id, 3);
      await stray(tx, w, `${CLOSED}-05-10`, accumulated.id, -2);
      await closeFixtureYear(tx, w.fy.id);
      const [asset, accum] = [`GL-${fixedAsset.id}`, `GL-${accumulated.id}`];
      const approved = await plan(tx, w, null, { [asset]: 'apply', [accum]: 'apply' });
      const fromClosed = { cause: 'from-closed-year', originClosed: true, choices: ['skip', 'apply', 'counter:'], detail: { counter: w.other.retained.accountNumber } };
      expect([rowOf(approved, asset), rowOf(approved, accum)]).toMatchObject([fromClosed, fromClosed]);
      await assertClosedYearUntouched(tx, [w.fy.id], () => apply(tx, w, approved));
      expect(await gl(tx, w)).toEqual([100, -70, 0, 0, -1]);
      await registersMatch(tx, w);
    }, { nextYear: true });
  }, T);

  it('from the opening balance of a closed cut-over year is proposed against the opening equity', async () => {
    await inWorld(CLOSED, async (tx, w) => {
      await inOpening(tx, w);
      const { fixedAsset } = w.registers;
      await createAsset(tx, w, accountsOf(w), { acquired: `${CLOSED - 1}-01-15`, cost: 100 * JT, source: 'OPENING', opening: { asOf: `${CLOSED + 1}-01-01`, accumulated: 60 * JT } });
      await stray(tx, w, `${CLOSED}-01-01`, fixedAsset.id, 3);
      await closeFixtureYear(tx, w.fy.id);
      const equity = (await mappedAccount(tx, 'OPENING_EQUITY')).accountNumber;
      expect(rowOf(await plan(tx, w, null), `GL-${fixedAsset.id}`)).toMatchObject({ cause: 'from-opening', detail: { counter: equity } });
      // More of it in the open year after: neither the opening nor this year alone.
      await stray(tx, w, `${CLOSED + 1}-02-10`, fixedAsset.id, 4);
      expect(rowOf(await plan(tx, w, null), `GL-${fixedAsset.id}`)).toMatchObject({ cause: 'from-several-periods' });
    }, { nextYear: true });
  }, T);

  it('that changes between the check of the batch and the posting rolls the batch back (d)', async () => {
    await inWorld(Y, async (tx, w) => {
      const { id } = w.registers.fixedAsset;
      await stray(tx, w, `${Y}-03-10`, id, 80);
      const approved = await plan(tx, w, null, { [`GL-${id}`]: 'apply' });
      const { step } = w.script;
      // Another user registers 30 jt as already in the ledger right after the fingerprints were compared.
      const raced: RepairScript = { ...w.script, step: { ...step, current: async (t, items, ctx) => {
        const seen = await step.current(t, items, ctx);
        await createAsset(t, w, accountsOf(w), { acquired: `${Y - 1}-01-15`, cost: 30 * JT, source: 'OPENING', opening: { asOf: `${Y}-01-01`, accumulated: 0 } });
        return seen;
      } } };
      await expect(runRepairInTx(raced, { mode: 'apply', now: w.now, approved }, tx)).rejects.toThrow('the difference changed while the run was writing');
      expect(await gl(tx, w)).toEqual([80, 0, 0, 0, 0]);
    });
  }, T);
});
