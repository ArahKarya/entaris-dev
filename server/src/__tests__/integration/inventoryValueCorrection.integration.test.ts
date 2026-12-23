/**
 * Integration test of scripts/repair/e11-inventory-value-correction.ts (E6-R7, E3-R18, E3-R12, PR-11.I3):
 * the stock value of items whose average itself is wrong, fixture year 2510 and the year before it, which is
 * closed in some tests; both exist only inside the rolled-back transaction. The items have their own
 * inventory account, so the difference between ledger and value book is the fixture's alone, and the
 * suggestions are limited to those items.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { inventoryValueCorrectionScript } from '../../scripts/repair/e11-inventory-value-correction';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { REVERSAL_NEEDS_TRUE_UP, postInbound, postOutbound } from '../../services/inventory/inventoryLedger';
import { VALUE_CORRECTION_SCRIPT } from '../../services/repair/inventoryValueCorrection';
import { PLAN_CSV_COLUMNS, writePlanCsv } from '../../services/repair/repairManifest';
import type { RepairPlan } from '../../services/repair/repairPlan';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createFiscalYear } from '../helpers/periodFixture';
import { closeFixtureYear, insertRow, legacyJournal } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { assertReportsAgree, type ReportLine } from '../helpers/reportFixture';
import { addItem, createSalesFlowWorld, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2510;
const LAST = Y - 1;
const NOW = new Date(`${Y}-06-15T03:00:00Z`);
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'e11-i3-'));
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

type Role = 'conversion' | 'retained' | 'equity' | 'variance';
interface World extends SalesFlowWorld {
  last: FiscalYear;
  code: string;
  gabah: { id: string };
  role: Record<Role, { id: string; accountNumber: string }>;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const last = await createFiscalYear(tx, { year: LAST });
      const base = await createSalesFlowWorld(tx, Y);
      const gabah = await addItem(tx, 'Gabah', base.accounts.inventory.id);
      const { code } = await tx.inventoryItem.findUniqueOrThrow({ where: { id: base.item.id } });
      const role = {
        conversion: await mappedAccount(tx, 'PRODUCTION_CONVERSION'), retained: await mappedAccount(tx, 'RETAINED_EARNINGS'),
        equity: await mappedAccount(tx, 'OPENING_EQUITY'), variance: await mappedAccount(tx, 'INVENTORY_VARIANCE'),
      };
      await fn(tx, { ...base, last, code, gabah, role });
      await assertLedgerInvariant(tx, [base.item.id, gabah.id]);
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01` });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

// ---- fixture ----

const bookOf = (w: World, day: string) => ({ fyId: day.startsWith(String(LAST)) ? w.last.id : w.fyId, userId: w.userId });
interface Move { itemId?: string; quantity: number; referenceType?: string; referenceId?: string; referenceNumber?: string; journalEntryId?: string; sourceMovementId?: string }
const moveBase = (w: World, day: string, m: Move) => ({
  itemId: w.item.id, warehouseId: w.warehouseA.id, date: new Date(`${day}T00:00:00Z`), fiscalYearId: bookOf(w, day).fyId, createdById: w.userId, referenceType: 'Uji', ...m,
});
const goodsIn = async (tx: Tx, w: World, day: string, m: Move & { value: number }) => (await postInbound(tx, { movementType: 'In', ...moveBase(w, day, m), value: m.value })).movement.id;
const goodsOut = async (tx: Tx, w: World, day: string, m: Move) => (await postOutbound(tx, { movementType: 'Out', ...moveBase(w, day, m) })).movement.id;
const journal = (tx: Tx, w: World, day: string, lines: ReportLine[], entryNumber?: string) => legacyJournal(tx, bookOf(w, day), { day, lines, entryNumber });

/** A purchase: goods and ledger. */
async function purchase(tx: Tx, w: World, day: string, itemId: string, quantity: number, value: number): Promise<string> {
  const { id } = await journal(tx, w, day, [{ accountId: w.accounts.inventory.id, debit: value }, { accountId: w.accounts.receiptOffset.id, credit: value }]);
  return goodsIn(tx, w, day, { itemId, quantity, value, journalEntryId: id });
}

