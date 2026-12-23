/**
 * Price revisions still active on a cancelled purchase invoice (plan step 11, PR-11.S4), fixture year 2514:
 * its first half is a fiscal year of its own that the tests close. The old rows are written with raw SQL
 * inside a rollback transaction and the plan is limited to them. Letters are those of plan §1 rule 9. (g) runs
 * after every test; the script touches no register account (a journal with such a line is left alone), so
 * assertRegistersMatchGl has nothing to compare.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { cancelledPiRevisionsScript } from '../../scripts/repair/e11-cancelled-pi-revisions';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { findApSubledgerDiffs } from '../../services/ledger/arSubledgerCheck';
import { runPurchaseAudit } from '../../services/purchasing/purchaseAudit';
import { CANCELLED_PI_REVISIONS_SCRIPT, revisionJournalKey } from '../../services/repair/cancelledPiRevisionFacts';
import { REPAIR_RUN, REPAIR_RUN_ENTITY } from '../../services/repair/repairApproval';
import { loadRepairDecisions } from '../../services/repair/repairDecisions';
import { INVENTORY_ALIGN_SCRIPT } from '../../services/repair/registry';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { activeRevisionOfCancelledInvoice, closeFixtureYear, insertRow, legacyJournal, type LegacyBook } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { assertReportsAgree } from '../helpers/reportFixture';
import { addItem, bookOf, createSalesFlowWorld, deliver, glBalance, invoiceDelivery, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2514;
const NOW = new Date(`${Y}-09-15T03:00:00Z`);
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

interface World extends SalesFlowWorld {
  /** Rp 10 juta each, 100 kg, received in January; the second one on the same inventory account. */
  goods: { itemId: string; receiptMovementId: string }[];
  ap: string;
  ppv: string;
  /** July to December, the year of NOW, and January to June. */
  book: LegacyBook;
  oldBook: LegacyBook;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createSalesFlowWorld(tx, Y);
      const { userId, fyId } = base;
      await tx.fiscalYear.update({ where: { id: fyId }, data: { startDate: new Date(`${Y}-07-01`) } });
      const old = await tx.fiscalYear.create({ data: { name: `${Y} semester 1`, startDate: new Date(`${Y}-01-01`), endDate: new Date(`${Y}-06-30`) } });
      const goods: World['goods'] = [];
      for (const item of [base.item, await addItem(tx, 'KEDUA', base.accounts.inventory.id)]) {
        const { movementId } = await receiveStock(tx, { ...base, item }, { warehouseId: base.warehouseA.id, qty: 100, avg: 100_000, day: `${Y}-01-05` });
        goods.push({ itemId: item.id, receiptMovementId: movementId });
      }
      await fn(tx, {
        ...base, goods, ap: (await mappedAccount(tx, 'AP')).id, ppv: (await mappedAccount(tx, 'PURCHASE_PRICE_VARIANCE')).id,
        book: { fyId, userId }, oldBook: { fyId: old.id, userId },
      });
      await assertLedgerInvariant(tx, goods.map((g) => g.itemId), { warehouses: true });
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-07-01` });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

/** An invoice of 10 juta revised by `deltas` (juta, one per item) plus `variance` to 5.11, then cancelled. */
async function revision(tx: Tx, w: World, { day = `${Y}-07-10`, deltas = [5], variance = 0 }: { day?: string; deltas?: number[]; variance?: number } = {}) {
  const items = deltas.map((delta, i) => ({ ...w.goods[i], delta: delta * JT }));
  const made = await activeRevisionOfCancelledInvoice(tx, day < `${Y}-07` ? w.oldBook : w.book, {
    partyId: w.supplier.id, day, total: 10 * JT, delta: items.reduce((s, i) => s + i.delta, variance * JT), inventoryAccountId: w.accounts.inventory.id, payableAccountId: w.ap, items,
    ...(variance ? { variance: { accountId: w.ppv, amount: variance * JT } } : {}),
  });
  return { ...made, key: revisionJournalKey(made.journalId) };
}
type Revision = Awaited<ReturnType<typeof revision>>;

/** Half of the first item is sold, with its COGS. */
async function sellHalf(tx: Tx, w: World, day = `${Y}-08-01`): Promise<void> {
  const note = await deliver(tx, w, day, [{ qty: 50 }]);
  await invoiceDelivery(tx, w, day, await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id }, include: { items: true } }), { rate: 200_000 });
}

const script = (...all: Revision[]) => cancelledPiRevisionsScript({ journalIds: all.map((r) => r.journalId) });
const dryRun = (tx: Tx, r: Revision, decisions?: Decisions, now = NOW) => runRepairInTx(script(r), { mode: 'dry-run', now, decisions }, tx);
async function repair(tx: Tx, r: Revision, decisions: Decisions = {}) {
  const approved = await dryRun(tx, r, decisions);
  return { approved, ...(await runRepairInTx(script(r), { mode: 'apply', now: NOW, approved }, tx)) };
}
const verdict = async (tx: Tx, r: Revision, now = NOW) => {
  const [row] = (await dryRun(tx, r, undefined, now)).plan.rows;
  return `${row.cls} ${row.cause} ${(row.choices ?? []).join('|')}`;
};

/** Whether 7.0 legacy-revisions reports the journal as active on a cancelled invoice. */
const reported = async (tx: Tx, r: Revision) =>
  (await runPurchaseAudit(tx, { only: ['legacy-revisions'] })).flatMap((s) => s.rows).some((row) => row.key === r.journalId && row.cause === 'cancelled-invoice-active-revision');
const payable = async (tx: Tx, w: World) => (await findApSubledgerDiffs(tx, { partyIds: [w.supplier.id] })).map((x) => x.difference.toFixed(2));
const gap = async (tx: Tx, w: World) => (await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] })).accounts[0].difference.toFixed(2);
const decisionOf = async (tx: Tx, r: Revision) => (await loadRepairDecisions(tx, CANCELLED_PI_REVISIONS_SCRIPT)).get(r.key);
const valueRows = (tx: Tx) => tx.stockMovement.findMany({ where: { referenceType: 'RepairRevaluation', isCancelled: false }, orderBy: { valueDelta: 'asc' } });
const repairJournals = (tx: Tx) => tx.journalEntry.findMany({
  where: { sourceKey: { startsWith: `REPAIR:${CANCELLED_PI_REVISIONS_SCRIPT}:` }, status: 'Submitted' }, include: { items: true, stockMovement: true },
});
/** Everything a correction of today changes. */
const books = async (tx: Tx, w: World, r: Revision) => {
  const { status, cancelledAt } = await tx.purchaseInvoiceRevision.findUniqueOrThrow({ where: { id: r.revisionId } });
  return {
    items: [await bookOf(tx, w.goods[0].itemId), await bookOf(tx, w.goods[1].itemId)], revision: { status, cancelledAt }, payable: await payable(tx, w), gap: await gap(tx, w),
    retained: (await glBalance(tx, (await mappedAccount(tx, 'RETAINED_EARNINGS')).id)).toFixed(2), cogs: (await glBalance(tx, w.accounts.cogs.id)).toFixed(2),
  };
};

d('e11-cancelled-pi-revisions', () => {
  it('(b)(g)(i) void-split: the payable is clear, the part in stock leaves the item value and the part sold leaves COGS', () => inWorld(async (tx, w) => {
    const r = await revision(tx, w);
    await sellHalf(tx, w);
    expect([await reported(tx, r), await payable(tx, w), await gap(tx, w)]).toEqual([true, ['5000000.00'], '0.00']);
    expect(await verdict(tx, r)).toBe('irreversible active-revision void-split|void-only');
    expect(await bookOf(tx, w.item.id)).toEqual({ stock: '50.000', value: '7500000.00', average: '150000.000000' });
    const cogs = await glBalance(tx, w.accounts.cogs.id);

    const run = await assertImpactNotWorse(tx, { partyIds: [w.supplier.id] }, () => repair(tx, r, { [r.key]: 'void-split' }));

    expect(run.outcomes).toEqual([{ key: r.key, status: 'applied' }]);
    expect([await reported(tx, r), await payable(tx, w), await gap(tx, w)]).toEqual([false, [], '0.00']);
    expect(await bookOf(tx, w.item.id)).toEqual({ stock: '50.000', value: '5000000.00', average: '100000.000000' });
    expect((await glBalance(tx, w.accounts.cogs.id)).minus(cogs).toFixed(2)).toBe('-2500000.00');
    // 11.I2 tells the value rows of repairs by their reference; this one has no journal, because the void credited inventory.
    expect((await valueRows(tx)).map((m) => [m.itemId, m.valueDelta.toFixed(2), m.journalEntryId, m.referenceId])).toEqual([[w.item.id, '-2500000.00', null, run.runId]]);
    expect(await tx.journalEntry.findUnique({ where: { id: r.journalId } })).toMatchObject({ status: 'Cancelled', cancelReason: expect.stringContaining('MEMO-UJI-1') });
    expect(await tx.purchaseInvoiceRevision.findUnique({ where: { id: r.revisionId } })).toMatchObject({ status: 'Cancelled', cancelledAt: NOW });
    expect(await decisionOf(tx, r)).toMatchObject({ decision: 'void-split' });
  }), 180_000);

  it('void-only takes the whole amount off the ledger and leaves the item value', () => inWorld(async (tx, w) => {
    const r = await revision(tx, w);
    await sellHalf(tx, w);
    const before = await bookOf(tx, w.item.id);
    await repair(tx, r, { [r.key]: 'void-only' });
    expect([await reported(tx, r), await payable(tx, w), await gap(tx, w)]).toEqual([false, [], '-5000000.00']);
    expect(await bookOf(tx, w.item.id)).toEqual(before);
    expect([await valueRows(tx), await repairJournals(tx)]).toEqual([[], []]);
    expect(await decisionOf(tx, r)).toMatchObject({ decision: 'void-only', detail: { inventory_delta: expect.stringMatching(/ 5000000\.00$/) } });
  }), 180_000);

  it('a journal without a decision is left alone and stays undecided; a skipped one is on record', () => inWorld(async (tx, w) => {
    const r = await revision(tx, w);
    const before = await books(tx, w, r);
    expect((await repair(tx, r)).outcomes).toEqual([]);
    expect(await decisionOf(tx, r)).toBeUndefined();
    await repair(tx, r, { [r.key]: 'skip' });
    expect(await decisionOf(tx, r)).toMatchObject({ decision: 'skip' });
    expect(await books(tx, w, r)).toEqual(before);
    expect(await verdict(tx, r)).toBe('irreversible active-revision void-split|void-only');
  }), 180_000);

  it('(a) neither dry run writes a row, and the second one shows the journals and what they do', () => inWorld(async (tx, w) => {
    const [closed, open] = [await revision(tx, w, { day: `${Y}-03-10`, deltas: [0, 4] }), await revision(tx, w)];
    await sellHalf(tx, w);
    await closeFixtureYear(tx, w.oldBook.fyId);
    const both = script(open, closed);
    expect((await assertDryRunWritesNothing(both, { now: NOW }, tx)).manifest.approvalHash).toBeNull();
    const { effective } = await assertDryRunWritesNothing(both, { now: NOW, decisions: { [open.key]: 'void-split' } }, tx);
    const shown = new Map(effective.map((e) => [e.item.row.key, {
      lines: e.lines.map((l) => `${l.fiscalYear} ${l.debit.toFixed(0)} ${l.credit.toFixed(0)}`), impact: e.impact?.map((i) => `${i.role} ${i.before.toFixed(0)} ${i.after.toFixed(0)}`),
    }]));
    const year = (await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } })).name;
    // The void, then what was sold; the closed journal is corrected against stock only, for nothing of it was sold.
    expect(shown.get(open.key)?.lines.sort()).toEqual([`${year} 0 2500000`, `${year} 0 5000000`, `${year} 2500000 0`, `${year} 5000000 0`]);
    expect(shown.get(closed.key)?.lines.sort()).toEqual([`${year} 0 4000000`, `${year} 4000000 0`]);
    expect(shown.get(open.key)?.impact).toEqual(['AP 9000000 4000000', 'Inventory vs GL 0 0']);
    const only = await runRepairInTx(both, { mode: 'dry-run', now: NOW, decisions: { [open.key]: 'void-only' } }, tx);
    expect(only.effective.find((e) => e.item.row.key === open.key)?.impact?.at(-1)?.after.toFixed(0)).toBe('-5000000');
  }), 180_000);

  it('(c) a second apply changes nothing, after a void and after a correction of today', () => inWorld(async (tx, w) => {
    const [closed, open] = [await revision(tx, w, { day: `${Y}-03-10`, deltas: [0, 4] }), await revision(tx, w)];
    await closeFixtureYear(tx, w.oldBook.fyId);
    const both = script(open, closed);
    const approved = await runRepairInTx(both, { mode: 'dry-run', now: NOW, decisions: { [open.key]: 'void-split' } }, tx);
    expect((await runRepairInTx(both, { mode: 'apply', now: NOW, approved }, tx)).outcomes).toHaveLength(2);
    expect(await payable(tx, w)).toEqual([]);
    expect((await runRepairInTx(both, { mode: 'dry-run', now: NOW }, tx)).plan.rows).toEqual([]);
    await assertRepairIdempotent(both, { now: NOW, decisions: {} }, tx);
  }), 180_000);

  it('(d) a journal whose goods moved after the dry run is skipped, also when that happens just before its lock', () => inWorld(async (tx, w) => {
    const r = await revision(tx, w);
    const decisions = { [r.key]: 'void-split' };
    const approved = await dryRun(tx, r, decisions);
    const plain = script(r);
    const racing = { ...plain, step: { ...plain.step, lock: async (t: Tx, items: Parameters<typeof plain.step.lock>[1]) => { await sellHalf(t, w); await plain.step.lock(t, items); } } };
    expect((await runRepairInTx(racing, { mode: 'apply', now: NOW, approved }, tx)).outcomes).toEqual([{ key: r.key, status: 'changed-since-plan' }]);
    const again = await dryRun(tx, r, decisions);
    await sellHalf(tx, w, `${Y}-08-02`);
    expect((await runRepairInTx(plain, { mode: 'apply', now: NOW, approved: again }, tx)).matches[0].status).toBe('changed-since-plan');
    expect(await tx.journalEntry.findUnique({ where: { id: r.journalId } })).toMatchObject({ status: 'Submitted' });
  }), 180_000);

  it('(e) closed year: corrected today per item, with what was sold and the old 5.11 part on Retained Earnings', () => inWorld(async (tx, w) => {
    const r = await revision(tx, w, { day: `${Y}-03-10`, deltas: [5, 3], variance: 2 });
    await sellHalf(tx, w);
    // An open-year journal with one ledger row stamped with the closed year belongs to the snapshot.
    await legacyJournal(tx, w.book, {
      day: `${Y}-08-01`, ledgerFyIds: [w.oldBook.fyId], lines: [{ accountId: w.accounts.cogs.id, debit: 700 }, { accountId: w.accounts.receiptOffset.id, credit: 700 }],
    });
    await closeFixtureYear(tx, w.oldBook.fyId);
    const before = await books(tx, w, r);
    expect(before.payable).toEqual(['10000000.00']);

    // Blank: correct-today is the default of a closed year.
    const { approved } = await assertClosedYearUntouched(tx, [w.oldBook.fyId], () => assertImpactNotWorse(tx, { partyIds: [w.supplier.id] }, () => repair(tx, r)));

    expect(approved.plan.rows[0]).toMatchObject({ cls: 'closed-year', cause: 'active-revision', choices: ['correct-today'], originClosed: true });
    expect(approved.corrections).toEqual([]);
    const after = await books(tx, w, r);
    expect([after.payable, after.gap, after.cogs]).toEqual([[], before.gap, before.cogs]);
    expect(after.items.map((i) => i.value)).toEqual(['5000000.00', '10000000.00']);
    // glBalance is debit - credit: 2,5 juta sold and 2 juta of 5.11.
    expect(Number(after.retained) - Number(before.retained)).toBe(-4_500_000);
    const journals = await repairJournals(tx);
    expect(journals.map((j) => j.stockMovement?.valueDelta.toFixed(2) ?? 'none').sort()).toEqual(['-2500000.00', '-3000000.00', 'none']);
    const debits = journals.flatMap((j) => j.items.filter((l) => l.accountId === w.ap).map((l) => [l.partyId, Number(l.debit)] as const));
    expect(debits.every(([partyId]) => partyId === w.supplier.id)).toBe(true);
    expect(debits.reduce((s, [, amount]) => s + amount, 0)).toBe(10 * JT);
    expect((await valueRows(tx)).map((m) => journals.some((j) => j.id === m.journalEntryId))).toEqual([true, true]);
  }), 180_000);

  it('(e) an open-year journal with a ledger row stored in a closed year is only proposed for correction', () => inWorld(async (tx, w) => {
    const r = await revision(tx, w);
    await tx.accountingLedgerEntry.updateMany({ where: { referenceId: r.journalId, accountId: w.ap }, data: { fiscalYearId: w.oldBook.fyId } });
    await closeFixtureYear(tx, w.oldBook.fyId);
    expect(await verdict(tx, r)).toBe('closed-year stored-year-closed skip');
    const before = await books(tx, w, r);
    const { approved, outcomes } = await assertClosedYearUntouched(tx, [w.oldBook.fyId], () => repair(tx, r));
    expect([outcomes, await books(tx, w, r)]).toEqual([[], before]);
    expect(approved.corrections.map((c) => [c.debit.toFixed(0), c.credit.toFixed(0), c.partyCode, c.status]).sort()).toEqual([
      ['0', '5000000', null, 'review'], ['5000000', '0', w.supplier.id, 'review'],
    ]);
  }), 180_000);

  it('a price decrease goes the other way, in an open and in a closed year', () => inWorld(async (tx, w) => {
    const [closed, open] = [await revision(tx, w, { day: `${Y}-03-10`, deltas: [-2] }), await revision(tx, w, { deltas: [0, -2] })];
    await sellHalf(tx, w);
    await closeFixtureYear(tx, w.oldBook.fyId);
    const before = await books(tx, w, open);
    expect([before.payable, before.items.map((i) => i.value)]).toEqual([['-4000000.00'], ['4000000.00', '8000000.00']]);
    const both = script(open, closed);
    const approved = await runRepairInTx(both, { mode: 'dry-run', now: NOW, decisions: { [open.key]: 'void-split' } }, tx);
    await runRepairInTx(both, { mode: 'apply', now: NOW, approved }, tx);
    const after = await books(tx, w, open);
    expect([after.payable, after.gap, after.items.map((i) => i.value), after.cogs]).toEqual([[], before.gap, ['5000000.00', '10000000.00'], before.cogs]);
    expect(Number(after.retained) - Number(before.retained)).toBe(JT);
  }), 180_000);

  it('(f) undo of a correction of today restores everything, and the approval is spent', () => inWorld(async (tx, w) => {
    const r = await revision(tx, w, { day: `${Y}-03-10`, deltas: [5, 3] });
    await sellHalf(tx, w);
    await closeFixtureYear(tx, w.oldBook.fyId);
    await assertUndoRestores(script(r), { now: NOW, decisions: {} }, tx, () => books(tx, w, r));
    expect(await verdict(tx, r)).toBe('closed-year active-revision correct-today');
    expect(await decisionOf(tx, r)).toBeUndefined();
  }), 180_000);

  it('(f) undo is refused for a void, once goods went out, and beneath a later alignment', () => inWorld(async (tx, w) => {
    const [closed, open] = [await revision(tx, w, { day: `${Y}-03-10` }), await revision(tx, w, { deltas: [0, 4] })];
    await closeFixtureYear(tx, w.oldBook.fyId);
    const undo = (r: Revision, runId: string) => runRepairInTx(script(r), { mode: 'undo', now: NOW, runId }, tx);
    const voided = await repair(tx, open, { [open.key]: 'void-split' });
    await expect(undo(open, voided.runId)).rejects.toThrow('is irreversible');
    const corrected = await repair(tx, closed);
    await sellHalf(tx, w);
    await expect(undo(closed, corrected.runId)).rejects.toMatchObject({ code: 'REVERSAL_NEEDS_TRUE_UP' });
    await tx.auditLog.create({ data: { userId: w.userId, action: REPAIR_RUN, entityType: REPAIR_RUN_ENTITY, entityId: 'run-uji', via: 'repair', viaMeta: { script: INVENTORY_ALIGN_SCRIPT } } });
    await expect(undo(closed, corrected.runId)).rejects.toThrow(`undo the later run of ${INVENTORY_ALIGN_SCRIPT} first`);
  }), 180_000);

  it('(h) a decision changed after the second dry run is refused', () => inWorld(async (tx, w) => {
    const r = await revision(tx, w);
    const approved = await dryRun(tx, r, { [r.key]: 'void-only' });
    await expect(runRepairInTx(script(r), { mode: 'apply', now: NOW, approved, decisions: { [r.key]: 'void-split' } }, tx)).rejects.toThrow('the decisions differ from those of the dry run');
    expect(await reported(tx, r)).toBe(true);
  }), 180_000);

  it('(i) of two journals where a manual one already corrected the payable of one, only the older can go', () => inWorld(async (tx, w) => {
    const [first, second] = [await revision(tx, w), await revision(tx, w, { day: `${Y}-07-11`, deltas: [0, 5] })];
    await legacyJournal(tx, w.book, { day: `${Y}-07-20`, lines: [{ accountId: w.ap, partyId: w.supplier.id, debit: 5 * JT }, { accountId: w.ppv, credit: 5 * JT }] });
    const { plan } = await runRepairInTx(script(first, second), { mode: 'dry-run', now: NOW }, tx);
    const causes = new Map(plan.rows.map((row) => [row.key, `${row.cls} ${row.cause}`]));
    expect([causes.get(first.key), causes.get(second.key)]).toEqual(['irreversible active-revision', 'review party-worse']);
  }), 180_000);

  it.each<[string, (tx: Tx, r: Revision, w: World) => Promise<unknown>]>([
    ['review supplier-credit skip', async (tx, r, w) => {
      const creditPaymentId = await insertRow(tx, 'payments', {
        status: 'Submitted', updated_at: 'now', payment_number: `PAY-UJI-${r.key.slice(-8)}`, date: `${Y}-07-10`, payment_type: 'VendorDeposit', party_id: w.supplier.id,
        account_id: (await systemAccounts.getCashAccountIds(tx))[0], amount: 1000, fiscal_year_id: w.fyId, created_by: w.userId,
      });
      await tx.purchaseInvoiceRevision.update({ where: { id: r.revisionId }, data: { creditPaymentId } });
    }],
    ['review value-ledger-revision skip', (tx, r) => tx.stockMovement.updateMany({ where: { referenceType: 'ValuationBaseline' }, data: { referenceType: 'PurchaseRevision', referenceId: r.invoiceId } })],
    ['review manual-journal skip', (tx, r) => tx.journalEntry.update({ where: { id: r.journalId }, data: { sourceType: 'MANUAL' } })],
    ['review ledger-differs skip', (tx, r) => tx.accountingLedgerEntry.updateMany({ where: { referenceId: r.journalId }, data: { isCancelled: true } })],
    ['period-locked active-revision skip', (tx) => tx.$executeRaw`UPDATE period_lock SET lock_date = ${`${Y}-07-31`}::date WHERE id = 1`],
    ['irreversible goods-cancelled void-only', (tx, _r, w) => insertRow(tx, 'stock_movements', {
      movement_number: `SM-UJI-${w.item.id.slice(0, 8)}`, date: `${Y}-07-01`, item_id: w.item.id, movement_type: 'In', quantity: 10, is_cancelled: true,
      fiscal_year_id: w.fyId, created_by_id: w.userId, created_at: `${Y - 600}-01-01`, updated_at: `${Y}-07-20`,
    })],
  ])('%s', (expected, spoil) => inWorld(async (tx, w) => {
    const r = await revision(tx, w);
    await spoil(tx, r, w);
    expect(await verdict(tx, r)).toBe(expected);
    const before = await books(tx, w, r);
    expect((await repair(tx, r)).outcomes).toEqual([]);
    expect(await books(tx, w, r)).toEqual(before);
  }), 180_000);

  it('unclear items, an item value below the part in stock, or no open period today leave only void-only', () => inWorld(async (tx, w) => {
    const r = await revision(tx, w, { deltas: [5, 3] });
    expect(await verdict(tx, r)).toBe('irreversible active-revision void-split|void-only');
    expect(await verdict(tx, r, new Date(`${Y + 1}-02-01T03:00:00Z`))).toBe('irreversible today-closed void-only');
    await tx.stockMovement.update({ where: { id: w.goods[1].receiptMovementId }, data: { totalValue: 12 * JT } });
    expect(await verdict(tx, r)).toBe('irreversible items-unclear void-only');

    const single = await revision(tx, w);
    await insertRow(tx, 'stock_movements', {
      movement_number: `SM-UJI-${w.item.id.slice(0, 8)}`, date: `${Y}-07-20`, item_id: w.item.id, movement_type: 'Revaluation', quantity: 0, total_value: 16 * JT, value_delta: -16 * JT,
      reference_type: 'OpnameUji', fiscal_year_id: w.fyId, created_by_id: w.userId, updated_at: 'now',
    });
    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { stockValue: 4 * JT, averageCost: 40_000 } });
    expect(await verdict(tx, single)).toBe('irreversible not-in-average void-only');
  }), 180_000);
});
