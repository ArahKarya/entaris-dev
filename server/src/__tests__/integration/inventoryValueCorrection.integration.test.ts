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

import { cogsQueueLegacyScript } from '../../scripts/repair/e11-cogs-queue-legacy';
import { inventoryValueCorrectionScript } from '../../scripts/repair/e11-inventory-value-correction';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { REVERSAL_NEEDS_TRUE_UP, postInbound, postOutbound } from '../../services/inventory/inventoryLedger';
import { VALUE_CORRECTION_SCRIPT } from '../../services/repair/inventoryValueCorrection';
import { PLAN_CSV_COLUMNS, writePlanCsv } from '../../services/repair/repairManifest';
import { loadRepairDecisions } from '../../services/repair/repairDecisions';
import type { RepairPlan } from '../../services/repair/repairPlan';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createFiscalYear } from '../helpers/periodFixture';
import { closeFixtureYear, insertRow, legacyCogsQueue, legacyJournal } from '../helpers/repairFixture';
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
 * A run from before the caps: gabah and 5 jt of conversion, `cost` together, made beras, which a manual HPP
 * put into stock at `value`. `ledgerOutput` where the journal booked another output (null: there is no
 * journal); `batch` when the input went out at the cost of its batch, 5 jt more, in the journal only or in the
 * value book too (`both`, with the valuation baseline that evens out the gabah).
 */
async function oldRun(tx: Tx, w: World, day: string, value = 100 * JT, {
  ledgerOutput = value, batch, quantity = 10_000, cost = 95 * JT,
}: { ledgerOutput?: number | null; batch?: 'journal' | 'both'; quantity?: number; cost?: number } = {}): Promise<{ runId: string; number: string }> {
  const number = `PR-UJI-${Date.now()}-${++runs}`;
  const received = await purchase(tx, w, day, w.gabah.id, 10_000, cost - 5 * JT);
  const runId = await insertRow(tx, 'production_runs', {
    run_number: number, date: day, total_cost_input_side: 5 * JT, hpp_manual_override: true, fiscal_year_id: bookOf(w, day).fyId, created_by_id: w.userId, updated_at: 'now',
  });
  const ref = { referenceType: 'ProductionRun', referenceId: runId, referenceNumber: number };
  const input = await goodsOut(tx, w, day, { itemId: w.gabah.id, quantity: 10_000, ...ref });
  const material = batch ? cost : cost - 5 * JT;
  if (batch) await tx.$executeRaw`UPDATE stock_movements SET source_movement_id = ${received}, unit_cost = ${material / 10_000}, total_value = ${material} WHERE id = ${input}`;
  if (batch === 'both') {
    await tx.$executeRaw`UPDATE stock_movements SET value_delta = ${-material} WHERE id = ${input}`;
    await baseline(tx, w, day, w.gabah.id, 5 * JT);
  }
  await goodsIn(tx, w, day, { quantity, value, ...ref });
  if (ledgerOutput === null) return { runId, number };
  await journal(tx, w, day, [
    { accountId: w.accounts.inventory.id, debit: ledgerOutput }, { accountId: w.accounts.inventory.id, credit: material }, { accountId: w.role.conversion.id, credit: ledgerOutput - material },
  ], `JV-${number}`);
  return { runId, number };
}

/** The value row the release wrote for an item; the caller sets the item's own value. */
const baseline = (tx: Tx, w: World, day: string, itemId: string, value: number) => insertRow(tx, 'stock_movements', {
  movement_number: `SM-VB-UJI-${Date.now()}-${++runs}`, date: day, item_id: itemId, movement_type: 'Revaluation', quantity: 0, value_delta: value, total_value: Math.abs(value),
  reference_type: 'ValuationBaseline', fiscal_year_id: bookOf(w, day).fyId, created_by_id: w.userId, updated_at: 'now',
});