/** Goods sold: value book and ledger at the average. */
async function sale(tx: Tx, w: World, day: string, quantity: number): Promise<void> {
  const movementId = await goodsOut(tx, w, day, { quantity });
  const { valueDelta } = await tx.stockMovement.findUniqueOrThrow({ where: { id: movementId } });
  const { id } = await journal(tx, w, day, [{ accountId: w.accounts.cogs.id, debit: -Number(valueDelta) }, { accountId: w.accounts.inventory.id, credit: -Number(valueDelta) }]);
  await tx.$executeRaw`UPDATE stock_movements SET journal_entry_id = ${id} WHERE id = ${movementId}`;
}

let runs = 0;
/**
 * A run from before the caps: gabah of 90 jt and 5 jt of conversion made 10.000 kg of beras, which a manual
 * HPP put into stock at `value`. `ledgerOutput` where the journal booked another output, `batch` when the
 * input went out at the cost of its batch.
 */
async function oldRun(tx: Tx, w: World, day: string, value = 100 * JT, { ledgerOutput = value, batch = false } = {}): Promise<{ runId: string; number: string }> {
  const number = `PR-UJI-${Date.now()}-${++runs}`;
  const received = await purchase(tx, w, day, w.gabah.id, 10_000, 90 * JT);
  const runId = await insertRow(tx, 'production_runs', {
    run_number: number, date: day, total_cost_input_side: 5 * JT, hpp_manual_override: true, fiscal_year_id: bookOf(w, day).fyId, created_by_id: w.userId, updated_at: 'now',
  });
  const ref = { referenceType: 'ProductionRun', referenceId: runId, referenceNumber: number };
  const input = await goodsOut(tx, w, day, { itemId: w.gabah.id, quantity: 10_000, ...ref });
  if (batch) await tx.$executeRaw`UPDATE stock_movements SET source_movement_id = ${received}, unit_cost = 9500, total_value = 95000000 WHERE id = ${input}`;
  await goodsIn(tx, w, day, { quantity: 10_000, value, ...ref });
  const material = batch ? 95 * JT : 90 * JT;
  await journal(tx, w, day, [
    { accountId: w.accounts.inventory.id, debit: ledgerOutput }, { accountId: w.accounts.inventory.id, credit: material }, { accountId: w.role.conversion.id, credit: ledgerOutput - material },
  ], `JV-${number}`);
  return { runId, number };
}

const itemOf = async (tx: Tx, w: World) => {
  const i = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } });
  return [Number(i.currentStock), Number(i.averageCost), Number(i.stockValue)];
};
/** Ledger minus value book of the items' account. */
const gap = async (tx: Tx, w: World) => (await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] })).total.difference.toNumber();
const correctionOf = (tx: Tx, key: string) => tx.journalEntry.findFirst({
  where: { sourceKey: `REPAIR:${VALUE_CORRECTION_SCRIPT}:value:${key}`, status: 'Submitted' }, include: { items: true, stockMovement: true },
});
const linesOf = (entry: { items: { accountId: string; debit: unknown; credit: unknown }[] } | null) =>
  Object.fromEntries((entry?.items ?? []).map((i) => [i.accountId, Number(i.debit) - Number(i.credit)]));

// ---- script ----

let files = 0;
const fileName = () => path.join(dir, `${++files}.csv`);

interface Line { key: string; amount: number; accounts?: string; decision?: string; origin?: string; document?: string }
function planFile(w: World, lines: readonly Line[], file = fileName()): string {
  const rows = lines.map((l) => [l.key, l.document ?? w.code, l.amount.toFixed(2), l.accounts ?? w.role.conversion.accountNumber, l.origin ?? w.last.name, l.decision ?? 'apply']);
  writeFileSync(file, [['key', 'document', 'amount', 'accounts', 'origin_fy', 'decision'], ...rows].map((r) => r.join(',')).join('\n'));
  return file;
}

