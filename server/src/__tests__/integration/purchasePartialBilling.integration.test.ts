/**
 * Integration test: partial billing of STT lines by purchase invoices (E5-R12, PR-7.9b).
 *
 * Rollback transaction (helpers/purchaseFlowFixture.ts, stock seeded through seedStock):
 * - PRD acceptance: STT 1.000 kg @ 5.000, PI 600 kg partial -> DR Hutang Belum Ditagih 3.000.000 /
 *   CR Hutang Usaha 3.000.000, 5.000 per kg, STT Partial and still in /pending; PI 400 kg -> Billed,
 *   gone from /pending, Hutang Belum Ditagih of the line back to 0;
 * - partial 600 then final 380 (refaksi): the final covers 400 and takes the accrual left, the line
 *   ends at 0 without a cent; refaksi on a partial billing -> 400 PI_PARTIAL_REFAKSI;
 * - cancelling a partial PI gives its quantity back (link kept, header link moves to the other
 *   active PI or is cleared) and the STT line is billed again;
 * - STT of two lines, the PI bills line 1 -> Partial, still in /pending and in the "Uninvoiced"
 *   list; line 2 billed -> Billed;
 * - an old payload without billingMode closes the line (final, owner decision #13), and a Billed
 *   line refuses a new billing with PI_RECEIPT_LINE_BILLED;
 * - a legacy backfill STT line is refused PI_RECEIPT_LEGACY_BACKFILL.
 *
 * Races (committed fixtures in fiscal year 2137, deleted after; plan §6.3). The item, its account,
 * the warehouse and the Supplier are the test's own; the shared AP and Hutang Belum Ditagih
 * balances are restored at cleanup. Prices equal the STT cost, so nothing posts to COGS:
 * - two partial PIs of 600 on one STT line of 1.000 at once: the second waits for the line and is
 *   refused PI_QTY_OVER_RECEIPT; qty_invoiced 600;
 * - PI cancel and PI submit on one STT line at once, either first: both pass, no deadlock, and the
 *   one that waits sees what the other committed.
 * Every scenario ends with assertLedgerInvariant and a clean AP subledger.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import {
  assertApClean, createPurchaseFlowWorld, invoicePayload, invoiceReceipt, journalLinesByRole, receiveGoods,
  type InvoiceLineInput, type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ client: null as PrismaClient | null, tx: null as Tx | null, seq: 0 }));

// Route handlers and the services' own prisma reads go to the rollback transaction while one is
// set (a savepoint per route transaction), else to the committed client of the race tests.
vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const tx = state.tx;
      if (tx) {
        if (key !== '$transaction') return (tx as unknown as Record<string, unknown>)[key];
        return async (fn: (t: Tx) => Promise<unknown>) => {
          const name = `pi_partial_${++state.seq}`;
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
      if (!client) throw new Error('purchasePartialBilling test: no client');
      const value = (client as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
    },
  }),
}));

import goodsReceiptsRouter from '../../routes/goodsReceipts';
import { systemAccounts } from '../../services/systemAccounts';
import { buildGoodsReceiptWhere } from '../../services/goodsReceiptList';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { PI_PARTIAL_REFAKSI, PI_RECEIPT_LINE_BILLED } from '../../services/purchaseBilling';
import { PI_QTY_OVER_RECEIPT, PI_RECEIPT_LEGACY_BACKFILL } from '../../services/purchaseInvoiceMatch';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 7 §6.3). */
const YEAR = 2137;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const qty3 = (v: Decimal.Value) => new Decimal(v).toFixed(3);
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

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 500, avg: 4_800, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
        await assertApClean(tx, [w.supplierA.id]);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Runs fn in a savepoint, so a refused posting leaves the test transaction usable. */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
  await tx.$executeRawUnsafe('SAVEPOINT pi_partial_refusal');
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT pi_partial_refusal');
    return { code: (e as { code?: string }).code, message: (e as Error).message };
  }
  throw new Error('expected a refusal');
}