/** An opening balance of 1.000 at 10.000; `backed` when it reached the ledger. */
async function opening(tx: Tx, w: World, backed = true): Promise<string> {
  const day = `${Y}-01-02`;
  const { id } = await journal(tx, w, day, [{ accountId: w.accounts.inventory.id, debit: 10 * JT }, { accountId: w.role.equity.id, credit: 10 * JT }]);
  if (!backed) await tx.$executeRaw`DELETE FROM accounting_ledger_entries WHERE reference_id = ${id}`;
  return goodsIn(tx, w, day, { quantity: 1_000, value: 10 * JT, referenceType: 'OpeningBalance', ...(backed ? { journalEntryId: id } : {}) });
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

const auditFile = (rows: string[][]) => {
  const file = fileName();
  writeFileSync(file, [['section', 'cause', 'key'], ...rows].map((r) => r.join(',')).join('\n'));
  return file;
};
const openingsAudit = (ids: readonly string[]) => auditFile(ids.map((id) => ['opening-stock-dupes', 'repeated-opening', id]));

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

  it('an open COGS queue of the item is not settled at that average by default: e11-cogs-queue-legacy asks until it is corrected', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      await legacyCogsQueue(tx, bookOf(w, `${Y}-02-20`), {
        partyId: w.customer.id, day: `${Y}-02-20`, itemId: w.item.id, revenueAccountId: (await mappedAccount(tx, 'SALES')).id, qty: 100, costAtSale: 9_500,
      });
      const queue = async () => {
        const { plan } = await assertDryRunWritesNothing(cogsQueueLegacyScript({ itemIds: [w.item.id] }), { now: NOW }, tx);
        return plan.rows.map((r) => [r.cls, r.choices, r.amount?.toNumber(), String(r.detail.settle_refused).includes(VALUE_CORRECTION_SCRIPT)]);
      };
      expect(await queue()).toEqual([['review', ['skip', 'settle', 'close'], 50_000, true]]);
      await repair(tx, w, decided(await suggest(tx, w)));
      expect(await queue()).toEqual([['repair', ['settle', 'close'], 0, false]]);
    });
  });

  /** The old run and a queue row of 1.000 kg, with the script that settles it. */
  async function queued(tx: Tx, w: World, costAtSale = 9_500) {
    await oldRun(tx, w, `${Y}-02-10`);
    const owe = async (qty: number) => legacyCogsQueue(tx, bookOf(w, `${Y}-02-20`), {
      partyId: w.customer.id, day: `${Y}-02-20`, itemId: w.item.id, revenueAccountId: (await mappedAccount(tx, 'SALES')).id, qty, costAtSale,
    });
    await owe(1_000);
    const queues = cogsQueueLegacyScript({ itemIds: [w.item.id] });
    const plan = (decisions: Decisions = {}) => runRepairInTx(queues, { mode: 'dry-run', now: NOW, decisions }, tx);
    const settle = async (decisions: Decisions = {}) => runRepairInTx(queues, { mode: 'apply', now: NOW, approved: await plan(decisions) }, tx);
    const undo = (runId: string) => runRepairInTx(queues, { mode: 'undo', now: NOW, runId }, tx);
    return { key: `OUT-${w.item.id}-${w.fyId}`, item: `ITEM-${w.item.id}`, origin: `${(await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } })).name}`, owe, plan, settle, undo };
  }

  it('that queue stays settled: only the part still in stock is taken, and the settlement is not undone beneath that amount', async () => {
    await inWorld(async (tx, w) => {
      const { key, item, origin, settle, undo } = await queued(tx, w);
      const { runId } = await settle({ [item]: 'settle' });
      const [held] = (await suggest(tx, w)).rows;
      expect(held.detail).toMatchObject({ left_in_stock: '-4500000.00', settled_by: runId, accounts: w.role.conversion.accountNumber, average_cost_after: null });
      expect([held.amount, String(held.detail.note)]).toEqual([null, expect.stringMatching(/took -500000\.00 of it to COGS.*-4500000\.00 still in the stock value/)]);
      // The whole error is refused, also with the present amount named as none.
      const whole = (await dryRun(tx, w, planFile(w, [{ key, amount: -5 * JT, origin, decision: 'apply instead-of:none' }]))).plan;
      expect([causes(whole), whole.rows[0].detail.present_amount]).toEqual([[[key, 'review amount-changed', -5 * JT]], '-4500000.00']);
      const { run } = await repair(tx, w, planFile(w, [{ key, amount: -4.5 * JT, origin }]));
      expect(await itemOf(tx, w)).toEqual([10_000, 9_500, 95 * JT]);

      const undone = undo(runId);
      await expect(undone).rejects.toMatchObject({ code: 'REPAIR_VALUE_CORRECTED_SINCE' });
      await expect(undone).rejects.toThrow(run.runId);
      expect([await itemOf(tx, w), await gap(tx, w)]).toEqual([[10_000, 9_500, 95 * JT], 0]);

      await runRepairInTx(scriptOf(w), { mode: 'undo', now: NOW, runId: run.runId }, tx);
      await undo(runId);
      await repair(tx, w, decided(await suggest(tx, w)));
      await settle();
      expect([await itemOf(tx, w), await gap(tx, w)]).toEqual([[10_000, 9_500, 95 * JT], 0]);
    });
  });

  it('rows of a settled queue open again: they wait for the correction like the first ones', async () => {
    await inWorld(async (tx, w) => {
      const { item, owe, plan, settle } = await queued(tx, w);
      await settle({ [item]: 'settle' });
      await owe(100);
      const [row] = (await plan()).plan.rows;
      expect([row.key, row.cls, row.choices, String(row.detail.settle_refused).includes(VALUE_CORRECTION_SCRIPT)]).toEqual([item, 'review', ['skip', 'settle', 'close'], true]);
    });
  });

  it('a queue settled while the correction was in force took nothing of the error: once that correction is undone the whole amount is proposed again', async () => {
    await inWorld(async (tx, w) => {
      const { key, settle } = await queued(tx, w, 9_000);
      const { run } = await repair(tx, w, decided(await suggest(tx, w)));
      await settle();
      expect((await itemOf(tx, w))[2]).toBe(94.5 * JT);
      await runRepairInTx(scriptOf(w), { mode: 'undo', now: NOW, runId: run.runId }, tx);
      const suggested = await suggest(tx, w);
      expect([causes(suggested), suggested.rows[0].detail.note]).toEqual([[[key, 'review output-above-cost', -5 * JT]], null]);
      await repair(tx, w, decided(suggested));
      expect([(await itemOf(tx, w))[2], await gap(tx, w)]).toEqual([94.5 * JT, 0]);
    });
  });

  it('a queue settled at that average took a part of the error to COGS: nothing is proposed until that run is undone, then the books come out right', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      await legacyCogsQueue(tx, bookOf(w, `${Y}-02-20`), {
        partyId: w.customer.id, day: `${Y}-02-20`, itemId: w.item.id, revenueAccountId: (await mappedAccount(tx, 'SALES')).id, qty: 1_000, costAtSale: 9_500,
      });
      const queues = cogsQueueLegacyScript({ itemIds: [w.item.id] });
      const settle = async (decisions: Decisions = {}) =>
        runRepairInTx(queues, { mode: 'apply', now: NOW, approved: await runRepairInTx(queues, { mode: 'dry-run', now: NOW, decisions }, tx) }, tx);
      const key = `OUT-${w.item.id}-${w.fyId}`;
      const stale = decided(await suggest(tx, w));

      const { runId } = await settle({ [`ITEM-${w.item.id}`]: 'settle' });
      expect((await itemOf(tx, w))[2]).toBe(99.5 * JT);
      const [held] = (await suggest(tx, w)).rows;
      expect([held.key, held.amount, String(held.detail.note).includes(`undo that run`), String(held.detail.note).includes(runId)]).toEqual([key, null, true, true]);
      const { approved, run } = await repair(tx, w, stale);
      expect([causes(approved.plan), approved.plan.rows[0].detail.present_amount, run.outcomes]).toEqual([[[key, 'review amount-changed', -5 * JT]], '-4500000.00', []]);

      await runRepairInTx(queues, { mode: 'undo', now: NOW, runId }, tx);
      await repair(tx, w, decided(await suggest(tx, w)));
      await settle();
      // The 1.000 kg cost 9.500 when they were sold, which is what they cost.
      expect([await itemOf(tx, w), await gap(tx, w), (await suggest(tx, w)).rows]).toEqual([[10_000, 9_500, 95 * JT], 0, []]);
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
      const batch = await oldRun(tx, w, `${Y}-02-10`, 100 * JT, { batch: 'journal' });
      const differs = await oldRun(tx, w, `${Y}-02-11`, 100 * JT, { ledgerOutput: 95 * JT });
      expect(await gap(tx, w)).toBe(-10 * JT);
      const { rows } = await suggest(tx, w);
      expect(rows.map((r) => [r.key, r.cls, r.amount]).sort()).toEqual([batch, differs].map((r) => [`RUN-${r.runId}-${w.item.id}`, 'handled-elsewhere', null]).sort());
      expect(rows.map((r) => String(r.detail.note)).every((n) => n.endsWith('aligned by e11-inventory-gl-align'))).toBe(true);
    });
  });

  it('leaves only what is in the ledger gap to the alignment: a run without a journal wholly, a part of the output in part, a rounding or a batch of the input not at all', async () => {
    const proposed = async (tx: Tx, w: World) => (await suggest(tx, w)).rows.map((r) => [r.key.slice(0, 3), r.cls, r.amount?.toNumber() ?? null, r.detail.note]);
    const whole = ['OUT', 'review', -5 * JT, null];
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`, 100 * JT, { ledgerOutput: null });
      expect(await proposed(tx, w)).toEqual([['RUN', 'handled-elsewhere', null, expect.stringMatching(/aligned by e11-inventory-gl-align$/)]]);
    });
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`, 100 * JT, { ledgerOutput: 97 * JT });
      expect(await proposed(tx, w)).toEqual([['OUT', 'review', -2 * JT, expect.stringContaining('another 3000000.00 is in the difference')]]);
    });
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`, 100 * JT, { ledgerOutput: 100 * JT - 0.01 });
      expect(await proposed(tx, w)).toEqual([whole]);
    });
    // The value book took the batch cost of the input too, so the output is 5 jt above it on its own.
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`, 105 * JT, { batch: 'both' });
      expect(await proposed(tx, w)).toEqual([whole]);
    });
  });

  it('output that came into stock below 0 (E3-R9): what covered goods already sold is not taken from the stock', async () => {
    await inWorld(async (tx, w) => {
      await purchase(tx, w, `${Y}-02-01`, w.item.id, 1_000, 9.5 * JT);
      await sale(tx, w, `${Y}-02-02`, 5_000);
      await oldRun(tx, w, `${Y}-02-10`);
      expect(await itemOf(tx, w)).toEqual([6_000, 10_000, 60 * JT]);
      expect((await suggest(tx, w)).rows.map((r) => [r.amount?.toNumber(), r.detail.average_cost_after, r.detail.note])).toEqual([[-3 * JT, '9500', null]]);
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

d('what may have changed since the suggestion', () => {
  it('goods sold before --plan: the line is review with the present amount; that amount, or another one that names it, is posted', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      const key = `OUT-${w.item.id}-${w.fyId}`;
      const stale = decided(await suggest(tx, w));
      await sale(tx, w, `${Y}-03-01`, 8_000);
      const { approved, run } = await repair(tx, w, stale);
      expect([causes(approved.plan), approved.plan.rows[0].detail.present_amount, run.outcomes]).toEqual([[[key, 'review amount-changed', -5 * JT]], '-1000000.00', []]);
      expect(await itemOf(tx, w)).toEqual([2_000, 10_000, 20 * JT]);

      const other = async (decision: string) => causes((await dryRun(tx, w, planFile(w, [{ key, amount: -1.5 * JT, decision }]))).plan)[0][1];
      expect([await other('apply'), await other('apply instead-of:-5000000'), await other('apply instead-of:-1000000')]).toEqual(['review amount-changed', 'review amount-changed', 'repair']);
      await repair(tx, w, planFile(w, [{ key, amount: -JT }]));
      expect([await itemOf(tx, w), await gap(tx, w)]).toEqual([[2_000, 9_500, 19 * JT], 0]);
    });
  });

  it('one of two runs behind a key is cancelled before --plan: the line is review', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${Y}-02-10`);
      const { runId } = await oldRun(tx, w, `${Y}-02-11`);
      const plan = decided(await suggest(tx, w));
      await tx.$executeRaw`UPDATE production_runs SET is_cancelled = true WHERE id = ${runId}`;
      expect((await dryRun(tx, w, plan)).plan.rows.map((r) => [r.cause, r.amount?.toNumber(), r.detail.present_amount])).toEqual([['amount-changed', -10 * JT, '-5000000.00']]);
    });
  });
});

d('what may have changed since the dry run', () => {
  it('a plan approved in one fiscal year is not posted in the next', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${LAST}-02-10`);
      const approved = await runRepairInTx(scriptOf(w), { mode: 'dry-run', now: new Date(`${LAST}-12-31T03:00:00Z`), options: { plan: planFile(w, [{ key: 'uji-1', amount: -JT }]) } }, tx);
      const run = await runRepairInTx(scriptOf(w), { mode: 'apply', now: new Date(`${Y}-01-02T03:00:00Z`), approved }, tx);
      expect([approved.plan.rows[0].cls, run.matches.map((m) => m.status), await correctionOf(tx, 'uji-1')]).toEqual(['repair', ['changed-since-plan'], null]);
    });
  });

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
  it('every decision is on record: the counter the accountant chose with the values before and after, and a skipped line', async () => {
    await inWorld(async (tx, w) => {
      await oldRun(tx, w, `${LAST}-02-10`);
      await closeFixtureYear(tx, w.last.id);
      const chosen = `counter:${w.role.conversion.accountNumber}`;
      const plan = planFile(w, [{ key: 'uji-1', amount: -5 * JT, decision: chosen }, { key: 'uji-2', amount: -JT, decision: 'skip' }]);
      expect((await dryRun(tx, w, plan)).manifest.approvalHash).toBeNull();
      const approved = await dryRun(tx, w, plan, {});
      await runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved }, tx);
      const decisions = await loadRepairDecisions(tx, VALUE_CORRECTION_SCRIPT);
      expect([...decisions.values()].map((x) => [x.key, x.decision, x.amount?.toNumber()])).toEqual([['uji-1', chosen, -5 * JT], ['uji-2', 'skip', -JT]]);
      expect(decisions.get('uji-1')?.detail).toMatchObject({
        originFiscalYear: w.last.name, originClosed: true, stock: '10000', stock_value: '100000000.00', stock_value_after: '95000000.00', average_cost: '10000', average_cost_after: '9500',
      });
      expect(await itemOf(tx, w)).toEqual([10_000, 9_500, 95 * JT]);
    });
  });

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
  it('an opening balance imported twice (E3-R18): the average the item has without it; one that was cancelled is no finding', async () => {
    await inWorld(async (tx, w) => {
      await opening(tx, w);
      const [second, cancelled] = [await opening(tx, w), await opening(tx, w)];
      await purchase(tx, w, `${Y}-01-10`, w.item.id, 1_000, 20 * JT);
      await tx.$executeRaw`UPDATE stock_movements SET is_cancelled = true WHERE id = ${cancelled}`;
      await tx.$executeRaw`UPDATE inventory_items SET current_stock = 3000, stock_value = 40000000, average_cost = 40000000.0 / 3000 WHERE id = ${w.item.id}`;
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = true WHERE reference_id = (SELECT journal_entry_id FROM stock_movements WHERE id = ${cancelled})`;
      const audit = openingsAudit([second, cancelled]);
      const suggested = await suggest(tx, w, audit);
      // 1.000 at 10.000 and 1.000 at 20.000 average 15.000, on the 3.000 the book shows.
      expect(causes(suggested)).toEqual([[`OPEN-${second}`, 'review repeated-opening', 5 * JT]]);
      expect(suggested.rows[0].detail.accounts).toBe(w.role.equity.accountNumber);
      await repair(tx, w, decided(suggested));
      expect([await itemOf(tx, w), await gap(tx, w), (await suggest(tx, w, audit)).rows]).toEqual([[3_000, 15_000, 45 * JT], 0, []]);
    });
  });

  it('an opening balance that never reached the ledger is for the alignment of the ledger, not for this script', async () => {
    await inWorld(async (tx, w) => {
      await opening(tx, w);
      const unbacked = await opening(tx, w, false);
      await purchase(tx, w, `${Y}-01-10`, w.item.id, 1_000, 20 * JT);
      expect(await gap(tx, w)).toBe(-10 * JT);
      const { rows } = await suggest(tx, w, openingsAudit([unbacked]));
      expect(rows.map((r) => [r.key, r.cls, r.amount, r.detail.accounts])).toEqual([[`OPEN-${unbacked}`, 'handled-elsewhere', null, null]]);
      // Nor does a line written by hand for it get through.
      expect(causes((await dryRun(tx, w, planFile(w, [{ key: `OPEN-${unbacked}`, amount: 5 * JT }]))).plan)).toEqual([[`OPEN-${unbacked}`, 'review handled-elsewhere', 5 * JT]]);
    });
  });

  it('several errors of one item add up to one correction: two openings too many, and a repeated opening beside a run', async () => {
    await inWorld(async (tx, w) => {
      await opening(tx, w);
      const extra = [await opening(tx, w), await opening(tx, w)].sort();
      await purchase(tx, w, `${Y}-01-10`, w.item.id, 1_000, 20 * JT);
      const audit = openingsAudit(extra);
      // 50 jt on 4.000, which should average 15.000: 40/3.000 without one, 30/2.000 without both.
      const { rows } = await suggest(tx, w, audit);
      expect(rows.map((r) => r.amount?.toFixed(2))).toEqual(['3333333.33', '6666666.67']);
      expect(rows.map((r) => r.detail.note)).toEqual([null, `counts on OPEN-${extra[0]} being corrected too`]);
      // One after the other, in two runs: the second is still worth what was left.
      await repair(tx, w, planFile(w, [{ key: `OPEN-${extra[0]}`, amount: 3_333_333.33, accounts: w.role.equity.accountNumber }]));
      const rest = await suggest(tx, w, audit);
      expect(causes(rest)).toEqual([[`OPEN-${extra[1]}`, 'review repeated-opening', 6_666_666.67]]);
      await repair(tx, w, decided(rest));
      expect([await itemOf(tx, w), await gap(tx, w), (await suggest(tx, w, audit)).rows]).toEqual([[4_000, 15_000, 60 * JT], 0, []]);
    });

    await inWorld(async (tx, w) => {
      await opening(tx, w);
      const second = await opening(tx, w);
      await oldRun(tx, w, `${Y}-02-10`, 30 * JT, { quantity: 1_000, cost: 20 * JT });
      const [open, out] = [`OPEN-${second}`, `OUT-${w.item.id}-${w.fyId}`];
      const suggested = await suggest(tx, w, openingsAudit([second]));
      expect(causes(suggested)).toEqual([[open, 'review repeated-opening', 10 * JT], [out, 'review output-above-cost', -15 * JT]]);
      // The second amount is only right with the first line beside it.
      const alone = await dryRun(tx, w, planFile(w, [{ key: out, amount: -15 * JT }]));
      expect([causes(alone.plan), alone.plan.rows[0].detail.present_amount]).toEqual([[[out, 'review amount-changed', -15 * JT]], '-10000000.00']);
      const refused = await dryRun(tx, w, planFile(w, [{ key: open, amount: 10 * JT, accounts: '0.0.0' }, { key: out, amount: -15 * JT }]));
      expect(causes(refused.plan).map(([, cause]) => cause)).toEqual(['review counter-not-found', 'review amount-changed']);
      await repair(tx, w, decided(suggested));
      expect([await itemOf(tx, w), await gap(tx, w)]).toEqual([[3_000, 15_000, 45 * JT], 0]);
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

      await baseline(tx, w, `${Y}-01-06`, w.item.id, 2 * JT);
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