const scriptOf = (w: World) => inventoryValueCorrectionScript({ itemIds: [w.item.id, w.gabah.id] });
const suggest = async (tx: Tx, w: World, audit?: string): Promise<RepairPlan> =>
  (await assertDryRunWritesNothing(scriptOf(w), { now: NOW, options: { suggest: 'yes', ...(audit ? { audit } : {}) } }, tx)).plan;
const dryRun = (tx: Tx, w: World, plan: string, decisions?: Decisions) => assertDryRunWritesNothing(scriptOf(w), { now: NOW, options: { plan }, decisions }, tx);
const causes = (plan: RepairPlan) => plan.rows.map((r) => [r.key, `${r.cls} ${r.cause ?? ''}`.trim(), r.amount?.toNumber() ?? null]);
async function repair(tx: Tx, w: World, plan: string) {
  const approved = await dryRun(tx, w, plan);
  return { approved, run: await runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved }, tx) };
}

/** The CSV of a suggestion as the accountant hands it back, with `decision` on every line that has an amount. */
function decided(plan: RepairPlan, decision = 'apply'): string {
  const file = fileName();
  writePlanCsv(file, plan, new Map(plan.rows.flatMap((r) => (r.amount ? [[r.key, { decision }]] : []))));
  return file;
}

d('production output above its cost (E6-R7)', () => {
  it('10.000 kg at 10.000 lowered by 5 jt: average 9.500, value book and ledger move together, the finding is gone, a second run writes nothing', async () => {
    await inWorld(async (tx, w) => {
      const { number } = await oldRun(tx, w, `${Y}-02-10`);
      const key = `OUT-${w.item.id}-${w.fyId}`;
      expect([await itemOf(tx, w), await gap(tx, w)]).toEqual([[10_000, 10_000, 100 * JT], 0]);
      const suggested = await suggest(tx, w);
      expect(causes(suggested)).toEqual([[key, 'review output-above-cost', -5 * JT]]);
      expect(suggested.rows[0].detail).toMatchObject({ document: w.code, source: number, accounts: w.role.conversion.accountNumber, error: '5000000.00', average_cost_after: '9500', note: null });

      const plan = decided(suggested);
      const { approved, run } = await assertImpactNotWorse(tx, { partyIds: [w.customer.id, w.supplier.id] }, () => repair(tx, w, plan));
      expect(causes(approved.plan)).toEqual([[key, 'repair', -5 * JT]]);
      expect(approved.plan.rows[0].detail).toMatchObject({
        stock: '10000', stock_value: '100000000.00', stock_value_after: '95000000.00', average_cost: '10000', average_cost_after: '9500', to_inventory: '-5000000.00', to_cogs: '0.00',
      });
      const posted = await correctionOf(tx, key);
      expect(linesOf(posted)).toEqual({ [w.accounts.inventory.id]: -5 * JT, [w.role.conversion.id]: 5 * JT });
      expect(approved.effective.flatMap((e) => e.lines).map((l) => [l.accountNumber, l.debit.minus(l.credit).toNumber()])).toEqual(
        expect.arrayContaining([[w.role.conversion.accountNumber, 5 * JT]]));
      expect([posted?.sourceType, posted?.date.toISOString().slice(0, 10), Number(posted?.stockMovement?.valueDelta), posted?.stockMovement?.referenceId]).toEqual(['SYSTEM_DOC', `${Y}-06-15`, -5 * JT, run.runId]);
      expect([await itemOf(tx, w), await gap(tx, w)]).toEqual([[10_000, 9_500, 95 * JT], 0]);

      expect((await suggest(tx, w)).rows).toEqual([]);
      expect((await dryRun(tx, w, plan)).plan.rows).toEqual([]);
      await assertRepairIdempotent(scriptOf(w), { now: NOW, options: { plan } }, tx);
      // The same key with another amount is not taken for the correction that is there.
      expect(causes((await dryRun(tx, w, planFile(w, [{ key, amount: -4 * JT }]))).plan)).toEqual([[key, 'review corrected-otherwise', -4 * JT]]);
    });
  });

  it('proposes only the part still in stock; nothing once the goods are gone, and a line for them is not written', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      await sale(tx, w, `${Y}-02-20`, 6_000);
      await purchase(tx, w, `${Y}-02-21`, w.item.id, 4_000, 40 * JT);
      expect((await suggest(tx, w)).rows.map((r) => r.amount?.toNumber())).toEqual([-2 * JT]);
      await sale(tx, w, `${Y}-03-01`, 8_000);
      const key = `OUT-${w.item.id}-${w.fyId}`;
      expect(causes(await suggest(tx, w))).toEqual([[key, 'review output-above-cost', null]]);
      const { approved, run } = await repair(tx, w, planFile(w, [{ key, amount: -2 * JT, origin: `${(await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } })).name}` }]));
      expect([causes(approved.plan), run.outcomes, await correctionOf(tx, key)]).toEqual([[[key, 'review no-stock', -2 * JT]], [], null]);
    });
  });

  it('does not propose a run costed at the batch (E6-R3), nor one whose journal and movements differ: they are in the ledger gap', async () => {
    await inWorld(async (tx, w) => {
      const batch = await oldRun(tx, w, `${Y}-02-10`, 100 * JT, { batch: true });
      const differs = await oldRun(tx, w, `${Y}-02-11`, 100 * JT, { ledgerOutput: 95 * JT });
      expect(await gap(tx, w)).toBe(-10 * JT);
      const { rows } = await suggest(tx, w);
      expect(rows.map((r) => [r.key, r.cls, r.amount]).sort()).toEqual([batch, differs].map((r) => [`RUN-${r.runId}-${w.item.id}`, 'handled-elsewhere', null]).sort());
      expect(rows.map((r) => String(r.detail.note)).every((n) => n.endsWith('aligned by e11-inventory-gl-align'))).toBe(true);
    });
  });

  it('the run is cancelled after the suggestion: its line becomes review and is not written', async () => {
    await inWorld(async (tx, w) => {
      const { runId } = await oldRun(tx, w, `${Y}-02-10`);
      const plan = decided(await suggest(tx, w));
      await tx.$executeRaw`UPDATE production_runs SET is_cancelled = true WHERE id = ${runId}`;
      const { approved } = await repair(tx, w, plan);
      expect([approved.plan.rows.map((r) => r.cause), await itemOf(tx, w)]).toEqual([['finding-gone'], [10_000, 10_000, 100 * JT]]);
    });
  });
});

