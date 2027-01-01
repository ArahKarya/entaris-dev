/**
 * Closing the rest of a Surat Jalan and reopening it (step 12, lane L6; plan section 1.3 point 4 and its
 * examples). Rollback transaction, fiscal years 2698 and 2699, 40 bags at 90.000 delivered in November:
 * - NOT_CHARGED keeps the VAT due, SHORT gives it back the month after; earlier months never change;
 * - the same while the company has not answered its tax status; no VAT for a WAPU Customer;
 * - reopened in the open month of the closing: its VAT journal is voided; in a later month or locked: the
 *   opposite on the reopening day, so no ended month changes; a rest closed in December and reopened in February is not accrued in between;
 * - days, quantities and reasons that are refused; the approval queue closes exactly what it showed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, inSavepoint, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import approvalsRouter from '../../routes/approvals';
import deliveryOrdersRouter from '../../routes/deliveryOrders';
import { closeDeliveryRestInTx, reopenDeliveryRestInTx, type CloseRestInput } from '../../services/deliveryClose';
import { decideApproval } from '../../services/approvalDecision';
import { setNotePricesInTx } from '../../services/deliveryPrices';
import { runMonthAccrual } from '../../services/revenueAccrual';
import { setPeriodLockInTx } from '../../services/periodLock';
import { createCapUser } from '../helpers/rbacFixture';
import { activePairs, expectNothingUnbilled, inAccrualWorld, monthFigures, pricedNote, setToday, type AccrualWorld } from '../helpers/accrualWorld';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2698;
const [NOV, DEC, JAN, FEB] = [`${Y}-11`, `${Y}-12`, `${Y + 1}-01`, `${Y + 1}-02`];
const REASON = 'kesepakatan dengan Customer';

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

type Note = Awaited<ReturnType<typeof pricedNote>>;
const inWorld = (fn: (tx: Tx, w: AccrualWorld, note: Note) => Promise<void>, opts: Parameters<typeof inAccrualWorld>[4] & { price?: number | null } = {}) =>
  inAccrualWorld(prisma, state, Y, async (tx, w) => fn(tx, w, await pricedNote(tx, w, `${NOV}-20`, 40, opts.price === undefined ? 90_000 : opts.price)), { today: `${DEC}-10`, ...opts });
const close = (tx: Tx, w: AccrualWorld, note: Note, over: Partial<CloseRestInput> = {}) =>
  closeDeliveryRestInTx(tx, { deliveryOrderId: note.id, kind: 'NOT_CHARGED', reason: REASON, day: `${DEC}-10`, ...over }, w.userId);
/** Every month that is over is accrued, as the daily job does. */
async function goTo(tx: Tx, w: AccrualWorld, day: string) {
  setToday(day);
  for (const month of [NOV, DEC, JAN, FEB]) await runMonthAccrual(txPrismaProxy(state), month, { actorId: w.userId });
}
const vat = async (tx: Tx, w: AccrualWorld) => Promise.all([NOV, DEC, JAN, FEB].map(async (m) => (await monthFigures(tx, w, m)).vat));
const revenue = async (tx: Tx, w: AccrualWorld) => Promise.all([NOV, DEC, JAN, FEB].map(async (m) => (await monthFigures(tx, w, m)).revenue));
const billing = async (tx: Tx, note: Note) => (await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).billingStatus;
const lockTo = (tx: Tx, w: AccrualWorld, lockDate: string) => setPeriodLockInTx(tx, { lockDate, userId: w.userId });
const refusal = async (tx: Tx, fn: (tx: Tx) => Promise<unknown>) => inSavepoint(tx, fn).then(() => 'ok', (e: { code?: string; message: string }) => e.code ?? e.message);