/** Σ credit − Σ debit of the Supplier on the account(s) mapped to ACCRUED_PAYABLE: Hutang Belum Ditagih still open. */
async function accruedOpen(db: Tx, partyId: string): Promise<string> {
  const mappings = await db.systemAccountMapping.findMany({ where: { role: 'ACCRUED_PAYABLE' }, select: { accountId: true } });
  const sum = await db.accountingLedgerEntry.aggregate({
    where: { partyId, isCancelled: false, accountId: { in: mappings.map((m) => m.accountId) } },
    _sum: { debit: true, credit: true },
  });
  return money(new Decimal(sum._sum.credit?.toString() ?? 0).minus(sum._sum.debit?.toString() ?? 0));
}

async function billingOf(db: Tx, goodsReceiptId: string) {
  const stt = await db.goodsReceipt.findUniqueOrThrow({
    where: { id: goodsReceiptId },
    select: { billingStatus: true, invoiceId: true, items: { select: { id: true, qtyInvoiced: true }, orderBy: { id: 'asc' } } },
  });
  return { status: stt.billingStatus, invoiceId: stt.invoiceId, qtyInvoiced: stt.items.map((i) => qty3(i.qtyInvoiced.toString())) };
}

async function invoiceLine(db: Tx, invoiceId: string) {
  const l = await db.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: invoiceId } });
  return {
    goodsReceiptItemId: l.goodsReceiptItemId,
    isFinalBilling: l.isFinalBilling,
    receiptQtyCovered: l.receiptQtyCovered === null ? null : qty3(l.receiptQtyCovered.toString()),
    accrualReversed: l.accrualReversed === null ? null : money(l.accrualReversed.toString()),
    amount: money(l.amount.toString()),
  };
}

const pendingIds = async (w: PurchaseFlowWorld): Promise<string[]> => {
  const res = await callRoute(goodsReceiptsRouter, 'get', '/pending', { query: { partyId: w.supplierA.id }, userId: w.userId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.data as { id: string }[]).map((g) => g.id);
};

/** STT of 1.000 kg at a typed provisional cost of 5.000 (accrual 5.000.000). */
const receive1t = (tx: Tx, w: PurchaseFlowWorld) =>
  receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000 }] });