d('what may have changed since the dry run', () => {
  it('goods moved, or the plan file was edited: the row is not written; another decision than the approved one is refused', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      const [line] = [{ key: 'uji-1', amount: -5 * JT }];
      const plan = planFile(w, [line]);
      const approved = await dryRun(tx, w, plan);
      const apply = { mode: 'apply' as const, now: NOW, approved };
      await expect(runRepairInTx(scriptOf(w), { ...apply, decisions: { 'uji-1': 'skip' } }, tx)).rejects.toThrow('--approved-hash is not the hash');

      planFile(w, [{ ...line, amount: -6 * JT }], plan);
      const edited = await runRepairInTx(scriptOf(w), apply, tx);
      expect([edited.matches.map((m) => m.status), await correctionOf(tx, 'uji-1')]).toEqual([['changed-since-plan'], null]);
      planFile(w, [line], plan);

      const again = await dryRun(tx, w, plan);
      await sale(tx, w, `${Y}-03-01`, 100);
      const moved = await runRepairInTx(scriptOf(w), { ...apply, approved: again }, tx);
      expect([moved.matches.map((m) => m.status), await correctionOf(tx, 'uji-1')]).toEqual([['changed-since-plan'], null]);
    });
  });

  it('a second dry run whose decisions change afterwards is refused', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      const approved = await dryRun(tx, w, planFile(w, [{ key: 'uji-1', amount: -JT }, { key: 'uji-2', amount: -JT }]), { 'uji-2': 'skip' });
      await expect(runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved, decisions: {} }, tx)).rejects.toThrow('the decisions differ');
      const { outcomes } = await runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved }, tx);
      expect([outcomes.map((o) => o.key), await itemOf(tx, w)]).toEqual([['uji-1'], [10_000, 9_900, 99 * JT]]);
    });
  });
});

