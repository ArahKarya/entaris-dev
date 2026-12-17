/**
 * Integration test: the purchase health checks (PR-7.9e, plan step 7 owner decision #20;
 * services/purchasing/purchaseSubledgerCheck.ts, routes/health/purchaseChecks.ts).
 *
 * Fixture year 2210 (unique to this file, plan §6.3). Everything runs in a rollback transaction
 * (helpers/purchaseFlowFixture.ts, stock seeded through seedStock); assertions only look at this
 * file's Suppliers. Fixture journals write balanced ledger rows against the test's own equity leaf.
 * - Hutang Belum Ditagih: clean after an STT, a partial billing, and the final billing with refaksi
 *   at a cost with a fraction of a cent; clean again after the final PI is cancelled; a journal on
 *   ACCRUED_PAYABLE without an STT is a difference of that Supplier; accrual_returned of an STT
 *   return counts; a legacy backfill STT accrues 0.
 * - Uang Muka Pembelian: clean after a deposit, an application to an invoice and a cash refund; a
 *   journal on VENDOR_DEPOSIT and a moved cached deposit balance are each reported.
 * - GET /health-check lists both checks, detection only.
 * Every scenario ends with assertLedgerInvariant and a clean AP subledger.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { assertApClean, createPurchaseFlowWorld, invoiceReceipt, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import healthCheckRouter from '../../routes/healthCheck';
import vendorDepositsRouter from '../../routes/vendorDeposits';
import { systemAccounts } from '../../services/systemAccounts';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import {
  findAccruedPayableDiffs, findVendorDepositCounterDiffs, findVendorDepositDiffs,
} from '../../services/purchasing/purchaseSubledgerCheck';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 7 §6.3). */
const YEAR = 2210;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const tag = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

let prisma: PrismaClient;
let pool: Pool;
let cashAccountId: string;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  const cash = await prisma.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
  if (!cash) throw new Error('No cash account (1.1.x) configured.');
  cashAccountId = cash.id;
});

afterAll(async () => {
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
        await assertApClean(tx, [w.supplierA.id, w.supplierB.id]);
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

/**
 * A submitted journal DR `debitId` / CR `creditId` of `amount` with its ledger rows; the line on
 * `partyAccountId` carries `partyId`. Stands in for a hand-made or broken posting.
 */
async function journal(tx: Tx, w: PurchaseFlowWorld, debitId: string, creditId: string, amount: number, partyId: string, partyAccountId: string) {
  const at = new Date(`${YEAR}-06-10T03:00:00Z`);
  const lines = [
    { accountId: debitId, debit: amount, credit: 0, partyId: debitId === partyAccountId ? partyId : null },
    { accountId: creditId, debit: 0, credit: amount, partyId: creditId === partyAccountId ? partyId : null },
  ];
  const je = await tx.journalEntry.create({
    data: {
      entryNumber: `IT-PHC-${tag()}`, date: at, narration: 'IT purchase health fixture', status: 'Submitted',
      fiscalYearId: w.fyId, createdBy: w.userId, submittedAt: new Date(), items: { create: lines },
    },
  });
  await tx.accountingLedgerEntry.createMany({
    data: lines.map((l) => ({ ...l, date: at, referenceType: 'JournalEntry', referenceId: je.id, fiscalYearId: w.fyId })),
  });
}

async function equityLeaf(tx: Tx): Promise<string> {
  const acc = await tx.account.create({
    data: { name: 'IT-PHC Lawan', accountNumber: `IT-PHC-${tag()}`, accountType: 'EQUITY', rootType: 'EQUITY' },
  });
  return acc.id;
}

const accrualDiffs = (tx: Tx, w: PurchaseFlowWorld) => findAccruedPayableDiffs(tx, { partyIds: [w.supplierA.id, w.supplierB.id] });
const depositDiffs = (tx: Tx, w: PurchaseFlowWorld) => findVendorDepositDiffs(tx, { partyIds: [w.supplierA.id, w.supplierB.id] });
const counterDiffs = (tx: Tx, w: PurchaseFlowWorld) => findVendorDepositCounterDiffs(tx, { partyIds: [w.supplierA.id, w.supplierB.id] });

d('Hutang Belum Ditagih vs STT per Supplier (PR-7.9e)', () => {
  it('stays clean through partial and final billing with refaksi, and through a cancelled final PI', async () => {
    await inWorld(async (tx, w) => {
      // A = round(1.000 x 5.000,003) = 5.000.003,00: the subledger rounds per line as the STT did.
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000.003 }] });
      const gri = stt.lines[0].id;
      expect(await accrualDiffs(tx, w)).toEqual([]);

      await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: gri, qty: 600, rate: 5_000, billingMode: 'partial' }] });
      expect(await accrualDiffs(tx, w)).toEqual([]);

      const final = await invoiceReceipt(tx, w, {
        day: day('03-06'), lines: [{ goodsReceiptItemId: gri, qty: 380, rate: 5_000, billingMode: 'final', refaksi: 20 }],
      });
      expect(await accrualDiffs(tx, w)).toEqual([]);

      await cancelPurchaseInvoiceInTx(tx, final.id);
      expect(await accrualDiffs(tx, w)).toEqual([]);
    });
  });

  it('reports a journal on Hutang Belum Ditagih without an STT for that Supplier only', async () => {
    await inWorld(async (tx, w) => {
      await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      const accrued = (await systemAccounts.getAccount('ACCRUED_PAYABLE')).id;
      const contra = await equityLeaf(tx);
      await journal(tx, w, contra, accrued, 1_000_000, w.supplierB.id, accrued);

      const rows = await accrualDiffs(tx, w);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ partyId: w.supplierB.id, partyType: 'Supplier' });
      expect(money(rows[0]!.gl)).toBe('1000000.00');
      expect(money(rows[0]!.subledger)).toBe('0.00');
      expect(money(rows[0]!.difference)).toBe('1000000.00');
    });
  });

  it('counts the accrual an STT return took back, and a legacy backfill STT as no accrual', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 200, lockedUnitCost: 5_000 }] });
      const accrued = (await systemAccounts.getAccount('ACCRUED_PAYABLE')).id;
      const contra = await equityLeaf(tx);
      // What a return straight from the STT (PR-7.12a2) writes: the column and DR 2.2.3 of the Supplier.
      await tx.goodsReceiptItem.update({ where: { id: stt.lines[0].id }, data: { qtyReturnedUnbilled: '50', accrualReturned: '250000' } });
      await journal(tx, w, accrued, contra, 250_000, w.supplierA.id, accrued);
      expect(await accrualDiffs(tx, w)).toEqual([]);

      // A legacy backfill STT never credited 2.2.3 (A = 0): flagged on one that did, its 500.000 shows up.
      const legacy = await receiveGoods(tx, w, { day: day('03-03'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      await tx.goodsReceipt.update({ where: { id: legacy.id }, data: { isLegacyBackfill: true } });
      const rows = await accrualDiffs(tx, w);
      expect(rows).toHaveLength(1);
      expect(money(rows[0]!.gl)).toBe('1250000.00');
      expect(money(rows[0]!.subledger)).toBe('750000.00');
      expect(money(rows[0]!.difference)).toBe('500000.00');
    });
  });
});

