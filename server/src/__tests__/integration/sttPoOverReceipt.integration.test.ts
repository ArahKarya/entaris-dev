/**
 * Integration test: STT quantity capped by the PO, PO locks, item and unit checks (E5-R9, PR-7.6b).
 *
 * Rollback transaction (helpers/purchaseFlowFixture.ts, routes through routeHarness callRoute):
 * - PRD acceptance, PO 10.000 kg: STT 12.000 -> 400 GR_OVER_RECEIPT naming the remaining qty; 10.000
 *   received and the PO is Full; a second STT of 5.000 -> 400; lines of one PO line are summed;
 * - tolerance 2% (RECEIPT_OVER_TOLERANCE_PCT stubbed, read per call): 10.200 received, 10.201 not;
 * - bypass: an approval.bypass holder with a reason of >= 10 characters receives 12.000, one
 *   audit_trail row per PO line (remaining, excess, reason); a short reason -> 400; a role without
 *   approval.bypass -> 403 with a reason, 400 GR_OVER_RECEIPT without;
 * - a PO line of another item -> GR_PO_ITEM_MISMATCH, another unit -> GR_PO_UNIT_MISMATCH; a PO line
 *   without an item takes any item in its unit and is logged (owner decision #4); a line that resolves
 *   to no PO line (item outside the PO, or only a PO line without an item) -> GR_PO_LINE_REQUIRED;
 * - the request body is not mutated by the PO-line auto link; STT cancel gives the qty back.
 *
 * Races (committed fixtures in fiscal year 2133, deleted after; pattern of
 * deliveryInvoiceLocks.integration.test.ts). The item and its inventory account are the test's own;
 * the STT journals credit the mapped Hutang Belum Tagih, whose balance is restored at cleanup:
 * - two STTs of 6.000 on one PO line of 10.000 at once: one 201, one 400 GR_OVER_RECEIPT;
 * - STT cancel and STT submit of one PO line at once, either first: both pass, no 40P01;
 * - PO cancel and STT submit at once, either first: the second sees what the first committed.
 * Every scenario that writes stock ends with assertLedgerInvariant.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type RouteResult, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createPurchaseFlowWorld, orderPurchase, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({
  client: null as PrismaClient | null,
  /** Set: route transactions run in this rollback transaction (savepoint per route). */
  tx: null as Tx | null,
  /** Runs once, at the end of the next committed route transaction, before it commits. */
  beforeCommit: null as null | (() => Promise<void>),
  seq: 0,
}));

vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const tx = state.tx;
      if (tx) {
        if (key !== '$transaction') return (tx as unknown as Record<string, unknown>)[key];
        return async (fn: (t: Tx) => Promise<unknown>) => {
          const name = `stt_po_${++state.seq}`;
          await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
          try {
            const result = await fn(tx);
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
            return result;
          } catch (e) {
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
            throw e;
          }
        };
      }
      const client = state.client;
      if (!client) throw new Error('sttPoOverReceipt test: no client');
      if (key === '$transaction') {
        return (fn: (t: Tx) => Promise<unknown>, opts?: { timeout?: number }) =>
          client.$transaction(async (t) => {
            const result = await fn(t as Tx);
            const hook = state.beforeCommit;
            state.beforeCommit = null;
            if (hook) await hook();
            return result;
          }, opts);
      }
      const value = (client as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
    },
  }),
}));

import goodsReceiptsRouter from '../../routes/goodsReceipts';
import purchaseOrdersRouter from '../../routes/purchaseOrders';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { derivePurchaseOrderReceiptStatus } from '../../services/purchaseOrderRules';
import { submitGoodsReceiptInTx, type SubmitGoodsReceiptInput } from '../../services/goodsReceiptSubmit';
import {
  GR_OVER_RECEIPT, GR_OVER_RECEIPT_AUDIT_ACTION, GR_OVER_RECEIPT_FORBIDDEN, GR_PO_ITEM_MISMATCH, GR_PO_LINE_WITHOUT_ITEM_AUDIT_ACTION,
  GR_PO_LINE_REQUIRED, GR_PO_UNIT_MISMATCH,
} from '../../services/purchasing/receiptPoCheck';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 7 §6.3). */
const YEAR = 2133;
const day = (md: string) => `${YEAR}-${md}`;
const tag = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  state.client = prisma;
});

afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

afterEach(() => vi.unstubAllEnvs());

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface Actors {
  bypass: { userId: string; role: string };
  staff: { userId: string; role: string };
}

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld, a: Actors) => Promise<string[] | void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 1_000, avg: 4_000, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });
        const actors = { bypass: await createCapUser(tx, ['approval.bypass']), staff: await createCapUser(tx, []) };
        const extraItems = (await fn(tx, w, actors)) ?? [];
        await assertLedgerInvariant(tx, [w.item.id, ...extraItems], { warehouses: true });
      } finally {
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

interface LineIn { qty: number; poLineId?: string | null; itemId?: string; unit?: string; lockedUnitCost?: number }

function sttBody(
  w: { supplierId: string; warehouseId: string; itemId: string; itemName: string },
  poId: string | null,
  lines: LineIn[],
  extra: Record<string, unknown> = {},
) {
  return {
    date: day('02-10'),
    partyId: w.supplierId,
    purchaseOrderId: poId,
    items: lines.map((l) => ({
      inventoryItemId: l.itemId ?? w.itemId, warehouseId: w.warehouseId, itemName: w.itemName, quantity: l.qty,
      unit: l.unit ?? 'Kg', lockedUnitCost: l.lockedUnitCost ?? 0, purchaseOrderItemId: l.poLineId ?? undefined,
    })),
    ...extra,
  };
}

const worldRef = (w: PurchaseFlowWorld) => ({ supplierId: w.supplierA.id, warehouseId: w.warehouse.id, itemId: w.item.id, itemName: w.item.name });

const postStt = (as: { userId: string; role: string }, body: unknown): Promise<RouteResult> =>
  callRoute(goodsReceiptsRouter, 'post', '/', { body, ...as });

async function poState(db: Tx, poId: string) {
  const po = await db.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, include: { items: { orderBy: { id: 'asc' } } } });
  return { status: derivePurchaseOrderReceiptStatus(po, po.items), received: po.items.map((i) => i.qtyReceived.toFixed(3)) };
}

