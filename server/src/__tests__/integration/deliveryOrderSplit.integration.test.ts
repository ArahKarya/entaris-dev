/**
 * Partly billed Surat Jalan (plan step 11, PR-11.S3), fixture year 2515: its first half is a fiscal year of
 * its own that the tests close. The old notes are written with raw SQL inside a rollback transaction and
 * the plan is limited to them. Letters are those of plan §1 rule 9. (g) runs after every test; the script
 * touches no register account and no journal, so assertRegistersMatchGl has nothing to compare, and for
 * (i) the inventory account takes the place of a party or register that would get worse.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import deliveryOrdersRouter from '../../routes/deliveryOrders';
import { deliveryOrderSplitScript } from '../../scripts/repair/e11-delivery-order-split';
import { runSalesPaymentAudit } from '../../services/audit/salesPaymentAudit';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { INVENTORY_ALIGN_SCRIPT } from '../../services/repair/registry';
import { REPAIR_RUN, REPAIR_RUN_ENTITY } from '../../services/repair/repairApproval';
import { DELIVERY_ORDER_SPLIT_SCRIPT, deliveryOrderKey } from '../../services/repair/deliveryOrderSplit';
import { loadRepairDecisions } from '../../services/repair/repairDecisions';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { createTemporaryNoteInTx, getTemporaryNote, linkTemporaryNoteToExistingDoInTx } from '../../services/temporaryDeliveryNote';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { closeFixtureYear, insertRow, legacyJournal, type LegacyBook } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { assertReportsAgree } from '../helpers/reportFixture';
import { addItem, bookOf, createSalesFlowWorld, glBalance, legacyDirectSaleWithNote, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { partlyBilledNote, v425Invoice, type V425Accounts } from '../helpers/v425SalesFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2515;
const NOW = new Date(`${Y}-09-15T03:00:00Z`);
const TODAY = `${Y}-09-15`;
/** Unit cost of both items; the unbilled line is 5 kg. */
const COST = 4000;
const UNBILLED = '20000.00';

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
  bekatul: { id: string; name: string };
  /** July to December, the year of NOW. */
  book: LegacyBook;
  /** January to June. */
  oldBook: LegacyBook;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createSalesFlowWorld(tx, Y);
      await tx.fiscalYear.update({ where: { id: base.fyId }, data: { startDate: new Date(`${Y}-07-01`) } });
      const old = await tx.fiscalYear.create({ data: { name: `${Y} semester 1`, startDate: new Date(`${Y}-01-01`), endDate: new Date(`${Y}-06-30`) } });
      const { userId, warehouseA } = base;
      const bekatul = await addItem(tx, 'BEKATUL', base.accounts.inventory.id);
      for (const item of [base.item, bekatul]) await receiveStock(tx, { ...base, item }, { warehouseId: warehouseA.id, qty: 100, avg: COST, day: `${Y}-01-05` });
      await fn(tx, { ...base, bekatul, book: { fyId: base.fyId, userId }, oldBook: { fyId: old.id, userId } });
      await assertLedgerInvariant(tx, [base.item.id, bekatul.id], { warehouses: true });
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-07-01`, agingParties: [base.customer.id] });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

const salesAccounts = async (tx: Tx, w: World): Promise<V425Accounts> => ({
  receivable: (await mappedAccount(tx, 'AR')).id, revenue: (await mappedAccount(tx, 'SALES')).id, cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id,
});

/** 10 kg beras billed at Rp 10.000 and 5 kg bekatul left out. */
async function oldNote(tx: Tx, w: World, day = `${Y}-07-10`, book = day < `${Y}-07` ? w.oldBook : w.book) {
  const note = await partlyBilledNote(tx, book, {
    partyId: w.customer.id, day, itemId: w.item.id, unbilledItemId: w.bekatul.id, warehouseId: w.warehouseA.id, billedQty: 10, unbilledQty: 5,
    unitCost: COST, rate: 10_000,
    accounts: await salesAccounts(tx, w),
  });
  return { ...note, key: deliveryOrderKey(note.deliveryOrderId) };
}
type OldNote = Awaited<ReturnType<typeof oldNote>>;

const script = (...notes: OldNote[]) => deliveryOrderSplitScript({ deliveryOrderIds: notes.map((n) => n.deliveryOrderId) });
const decide = (tx: Tx, note: OldNote, decisions: Decisions = {}, now = NOW) => runRepairInTx(script(note), { mode: 'dry-run', now, decisions }, tx);
async function repair(tx: Tx, note: OldNote, decisions?: Decisions) {
  const approved = await decide(tx, note, decisions);
  return { approved, ...(await runRepairInTx(script(note), { mode: 'apply', now: NOW, approved }, tx)) };
}
const rowOf = async (tx: Tx, note: OldNote, now = NOW) => (await decide(tx, note, {}, now)).plan.rows[0];
const verdict = async (tx: Tx, note: OldNote) => {
  const row = await rowOf(tx, note);
  return `${row.cls} ${row.cause} ${(row.choices ?? []).join('|')}`.trim();
};
const splitOf = (tx: Tx, note: OldNote) => tx.deliveryOrder.findFirstOrThrow({
  where: { items: { some: { id: note.unbilledLineId } }, id: { not: note.deliveryOrderId } }, include: { items: { include: { stockMovement: true } } },
});

/** Lines of the note 8.0a reports as unbilled. */
const reported = async (tx: Tx, note: OldNote) =>
  (await runSalesPaymentAudit(tx, { only: ['delivery-billing'] })).flatMap((s) => s.rows).filter((r) => r.key === note.unbilledLineId).map((r) => r.cause);
const gap = async (tx: Tx, w: World) => {
  const [a] = (await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] })).accounts;
  return { difference: a.difference.toFixed(2), doUninvoiced: a.doUninvoiced.toFixed(2), doLeftOut: a.doLeftOut.toFixed(2) };
};
const movementFacts = async (tx: Tx, note: OldNote) => {
  const { quantity, unitCost, totalValue, valueDelta, date, fiscalYearId, itemId, isCancelled } = await tx.stockMovement.findUniqueOrThrow({ where: { id: note.unbilledMovementId } });
  return JSON.stringify({ quantity, unitCost, totalValue, valueDelta, date, fiscalYearId, itemId, isCancelled });
};
/** Everything a split changes: the live notes of the Customer, their lines, and the reference of each movement. */
const documents = async (tx: Tx, w: World) => ({
  notes: (await tx.deliveryOrder.findMany({
    where: { partyId: w.customer.id, status: 'Submitted' }, orderBy: { id: 'asc' },
    include: { items: { orderBy: { id: 'asc' }, include: { stockMovement: { select: { id: true, referenceId: true, referenceNumber: true, valueDelta: true } } } } },
  })).map(({ updatedAt: _updatedAt, ...note }) => note),
  books: [await bookOf(tx, w.item.id), await bookOf(tx, w.bekatul.id)],
  gap: await gap(tx, w),
});

/** Someone posted the COGS of one unbilled line by hand. */
const postCogsByHand = (tx: Tx, w: World) => legacyJournal(tx, w.book, {
  day: `${Y}-07-15`, lines: [{ accountId: w.accounts.cogs.id, debit: UNBILLED }, { accountId: w.accounts.inventory.id, credit: UNBILLED }],
});
const freeLine = (tx: Tx, n: OldNote, itemName: string, accountId: string) =>
  tx.salesInvoiceItem.create({ data: { salesInvoiceId: n.invoiceId, itemName, quantity: 5, unit: 'kg', rate: 0, amount: 0, accountId } });

async function bill(tx: Tx, w: World, note: Awaited<ReturnType<typeof splitOf>>, date: string) {
  return v425Invoice(tx, w.book, { partyId: w.customer.id, day: date, deliveryOrderId: note.id, rate: 3000, accounts: await salesAccounts(tx, w) });
}

d('e11-delivery-order-split', () => {
  it('(b)(g)(i) split: the unbilled line waits on a new note, and billing it posts its COGS once', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    const salesOrderId = await insertRow(tx, 'sales_orders', {
      status: 'Submitted', updated_at: 'now', so_number: `SO-UJI-${note.key.slice(-8)}`, date: `${Y}-07-01`, party_id: w.customer.id, subtotal: 0, grand_total: 0,
      fiscal_year_id: w.fyId, created_by: w.userId,
    });
    await tx.deliveryOrder.update({ where: { id: note.deliveryOrderId }, data: { salesOrderId, nomorMobil: 'B 1 UJI' } });
    const old = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.deliveryOrderId } });
    expect(await reported(tx, note)).toEqual(['invoiced-line-unbilled']);
    expect(await gap(tx, w)).toEqual({ difference: UNBILLED, doUninvoiced: '0.00', doLeftOut: UNBILLED });
    expect(await verdict(tx, note)).toBe('repair partly-billed split|accept');
    const [movement, books, cogs] = [await movementFacts(tx, note), [await bookOf(tx, w.item.id), await bookOf(tx, w.bekatul.id)], await glBalance(tx, w.accounts.cogs.id)];

    const run = await assertImpactNotWorse(tx, { partyIds: [w.customer.id] }, () => repair(tx, note));

    expect(run.outcomes).toEqual([{ key: note.key, status: 'applied' }]);
    expect(run.approved.plan.rows[0].amount?.toFixed(2)).toBe(UNBILLED);
    expect(await reported(tx, note)).toEqual([]);
    expect(await gap(tx, w)).toEqual({ difference: '0.00', doUninvoiced: UNBILLED, doLeftOut: '0.00' });
    const split = await splitOf(tx, note);
    expect(split).toMatchObject({
      status: 'Submitted', date: old.date, partyId: w.customer.id, invoiceId: null, invoicedAt: null, salesOrderId, nomorMobil: 'B 1 UJI',
      notes: `Pecahan dari ${old.doNumber}`, fiscalYearId: w.fyId,
    });
    expect(split.doNumber).toMatch(new RegExp(`^DO-${Y}07-\\d{4}$`));
    expect([(await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.deliveryOrderId } })).billingStatus, split.billingStatus, split.costPostedBy]).toEqual(['Billed', 'Unbilled', null]);
    expect(split.items.map((l) => l.stockMovement)).toMatchObject([{ id: note.unbilledMovementId, referenceId: split.id, referenceNumber: split.doNumber }]);
    expect(await movementFacts(tx, note)).toBe(movement);
    expect([await bookOf(tx, w.item.id), await bookOf(tx, w.bekatul.id)]).toEqual(books);
    expect((await glBalance(tx, w.accounts.cogs.id)).eq(cogs)).toBe(true);
    const pending = await callRoute(deliveryOrdersRouter, 'get', '/pending', { query: { partyId: w.customer.id } });
    expect(pending.body.map((n: { id: string }) => n.id)).toEqual([split.id]);

    await bill(tx, w, split, `${Y}-07-20`);
    expect((await glBalance(tx, w.accounts.cogs.id)).minus(cogs).toFixed(2)).toBe(UNBILLED);
    expect(await gap(tx, w)).toEqual({ difference: '0.00', doUninvoiced: '0.00', doLeftOut: '0.00' });
    expect([await bookOf(tx, w.item.id), await bookOf(tx, w.bekatul.id)]).toEqual(books);
    expect((await tx.stockMovement.count({ where: { itemId: w.bekatul.id, movementType: 'Out' } }))).toBe(1);
  }), 180_000);

  it('(a) neither dry run writes a row', () => inWorld(async (tx, w) => {
    const notes = [await oldNote(tx, w), await oldNote(tx, w, `${Y}-03-10`)];
    await closeFixtureYear(tx, w.oldBook.fyId);
    const first = await assertDryRunWritesNothing(script(...notes), { now: NOW }, tx);
    expect(first.manifest.approvalHash).toBeNull();
    const second = await assertDryRunWritesNothing(script(...notes), { now: NOW, decisions: { [notes[0].key]: 'accept', [notes[1].key]: 'split-today' } }, tx);
    expect(second.effective).toHaveLength(2);
  }), 180_000);

  it('(c) a second apply changes nothing, after a split and after an accept', () => inWorld(async (tx, w) => {
    const [split, accepted] = [await oldNote(tx, w), await oldNote(tx, w, `${Y}-07-11`)];
    const both = script(split, accepted);
    const decisions = { [accepted.key]: 'accept' };
    const approved = await runRepairInTx(both, { mode: 'dry-run', now: NOW, decisions }, tx);
    await runRepairInTx(both, { mode: 'apply', now: NOW, approved }, tx);
    const again = await runRepairInTx(both, { mode: 'dry-run', now: NOW, decisions: {} }, tx);
    // An accepted note is still partly billed: it is reported, but cannot be split beneath the journal of 11.I2.
    expect(again.plan.rows.map((r) => [r.key, r.cls, r.cause, r.choices])).toEqual([[accepted.key, 'handled-elsewhere', 'accepted', undefined]]);
    await assertRepairIdempotent(both, { now: NOW, decisions: {} }, tx);
  }), 180_000);

  it('(d) a note changed after the dry run is skipped, also when it changes just before its lock', () => inWorld(async (tx, w) => {
    const [early, late] = [await oldNote(tx, w), await oldNote(tx, w, `${Y}-07-11`)];
    const plain = script(early, late);
    const change = (n: OldNote) => tx.deliveryOrderItem.update({ where: { id: n.unbilledLineId }, data: { unit: 'zak' } });
    const racing = { ...plain, step: { ...plain.step, lock: async (t: Tx, items: Parameters<typeof plain.step.lock>[1]) => { await change(late); await plain.step.lock(t, items); } } };
    const approved = await runRepairInTx(plain, { mode: 'dry-run', now: NOW, decisions: {} }, tx);
    await change(early);
    const run = await runRepairInTx(racing, { mode: 'apply', now: NOW, approved }, tx);
    expect(run.matches.find((m) => m.key === early.key)?.status).toBe('changed-since-plan');
    expect(run.outcomes).toEqual([{ key: late.key, status: 'changed-since-plan' }]);
    expect(await tx.deliveryOrder.count({ where: { partyId: w.customer.id } })).toBe(2);
  }), 180_000);

  it('(e) closed year: blank decisions accept the note, the transition can read its cost, and nothing of it is touched', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w, `${Y}-03-10`);
    // An open-year journal with one ledger row stamped with the closed year belongs to the snapshot.
    await legacyJournal(tx, w.book, {
      day: `${Y}-08-01`, ledgerFyIds: [w.oldBook.fyId], lines: [{ accountId: w.accounts.cogs.id, debit: 700 }, { accountId: w.accounts.receiptOffset.id, credit: 700 }],
    });
    await closeFixtureYear(tx, w.oldBook.fyId);
    const before = await documents(tx, w);
    const { approved } = await assertClosedYearUntouched(tx, [w.oldBook.fyId], () => repair(tx, note));

    const [row] = approved.plan.rows;
    expect([row.cls, row.cause, row.choices, row.originClosed]).toEqual(['closed-year', 'partly-billed', ['accept', 'split-today'], true]);
    expect(row.detail.note).toContain('the revenue falls in the current period');
    expect(await documents(tx, w)).toEqual(before);
    const decision = (await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT)).get(note.key);
    expect(decision).toMatchObject({ decision: 'accept', detail: { originClosed: true, originFiscalYear: `${Y} semester 1` } });
    expect(decision?.amount?.toFixed(2)).toBe(UNBILLED);
    expect(decision?.detail.lines).toMatchObject([
      { lineId: note.unbilledLineId, inventoryItemId: w.bekatul.id, accountId: w.accounts.inventory.id, movementId: note.unbilledMovementId, quantity: '5.000', value: UNBILLED },
    ]);
    // The proposal: Laba Ditahan against inventory, which 11.G1 refuses because the cost is the transition's.
    const retained = (await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber;
    expect(approved.corrections.map((c) => [c.accountNumber === retained, c.debit.toFixed(2), c.credit.toFixed(2), c.status])).toEqual([
      [true, UNBILLED, '0.00', 'review'], [false, '0.00', UNBILLED, 'review'],
    ]);
  }), 180_000);

  it('(e) an open-year note whose stock-out is stamped with the closed year is not split', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    await closeFixtureYear(tx, w.oldBook.fyId);
    await tx.stockMovement.update({ where: { id: note.unbilledMovementId }, data: { fiscalYearId: w.oldBook.fyId } });
    expect(await verdict(tx, note)).toBe('closed-year partly-billed accept|split-today');
    // The goods left in the open year, so 11.I2 owes that year the COGS and not Laba Ditahan.
    await repair(tx, note);
    expect((await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT)).get(note.key)).toMatchObject({
      decision: 'accept', detail: { cls: 'closed-year', originClosed: false, originFiscalYear: (await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } })).name },
    });
  }), 180_000);

  it('split-today: the note of a closed year is billed in the current period', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w, `${Y}-03-10`);
    await closeFixtureYear(tx, w.oldBook.fyId);
    const movement = await movementFacts(tx, note);
    await assertClosedYearUntouched(tx, [w.oldBook.fyId], () => repair(tx, note, { [note.key]: 'split-today' }));
    const split = await splitOf(tx, note);
    expect(split).toMatchObject({ date: new Date(`${TODAY}T00:00:00.000Z`), fiscalYearId: w.fyId });
    expect(split.doNumber).toMatch(new RegExp(`^DO-${Y}09-\\d{4}$`));
    expect(await movementFacts(tx, note)).toBe(movement);
    const invoice = await bill(tx, w, split, TODAY);
    const cogs = await tx.accountingLedgerEntry.findMany({ where: { accountId: w.accounts.cogs.id, fiscalYearId: w.fyId, isCancelled: false } });
    expect(cogs.map((r) => r.debit.toFixed(2))).toEqual([UNBILLED]);
    expect(await gap(tx, w)).toEqual({ difference: '0.00', doUninvoiced: '0.00', doLeftOut: '0.00' });
    // The old note still names its own invoice only.
    expect(await tx.deliveryOrder.findMany({ where: { invoiceId: invoice.id }, select: { id: true } })).toEqual([{ id: split.id }]);
  }), 180_000);

  it('split-today is not offered while today is in no open period, and a locked note counts as closed', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    await tx.$executeRaw`UPDATE period_lock SET lock_date = ${`${Y}-07-31`}::date WHERE id = 1`;
    expect(await verdict(tx, note)).toBe('period-locked partly-billed accept|split-today');
    expect((await rowOf(tx, note, new Date(`${Y + 1}-02-01T03:00:00Z`))).choices).toEqual(['accept']);
    await expect(decide(tx, note, { [note.key]: 'split' })).rejects.toThrow('does not take the decision "split"');
  }), 180_000);

  it('(f) undo merges the notes again, for both kinds of split, and the approval is spent', () => inWorld(async (tx, w) => {
    const [open, closed] = [await oldNote(tx, w), await oldNote(tx, w, `${Y}-03-10`)];
    await closeFixtureYear(tx, w.oldBook.fyId);
    await assertUndoRestores(script(open, closed), { now: NOW, decisions: { [closed.key]: 'split-today' } }, tx, () => documents(tx, w));
    // The numbers stay taken: the new notes are cancelled, not deleted.
    const cancelled = await tx.deliveryOrder.findMany({ where: { partyId: w.customer.id, status: 'Cancelled' }, include: { items: true } });
    expect(cancelled.map((n) => [n.items.length, n.cancelledAt])).toEqual([[0, NOW], [0, NOW]]);
    expect(await verdict(tx, open)).toBe('repair partly-billed split|accept');
  }), 180_000);

  it('(f) undo opens a temporary note again that was linked to the new note', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    const { runId } = await repair(tx, note);
    const temporary = await createTemporaryNoteInTx(tx, { date: `${Y}-07-10`, partyId: w.customer.id, items: [{ inventoryItemId: w.bekatul.id, quantity: 5 }] }, w.userId);
    await linkTemporaryNoteToExistingDoInTx(tx, temporary.id, (await splitOf(tx, note)).id);
    await runRepairInTx(script(note), { mode: 'undo', now: NOW, runId }, tx);
    expect(await getTemporaryNote(tx, temporary.id)).toMatchObject({ status: 'Open', deliveryOrderId: null, linkedAt: null });
  }), 180_000);

  it('(f) undo of an accept takes the decision back', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    const { runId } = await repair(tx, note, { [note.key]: 'accept' });
    expect((await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT)).has(note.key)).toBe(true);
    await runRepairInTx(script(note), { mode: 'undo', now: NOW, runId }, tx);
    expect((await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT)).has(note.key)).toBe(false);
    expect(await verdict(tx, note)).toBe('repair partly-billed split|accept');
  }), 180_000);

  it('(f) undo is refused once the new note is billed, its year is closed, or the inventory was aligned', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    const { runId } = await repair(tx, note);
    const undo = () => runRepairInTx(script(note), { mode: 'undo', now: NOW, runId }, tx);
    const invoice = await bill(tx, w, await splitOf(tx, note), `${Y}-07-20`);
    await expect(undo()).rejects.toThrow(`changed-since-repair: ${note.key}`);
    await cancelSalesInvoiceInTx(tx, invoice.id, { cancelledById: w.userId, cancelReason: 'uji' });

    await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: true } });
    await expect(undo()).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: false } });

    await tx.auditLog.create({ data: { userId: w.userId, action: REPAIR_RUN, entityType: REPAIR_RUN_ENTITY, entityId: 'run-uji', via: 'repair', viaMeta: { script: INVENTORY_ALIGN_SCRIPT } } });
    await expect(undo()).rejects.toThrow(`undo the later run of ${INVENTORY_ALIGN_SCRIPT} first`);
    expect((await splitOf(tx, note)).status).toBe('Submitted');
  }), 180_000);

  it('(h) a decision changed after the second dry run is refused', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    const approved = await decide(tx, note, { [note.key]: 'accept' });
    await expect(runRepairInTx(script(note), { mode: 'apply', now: NOW, approved, decisions: { [note.key]: 'split' } }, tx)).rejects.toThrow('the decisions differ from those of the dry run');
    expect(await tx.deliveryOrder.count({ where: { partyId: w.customer.id } })).toBe(1);
  }), 180_000);

  it('(i) notes whose cost the ledger no longer holds wait for a decision', () => inWorld(async (tx, w) => {
    const [one, two] = [await oldNote(tx, w), await oldNote(tx, w, `${Y}-07-11`)];
    // Splitting both would take the account below its value book.
    await postCogsByHand(tx, w);
    const { plan } = await runRepairInTx(script(one, two), { mode: 'dry-run', now: NOW }, tx);
    expect(plan.rows.map((r) => [r.cls, r.cause, r.choices?.[0]])).toEqual([['review', 'ledger-short', 'skip'], ['review', 'ledger-short', 'skip']]);
    expect(plan.rows[0].detail.inventory_gap).toMatch(/ 20000\.00$/);
    expect(plan.rows[0].detail.inventory_gap_if_split).toMatch(/ 0\.00$/);

    const approved = await runRepairInTx(script(one, two), { mode: 'dry-run', now: NOW, decisions: { [two.key]: 'split' } }, tx);
    const run = await runRepairInTx(script(one, two), { mode: 'apply', now: NOW, approved }, tx);
    expect(run.outcomes).toEqual([{ key: two.key, status: 'applied' }]);
    expect((await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT)).get(one.key)?.decision).toBe('skip');
    expect(await gap(tx, w)).toEqual({ difference: '0.00', doUninvoiced: UNBILLED, doLeftOut: UNBILLED });
  }), 180_000);

  it('(i) the cost of a closed-year note does not hide an open note whose COGS was posted by hand', () => inWorld(async (tx, w) => {
    const [open, closed] = [await oldNote(tx, w), await oldNote(tx, w, `${Y}-03-10`)];
    await postCogsByHand(tx, w);
    await closeFixtureYear(tx, w.oldBook.fyId);
    const { plan, corrections } = await runRepairInTx(script(open, closed), { mode: 'dry-run', now: NOW }, tx);
    const rowFor = (n: OldNote) => plan.rows.find((r) => r.key === n.key);
    expect(rowFor(open)).toMatchObject({ cls: 'review', cause: 'ledger-short', choices: ['skip', 'split', 'accept'] });
    expect(rowFor(closed)).toMatchObject({ cls: 'closed-year', cause: 'ledger-short', choices: ['accept', 'split-today'] });
    expect(rowFor(closed)?.detail.note).toContain('may be posted already');
    expect(corrections).toEqual([]);
  }), 180_000);

  it('(i) nor does a note accepted by an earlier run', () => inWorld(async (tx, w) => {
    const [one, two] = [await oldNote(tx, w), await oldNote(tx, w, `${Y}-07-11`)];
    await postCogsByHand(tx, w);
    const both = script(one, two);
    const approved = await runRepairInTx(both, { mode: 'dry-run', now: NOW, decisions: { [one.key]: 'accept' } }, tx);
    await runRepairInTx(both, { mode: 'apply', now: NOW, approved }, tx);
    const { plan } = await runRepairInTx(both, { mode: 'dry-run', now: NOW }, tx);
    expect(plan.rows.find((r) => r.key === one.key)?.cause).toBe('accepted');
    expect(plan.rows.find((r) => r.key === two.key)).toMatchObject({ cls: 'review', cause: 'ledger-short', choices: ['skip', 'split', 'accept'] });
  }), 180_000);

  it('the effective CSV shows the gap each decision leaves, and only a split changes it', () => inWorld(async (tx, w) => {
    const [split, accepted] = [await oldNote(tx, w), await oldNote(tx, w, `${Y}-07-11`)];
    const both = script(split, accepted);
    const approved = await runRepairInTx(both, { mode: 'dry-run', now: NOW, decisions: { [accepted.key]: 'accept' } }, tx);
    const impactOf = (n: OldNote) => approved.effective.find((e) => e.item.row.key === n.key)?.impact?.map((i) => [i.role, i.key, i.before.toFixed(2), i.after.toFixed(2)]);
    expect(impactOf(split)).toEqual([['Inventory vs GL', w.accounts.inventory.id, '40000.00', '20000.00']]);
    expect(impactOf(accepted)).toEqual([['Inventory vs GL', w.accounts.inventory.id, '40000.00', '40000.00']]);
    await runRepairInTx(both, { mode: 'apply', now: NOW, approved }, tx);
    expect(await gap(tx, w)).toEqual({ difference: UNBILLED, doUninvoiced: UNBILLED, doLeftOut: UNBILLED });
  }), 180_000);

  it('an invoice line typed by hand under another name is looked at before a split', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    await freeLine(tx, note, 'Dedak halus', w.accounts.cogs.id);
    expect(await verdict(tx, note)).toBe('review free-invoice-line skip|split|accept');
    expect((await rowOf(tx, note)).detail.invoice_lines_without_note).toBe('Dedak halus 5 kg 0.00');
  }), 180_000);

  it('a note made from its invoice is left alone', () => inWorld(async (tx, w) => {
    const { invoiceId, deliveryOrderId } = await legacyDirectSaleWithNote(tx, w, { day: `${Y}-07-10`, qty: 5, rate: 0 });
    await tx.salesInvoiceItem.updateMany({ where: { salesInvoiceId: invoiceId }, data: { deliveryOrderItemId: null } });
    const { plan } = await runRepairInTx(deliveryOrderSplitScript({ deliveryOrderIds: [deliveryOrderId] }), { mode: 'dry-run', now: NOW }, tx);
    expect(plan.rows.map((r) => [r.cls, r.cause, r.choices])).toEqual([['handled-elsewhere', 'from-invoice', undefined]]);
  }), 180_000);

  it.each<[string, (tx: Tx, n: OldNote, w: World) => Promise<unknown>]>([
    ['no-line-billed', (tx, n) => tx.salesInvoiceItem.updateMany({ where: { salesInvoiceId: n.invoiceId }, data: { deliveryOrderItemId: null } })],
    ['billed-without-link', (tx, n, w) => tx.salesInvoiceItem.create({ data: {
      salesInvoiceId: n.invoiceId, inventoryItemId: w.bekatul.id, itemName: 'Bekatul', quantity: 5, unit: 'kg', rate: 0, amount: 0, accountId: w.accounts.cogs.id,
    } })],
    // Typed without an item, under the name of the item master: the only unlinked goods line an invoice still takes.
    ['billed-without-link', (tx, n, w) => freeLine(tx, n, w.bekatul.name, w.accounts.cogs.id)],
    ['no-movement', (tx, n) => tx.deliveryOrderItem.update({ where: { id: n.unbilledLineId }, data: { stockMovementId: null } })],
    ['movement-journal', async (tx, n, w) => {
      const { id } = await legacyJournal(tx, w.book, { day: `${Y}-07-10`, lines: [{ accountId: w.accounts.cogs.id, debit: UNBILLED }, { accountId: w.accounts.inventory.id, credit: UNBILLED }] });
      await tx.stockMovement.update({ where: { id: n.unbilledMovementId }, data: { journalEntryId: id } });
    }],
  ])('%s: skipped unless the accountant writes otherwise', (cause, spoil) => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w);
    await spoil(tx, note, w);
    expect(await verdict(tx, note)).toBe(`review ${cause} skip|accept`);
    const before = await documents(tx, w);
    expect((await repair(tx, note)).outcomes).toEqual([]);
    expect(await documents(tx, w)).toEqual(before);
  }), 180_000);
});