d('Uang Muka Pembelian vs sisa uang muka per Supplier (PR-7.9e)', () => {
  it('stays clean through a deposit, its application to an invoice and a cash refund', async () => {
    await inWorld(async (tx, w) => {
      const { payment: dep } = await submitPaymentInTx(tx, {
        date: day('02-01'), partyId: w.supplierA.id, paymentType: 'VendorDeposit', accountId: cashAccountId, amount: 2_000_000,
      }, w.userId);
      expect(await depositDiffs(tx, w)).toEqual([]);
      expect(await counterDiffs(tx, w)).toEqual([]);

      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 100, rate: 5_000 }] });
      const actor = { userId: w.userId, role: 'Admin' };
      // A dated apply may not be after today (PR-8.D1a): the clock moves to the fixture year.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${day('03-20')}T12:00:00+07:00`));
      const applied = await callRoute(vendorDepositsRouter, 'post', '/apply', {
        body: { depositPaymentId: dep.id, purchaseInvoiceId: pi.id, amount: 300_000, date: day('03-06') }, ...actor,
      }).finally(() => vi.useRealTimers());
      expect(applied.status, JSON.stringify(applied.body)).toBeLessThan(300);
      // A cash refund needs the payment module and deposit.refund and may not be after today (PR-8.D3a).
      const refunder = await createCapUser(tx, ['deposit.refund'], { perms: { payment: 'edit' } });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${day('03-20')}T12:00:00+07:00`));
      const refunded = await callRoute(vendorDepositsRouter, 'post', '/:id/refund', {
        params: { id: dep.id }, body: { date: day('03-10'), cashAmount: 500_000, cashAccountId }, ...refunder,
      }).finally(() => vi.useRealTimers());
      expect(refunded.status, JSON.stringify(refunded.body)).toBeLessThan(300);

      expect(await depositDiffs(tx, w)).toEqual([]);
      expect(await counterDiffs(tx, w)).toEqual([]);
      const party = await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } });
      expect(money(party.depositBalance.toString())).toBe('1200000.00');
    });
  });

  it('reports a journal on Uang Muka Pembelian and a moved cached deposit balance', async () => {
    await inWorld(async (tx, w) => {
      await submitPaymentInTx(tx, {
        date: day('02-01'), partyId: w.supplierA.id, paymentType: 'VendorDeposit', accountId: cashAccountId, amount: 1_000_000,
      }, w.userId);
      const deposit = (await systemAccounts.getAccount('VENDOR_DEPOSIT')).id;
      const contra = await equityLeaf(tx);
      await journal(tx, w, deposit, contra, 400_000, w.supplierA.id, deposit);
      await tx.party.update({ where: { id: w.supplierB.id }, data: { depositBalance: '75000' } });

      const gl = await depositDiffs(tx, w);
      expect(gl).toHaveLength(1);
      expect(gl[0]).toMatchObject({ partyId: w.supplierA.id });
      expect(money(gl[0]!.gl)).toBe('1400000.00');
      expect(money(gl[0]!.subledger)).toBe('1000000.00');

      const counter = await counterDiffs(tx, w);
      expect(counter).toHaveLength(1);
      expect(counter[0]).toMatchObject({ partyId: w.supplierB.id });
      expect(money(counter[0]!.stored)).toBe('75000.00');
      expect(money(counter[0]!.expected)).toBe('0.00');
    });
  });
});

d('GET /health-check lists the purchase checks (PR-7.9e)', () => {
  it('as detection-only checks that never error on a mapped database', async () => {
    await inWorld(async (_tx, w) => {
      const r = await callRoute(healthCheckRouter, 'get', '/', { userId: w.userId, role: 'Admin' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const checks = r.body.data.checks as Array<{ name: string; status: string; fixable: boolean; details: unknown[] }>;
      for (const name of ['Accrued Payable vs Receipts', 'Vendor Deposit vs Subledger']) {
        const found = checks.find((c) => c.name === name);
        expect(found, name).toBeDefined();
        expect(found!.status).not.toBe('error');
        expect(found!.fixable).toBe(false);
        expect(found!.details.length).toBeLessThanOrEqual(20);
      }
    });
  });
});
