/**
 * The cost of old notes in the year of their delivery (step 12, lane L11; numbers 13, 24, 26). Years 2650 (closed,
 * past its deadline), 2651 (the transition year) and 2652 (the run, 20 January). Old rows are raw SQL as v4.2.5
 * left them, in a transaction that is rolled back; every script is the real one, limited to the fixture's account.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { cancelledPiRevisionsScript } from '../../scripts/repair/e11-cancelled-pi-revisions';
import { cogsQueueLegacyScript } from '../../scripts/repair/e11-cogs-queue-legacy';
import { deliveryOrderSplitScript } from '../../scripts/repair/e11-delivery-order-split';
import { inventoryGlAlignScript } from '../../scripts/repair/e11-inventory-gl-align';
import { deliveryCostTransitionScript } from '../../scripts/repair/e12-delivery-cost-transition';
import { findInventoryGlAuditRows } from '../../services/inventory/inventoryGlAudit';
import { listRepairRuns } from '../../services/repair/repairRunHistory';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { closeFixtureYear, insertRow, legacyCogsQueue, legacyJournal } from '../helpers/repairFixture';
import { assertClosedYearUntouched, assertDryRunWritesNothing, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions } from '../helpers/repairRun';
import { legacyDirectSaleWithNote } from '../helpers/salesFlowFixture';
import {
  bookOn, cancelOldBill, cancelOldNote, COST, costJournalsOf, inTransitionWorld, inventoryGap, oldBill, oldBillOfNotes, oldNote, repair, trueUpOfEdit, type TransitionWorld,
} from '../helpers/transitionFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2651;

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

const inWorld = (fn: (tx: Tx, w: TransitionWorld) => Promise<void>) => inTransitionWorld(prisma, state, Y, fn);
const transition = (w: TransitionWorld) => deliveryCostTransitionScript({ accountIds: [w.accounts.inventory.id] });
const split = (tx: Tx, w: TransitionWorld) => tx.deliveryOrder.findMany({ where: { partyId: w.customer.id }, select: { id: true } })
  .then((notes) => deliveryOrderSplitScript({ deliveryOrderIds: notes.map((n) => n.id) }));
const align = (w: TransitionWorld) => inventoryGlAlignScript({ accountIds: [w.accounts.inventory.id] });
const queue = (w: TransitionWorld) => cogsQueueLegacyScript({ itemIds: [w.item.id] });

const stamp = async (tx: Tx, id: string) => {
  const note = await tx.deliveryOrder.findUniqueOrThrow({ where: { id }, include: { cogsJournal: { select: { status: true } } } });
  return `${note.costPostedBy} ${note.cogsJournal?.status ?? '-'} ${note.billingStatus}`;
};
/** Status and amount of the Invoice's own cost journals. */
const invoiceCost = async (tx: Tx, number: string) => (await tx.journalEntry.findMany({ where: { entryNumber: { startsWith: `JV-COGS-${number}` } }, include: { items: true }, orderBy: { entryNumber: 'asc' } }))
  .map((j) => `${j.status} ${j.items.reduce((sum, i) => sum + Number(i.debit), 0)}`);
const accrualFrom = async (tx: Tx) => (await tx.companySettings.findFirstOrThrow({ where: { slug: 'default' } })).deliveryAccrualFrom?.toISOString().slice(0, 10) ?? null;
/** All scripts of the runbook, in its order; the queue twice. `decisions` are those of the split. */
async function runAll(tx: Tx, w: TransitionWorld, decisions?: Decisions) {
  const revisions = cancelledPiRevisionsScript({ journalIds: [] });
  const own = (script: Parameters<typeof repair>[1], decided?: Decisions) => repair(tx, script, w.now, decided);
  await own(queue(w));
  await own(revisions);
  await own(queue(w));
  await own(await split(tx, w), decisions);
  const posted = await own(transition(w));
  const aligned = await own(align(w));
  return { posted, aligned };
}