d('STT against the PO quantity, item and unit (rollback)', () => {
  it('acceptance, PO 10.000 kg: 12.000 refused, 10.000 received and the PO is Full, then 5.000 refused', async () => {
    await inWorld(async (tx, w, a) => {
      vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
      const po = await orderPurchase(tx, w, { day: day('01-03'), lines: [{ qty: 10_000, rate: 6_000 }] });
      const line = po.items[0].id;

      const over = await postStt(a.bypass, sttBody(worldRef(w), po.id, [{ qty: 12_000, poLineId: line }]));
      expect(over.status, JSON.stringify(over.body)).toBe(400);
      expect(over.body.code).toBe(GR_OVER_RECEIPT);
      expect(over.body.error).toBe(
        `Qty STT untuk '${w.item.name}' melebihi sisa PO ${po.poNumber}: dipesan 10000 Kg, sudah diterima 0, sisa 10000, STT ini 12000. ` +
          'Ubah PO, atau minta pemegang hak Lewati antrian persetujuan menerima dengan alasan.',
      );
      expect(await tx.goodsReceipt.count({ where: { purchaseOrderId: po.id } })).toBe(0);

      const full = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 10_000, poLineId: line }]));
      expect(full.status, JSON.stringify(full.body)).toBe(201);
      expect(await poState(tx, po.id)).toEqual({ status: 'Full', received: ['10000.000'] });

      const second = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 5_000, poLineId: line }]));
      expect(second.status).toBe(400);
      expect(second.body.code).toBe(GR_OVER_RECEIPT);
      expect(second.body.error).toMatch(/sudah diterima 10000, sisa 0, STT ini 5000\./);
      expect(await poState(tx, po.id)).toEqual({ status: 'Full', received: ['10000.000'] });
    });
  });

  it('sums the lines of one PO line: 6.000 + 5.000 on 10.000 is refused, 6.000 + 4.000 passes', async () => {
    await inWorld(async (tx, w, a) => {
      const po = await orderPurchase(tx, w, { day: day('01-03'), lines: [{ qty: 10_000, rate: 6_000 }] });
      const line = po.items[0].id;
      const refused = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 6_000, poLineId: line }, { qty: 5_000, poLineId: line }]));
      expect(refused.body.code).toBe(GR_OVER_RECEIPT);
      const ok = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 6_000, poLineId: line }, { qty: 4_000, poLineId: line }]));
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(await poState(tx, po.id)).toEqual({ status: 'Full', received: ['10000.000'] });
    });
  });

  it('tolerance 2% from the env, read per call: 10.200 received, 10.201 refused', async () => {
    await inWorld(async (tx, w, a) => {
      vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '2');
      const po = await orderPurchase(tx, w, { day: day('01-03'), lines: [{ qty: 10_000, rate: 6_000 }, { qty: 10_000, rate: 6_000 }] });
      const [l1, l2] = po.items.map((i) => i.id);
      const over = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 10_201, poLineId: l1 }]));
      expect(over.body.code).toBe(GR_OVER_RECEIPT);
      expect(over.body.error).toMatch(/sisa 10200, STT ini 10201\./);
      const ok = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 10_200, poLineId: l1 }]));
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);

      vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
      const atZero = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 10_200, poLineId: l2 }]));
      expect(atZero.body.code).toBe(GR_OVER_RECEIPT);
      const lines = await tx.purchaseOrderItem.findMany({ where: { id: { in: [l1, l2] } } });
      expect(Object.fromEntries(lines.map((l) => [l.id, l.qtyReceived.toFixed(3)]))).toEqual({ [l1]: '10200.000', [l2]: '0.000' });
    });
  });

  it('bypass: approval.bypass with a reason receives 12.000 and logs the PO line; short reason 400; staff 403 / 400', async () => {
    await inWorld(async (tx, w, a) => {
      vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
      const po = await orderPurchase(tx, w, { day: day('01-03'), lines: [{ qty: 10_000, rate: 6_000 }] });
      const line = po.items[0].id;
      const body = (reason?: string) => sttBody(worldRef(w), po.id, [{ qty: 12_000, poLineId: line }], reason === undefined ? {} : { overReceiptReason: reason });

      const short = await postStt(a.bypass, body('susut'));
      expect(short.status).toBe(400);
      expect(short.body.error).toBe('Alasan menerima melebihi PO wajib diisi (minimal 10 karakter).');

      const staffWithReason = await postStt(a.staff, body('Timbangan supplier lebih berat'));
      expect(staffWithReason.status).toBe(403);
      expect(staffWithReason.body).toEqual({ error: 'Anda tidak berwenang menerima barang melebihi PO.', code: GR_OVER_RECEIPT_FORBIDDEN });
      const staffWithout = await postStt(a.staff, body());
      expect(staffWithout.status).toBe(400);
      expect(staffWithout.body.code).toBe(GR_OVER_RECEIPT);
      expect(await tx.goodsReceipt.count({ where: { purchaseOrderId: po.id } })).toBe(0);

      const passed = await postStt(a.bypass, body('  Timbangan supplier lebih berat  '));
      expect(passed.status, JSON.stringify(passed.body)).toBe(201);
      expect(await poState(tx, po.id)).toEqual({ status: 'Full', received: ['12000.000'] });
      const audit = await tx.auditLog.findMany({ where: { action: GR_OVER_RECEIPT_AUDIT_ACTION, entityId: line } });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ userId: a.bypass.userId, entityType: 'PurchaseOrderItem', oldValues: { qtyReceived: '0' } });
      expect(audit[0].newValues).toMatchObject({
        goodsReceiptId: passed.body.id, sttNumber: passed.body.sttNumber, poNumber: po.poNumber, reason: 'Timbangan supplier lebih berat',
        ordered: '10000', limit: '10000', remaining: '10000', incoming: '12000', excess: '2000',
      });

      // A reason on a receipt within the PO writes no bypass row.
      const po2 = await orderPurchase(tx, w, { day: day('01-04'), lines: [{ qty: 10_000, rate: 6_000 }] });
      const within = await postStt(a.bypass, sttBody(worldRef(w), po2.id, [{ qty: 1_000, poLineId: po2.items[0].id }], { overReceiptReason: 'Timbangan supplier lebih berat' }));
      expect(within.status, JSON.stringify(within.body)).toBe(201);
      expect(await tx.auditLog.count({ where: { action: GR_OVER_RECEIPT_AUDIT_ACTION, entityId: po2.items[0].id } })).toBe(0);
    });
  });

  it('item and unit: another item or unit is refused; a PO line without an item takes any item and is logged', async () => {
    await inWorld(async (tx, w, a) => {
      const other = await tx.inventoryItem.create({ data: { code: `IT-PO-OTHER-${tag()}`, name: `Beras lain ${tag()}`, unit: 'Kg', isActive: true } });
      await seedStock(tx, { itemId: other.id, warehouseId: w.warehouse.id, qty: 100, avg: 9_000, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });
      const po = await orderPurchase(tx, w, {
        day: day('01-03'),
        lines: [{ qty: 1_000, rate: 6_000 }, { qty: 10, unit: 'Ton', rate: 6_000_000 }, { qty: 1_000, itemId: null, rate: 6_000 }],
      });
      const kg = po.items.find((i) => i.unit === 'Kg' && i.inventoryItemId === w.item.id)!.id;
      const ton = po.items.find((i) => i.unit === 'Ton')!.id;
      const free = po.items.find((i) => i.inventoryItemId === null)!.id;

      const wrongItem = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 100, poLineId: kg, itemId: other.id }]));
      expect(wrongItem.status).toBe(400);
      expect(wrongItem.body.code).toBe(GR_PO_ITEM_MISMATCH);
      const wrongUnit = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 100, poLineId: ton }]));
      expect(wrongUnit.status).toBe(400);
      expect(wrongUnit.body.code).toBe(GR_PO_UNIT_MISMATCH);
      expect(await tx.goodsReceipt.count({ where: { purchaseOrderId: po.id } })).toBe(0);

      const anyItem = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 100, poLineId: free, itemId: other.id }]));
      expect(anyItem.status, JSON.stringify(anyItem.body)).toBe(201);
      const audit = await tx.auditLog.findMany({ where: { action: GR_PO_LINE_WITHOUT_ITEM_AUDIT_ACTION, entityId: free } });
      expect(audit).toHaveLength(1);
      expect(audit[0].newValues).toMatchObject({ goodsReceiptId: anyItem.body.id, inventoryItemId: other.id, poNumber: po.poNumber });
      return [other.id];
    });
  });

  it('a line on a PO STT that resolves to no PO line is refused: item outside the PO, or only a PO line without an item', async () => {
    await inWorld(async (tx, w, a) => {
      vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
      const other = await tx.inventoryItem.create({ data: { code: `IT-PO-OUT-${tag()}`, name: `Beras luar PO ${tag()}`, unit: 'Kg', isActive: true } });
      await seedStock(tx, { itemId: other.id, warehouseId: w.warehouse.id, qty: 100, avg: 9_000, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });

      // PO of one line without an inventory item (owner decision #4): never auto-linked.
      const free = await orderPurchase(tx, w, { day: day('01-03'), lines: [{ qty: 10_000, itemId: null, rate: 6_000 }] });
      const unlinked = await postStt(a.bypass, sttBody(worldRef(w), free.id, [{ qty: 50_000 }], { overReceiptReason: 'Timbangan supplier lebih berat' }));
      expect(unlinked.status).toBe(400);
      expect(unlinked.body).toEqual({
        error: `Baris STT '${w.item.name}' tidak terhubung ke baris PO ${free.poNumber}. Pilih baris PO untuk baris ini, ` +
          'tambahkan barang ke PO, atau catat barang di luar PO dengan STT terpisah tanpa PO.',
        code: GR_PO_LINE_REQUIRED,
      });

      // PO of the world item only: a line of another item, next to a valid one, refuses the whole STT.
      const po = await orderPurchase(tx, w, { day: day('01-04'), lines: [{ qty: 10_000, rate: 6_000 }] });
      const outside = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 1_000, poLineId: po.items[0].id }, { qty: 5_000, itemId: other.id }]));
      expect(outside.status).toBe(400);
      expect(outside.body.code).toBe(GR_PO_LINE_REQUIRED);
      expect(await tx.goodsReceipt.count({ where: { purchaseOrderId: { in: [free.id, po.id] } } })).toBe(0);
      expect(await poState(tx, free.id)).toEqual({ status: 'Unreceived', received: ['0.000'] });
      expect(await poState(tx, po.id)).toEqual({ status: 'Unreceived', received: ['0.000'] });

      // The same goods on an STT without PO stay allowed.
      const noPo = await postStt(a.staff, sttBody(worldRef(w), null, [{ qty: 5_000, itemId: other.id }]));
      expect(noPo.status, JSON.stringify(noPo.body)).toBe(201);
      return [other.id];
    });
  });

  it('auto-links a line to its PO line without mutating the request, and STT cancel gives the qty back', async () => {
    await inWorld(async (tx, w, a) => {
      const po = await orderPurchase(tx, w, { day: day('01-03'), lines: [{ qty: 10_000, rate: 6_000 }] });
      const input = sttBody(worldRef(w), po.id, [{ qty: 10_000 }]) as SubmitGoodsReceiptInput;
      const stt = await submitGoodsReceiptInTx(tx, input, w.userId);
      expect(input.items[0].purchaseOrderItemId).toBeUndefined();
      expect(await poState(tx, po.id)).toEqual({ status: 'Full', received: ['10000.000'] });
      expect((await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 1 }]))).body.code).toBe(GR_OVER_RECEIPT);

      const admin = await createCapUser(tx, ['doc.cancel']);
      const cancel = await callRoute(goodsReceiptsRouter, 'post', '/:id/cancel', { params: { id: stt.id }, ...admin });
      expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
      expect(await poState(tx, po.id)).toEqual({ status: 'Unreceived', received: ['0.000'] });
      const again = await postStt(a.staff, sttBody(worldRef(w), po.id, [{ qty: 10_000 }]));
      expect(again.status, JSON.stringify(again.body)).toBe(201);
    });
  });
});

