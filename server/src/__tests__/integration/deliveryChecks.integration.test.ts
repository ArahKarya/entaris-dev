/**
 * What the checks say about the cost and the billing of the Surat Jalan (step 12): year close, health
 * check, delivery-billing audit, the document of a journal, the item guard. Rollback transactions, fiscal
 * year 2686.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import healthCheckRouter from '../../routes/healthCheck';
import { checkNoteAccounts } from '../../routes/health/inventoryChecks';
import { deliveryBillingSql } from '../../services/audit/salesPaymentAuditSql';
import { cancelDeliveryOrderInTx } from '../../services/deliveryOrderCancel';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { findJournalSourceDocuments } from '../../services/repair/journalSourceDocument';
import { deliveryCostChecks } from '../../services/step12Checks/deliveryCostChecks';
import { inCostWorld, type CostWorld } from '../helpers/deliveryCostWorld';
import { deliver, invoiceDelivery, receiveStock } from '../helpers/salesFlowFixture';
import { partlyBilledNote, v425Note } from '../helpers/v425SalesFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2686;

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

const inWorld = (fn: (tx: Tx, w: CostWorld) => Promise<void>) => inCostWorld(prisma, Y, async (tx, w) => {
  state.tx = tx;
  try {
    await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 1_000, day: `${Y}-03-01` });
    await fn(tx, w);
  } finally {
    state.tx = null;
  }
}, { nextYear: true });
const waiting = (tx: Tx, w: CostWorld, day: string) => v425Note(tx, { fyId: w.fyId, userId: w.userId }, {
  partyId: w.customer.id, day, lines: [{ itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 10, unitCost: 1_000 }],
});

d('checks of the Surat Jalan', () => {
  it('the year cannot close while a note of that year has its cost waiting', () => inWorld(async (tx, w) => {
    const [check] = deliveryCostChecks.yearClose;
    const until = (year: number) => ({ lt: new Date(`${year}-01-01T00:00:00+07:00`) }) as Parameters<typeof check.run>[1];
    const [before, beforeNext] = [await check.run(tx, until(Y + 1)), await check.run(tx, until(Y + 2))];
    const note = await waiting(tx, w, `${Y}-12-20`);
    await waiting(tx, w, `${Y + 1}-01-05`);
    const now = await check.run(tx, until(Y + 1));
    expect(check.severity).toBe('block');
    expect([now.count - before.count, (await check.run(tx, until(Y + 2))).count - beforeNext.count]).toEqual([1, 2]);
    expect(now.items.find((i) => i.key === `DeliveryOrder:${note.id}`)).toMatchObject({ date: `${Y}-12-20`, amount: '10000.00' });
    await invoiceDelivery(tx, w, `${Y}-12-21`, { items: [{ id: note.lines[0].id, quantity: 10 }] }, { rate: 2_000 });
    expect((await check.run(tx, until(Y + 1))).count).toBe(before.count);
  }));

  it('the health check names each role of the notes without an active detail account', () => inWorld(async (tx, w) => {
    expect(await checkNoteAccounts()).toMatchObject({ status: 'ok', count: 0 });
    await tx.account.update({ where: { id: w.accounts.cogs.id }, data: { isGroup: true } });
    await tx.account.update({ where: { id: w.donation }, data: { isActive: false } });
    await tx.systemAccountMapping.deleteMany({ where: { role: 'SAMPLE_EXPENSE' } });
    const result = await checkNoteAccounts();
    expect(result).toMatchObject({ status: 'error', count: 3 });
    expect((result.details as { role: string; problem: string }[]).map((r) => [r.role, r.problem]).sort())
      .toEqual([['COGS', 'group'], ['DONATION_EXPENSE', 'inactive'], ['SAMPLE_EXPENSE', 'missing']]);
    const page = await callRoute(healthCheckRouter, 'get', '/', { role: 'Admin' });
    const checks = [page.body.checks, page.body.data?.checks, page.body].find(Array.isArray) as { name: string; status: string; count: number }[];
    expect(checks.find((c) => c.name === 'Delivery Note Accounts')).toMatchObject({ status: 'error', count: 3 });
  }));

  it('a note billed in parts is no finding of the audit; an old note billed for a part still is', () => inWorld(async (tx, w) => {
    const causes = async () => new Map((await tx.$queryRaw<{ key: string; cause: string }[]>(deliveryBillingSql())).map((r) => [r.key, r.cause]));
    const known = new Set((await causes()).keys());
    const note = await deliver(tx, w, `${Y}-03-10`, [{ qty: 10 }, { qty: 5 }]);
    for (const quantity of [6, 4]) await invoiceDelivery(tx, w, `${Y}-03-11`, { items: [{ id: note.items[0]!.id, quantity }] }, { rate: 2_000 });
    expect([...(await causes()).keys()].filter((k) => !known.has(k))).toEqual([]);

    const mapped = async (role: string) => (await tx.systemAccountMapping.findFirstOrThrow({ where: { role } })).accountId;
    await partlyBilledNote(tx, { fyId: w.fyId, userId: w.userId }, {
      partyId: w.customer.id, itemId: w.item.id, warehouseId: w.warehouseA.id, rate: 2_000,
      day: `${Y}-03-12`, billedQty: 3, unbilledQty: 2, unitCost: 1_000,
      accounts: { receivable: await mapped('AR'), revenue: await mapped('SALES'), cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id },
    });
    expect([...(await causes())].filter(([k]) => !known.has(k)).map(([, cause]) => cause)).toEqual(['invoiced-line-unbilled']);
  }));

  it('cost, accrual and close-VAT journals name their Surat Jalan', () => inWorld(async (tx, w) => {
    const note = await deliver(tx, w, `${Y}-03-10`, [{ qty: 10 }]);
    const { cogsJournalId } = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } });
    const journal = (name: string) => tx.journalEntry.create({
      data: { entryNumber: `${name}-${randomUUID().slice(0, 8)}`, date: new Date(`${Y}-03-31`), fiscalYearId: w.fyId, createdBy: w.userId, status: 'Submitted', sourceType: 'SYSTEM_DOC' },
      select: { id: true },
    });
    const [accrual, reversal, vat, back] = [await journal('JV-AKR'), await journal('JV-AKR-B'), await journal('JV-PPN'), await journal('JV-PPN-B')];
    await tx.deliveryAccrual.create({
      data: { deliveryOrderId: note.id, month: new Date(`${Y}-03-01`), partyId: w.customer.id, net: 1, accrualJournalId: accrual.id, reversalJournalId: reversal.id },
    });
    await tx.deliveryRestClosure.create({
      data: { deliveryOrderId: note.id, no: 1, kind: 'NOT_CHARGED', reason: 'Tidak ditagih', closedDay: new Date(`${Y}-03-31`), closedBy: w.userId, vatJournalId: vat.id, reopenVatJournalId: back.id, reopenedDay: new Date(`${Y}-04-01`), reopenedBy: w.userId, reopenReason: 'Jadi ditagih' },
    });
    const ids = [cogsJournalId!, accrual.id, reversal.id, vat.id, back.id];
    const named = await findJournalSourceDocuments(tx, ids);
    for (const id of ids) expect(named.get(id)).toMatchObject({ type: 'DeliveryOrder', id: note.id, number: note.doNumber, active: true });
  }));

  it('a voided cost journal is no longer needed by its note', () => inWorld(async (tx, w) => {
    const note = await submitDeliveryOrderInTx(tx, {
      date: `${Y}-03-10`, partyId: w.customer.id,
      items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 1, unit: 'kg' }],
    }, w.userId);
    const { id } = await tx.journalEntry.findFirstOrThrow({ where: { sourceKey: `DELIVERY_COST:${note.id}` } });
    await cancelDeliveryOrderInTx(tx, note.id, w.userId);
    expect((await findJournalSourceDocuments(tx, [id])).get(id)).toMatchObject({ type: 'DeliveryOrder', id: note.id, active: false });
  }));
});