d('partial billing of STT lines (E5-R12)', () => {
  it('PRD acceptance: 600 kg partial then 400 kg, 5.000 per kg, Hutang Belum Ditagih back to 0', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive1t(tx, w);
      const gri = stt.lines[0].id;
      expect(await accruedOpen(tx, w.supplierA.id)).toBe('5000000.00');

      const pi1 = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: gri, qty: 600, rate: 5_000, billingMode: 'partial' }] });
      const accrual1 = await journalLinesByRole(tx, `JV-${pi1.invoiceNumber}`, 'ACCRUED_PAYABLE');
      const ap1 = await journalLinesByRole(tx, `JV-${pi1.invoiceNumber}`, 'AP');
      expect([money(accrual1.debit), money(accrual1.credit)]).toEqual(['3000000.00', '0.00']);
      expect([money(ap1.debit), money(ap1.credit)]).toEqual(['0.00', '3000000.00']);
      const line1 = await invoiceLine(tx, pi1.id);
      expect(line1).toEqual({ goodsReceiptItemId: gri, isFinalBilling: false, receiptQtyCovered: '600.000', accrualReversed: '3000000.00', amount: '3000000.00' });
      expect(money(new Decimal(line1.amount).div(line1.receiptQtyCovered!))).toBe('5000.00');
      expect(await billingOf(tx, stt.id)).toEqual({ status: 'Partial', invoiceId: pi1.id, qtyInvoiced: ['600.000'] });
      expect(await accruedOpen(tx, w.supplierA.id)).toBe('2000000.00');
      expect(await pendingIds(w)).toContain(stt.id);
      // No Revaluation: the price equals the STT cost.
      expect(await tx.stockMovement.count({ where: { referenceType: 'PurchaseInvoice', referenceId: pi1.id } })).toBe(0);

      const pi2 = await invoiceReceipt(tx, w, { day: day('03-06'), lines: [{ goodsReceiptItemId: gri, qty: 400, rate: 5_000, billingMode: 'partial' }] });
      expect(money((await journalLinesByRole(tx, `JV-${pi2.invoiceNumber}`, 'ACCRUED_PAYABLE')).debit)).toBe('2000000.00');
      // Covering the whole remainder closes the line.
      expect(await invoiceLine(tx, pi2.id)).toMatchObject({ isFinalBilling: true, receiptQtyCovered: '400.000', accrualReversed: '2000000.00' });
      expect(await billingOf(tx, stt.id)).toEqual({ status: 'Billed', invoiceId: pi1.id, qtyInvoiced: ['1000.000'] });
      expect(await accruedOpen(tx, w.supplierA.id)).toBe('0.00');
      expect(await pendingIds(w)).not.toContain(stt.id);
    });
  });

  it('partial 600 then final 380 (refaksi): the final covers 400, the line ends at 0 without a cent', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000.003 }] });
      const gri = stt.lines[0].id;
      // A = round(1.000 x 5.000,003) = 5.000.003,00; partial 600 reverses round(3.000.001,8) = 3.000.001,80.
      const refaksi = await refusal(tx, () => invoiceReceipt(tx, w, {
        day: day('03-05'), lines: [{ goodsReceiptItemId: gri, qty: 580, rate: 5_000, billingMode: 'partial', refaksi: 20 }],
      }));
      expect(refaksi.code).toBe(PI_PARTIAL_REFAKSI);

      const pi1 = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: gri, qty: 600, rate: 5_000, billingMode: 'partial' }] });
      expect(await invoiceLine(tx, pi1.id)).toMatchObject({ receiptQtyCovered: '600.000', accrualReversed: '3000001.80' });

      const pi2 = await invoiceReceipt(tx, w, {
        day: day('03-06'), lines: [{ goodsReceiptItemId: gri, qty: 380, rate: 5_000, billingMode: 'final', refaksi: 20 }],
      });
      expect(await invoiceLine(tx, pi2.id)).toMatchObject({
        isFinalBilling: true, receiptQtyCovered: '400.000', accrualReversed: '2000001.20', amount: '1900000.00',
      });
      expect(await billingOf(tx, stt.id)).toEqual({ status: 'Billed', invoiceId: pi1.id, qtyInvoiced: ['1000.000'] });
      expect(await accruedOpen(tx, w.supplierA.id)).toBe('0.00');
      // The 20 kg refaksi lowers the book: 1.900.000 − 2.000.001,20 revalues the STT receipt.
      const reval = await tx.stockMovement.findFirstOrThrow({ where: { referenceType: 'PurchaseInvoice', referenceId: pi2.id, movementType: 'Revaluation' } });
      expect(money(reval.valueDelta.toString())).toBe('-100001.20');
      expect(reval.adjustsMovementId).toBe(stt.lines[0].stockMovementId);
    });
  });

  it('cancelling a partial PI gives its quantity back; the line is billed again', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive1t(tx, w);
      const gri = stt.lines[0].id;
      const pi1 = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: gri, qty: 600, rate: 5_000, billingMode: 'partial' }] });
      const pi2 = await invoiceReceipt(tx, w, { day: day('03-06'), lines: [{ goodsReceiptItemId: gri, qty: 300, rate: 5_000, billingMode: 'partial' }] });
      expect(await billingOf(tx, stt.id)).toEqual({ status: 'Partial', invoiceId: pi1.id, qtyInvoiced: ['900.000'] });

      // The first PI goes: its 600 come back and the display link moves to the other active PI.
      await cancelPurchaseInvoiceInTx(tx, pi1.id);
      expect(await billingOf(tx, stt.id)).toEqual({ status: 'Partial', invoiceId: pi2.id, qtyInvoiced: ['300.000'] });
      expect((await invoiceLine(tx, pi1.id)).goodsReceiptItemId).toBe(gri);
      expect(await accruedOpen(tx, w.supplierA.id)).toBe('3500000.00');

      await cancelPurchaseInvoiceInTx(tx, pi2.id);
      expect(await billingOf(tx, stt.id)).toEqual({ status: 'Unbilled', invoiceId: null, qtyInvoiced: ['0.000'] });
      expect(await accruedOpen(tx, w.supplierA.id)).toBe('5000000.00');
      expect(await pendingIds(w)).toContain(stt.id);

      const again = await invoiceReceipt(tx, w, { day: day('03-07'), lines: [{ goodsReceiptItemId: gri, qty: 1_000, rate: 5_000, billingMode: 'final' }] });
      expect(await invoiceLine(tx, again.id)).toMatchObject({ isFinalBilling: true, receiptQtyCovered: '1000.000', accrualReversed: '5000000.00' });
      expect(await billingOf(tx, stt.id)).toEqual({ status: 'Billed', invoiceId: again.id, qtyInvoiced: ['1000.000'] });
      expect(await accruedOpen(tx, w.supplierA.id)).toBe('0.00');
    });
  });

  it('STT of two lines: billing line 1 leaves it Partial and selectable, line 2 closes it', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000 }, { qty: 200, lockedUnitCost: 5_000 }] });
      const [first, second] = stt.lines;
      const pi1 = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: first.id, qty: 1_000, rate: 5_000, billingMode: 'final' }] });
      const afterFirst = await tx.goodsReceipt.findUniqueOrThrow({ where: { id: stt.id }, select: { billingStatus: true, invoiceId: true } });
      expect(afterFirst).toEqual({ billingStatus: 'Partial', invoiceId: pi1.id });
      expect(await pendingIds(w)).toContain(stt.id);
      const listed = buildGoodsReceiptWhere({ status: 'Uninvoiced', partyId: w.supplierA.id });
      if (!listed.ok) throw new Error(listed.error);
      expect((await tx.goodsReceipt.findMany({ where: listed.where, select: { id: true } })).map((g) => g.id)).toEqual([stt.id]);

      await invoiceReceipt(tx, w, { day: day('03-06'), lines: [{ goodsReceiptItemId: second.id, qty: 200, rate: 5_000 }] });
      expect((await tx.goodsReceipt.findUniqueOrThrow({ where: { id: stt.id } })).billingStatus).toBe('Billed');
      expect(await pendingIds(w)).not.toContain(stt.id);
      expect(await accruedOpen(tx, w.supplierA.id)).toBe('0.00');
    });
  });

  it('an old payload without billingMode closes the line in full; a Billed line refuses a new billing', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive1t(tx, w);
      const gri = stt.lines[0].id;
      // Payload of the form before this release: no billingMode, 600 kg paid on a 1.000 kg line.
      const payload = invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: gri, qty: 600, rate: 5_000 }] });
      expect(payload.items[0]).not.toHaveProperty('billingMode');
      const pi = await submitPurchaseInvoiceInTx(tx, payload, w.userId);
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'ACCRUED_PAYABLE')).debit)).toBe('5000000.00');
      expect(await invoiceLine(tx, pi.id)).toMatchObject({ isFinalBilling: true, receiptQtyCovered: '1000.000', accrualReversed: '5000000.00' });
      expect(await billingOf(tx, stt.id)).toEqual({ status: 'Billed', invoiceId: pi.id, qtyInvoiced: ['1000.000'] });
      expect(await accruedOpen(tx, w.supplierA.id)).toBe('0.00');

      for (const billingMode of ['partial', 'final', undefined] as const) {
        const line: InvoiceLineInput = { goodsReceiptItemId: gri, qty: 1, rate: 5_000, billingMode };
        const refused = await refusal(tx, () => invoiceReceipt(tx, w, { day: day('03-06'), lines: [line] }));
        expect(refused.code).toBe(PI_RECEIPT_LINE_BILLED);
      }
    });
  });

  it('a legacy backfill STT line is refused (it never accrued; its goods came in through the old invoice)', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive1t(tx, w);
      await tx.goodsReceipt.update({ where: { id: stt.id }, data: { isLegacyBackfill: true } });
      const refused = await refusal(tx, () => invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_000 }] }));
      expect(refused.code).toBe(PI_RECEIPT_LEGACY_BACKFILL);
      // Back to a real STT so the fixture's ledger checks hold.
      await tx.goodsReceipt.update({ where: { id: stt.id }, data: { isLegacyBackfill: false } });
    });
  });
});