// ── Races (committed) ──

/** Starts `p` and reports whether it settled within `ms`; the racing request must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

/** Holds the next committed route transaction before its commit until `release` runs. */
function holdNextCommit() {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let applied!: () => void;
  const reached = new Promise<void>((r) => { applied = r; });
  state.beforeCommit = async () => {
    applied();
    await held;
  };
  return { reached, release };
}

/** Runs `first` up to its commit, starts `second`, checks that it waits, then lets both finish. */
async function race(first: () => Promise<RouteResult>, second: () => Promise<RouteResult>) {
  const hold = holdNextCommit();
  const a = first();
  await hold.reached;
  const b = second();
  expect(await stillPending(b)).toBe(true);
  hold.release();
  return Promise.all([a, b]);
}

/** Committed fixture: year 2133, a warehouse, a Supplier, an item on its own leaf account and an actor with doc.cancel. */
async function committedSetup() {
  const db = prisma as unknown as Tx;
  const accrued = await systemAccounts.getAccount('ACCRUED_PAYABLE');
  const accruedBalance = (await prisma.account.findUniqueOrThrow({ where: { id: accrued.id }, select: { balance: true } })).balance;
  const fy = await createFiscalYear(db, { year: YEAR });
  const t = tag();
  const account = await prisma.account.create({
    data: { name: `IT-E5R9 Persediaan ${t}`, accountNumber: `IT-E5R9-${t}`, accountType: 'ASSET', rootType: 'ASSET' },
  });
  const warehouse = await prisma.warehouse.create({ data: { code: `IT-E5R9-${t}`, name: `Gudang uji PO ${t}` } });
  const supplier = await prisma.party.create({ data: { name: `IT-E5R9 Supplier ${t}`, partyType: 'Supplier', isActive: true } });
  const item = await prisma.inventoryItem.create({ data: { code: `IT-E5R9-${t}`, name: `Gabah uji PO ${t}`, unit: 'Kg', isActive: true, accountId: account.id } });
  const actor = await createCapUser(db, ['doc.cancel']);
  await seedStock(db, { itemId: item.id, warehouseId: warehouse.id, qty: 1_000, avg: 4_000, date: day('01-02'), fiscalYearId: fy.id, userId: actor.userId });
  const ref = { supplierId: supplier.id, warehouseId: warehouse.id, itemId: item.id, itemName: item.name };
  let poSeq = 0;

  /** An ordered PO of one line, written directly (no approval rule can hold it as Draft). */
  const order = async (qty: number) => prisma.purchaseOrder.create({
    data: {
      poNumber: `IT-E5R9-PO-${t}-${++poSeq}`, date: new Date(`${day('01-03')}T00:00:00.000Z`), partyId: supplier.id, status: 'Submitted',
      warehouseId: warehouse.id, fiscalYearId: fy.id, createdBy: actor.userId, submittedAt: new Date(),
      items: { create: [{ inventoryItemId: item.id, itemName: item.name, quantity: qty, unit: 'Kg', estimatedRate: 5_000 }] },
    },
    include: { items: true },
  });
  const receive = (poId: string, poLineId: string, qty: number) =>
    postStt(actor, sttBody(ref, poId, [{ qty, poLineId, lockedUnitCost: 5_000 }]));
  const cancelStt = (id: string) => callRoute(goodsReceiptsRouter, 'post', '/:id/cancel', { params: { id }, ...actor });
  const qtyReceived = async (poLineId: string) =>
    (await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: poLineId } })).qtyReceived.toFixed(3);

  const cleanup = async () => {
    state.beforeCommit = null;
    const fiscalYearId = fy.id;
    await prisma.goodsReceiptItem.deleteMany({ where: { goodsReceipt: { fiscalYearId } } });
    await prisma.goodsReceipt.deleteMany({ where: { fiscalYearId } });
    await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId } });
    await prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId } } });
    await prisma.journalEntry.deleteMany({ where: { fiscalYearId } });
    await prisma.stockMovement.deleteMany({ where: { fiscalYearId } });
    await prisma.purchaseOrder.deleteMany({ where: { fiscalYearId } });
    await prisma.inventoryStock.deleteMany({ where: { itemId: item.id } });
    await prisma.inventoryItem.delete({ where: { id: item.id } });
    await prisma.account.delete({ where: { id: account.id } });
    await prisma.warehouse.delete({ where: { id: warehouse.id } });
    await prisma.party.delete({ where: { id: supplier.id } });
    // Net zero when the test passes; restores the shared account when it fails halfway.
    await prisma.account.update({ where: { id: accrued.id }, data: { balance: accruedBalance } });
    await prisma.fiscalYear.delete({ where: { id: fiscalYearId } });
    await prisma.$transaction(async (t2) => {
      await t2.$executeRaw`SELECT set_config('entaris.audit_purge', 'on', true)`;
      await t2.auditLog.deleteMany({ where: { userId: actor.userId } });
    });
    await prisma.user.delete({ where: { id: actor.userId } });
    await prisma.role.delete({ where: { key: actor.role } });
    invalidatePermissionCache();
  };
  return { db, item, order, receive, cancelStt, qtyReceived, actor, cleanup };
}