d('closing the rest of a Surat Jalan', () => {
  it('not charged: VAT 396.000 stays in November, December 0', () => inWorld(async (tx, w, note) => {
    const { journalId } = await close(tx, w, note);
    const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId! }, include: { items: { orderBy: { debit: 'desc' } } } });
    expect(journal.sourceKey).toBe(`DELIVERY_CLOSE_VAT:${note.id}:1`);
    expect(journal.items.map((l) => [l.accountId, Number(l.debit), Number(l.credit)])).toEqual([[w.accounts.cogs.id, 396_000, 0], [w.taxOutput, 0, 396_000]]);
    await goTo(tx, w, `${Y + 1}-01-05`);
    expect(await vat(tx, w)).toEqual([396_000, 0, 0, 0]);
    expect(await revenue(tx, w)).toEqual([3_600_000, -3_600_000, 0, 0]);
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 3600000 396000`]);
    expect(await billing(tx, note)).toBe('Closed');
    await expectNothingUnbilled(tx, w);
  }));

  it('not charged with an empty tax status: the VAT of the accrual stays due too, and needs a price', () => inWorld(async (tx, w, note) => {
    expect(await refusal(tx, (t) => close(t, w, note))).toBe('DO_PRICE_MISSING');
    await setNotePricesInTx(tx, note.id, [{ deliveryOrderItemId: note.items[0].id, price: 90_000, taxPct: 11 }], w.userId);
    expect((await close(tx, w, note)).journalId).not.toBeNull();
    await goTo(tx, w, `${Y + 1}-01-05`);
    expect(await vat(tx, w)).toEqual([396_000, 0, 0, 0]);
  }, { taxStatus: null, price: null }));

  it('not charged to a WAPU Customer: no VAT was accrued and none stays due', () => inWorld(async (tx, w, note) => {
    await tx.party.update({ where: { id: w.customer.id }, data: { isWapu: true } });
    expect((await close(tx, w, note)).journalId).toBeNull();
    await goTo(tx, w, `${Y + 1}-01-05`);
    expect(await vat(tx, w)).toEqual([0, 0, 0, 0]);
  }));

  it('short: no journal, December −396.000', () => inWorld(async (tx, w, note) => {
    expect((await close(tx, w, note, { kind: 'SHORT' })).journalId).toBeNull();
    await goTo(tx, w, `${Y + 1}-01-05`);
    expect(await vat(tx, w)).toEqual([396_000, -396_000, 0, 0]);
    expect((await monthFigures(tx, w, DEC)).cogs).toBe(0);
  }));

  it('part of the rest: the other part is accrued on', () => inWorld(async (tx, w, note) => {
    await close(tx, w, note, { kind: 'SHORT', lines: [{ deliveryOrderItemId: note.items[0].id, quantity: 10 }] });
    await goTo(tx, w, `${Y + 1}-01-05`);
    expect(await billing(tx, note)).toBe('Unbilled');
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 3600000 396000`, `${DEC} #1 2700000 297000`]);
  }));

  it('dated back into an accrued month that is open: that month follows', () => inWorld(async (tx, w, note) => {
    setToday(`${Y + 1}-01-05`);
    await goTo(tx, w, `${Y + 1}-01-05`);
    expect(await activePairs(tx, note.id)).toHaveLength(2);
    await close(tx, w, note);
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 3600000 396000`]);
    expect(await vat(tx, w)).toEqual([396_000, 0, 0, 0]);
  }));

  it('reopened in the month of the closing, still open: the VAT journal is voided', () => inWorld(async (tx, w, note) => {
    const { closureId, journalId } = await close(tx, w, note);
    setToday(`${DEC}-20`);
    expect(await reopenDeliveryRestInTx(tx, { closureId, reason: REASON, day: `${DEC}-20` }, w.userId)).toEqual({ closureId, journalId: null });
    expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId! } })).status).toBe('Cancelled');
    await goTo(tx, w, `${Y + 1}-01-05`);
    expect(await vat(tx, w)).toEqual([396_000, 0, -396_000, 0]);
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 3600000 396000`, `${DEC} #1 3600000 396000`]);
    expect(await billing(tx, note)).toBe('Unbilled');
    // Closed again: a number and a journal of its own.
    setToday(`${Y + 1}-01-06`);
    const again = await close(tx, w, note, { day: `${Y + 1}-01-06` });
    expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: again.journalId! } })).sourceKey).toBe(`DELIVERY_CLOSE_VAT:${note.id}:2`);
    expect(await vat(tx, w)).toEqual([396_000, 0, 0, 0]);
  }));

  it('reopened on 5 February with December locked: the opposite in February, January untouched', () => inWorld(async (tx, w, note) => {
    const { closureId, journalId } = await close(tx, w, note);
    await goTo(tx, w, `${Y + 1}-02-05`);
    await lockTo(tx, w, `${DEC}-31`);
    const back = await reopenDeliveryRestInTx(tx, { closureId, reason: REASON, day: `${FEB}-05` }, w.userId);
    const opposite = await tx.journalEntry.findUniqueOrThrow({ where: { id: back.journalId! }, include: { items: { orderBy: { debit: 'desc' } } } });
    expect(opposite.sourceKey).toBe(`DELIVERY_CLOSE_VAT_BACK:${note.id}:1`);
    expect(opposite.items.map((l) => [l.accountId, Number(l.debit)])).toEqual([[w.taxOutput, 396_000], [w.accounts.cogs.id, 0]]);
    expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId! } })).status).toBe('Submitted');
    await goTo(tx, w, `${Y + 1}-03-02`);
    expect(await vat(tx, w)).toEqual([396_000, 0, 0, 0]);
    expect(await revenue(tx, w)).toEqual([3_600_000, -3_600_000, 0, 3_600_000]);
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 3600000 396000`, `${FEB} #1 3600000 396000`]);
  }));

  it.each([[`${JAN}-05`, [3_600_000, -3_600_000, 3_600_000, 0]], [`${FEB}-05`, [3_600_000, -3_600_000, 0, 3_600_000]]] as const)(
    'reopened on %s with December still open: all VAT stays in November', (day, revenues) => inWorld(async (tx, w, note) => {
      const { closureId, journalId } = await close(tx, w, note);
      await goTo(tx, w, day);
      expect((await reopenDeliveryRestInTx(tx, { closureId, reason: REASON, day }, w.userId)).journalId).not.toBeNull();
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId! } })).status).toBe('Submitted');
      await goTo(tx, w, `${Y + 1}-03-02`);
      expect(await vat(tx, w)).toEqual([396_000, 0, 0, 0]);
      expect(await revenue(tx, w)).toEqual(revenues);
      expect(await activePairs(tx, note.id)).toContain(`${FEB} #1 3600000 396000`);
    }),
  );

  it('a company without VAT needs no price and posts nothing', () => inWorld(async (tx, w, note) => {
    expect((await close(tx, w, note)).journalId).toBeNull();
  }, { taxStatus: 'NON_PKP', price: null }));

  it('a PKP company is asked for the price only when the VAT stays due', () => inWorld(async (tx, w, note) => {
    expect(await refusal(tx, (t) => close(t, w, note))).toBe('DO_PRICE_MISSING');
    expect(await refusal(tx, (t) => close(t, w, note, { kind: 'SHORT' }))).toBe('ok');
  }, { price: null }));

  it('refuses a short reason, a wrong day, more than the rest, a locked day and a second reopening', () => inWorld(async (tx, w, note) => {
    const line = note.items[0].id;
    expect(await refusal(tx, (t) => close(t, w, note, { reason: 'singkat' }))).toBe('DO_REST_REASON_REQUIRED');
    expect(await refusal(tx, (t) => close(t, w, note, { day: `${NOV}-19` }))).toBe('DO_REST_DATE_RANGE');
    expect(await refusal(tx, (t) => close(t, w, note, { day: `${DEC}-11` }))).toBe('DO_REST_DATE_RANGE');
    expect(await refusal(tx, (t) => close(t, w, note, { lines: [{ deliveryOrderItemId: line, quantity: 41 }] }))).toBe('DO_REST_NOTHING_OPEN');
    await runMonthAccrual(txPrismaProxy(state), NOV, { actorId: w.userId });
    await lockTo(tx, w, `${NOV}-30`);
    expect(await refusal(tx, (t) => close(t, w, note, { kind: 'SHORT', day: `${NOV}-30` }))).toBe('PERIOD_LOCKED');

    const { closureId } = await close(tx, w, note, { kind: 'SHORT' });
    expect(await refusal(tx, (t) => close(t, w, note))).toBe('DO_REST_NOTHING_OPEN');
    const reopen = (day: string) => refusal(tx, (t) => reopenDeliveryRestInTx(t, { closureId, reason: REASON, day }, w.userId));
    expect(await reopen(`${DEC}-09`)).toBe('DO_REST_DATE_RANGE');
    setToday(`${DEC}-20`);
    await reopenDeliveryRestInTx(tx, { closureId, reason: REASON, day: `${DEC}-20` }, w.userId);
    expect(await reopen(`${DEC}-20`)).toBe('DO_REST_REOPENED');
    expect(await refusal(tx, (t) => close(t, w, note, { day: `${DEC}-15` }))).toBe('DO_REST_DATE_RANGE');
  }));
});