// ── Races (committed) ──

/** Starts `p` and reports whether it settled within `ms`; the racing transaction must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

type Outcome = { ok: true; id: string } | { ok: false; code?: string; message: string };

const settle = async (p: Promise<{ id: string }>): Promise<Outcome> => {
  try {
    return { ok: true, id: (await p).id };
  } catch (e) {
    return { ok: false, code: (e as { code?: string }).code, message: (e as Error).message };
  }
};

/**
 * Runs `first` in its own committed transaction up to its commit, starts `second` in another,
 * checks that it waits for the first, then lets both finish.
 */
async function race(first: (t: Tx) => Promise<{ id: string }>, second: (t: Tx) => Promise<{ id: string }>): Promise<[Outcome, Outcome]> {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let reached!: () => void;
  const atCommit = new Promise<void>((r) => { reached = r; });
  const a = settle(prisma.$transaction(async (t) => {
    const result = await first(t as Tx);
    reached();
    await held;
    return result;
  }, { timeout: 30000 }));
  await Promise.race([atCommit, a]);
  const b = settle(prisma.$transaction((t) => second(t as Tx), { timeout: 30000 }));
  expect(await stillPending(b)).toBe(true);
  release();
  return Promise.all([a, b]);
}

/** Committed fixture: year 2137, a warehouse, a Supplier, an item on its own leaf account, and an STT of 1.000 kg @ 5.000. */
async function committedSetup() {
  const db = prisma as unknown as Tx;
  const balanceOf = async (role: 'AP' | 'ACCRUED_PAYABLE') => {
    const account = await systemAccounts.getAccount(role);
    return { id: account.id, balance: (await prisma.account.findUniqueOrThrow({ where: { id: account.id }, select: { balance: true } })).balance };
  };
  const shared = [await balanceOf('AP'), await balanceOf('ACCRUED_PAYABLE')];
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const fy = await createFiscalYear(db, { year: YEAR });
  const t = tag();
  const account = await prisma.account.create({
    data: { name: `IT-E5R12 Persediaan ${t}`, accountNumber: `IT-E5R12-${t}`, accountType: 'ASSET', rootType: 'ASSET' },
  });
  const warehouse = await prisma.warehouse.create({ data: { code: `IT-E5R12-${t}`, name: `Gudang uji tagihan ${t}` } });
  const supplier = await prisma.party.create({ data: { name: `IT-E5R12 Supplier ${t}`, partyType: 'Supplier', isActive: true } });
  const item = await prisma.inventoryItem.create({ data: { code: `IT-E5R12-${t}`, name: `Gabah uji tagihan ${t}`, unit: 'Kg', isActive: true, accountId: account.id } });
  await seedStock(db, { itemId: item.id, warehouseId: warehouse.id, qty: 500, avg: 5_000, date: day('01-02'), fiscalYearId: fy.id, userId: user.id });
  const stt = await prisma.$transaction((tx) => submitGoodsReceiptInTx(tx, {
    date: day('03-02'), partyId: supplier.id, purchaseOrderId: null,
    items: [{ inventoryItemId: item.id, warehouseId: warehouse.id, itemName: item.name, quantity: 1_000, unit: 'Kg', lockedUnitCost: 5_000 }],
  }, user.id), { timeout: 30000 });
  const gri = (await prisma.goodsReceiptItem.findFirstOrThrow({ where: { goodsReceiptId: stt.id } })).id;

  const bill = (t2: Tx, qty: number, billingMode: 'partial' | 'final', md = '03-05') => submitPurchaseInvoiceInTx(t2, {
    date: day(md), partyId: supplier.id,
    items: [{ itemName: item.name, quantity: qty, unit: 'Kg', rate: 5_000, taxPct: 0, pphPct: 0, goodsReceiptItemId: gri, billingMode }],
  }, user.id);
  const cancel = (t2: Tx, id: string) => cancelPurchaseInvoiceInTx(t2, id, { cancelledById: user.id, cancelReason: null });
  const qtyInvoiced = async () => qty3((await prisma.goodsReceiptItem.findUniqueOrThrow({ where: { id: gri } })).qtyInvoiced.toString());

  const cleanup = async () => {
    const fiscalYearId = fy.id;
    await prisma.goodsReceipt.updateMany({ where: { fiscalYearId }, data: { invoiceId: null } });
    await prisma.purchaseInvoice.deleteMany({ where: { fiscalYearId } });
    await prisma.goodsReceiptItem.deleteMany({ where: { goodsReceipt: { fiscalYearId } } });
    await prisma.goodsReceipt.deleteMany({ where: { fiscalYearId } });
    await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId } });
    await prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId } } });
    await prisma.journalEntry.deleteMany({ where: { fiscalYearId } });
    await prisma.stockMovement.deleteMany({ where: { fiscalYearId } });
    await prisma.inventoryStock.deleteMany({ where: { itemId: item.id } });
    await prisma.inventoryItem.delete({ where: { id: item.id } });
    await prisma.account.delete({ where: { id: account.id } });
    await prisma.warehouse.delete({ where: { id: warehouse.id } });
    await prisma.party.delete({ where: { id: supplier.id } });
    // Net zero when the test passes; restores the shared accounts when it fails halfway.
    for (const s of shared) await prisma.account.update({ where: { id: s.id }, data: { balance: s.balance } });
    await prisma.fiscalYear.delete({ where: { id: fiscalYearId } });
  };
  return { db, item, supplier, stt, bill, cancel, qtyInvoiced, cleanup };
}