d('PO locks against concurrent receipts and cancels (committed fixtures)', () => {
  it('two STTs of 6.000 on one PO line of 10.000 at once: one 201, the other 400 GR_OVER_RECEIPT', async () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
    const f = await committedSetup();
    try {
      const po = await f.order(10_000);
      const line = po.items[0].id;
      const [a, b] = await race(() => f.receive(po.id, line, 6_000), () => f.receive(po.id, line, 6_000));
      expect(a.status, JSON.stringify(a.body)).toBe(201);
      expect(b.status, JSON.stringify(b.body)).toBe(400);
      expect(b.body.code).toBe(GR_OVER_RECEIPT);
      expect(b.body.error).toMatch(/sudah diterima 6000, sisa 4000, STT ini 6000\./);
      expect(await f.qtyReceived(line)).toBe('6000.000');
      await assertLedgerInvariant(f.db, [f.item.id], { warehouses: true });
    } finally {
      await f.cleanup();
    }
  });

  it('STT cancel and STT submit of one PO line at once, either first: both pass, no deadlock', async () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
    const f = await committedSetup();
    try {
      const po = await f.order(10_000);
      const line = po.items[0].id;
      const first = await f.receive(po.id, line, 6_000);
      expect(first.status, JSON.stringify(first.body)).toBe(201);

      // Cancel first: the submit waits for the PO, then sees the 6.000 given back.
      const [cancelled, second] = await race(() => f.cancelStt(first.body.id), () => f.receive(po.id, line, 8_000));
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(second.status, JSON.stringify(second.body)).toBe(201);
      expect(await f.qtyReceived(line)).toBe('8000.000');

      // Submit first: the cancel waits for the PO line before it locks the item.
      const [third, cancelled2] = await race(() => f.receive(po.id, line, 2_000), () => f.cancelStt(second.body.id));
      expect(third.status, JSON.stringify(third.body)).toBe(201);
      expect(cancelled2.status, JSON.stringify(cancelled2.body)).toBe(200);
      expect(await f.qtyReceived(line)).toBe('2000.000');
      await assertLedgerInvariant(f.db, [f.item.id], { warehouses: true });
    } finally {
      await f.cleanup();
    }
  });

  it('PO cancel and STT submit at once: the one that waits sees what the other committed', async () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
    const f = await committedSetup();
    try {
      const cancelPo = (id: string) => callRoute(purchaseOrdersRouter, 'post', '/:id/cancel', { params: { id }, ...f.actor });

      // STT first: the cancel waits for the PO header, then cancels the PO (the STT stays valid).
      const po1 = await f.order(10_000);
      const [stt, cancelled] = await race(() => f.receive(po1.id, po1.items[0].id, 1_000), () => cancelPo(po1.id));
      expect(stt.status, JSON.stringify(stt.body)).toBe(201);
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(await f.qtyReceived(po1.items[0].id)).toBe('1000.000');

      // Cancel first: the STT waits, then sees the PO cancelled.
      const po2 = await f.order(10_000);
      const [cancelled2, refused] = await race(() => cancelPo(po2.id), () => f.receive(po2.id, po2.items[0].id, 1_000));
      expect(cancelled2.status, JSON.stringify(cancelled2.body)).toBe(200);
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe('Purchase Order sudah dibatalkan, tidak bisa dipakai untuk STT.');
      expect(await f.qtyReceived(po2.items[0].id)).toBe('0.000');
      await assertLedgerInvariant(f.db, [f.item.id], { warehouses: true });
    } finally {
      await f.cleanup();
    }
  });
});