d('closed years', () => {
  it('error of a closed year: posted today against Retained Earnings, the closed year stays as it is, a journal with one ledger row of it included', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${LAST}-02-10`);
      const mixed = await journal(tx, w, `${Y}-01-05`, [{ accountId: w.accounts.cogs.id, debit: 1 }, { accountId: w.accounts.receiptOffset.id, credit: 1 }]);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET fiscal_year_id = ${w.last.id} WHERE id = ${mixed.ledgerIds[0]}`;
      await closeFixtureYear(tx, w.last.id);
      const key = `OUT-${w.item.id}-${w.last.id}`;
      const suggested = await suggest(tx, w);
      expect(suggested.rows[0]).toMatchObject({ key, originFiscalYear: w.last.name, originClosed: true, detail: { accounts: w.role.retained.accountNumber } });
      await assertClosedYearUntouched(tx, [w.last.id], () => repair(tx, w, decided(suggested)));
      const posted = await correctionOf(tx, key);
      expect([linesOf(posted), posted?.fiscalYearId, await itemOf(tx, w), await gap(tx, w)])
        .toEqual([{ [w.accounts.inventory.id]: -5 * JT, [w.role.retained.id]: 5 * JT }, w.fyId, [10_000, 9_500, 95 * JT], 0]);
    });
  });

  it('an expense account for a closed year needs the accountant to name it; a closed, locked or missing posting day stops the run', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${LAST}-02-10`);
      await closeFixtureYear(tx, w.last.id);
      const plan = planFile(w, [{ key: 'uji-1', amount: -JT }, { key: 'uji-2', amount: -JT, decision: `counter:${w.role.conversion.accountNumber}` }]);
      expect(causes((await dryRun(tx, w, plan)).plan)).toEqual([['uji-1', 'review refused', -JT], ['uji-2', 'repair', -JT]]);

      const classOn = async (now: Date) => (await assertDryRunWritesNothing(scriptOf(w), { now, options: { plan } }, tx)).plan.rows.map((r) => r.cls);
      expect(await classOn(new Date(`${LAST}-06-15T03:00:00Z`))).toEqual(['review', 'closed-year']);
      expect(await classOn(new Date('2531-06-15T03:00:00Z'))).toEqual(['review', 'no-fiscal-year']);
      await tx.$executeRaw`UPDATE period_lock SET lock_date = ${new Date(`${Y}-06-30`)} WHERE id = 1`;
      const { approved, run } = await repair(tx, w, plan);
      expect([approved.plan.rows.map((r) => r.cls), run.outcomes, await itemOf(tx, w)]).toEqual([['review', 'period-locked'], [], [10_000, 10_000, 100 * JT]]);
      await tx.$executeRaw`UPDATE period_lock SET lock_date = NULL WHERE id = 1`;
    });
  });
});

d('undo', () => {
  it('takes value row and journal back, the approval cannot be used again; refused once goods went out', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      const input = { now: NOW, options: { plan: decided(await suggest(tx, w)) } };
      const key = `OUT-${w.item.id}-${w.fyId}`;
      await assertUndoRestores(scriptOf(w), input, tx, async () => [await itemOf(tx, w), await gap(tx, w), linesOf(await correctionOf(tx, key)), (await suggest(tx, w)).rows.length]);

      const { run } = await repair(tx, w, input.options.plan);
      await sale(tx, w, `${Y}-06-15`, 100);
      const before = [await itemOf(tx, w), await gap(tx, w)];
      await expect(runRepairInTx(scriptOf(w), { mode: 'undo', now: NOW, runId: run.runId }, tx)).rejects.toMatchObject({ code: REVERSAL_NEEDS_TRUE_UP });
      expect([[await itemOf(tx, w), await gap(tx, w)], linesOf(await correctionOf(tx, key))]).toEqual([before, { [w.accounts.inventory.id]: -5 * JT, [w.role.conversion.id]: 5 * JT }]);
    });
  });
});

d('lines of the plan file', () => {
  it('a counter account with a party or a register behind it would open a difference there: review, as are cash, stock and unknown records', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      const roles = ['AP', 'FIXED_ASSET', 'CASH', 'INVENTORY'] as const;
      const accounts = await Promise.all(roles.map((r) => mappedAccount(tx, r)));
      const plan = planFile(w, [
        ...accounts.map((a, i) => ({ key: `lawan-${i}-${roles[i]}`, amount: -JT, accounts: a.accountNumber })),
        { key: 'tak-ada-akun', amount: -JT, accounts: '0.0.0' }, { key: 'tak-ada-barang', amount: -JT, document: 'TIDAK-ADA' }, { key: 'tak-ada-tahun', amount: -JT, origin: 'TIDAK ADA' },
      ]);
      const { approved, run } = await assertImpactNotWorse(tx, { partyIds: [w.supplier.id] }, () => repair(tx, w, plan));
      expect(approved.plan.rows.map((r) => `${r.cls} ${r.cause}`)).toEqual([
        ...roles.map(() => 'review refused'), 'review counter-not-found', 'review item-not-found', 'review origin-year-not-found',
      ]);
      expect([run.outcomes, await itemOf(tx, w)]).toEqual([[], [10_000, 10_000, 100 * JT]]);
    });
  });

  it('two lines of one item in batches of one: the second starts from the first; more than the value left goes to COGS once, then to review', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      const own = (await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } })).name;
      const plan = planFile(w, [{ key: 'a', amount: -5 * JT }, { key: 'b', amount: 2 * JT, accounts: w.role.variance.accountNumber }]);
      const approved = await dryRun(tx, w, plan);
      expect(approved.plan.rows.map((r) => [r.detail.stock_value, r.detail.stock_value_after])).toEqual([['100000000.00', '95000000.00'], ['95000000.00', '97000000.00']]);
      const { outcomes } = await runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved, batchSize: 1 }, tx);
      expect([outcomes.map((o) => o.status), await itemOf(tx, w), await gap(tx, w)]).toEqual([['applied', 'applied'], [10_000, 9_700, 97 * JT], 0]);

      const over = planFile(w, [{ key: 'c', amount: -100 * JT, origin: own }, { key: 'd', amount: -JT, origin: own }]);
      const { approved: last } = await repair(tx, w, over);
      expect(causes(last.plan)).toEqual([['c', 'repair', -100 * JT], ['d', 'review value-taken-by-earlier-line', -JT]]);
      expect(linesOf(await correctionOf(tx, 'c'))).toEqual({ [w.accounts.inventory.id]: -97 * JT, [w.accounts.cogs.id]: -3 * JT, [w.role.conversion.id]: 100 * JT });
      expect([await itemOf(tx, w), await gap(tx, w)]).toEqual([[10_000, 0, 0], 0]);
    });
  });
});

d('findings of the audit CSV', () => {
  const auditFile = (rows: string[][]) => {
    const file = fileName();
    writeFileSync(file, [['section', 'cause', 'key'], ...rows].map((r) => r.join(',')).join('\n'));
    return file;
  };

  it('an opening balance imported twice (E3-R18): the average the item has without it; one that never reached the ledger is not proposed', async () => {
    await inWorld(async (tx, w) => {
      const opening = async (backed: boolean) => {
        const { id } = await journal(tx, w, `${Y}-01-02`, [{ accountId: w.accounts.inventory.id, debit: 10 * JT }, { accountId: w.role.equity.id, credit: 10 * JT }]);
        if (!backed) await tx.$executeRaw`DELETE FROM accounting_ledger_entries WHERE reference_id = ${id}`;
        return goodsIn(tx, w, `${Y}-01-02`, { quantity: 1_000, value: 10 * JT, referenceType: 'OpeningBalance', ...(backed ? { journalEntryId: id } : {}) });
      };
      await opening(true);
      const [second, unbacked] = [await opening(true), await opening(false)];
      await purchase(tx, w, `${Y}-01-10`, w.item.id, 1_000, 20 * JT);
      await tx.$executeRaw`UPDATE stock_movements SET is_cancelled = true WHERE id = ${unbacked}`;
      await tx.$executeRaw`UPDATE inventory_items SET current_stock = 3000, stock_value = 40000000, average_cost = 40000000.0 / 3000 WHERE id = ${w.item.id}`;
      const audit = auditFile([second, unbacked].map((id) => ['opening-stock-dupes', 'repeated-opening', id]));
      const suggested = await suggest(tx, w, audit);
      // 1.000 at 10.000 and 1.000 at 20.000 average 15.000, on the 3.000 the book shows.
      expect(causes(suggested)).toEqual([[`OPEN-${second}`, 'review repeated-opening', 5 * JT]]);
      expect(suggested.rows[0].detail.accounts).toBe(w.role.equity.accountNumber);
      await repair(tx, w, decided(suggested));
      expect([await itemOf(tx, w), await gap(tx, w), (await suggest(tx, w, audit)).rows]).toEqual([[3_000, 15_000, 45 * JT], 0, []]);
    });
  });

  it('an old count that revalued the item in its journal (E3-R12): offered with the variance account, posted only when decided', async () => {
    await inWorld(async (tx, w) => {
      await purchase(tx, w, `${Y}-01-02`, w.item.id, 1_000, 10 * JT);
      const number = `SO-UJI-${Date.now()}`;
      const countId = await insertRow(tx, 'stock_opnames', { opname_number: number, date: `${Y}-01-05`, status: 'Submitted', fiscal_year_id: w.fyId, created_by_id: w.userId, updated_at: 'now' });
      await insertRow(tx, 'stock_opname_items', { stock_opname_id: countId, item_id: w.item.id, system_stock: 1_000, actual_stock: 1_000, difference: 0 });
      const { id } = await journal(tx, w, `${Y}-01-05`, [{ accountId: w.accounts.inventory.id, debit: 2 * JT }, { accountId: w.role.variance.id, credit: 2 * JT }], `JV-${number}`);
      await tx.$executeRaw`UPDATE journal_entry_accounts SET description = ${`Revaluasi nilai ${w.item.name} (10000 -> 12000): ${number}`} WHERE journal_entry_id = ${id}`;
      const audit = auditFile([['opname-revaluation', 'revaluation-without-movement', countId]]);
      expect((await suggest(tx, w, audit)).rows.map((r) => r.cls)).toEqual(['handled-elsewhere']);

      await insertRow(tx, 'stock_movements', {
        movement_number: `SM-VB-${number}`, date: `${Y}-01-06`, item_id: w.item.id, movement_type: 'Revaluation', quantity: 0, value_delta: 2 * JT, total_value: 2 * JT,
        reference_type: 'ValuationBaseline', fiscal_year_id: w.fyId, created_by_id: w.userId, updated_at: 'now',
      });
      await tx.$executeRaw`UPDATE inventory_items SET stock_value = 12000000, average_cost = 12000 WHERE id = ${w.item.id}`;
      const suggested = await suggest(tx, w, audit);
      expect(causes(suggested)).toEqual([[`COUNT-${countId}-${w.item.id}`, 'review opname-revaluation', -2 * JT]]);
      expect(suggested.rows[0].detail.accounts).toBe(w.role.variance.accountNumber);
      expect((await dryRun(tx, w, decided(suggested, ''))).plan.rows).toEqual([]);
      await repair(tx, w, decided(suggested));
      expect([await itemOf(tx, w), await gap(tx, w)]).toEqual([[1_000, 10_000, 10 * JT], 0]);
    });
  });

  it('takes either --suggest or --plan, and the columns every dry run writes', async () => {
    await inWorld(async (tx, w) => {
      const run = (options: Record<string, string>) => runRepairInTx(scriptOf(w), { mode: 'dry-run', now: NOW, options }, tx);
      await expect(run({})).rejects.toThrow('Use either --suggest or --plan');
      await expect(run({ suggest: 'yes', plan: 'a.csv' })).rejects.toThrow('Use either --suggest or --plan');
      await expect(run({ plan: 'a.csv', audit: 'b.csv' })).rejects.toThrow('--audit only goes with --suggest');
      expect(['key', 'document', 'amount', 'accounts', 'origin_fy', 'decision'].every((c) => (PLAN_CSV_COLUMNS as readonly string[]).includes(c))).toBe(true);
    });
  });
});