d('STT line locks between purchase invoices (committed fixtures)', () => {
  it('two partial PIs of 600 on one STT line of 1.000 at once: the second sees 400 left and is refused', async () => {
    const f = await committedSetup();
    try {
      const [a, b] = await race((t) => f.bill(t, 600, 'partial'), (t) => f.bill(t, 600, 'partial'));
      expect(a.ok, JSON.stringify(a)).toBe(true);
      expect(b.ok).toBe(false);
      if (b.ok) return;
      expect(b.code).toBe(PI_QTY_OVER_RECEIPT);
      expect(b.message).toContain('(400 Kg)');
      expect(await f.qtyInvoiced()).toBe('600.000');
      expect((await prisma.goodsReceipt.findUniqueOrThrow({ where: { id: f.stt.id } })).billingStatus).toBe('Partial');
      expect(await accruedOpen(f.db, f.supplier.id)).toBe('2000000.00');
      await assertLedgerInvariant(f.db, [f.item.id], { warehouses: true });
      await assertApClean(f.db, [f.supplier.id]);
    } finally {
      await f.cleanup();
    }
  });

  it('PI cancel and PI submit on one STT line at once, either first: both pass and the waiter sees the other', async () => {
    const f = await committedSetup();
    try {
      const pi1 = await prisma.$transaction((t) => f.bill(t as Tx, 600, 'partial'), { timeout: 30000 });

      // Cancel first: the submit waits for the STT, then bills the 1.000 given back.
      const [cancelled, full] = await race((t) => f.cancel(t, pi1.id), (t) => f.bill(t, 1_000, 'final', '03-06'));
      expect(cancelled.ok, JSON.stringify(cancelled)).toBe(true);
      expect(full.ok, JSON.stringify(full)).toBe(true);
      expect(await f.qtyInvoiced()).toBe('1000.000');

      // Submit first: the cancel of a partial PI waits for the STT, then gives back its 600 only.
      if (!full.ok) return;
      await prisma.$transaction((t) => f.cancel(t as Tx, full.id), { timeout: 30000 });
      const pi3 = await prisma.$transaction((t) => f.bill(t as Tx, 600, 'partial', '03-07'), { timeout: 30000 });
      const [partial, cancelled2] = await race((t) => f.bill(t, 300, 'partial', '03-08'), (t) => f.cancel(t, pi3.id));
      expect(partial.ok, JSON.stringify(partial)).toBe(true);
      expect(cancelled2.ok, JSON.stringify(cancelled2)).toBe(true);
      expect(await f.qtyInvoiced()).toBe('300.000');
      const header = await prisma.goodsReceipt.findUniqueOrThrow({ where: { id: f.stt.id } });
      expect([header.billingStatus, header.invoiceId]).toEqual(['Partial', partial.ok ? partial.id : null]);
      expect(await accruedOpen(f.db, f.supplier.id)).toBe('3500000.00');
      await assertLedgerInvariant(f.db, [f.item.id], { warehouses: true });
      await assertApClean(f.db, [f.supplier.id]);
    } finally {
      await f.cleanup();
    }
  });
});