d('e12-delivery-cost-transition', () => {
  it('the runbook, twice: one cost journal per note in the year of its delivery day, and ledger = value book at the end of the transition year without a baseline', () => inWorld(async (tx, w) => {
    const { P, T, N } = w;
    const endOfT = `${T}-12-31`;
    const closedYearWaiting = await oldNote(tx, w, `${P}-11-20`, 7);
    const closedYearPartly = await oldNote(tx, w, `${P}-12-05`, 10, 3);
    await oldBill(tx, w, `${P}-12-06`, closedYearPartly.id, [closedYearPartly.lines[0].id]);
    const closedYearSplit = await oldNote(tx, w, `${P}-12-15`, 10, 4);
    await oldBill(tx, w, `${P}-12-16`, closedYearSplit.id, [closedYearSplit.lines[0].id]);
    await closeFixtureYear(tx, w.prevFyId);

    const beforeStart = await oldNote(tx, w, `${T}-02-10`, 6);
    await insertRow(tx, 'stock_movements', {
      movement_number: `SM-VB-${w.item.id.slice(0, 8)}`, date: `${T}-07-01`, item_id: w.item.id, movement_type: 'Revaluation', quantity: 0, reference_type: 'ValuationBaseline',
      fiscal_year_id: w.fyId, created_by_id: w.userId, updated_at: 'now',
    });
    const waiting = await oldNote(tx, w, `${T}-08-10`, 10);
    const edited = await oldNote(tx, w, `${T}-08-11`, 5);
    await trueUpOfEdit(tx, w, edited, `${T}-08-12`, 100);
    const cancelled = await oldNote(tx, w, `${T}-08-15`, 9);
    await cancelOldNote(tx, w, cancelled.id, 9);
    const billed = await oldNote(tx, w, `${T}-09-01`, 20);
    await oldBill(tx, w, `${T}-09-05`, billed.id);
    const accepted = await oldNote(tx, w, `${T}-09-10`, 10, 2);
    const acceptedBill = await oldBill(tx, w, `${T}-09-11`, accepted.id, [accepted.lines[0].id]);
    const splitInYear = await oldNote(tx, w, `${T}-09-12`, 10, 8);
    await oldBill(tx, w, `${T}-09-13`, splitInYear.id, [splitInYear.lines[0].id]);
    const direct = await legacyDirectSaleWithNote(tx, w, { day: `${T}-10-01`, qty: 5, rate: 2000 });
    const { valueDelta } = await tx.stockMovement.findUniqueOrThrow({ where: { id: direct.movementId } });
    await legacyJournal(tx, bookOn(w, `${T}-10-01`), {
      day: `${T}-10-01`, lines: [{ accountId: w.sales.cogs, debit: valueDelta.negated().toFixed(2) }, { accountId: w.sales.inventory, credit: valueDelta.negated().toFixed(2) }],
    });
    const { queueId } = await legacyCogsQueue(tx, bookOn(w, `${T}-10-10`), { partyId: w.customer.id, day: `${T}-10-10`, itemId: w.item.id, revenueAccountId: w.sales.revenue, qty: 5, costAtSale: 900 });

    const billedLater = await oldNote(tx, w, `${T}-12-28`, 11);
    const laterInvoice = await oldBill(tx, w, `${N}-01-08`, billedLater.id);
    const [bothOld, bothNew] = [await oldNote(tx, w, `${T}-12-29`, 12), await oldNote(tx, w, `${N}-01-03`, 13)];
    const bothInvoice = await oldBillOfNotes(tx, w, `${N}-01-10`, [bothOld, bothNew]);
    const nextWaiting = await oldNote(tx, w, `${N}-01-05`, 14);
    const nextBilled = await oldNote(tx, w, `${N}-01-06`, 15);
    const nextInvoice = await oldBill(tx, w, `${N}-01-07`, nextBilled.id);

    const decisions: Decisions = { [`DO-${accepted.id}`]: 'accept', [`DO-${closedYearSplit.id}`]: 'split-today' };
    const { posted } = await assertClosedYearUntouched(tx, [w.prevFyId], () => runAll(tx, w, decisions));

    const cost = async (id: string) => costJournalsOf(tx, id);
    const { cogs, inventory } = w.sales;
    const journal = (day: string, qty: number, contra = cogs) => [{ day, fyId: bookOn(w, day).fyId, lines: { [contra]: qty * COST, [inventory]: -qty * COST } }];
    const restOf = async (lineId: string) => (await tx.deliveryOrderItem.findUniqueOrThrow({ where: { id: lineId } })).deliveryOrderId;
    expect(await cost(closedYearWaiting.id)).toEqual(journal(endOfT, 7, w.retained));
    expect(await cost(closedYearPartly.id)).toEqual(journal(endOfT, 3, w.retained));
    expect(await cost(await restOf(closedYearSplit.lines[1].id))).toEqual(journal(endOfT, 4, w.retained));
    expect(await cost(beforeStart.id)).toEqual(journal(endOfT, 6));
    expect(await cost(waiting.id)).toEqual(journal(endOfT, 10));
    expect(await cost(edited.id)).toEqual(journal(endOfT, 5));
    expect(await cost(accepted.id)).toEqual(journal(endOfT, 2));
    expect(await cost(await restOf(splitInYear.lines[1].id))).toEqual(journal(endOfT, 8));
    expect(await cost(billedLater.id)).toEqual(journal(endOfT, 11));
    expect(await cost(bothOld.id)).toEqual(journal(endOfT, 12));
    expect(await cost(bothNew.id)).toEqual(journal(`${N}-01-03`, 13));
    expect(await cost(nextWaiting.id)).toEqual(journal(`${N}-01-05`, 14));
    for (const id of [cancelled.id, billed.id, splitInYear.id, closedYearSplit.id, direct.deliveryOrderId, nextBilled.id]) expect(await cost(id), id).toEqual([]);

    expect(await invoiceCost(tx, laterInvoice.number)).toEqual(['Cancelled 11000']);
    expect(await invoiceCost(tx, bothInvoice.number)).toEqual(['Cancelled 12000', 'Cancelled 13000']);
    expect(await invoiceCost(tx, nextInvoice.number)).toEqual(['Submitted 15000']);
    expect(await stamp(tx, billedLater.id)).toBe('TRANSITION Submitted Billed');
    expect(await stamp(tx, accepted.id)).toBe('INVOICE Submitted Partial');
    // The old Invoice's cost journal and the note's own for the rest match their movements together.
    const audit = (await findInventoryGlAuditRows(tx)).filter((f) => f.class === 'B' && [accepted.number, acceptedBill.number].some((n) => f.reference.includes(n)));
    expect(audit.map((f) => `${f.kind} ${f.reference} ${f.amount.toFixed(2)}`)).toEqual([]);
    expect((await tx.cogsBackfillQueue.findUniqueOrThrow({ where: { id: queueId } })).status).toBe('Settled');
    expect(await accrualFrom(tx)).toBe(`${T}-12-01`);
    expect(posted.rows.find((r) => r.key === `DO-${closedYearWaiting.id}`)).toMatchObject({ originClosed: true, amount: expect.objectContaining({}) });
    // The run list counts plan rows: the transition year every applied row records is no row of its own (screen check M3).
    const [run] = (await listRepairRuns(tx, { skip: 0, take: 50 })).data.filter((r) => r.runId === posted.runId);
    expect(run.applied).toBe(posted.effective.length);

    const even = { difference: 0, doUninvoiced: 0, doLeftOut: 0, glMinusBook: 0 };
    expect(await inventoryGap(tx, w, `${N}-01-01`)).toEqual(even);
    expect(await inventoryGap(tx, w)).toEqual(even);

    const journals = () => tx.journalEntry.count();
    const before = await journals();
    const again = await runAll(tx, w);
    expect([again.posted.rows.filter((r) => r.cls === 'repair'), again.aligned.rows, await journals()]).toEqual([[], [], before]);
  }), 180_000);

  it('only default decisions, twice: a value baseline above the ledger does not hold the split back, and the second run writes nothing', () => inWorld(async (tx, w) => {
    const { T, N } = w;
    const partly = await oldNote(tx, w, `${T}-10-04`, 10, 1);
    await oldBill(tx, w, `${T}-10-04`, partly.id, [partly.lines[0].id]);
    // The release set the value book 1.134,20 above the ledger, without a journal (as on the v4.2.5 copy).
    await insertRow(tx, 'stock_movements', {
      movement_number: `SM-VB-${w.item.id.slice(0, 8)}`, date: `${T}-01-01`, item_id: w.item.id, movement_type: 'Revaluation', quantity: 0, value_delta: 1134.2,
      reference_type: 'ValuationBaseline', fiscal_year_id: w.fyId, created_by_id: w.userId, updated_at: 'now',
    });
    await tx.$executeRaw`UPDATE inventory_items SET stock_value = stock_value + 1134.2, average_cost = (stock_value + 1134.2) / current_stock WHERE id = ${w.item.id}`;

    const first = await runAll(tx, w);
    const rest = (await tx.deliveryOrderItem.findUniqueOrThrow({ where: { id: partly.lines[1].id } })).deliveryOrderId;
    expect(rest).not.toBe(partly.id);
    expect(await costJournalsOf(tx, rest)).toEqual([{ day: `${T}-12-31`, fyId: w.fyId, lines: { [w.sales.cogs]: COST, [w.sales.inventory]: -COST } }]);
    expect(first.aligned.rows.map((r) => [r.cause, r.amount?.toFixed(2), r.detail.posting_day])).toEqual([['unexplained-before', '-1134.20', `${T}-12-31`]]);
    expect(await inventoryGap(tx, w, `${N}-01-01`)).toEqual({ difference: 0, doUninvoiced: 0, doLeftOut: 0, glMinusBook: 0 });

    const journals = await tx.journalEntry.count();
    const again = await runAll(tx, w);
    expect([again.posted.rows.filter((r) => r.cls === 'repair'), again.aligned.rows, await tx.journalEntry.count()]).toEqual([[], [], journals]);
  }), 180_000);

  it('a waiting note and a real difference stay in their own columns, today and at a past date', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w, `${w.T}-03-10`, 10);
    const partly = await oldNote(tx, w, `${w.T}-03-11`, 10, 4);
    await oldBill(tx, w, `${w.T}-03-20`, partly.id, [partly.lines[0].id]);
    const lines = [{ accountId: w.sales.inventory, debit: 777 }, { accountId: w.accounts.receiptOffset.id, credit: 777 }];
    await legacyJournal(tx, bookOn(w, `${w.T}-04-01`), { day: `${w.T}-04-01`, lines });
    const planted = { difference: 777, doUninvoiced: 10_000, doLeftOut: 4000 };
    expect(await inventoryGap(tx, w)).toMatchObject(planted);
    expect(await inventoryGap(tx, w, `${w.T}-05-01`)).toMatchObject(planted);
    // Before the Invoice of the second note, all of it waited; before the journal there was no difference.
    expect(await inventoryGap(tx, w, `${w.T}-03-15`)).toEqual({ difference: 0, doUninvoiced: 24_000, doLeftOut: 0, glMinusBook: 24_000 });

    await repair(tx, await split(tx, w), w.now, { [`DO-${partly.id}`]: 'accept' });
    await repair(tx, transition(w), w.now, { [`DO-${note.id}`]: 'skip' });
    expect(await inventoryGap(tx, w)).toMatchObject({ difference: 777, doUninvoiced: 10_000, doLeftOut: 0 });
    expect(await inventoryGap(tx, w, `${w.T}-05-01`)).toMatchObject(planted);
  }), 180_000);

  it('a line only a cancelled Invoice billed is unbilled: the split asks about it and the transition posts its cost', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w, `${w.T}-03-11`, 10, 4);
    await cancelOldBill(tx, await oldBill(tx, w, `${w.T}-03-12`, note.id), note.id);
    await oldBill(tx, w, `${w.T}-03-20`, note.id, [note.lines[0].id]);
    expect(await inventoryGap(tx, w)).toMatchObject({ difference: 0, doUninvoiced: 0, doLeftOut: 4000 });

    await runAll(tx, w, { [`DO-${note.id}`]: 'accept' });
    const { cogs, inventory } = w.sales;
    expect(await costJournalsOf(tx, note.id)).toEqual([{ day: `${w.T}-12-31`, fyId: w.fyId, lines: { [cogs]: 4000, [inventory]: -4000 } }]);
    expect(await inventoryGap(tx, w, `${w.N}-01-01`)).toEqual({ difference: 0, doUninvoiced: 0, doLeftOut: 0, glMinusBook: 0 });
  }), 180_000);

  it('keeps its transition year whatever the setting says or when it runs again, and shows a setting it did not make', () => inWorld(async (tx, w) => {
    const { T, N } = w;
    const { name: fy } = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } });
    const waiting = await oldNote(tx, w, `${T}-03-10`, 10);
    const late = await oldNote(tx, w, `${T}-12-20`, 5);
    const invoice = await oldBill(tx, w, `${N}-01-08`, late.id);
    const january = await oldNote(tx, w, `${N}-01-05`, 3);
    const setAccrual = (day: string | null) => tx.companySettings.updateMany({ where: { slug: 'default' }, data: { deliveryAccrualFrom: day && new Date(day) } });
    const plan = async (now: Date) => Object.fromEntries((await runRepairInTx(transition(w), { mode: 'dry-run', now, decisions: {} }, tx)).plan.rows
      .map((r) => [r.key, `${r.cls} ${r.cause} ${r.detail.posted_on ?? r.detail.posted ?? r.detail.note} | ${r.detail.transition_year}`]));
    const story = {
      [`DO-${waiting.id}`]: `repair waiting ${T}-12-31 cost account | ${fy}`, [`DO-${january.id}`]: `repair waiting ${N}-01-05 cost account | ${fy}`,
      [`INV-${invoice.id}`]: expect.stringMatching(new RegExp(`^repair cost-in-later-year .*${T}-12-31 cost account 5000.00 \\| ${fy}$`)),
    };

    await setAccrual(`${T}-11-01`);
    expect(await plan(w.now)).toEqual({ ...story, 'ACCRUAL-FROM': expect.stringMatching(new RegExp(`^review accrual-start-differs .*${T}-11.*${T}-12.* \\| ${fy}$`)) });
    await setAccrual(`${N}-01-01`);
    expect(await plan(w.now)).toEqual({ ...story, 'ACCRUAL-FROM': expect.stringMatching(new RegExp(`^review accrual-start-differs .*${T}-12 is not accrued.* \\| ${fy}$`)) });

    await setAccrual(null);
    await repair(tx, transition(w), w.now, { 'ACCRUAL-FROM': 'skip', [`DO-${waiting.id}`]: 'skip', [`DO-${january.id}`]: 'skip', [`INV-${invoice.id}`]: 'skip' });
    // In the last month of the next year: still the same transition year; its deadline is over, so the old note goes to retained earnings.
    expect(await plan(new Date(`${N}-12-20T03:00:00Z`))).toMatchObject({
      [`DO-${waiting.id}`]: `repair waiting ${N}-12-20 retained earnings | ${fy}`, [`DO-${january.id}`]: `repair waiting ${N}-01-05 cost account | ${fy}`,
    });
  }), 180_000);

  it('previews every journal; dry runs write nothing; the undo puts notes, Invoice cost and setting back', () => inWorld(async (tx, w) => {
    await closeFixtureYear(tx, w.prevFyId);
    const waiting = await oldNote(tx, w, `${w.T}-03-10`, 10);
    const partly = await oldNote(tx, w, `${w.T}-03-11`, 10, 4);
    await oldBill(tx, w, `${w.T}-03-20`, partly.id, [partly.lines[0].id]);
    const [late, own] = [await oldNote(tx, w, `${w.T}-12-20`, 5), await oldNote(tx, w, `${w.N}-01-02`, 6)];
    const invoice = await oldBillOfNotes(tx, w, `${w.N}-01-09`, [late, own]);
    await repair(tx, await split(tx, w), w.now, { [`DO-${partly.id}`]: 'accept' });

    const { effective } = await assertDryRunWritesNothing(transition(w), { now: w.now, decisions: {} }, tx);
    const lines = effective.flatMap((e) => e.lines.map((l) => `${e.item.row.key.slice(0, 3)} ${l.rootType} ${l.debit.minus(l.credit).toNumber()}`)).sort();
    expect(lines).toEqual([
      'DO- ASSET -10000', 'DO- ASSET -4000', 'DO- EXPENSE 10000', 'DO- EXPENSE 4000',
      'INV ASSET -5000', 'INV ASSET -6000', 'INV ASSET 5000', 'INV ASSET 6000', 'INV EXPENSE -5000', 'INV EXPENSE -6000', 'INV EXPENSE 5000', 'INV EXPENSE 6000',
    ]);

    const active = async () => (await tx.journalEntry.findMany({ where: { status: 'Submitted', items: { some: { accountId: w.sales.cogs } } }, include: { items: { orderBy: { accountId: 'asc' } } } }))
      .map((j) => `${j.date.toISOString().slice(0, 10)} ${j.items.map((i) => i.debit.minus(i.credit).toFixed(2)).join('/')}`).sort();
    const ids = [waiting.id, partly.id, late.id, own.id];
    const costPostedBy = async () => (await tx.deliveryOrder.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })).map((n) => [n.id, n.costPostedBy, n.cogsJournalId === null, n.billingStatus]);
    const snapshot = async () => ({ active: await active(), notes: await costPostedBy(), accrual: await accrualFrom(tx), gap: await inventoryGap(tx, w) });
    await assertUndoRestores(transition(w), { now: w.now, decisions: {} }, tx, snapshot);
    expect(await invoiceCost(tx, invoice.number)).toEqual(['Cancelled 5000', 'Cancelled 6000', 'Submitted 6000', 'Submitted 5000']);

    await repair(tx, transition(w), w.now);
    expect(await inventoryGap(tx, w)).toEqual({ difference: 0, doUninvoiced: 0, doLeftOut: 0, glMinusBook: 0 });
    await assertRepairIdempotent(transition(w), { now: w.now, decisions: {} }, tx);
  }), 180_000);

  it('the undo is refused for a note billed since', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w, `${w.T}-03-10`, 10);
    const { runId } = await repair(tx, transition(w), w.now);
    await submitSalesInvoiceInTx(tx, {
      date: `${w.N}-01-15`, partyId: w.customer.id,
      items: [{ itemName: w.item.name, itemType: 'product', inventoryItemId: w.item.id, deliveryOrderItemId: note.lines[0].id, quantity: 10, unit: 'kg', rate: 2000 }],
    }, w.userId);
    await expect(runRepairInTx(transition(w), { mode: 'undo', now: w.now, runId }, tx)).rejects.toThrow(`changed-since-repair: DO-${note.id}`);
  }), 180_000);

  it('waits for the split, and the align waits for it', () => inWorld(async (tx, w) => {
    const partly = await oldNote(tx, w, `${w.T}-03-11`, 10, 4);
    await oldBill(tx, w, `${w.T}-03-20`, partly.id, [partly.lines[0].id]);
    const blockers = async (script: Parameters<typeof repair>[1]) => (await runRepairInTx(script, { mode: 'dry-run', now: w.now, decisions: {} }, tx)).blockers;
    expect(await blockers(transition(w))).toEqual([expect.stringContaining('run e11-delivery-order-split first')]);
    await repair(tx, await split(tx, w), w.now);
    expect(await blockers(transition(w))).toEqual([]);
    expect(await blockers(align(w))).toEqual([expect.stringContaining('run e12-delivery-cost-transition first')]);
    await repair(tx, transition(w), w.now);
    expect(await blockers(align(w))).toEqual([]);
  }), 180_000);

  it('a transition year closed too early must be reopened first; past its deadline its cost goes to retained earnings', () => inWorld(async (tx, w) => {
    const note = await oldNote(tx, w, `${w.T}-03-10`, 10);
    await closeFixtureYear(tx, w.prevFyId);
    await closeFixtureYear(tx, w.fyId);
    const rows = async (now: Date) => (await runRepairInTx(transition(w), { mode: 'dry-run', now, decisions: {} }, tx)).plan.rows.map((r) => [r.key, r.cls, r.cause, r.detail.note]);
    expect(await rows(w.now)).toEqual([
      ['ACCRUAL-FROM', 'review', 'no-open-day', expect.stringContaining('CORRECTION_REOPEN_FIRST')], [`DO-${note.id}`, 'review', 'no-open-day', expect.stringContaining('CORRECTION_REOPEN_FIRST')],
    ]);
    const inMay = new Date(`${w.N}-05-10T03:00:00Z`);
    await repair(tx, transition(w), inMay, { 'ACCRUAL-FROM': 'skip' });
    expect(await costJournalsOf(tx, note.id)).toEqual([{ day: `${w.N}-05-10`, fyId: w.nextFyId, lines: { [w.retained]: 10_000, [w.sales.inventory]: -10_000 } }]);
  }), 180_000);

  it('leaves an Invoice alone that took goods out itself or whose rest was skipped, and lists released notes and consigned goods', () => inWorld(async (tx, w) => {
    const partly = await oldNote(tx, w, `${w.T}-12-20`, 10, 4);
    const skipped = await oldBill(tx, w, `${w.N}-01-08`, partly.id, [partly.lines[0].id]);
    const mixed = await oldNote(tx, w, `${w.T}-12-21`, 5);
    const ownGoods = await oldBill(tx, w, `${w.N}-01-09`, mixed.id);
    await insertRow(tx, 'stock_movements', {
      movement_number: `SM-OWN-${mixed.id.slice(0, 8)}`, date: `${w.N}-01-09`, item_id: w.item.id, warehouse_id: w.warehouseA.id, movement_type: 'Out', quantity: 1, unit_cost: COST, total_value: COST,
      value_delta: -COST, reference_type: 'SalesInvoice', reference_id: ownGoods.id, fiscal_year_id: w.nextFyId!, created_by_id: w.userId, updated_at: 'now',
    });
    await tx.$executeRaw`UPDATE inventory_items SET current_stock = current_stock - 1, stock_value = stock_value - ${COST} WHERE id = ${w.item.id}`;
    await tx.$executeRaw`UPDATE inventory_stocks SET current_stock = current_stock - 1 WHERE item_id = ${w.item.id} AND warehouse_id = ${w.warehouseA.id}`;
    const released = await oldNote(tx, w, `${w.T}-06-01`, 3);
    await cancelOldNote(tx, w, released.id, 3);
    await tx.$executeRaw`UPDATE delivery_orders SET status = 'Submitted', cost_posted_by = 'ZERO', billing_status = 'NotBillable' WHERE id = ${released.id}`;
    const receipt = await tx.goodsReceipt.findFirstOrThrow({ where: { partyId: w.supplier.id } });
    await tx.goodsReceipt.update({ where: { id: receipt.id }, data: { isCustomerOwned: true } });

    await repair(tx, await split(tx, w), w.now, { [`DO-${partly.id}`]: 'skip' });
    const { plan } = await runRepairInTx(transition(w), { mode: 'dry-run', now: w.now, decisions: {} }, tx);
    expect(Object.fromEntries(plan.rows.map((r) => [r.key, `${r.cls} ${r.cause} ${r.choices ?? '-'}`]))).toEqual({
      'ACCRUAL-FROM': 'repair accrual-not-started -', [`INV-${skipped.id}`]: 'review rest-not-accepted -', [`INV-${ownGoods.id}`]: 'review invoice-own-goods -',
      [`DO-${released.id}`]: 'review released-by-invoice-cancel -', [`ITEM-${w.item.id}`]: 'review consigned-on-own-item -',
    });
    expect(plan.rows.find((r) => r.key.startsWith('ITEM-'))?.detail.received).toContain(receipt.sttNumber);
  }), 180_000);
});
