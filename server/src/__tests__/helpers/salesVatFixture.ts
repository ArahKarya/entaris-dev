import type { PrismaClient, VatStatus } from '@prisma/client';
import { expect } from 'vitest';
import deliveryOrdersRouter from '../../routes/deliveryOrders';
import salesRouter from '../../routes/sales';
import salesOrdersRouter from '../../routes/salesOrders';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { callRoute, type Tx } from './routeHarness';
import { addItem, createSalesFlowWorld, receiveStock, type SalesFlowWorld } from './salesFlowFixture';

/** Sales VAT scenarios (step 12, rule 1): the sales-flow world with SALES, AR and TAX_OUTPUT on leaf accounts of its own. */
export interface SalesVatWorld extends SalesFlowWorld {
  /** Second stock item, without a VAT status like the first. */
  other: { id: string; name: string };
  vatAccount: string;
  day: string;
}

class RollbackSentinel extends Error {}

/** Runs `fn` in a transaction that is rolled back, with route handlers bound to it. */
export async function inRollback(prisma: PrismaClient, state: { tx: Tx | null }, fn: (tx: Tx) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

export async function mapRole(tx: Tx, role: string, rootType: 'ASSET' | 'REVENUE' | 'LIABILITY'): Promise<string> {
  const account = await tx.account.create({ data: { name: `IT-SV ${role}`, accountNumber: `IT-SV-${role}-${Date.now()}`, accountType: rootType, rootType } });
  await tx.systemAccountMapping.deleteMany({ where: { role } });
  await tx.systemAccountMapping.create({ data: { role, accountId: account.id } });
  systemAccounts.invalidateCache();
  return account.id;
}

export const inSalesVatWorld = (prisma: PrismaClient, state: { tx: Tx | null }, year: number, fn: (tx: Tx, w: SalesVatWorld) => Promise<void>) =>
  inRollback(prisma, state, async (tx) => {
    const base = await createSalesFlowWorld(tx, year);
    await mapRole(tx, 'SALES', 'REVENUE');
    await mapRole(tx, 'AR', 'ASSET');
    const vatAccount = await mapRole(tx, 'TAX_OUTPUT', 'LIABILITY');
    const day = `${year}-05-20`;
    const other = await addItem(tx, 'OTH', base.accounts.inventory.id);
    await receiveStock(tx, base, { warehouseId: base.warehouseA.id, qty: 1_000, avg: 5_000, day });
    await receiveStock(tx, { ...base, item: other }, { warehouseId: base.warehouseA.id, qty: 1_000, avg: 5_000, day });
    await fn(tx, { ...base, other, vatAccount, day });
  });

export const setItemVat = (tx: Tx, id: string, vatStatus: VatStatus | null) => tx.inventoryItem.update({ where: { id }, data: { vatStatus } });

type Router = Parameters<typeof callRoute>[0];
type Method = Parameters<typeof callRoute>[1];

/** Calls a route as the world's Admin and checks the answer's status. */
export async function call(w: { userId: string }, router: Router, method: Method, path: string, body: unknown, status: number, id?: string) {
  const res = await callRoute(router, method, path, { userId: w.userId, body, params: id ? { id } : {} });
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
}

export const goods = (item: { id: string; name: string }, over: Record<string, unknown> = {}) =>
  ({ itemName: item.name, inventoryItemId: item.id, quantity: 10, unit: 'kg', rate: 10_000, ...over });

/** A Surat Jalan of everything the order holds, through its own route. */
export async function shipOrder(w: SalesVatWorld, orderId: string, items: { id: string }[], day = w.day): Promise<string> {
  await call(w, salesOrdersRouter, 'post', '/:id/submit', {}, 200, orderId);
  const note = await call(w, salesOrdersRouter, 'post', '/:id/generate-do', {
    date: day, items: items.map((l) => ({ salesOrderItemId: l.id, quantity: 10, warehouseId: w.warehouseA.id })),
  }, 201, orderId);
  return note.id;
}

/** Bills a note at Rp10.000; `line` overrides every line, e.g. `{ taxPct: 11 }`. Without it no rate is sent. */
export async function billNote(w: SalesVatWorld, noteId: string, line: Record<string, unknown> = {}, status = 201, day = w.day) {
  const res = await callRoute(deliveryOrdersRouter, 'get', '/pending', { userId: w.userId, query: { partyId: w.customer.id } });
  const note = (res.body as { id: string; items: { id: string; itemName: string; inventoryItemId: string; unit: string; quantity: string }[] }[]).find((n) => n.id === noteId)!;
  return call(w, salesRouter, 'post', '/', {
    date: day, partyId: w.customer.id,
    items: note.items.map((l) => ({ itemName: l.itemName, inventoryItemId: l.inventoryItemId, deliveryOrderItemId: l.id, quantity: Number(l.quantity), unit: l.unit, rate: 10_000, ...line })),
  }, status);
}