d('routes and approval', () => {
  const post = (path: string, id: string, user: { userId: string; role: string }, body: object) => callRoute(deliveryOrdersRouter, 'post', path, { ...user, params: { id }, body });

  it('a role with approval.bypass closes at once; the detail and the unbilled list show the rest', () => inWorld(async (tx, w, note) => {
    const direct = await createCapUser(tx, ['approval.bypass']);
    const list = () => callRoute(deliveryOrdersRouter, 'get', '/unbilled', { ...direct, query: { partyId: w.customer.id } });
    expect((await list()).body).toMatchObject({ net: '3600000.00', vat: '396000.00', data: [{ id: note.id, deliveryDay: `${NOV}-20`, net: '3600000.00', problem: null }] });
    const detail = await callRoute(deliveryOrdersRouter, 'get', '/:id', { ...direct, params: { id: note.id } });
    expect(detail.body).toMatchObject({ rest: { net: '3600000.00', vat: '396000.00', lines: [{ open: '40', price: '90000.00' }], closures: [] } });

    const closed = await post('/:id/close-remainder', note.id, direct, { kind: 'NOT_CHARGED', reason: REASON });
    expect(closed).toMatchObject({ status: 201, body: { rest: { net: '0.00', lines: [], closures: [{ kind: 'NOT_CHARGED', vat: '396000.00', reopenedDay: null }] } } });
    expect((await list()).body).toMatchObject({ data: [] });
    const body = closed.body as { closureId: string };
    expect((await post('/:id/reopen-remainder', note.id, direct, { closureId: body.closureId, reason: REASON })).status).toBe(201);
    expect((await post('/:id/close-remainder', note.id, direct, { kind: 'SHORT', reason: 'pendek' })).status).toBe(400);
  }));

  it('another role waits for approval, for closing and for reopening, and sees what changes', () => inWorld(async (tx, w, note) => {
    const [staff, manager] = [await createCapUser(tx, []), await createCapUser(tx, ['approval.decide', 'approval.bypass'], { superAdmin: true })];
    const queued = await post('/:id/close-remainder', note.id, staff, { kind: 'NOT_CHARGED', reason: REASON });
    expect(queued).toMatchObject({ status: 202, body: { pendingApproval: true, request: { documentType: 'DeliveryOrderCloseRemainder', documentId: note.id } } });
    expect(await billing(tx, note)).toBe('Unbilled');
    expect((await post('/:id/close-remainder', note.id, staff, { kind: 'SHORT', reason: REASON })).status).toBe(409);
    const requestId = (queued.body as { request: { id: string } }).request.id;
    const shown = await callRoute(approvalsRouter, 'get', '/requests/:id', { ...manager, params: { id: requestId } });
    expect(JSON.stringify(shown.body)).toContain('PPN sisa tidak ditagih');
    // D2: the screen shows the value of the rest plus its VAT, the figure the AIRA summary shows too.
    const rows = (shown.body as { comparison: { sections: { rows: { label: string; after: unknown }[] }[] } }).comparison.sections[0]!.rows;
    expect(Object.fromEntries(rows.map((r) => [r.label, r.after]))).toMatchObject({ 'Nilai sisa': 3_600_000, 'PPN sisa': 396_000, 'Nilai sisa + PPN': 3_996_000 });
    expect(Number((await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).amount)).toBe(3_996_000);

    expect(await decideApproval({ requestId, action: 'approve', actorUserId: manager.userId })).toMatchObject({ ok: true });
    expect(await billing(tx, note)).toBe('Closed');
    const closure = await tx.deliveryRestClosure.findFirstOrThrow({ where: { deliveryOrderId: note.id } });
    expect(closure).toMatchObject({ closedBy: staff.userId, kind: 'NOT_CHARGED' });

    const back = await post('/:id/reopen-remainder', note.id, staff, { closureId: closure.id, reason: REASON });
    expect(back.status).toBe(202);
    await decideApproval({ requestId: (back.body as { request: { id: string } }).request.id, action: 'approve', actorUserId: manager.userId });
    expect(await billing(tx, note)).toBe('Unbilled');
  }));

  it('an approval whose VAT changed since is refused and stays waiting', () => inWorld(async (tx, w, note) => {
    const [staff, manager] = [await createCapUser(tx, []), await createCapUser(tx, ['approval.decide'], { superAdmin: true })];
    const queued = await post('/:id/close-remainder', note.id, staff, { kind: 'NOT_CHARGED', reason: REASON });
    await tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId: note.id }, data: { price: 100_000 } });
    const requestId = (queued.body as { request: { id: string } }).request.id;
    expect(await decideApproval({ requestId, action: 'approve', actorUserId: manager.userId })).toMatchObject({ ok: false, code: 'DO_REST_AMOUNT_CHANGED' });
    expect(await billing(tx, note)).toBe('Unbilled');
    expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('Pending');
  }));
});
