/**
 * Integration test: cancelling and editing a production run after its output went out (E6-R10,
 * plan step 6 PR-6.12), through the real services on fixtures made here inside a rollback
 * transaction (helpers/productionFixture.ts), fiscal year 2123:
 * - PRD acceptance: beras 1.000 kg @10.000 (received on an STT, so its account's GL is the book),
 *   a run makes 1.000 kg more @12.000, 500 kg are sold (COGS 5.500.000 at the average 11.000), the
 *   run is cancelled: stock 500, average 10.000, GL of the beras account 5.000.000, and one true-up
 *   journal DR beras 500.000 / CR COGS (COGS nets to 5.000.000);
 * - an output another run picked as its batch: cancel and edit are refused with
 *   PRODUCTION_OUTPUT_USED naming that run, and nothing moves;
 * - an edit after a partial sale: the reversal trues up, the new output is posted afresh; the
 *   true-up journal is not JV-<run>-* and stays posted when the run is cancelled later;
 * - a header-only edit (shift, notes) after a partial sale keeps the posted effects: no true-up,
 *   no revision journal, the book and COGS unchanged;
 * - a second cancel is refused and reverses nothing again.
 * "Today" (the day of the true-up journal, owner decision #3) is a day of the fixture year
 * (businessToday mocked). Every scenario ends with assertLedgerInvariant (warehouses included).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { bookOf, glBalance } from '../helpers/salesFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null, today: null as string | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});

import { systemAccounts } from '../../services/systemAccounts';
import { sourceKeys } from '../../services/ledger/journalSource';
import { submitProductionRunInTx, type SubmitProductionRunInput } from '../../services/productionRunSubmit';
import { cancelProductionRunInTx } from '../../services/productionRunCancel';
import { editProductionRunInTx } from '../../services/productionRunEdit';
import { PRODUCTION_OUTPUT_USED } from '../../services/production/productionPosting';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { createProductionWorld, seedWorldStock, worldDate, assertBalancesMatchAle, type ProductionWorld } from '../helpers/productionFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const YEAR = 2123;
const TODAY = `${YEAR}-03-20`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends ProductionWorld {
  /** The beras item's own inventory account: its GL is the beras book. */
  berasAccount: { id: string };
  supplier: { id: string };
  customer: { id: string };
}

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

async function leaf(tx: Tx, label: string, type: 'ASSET' | 'LIABILITY') {
  return tx.account.create({ data: { name: `IT-6.12 ${label}`, accountNumber: `IT-612-${label}-${tag()}`, accountType: type, rootType: type } });
}

async function inWorld(fn: (tx: Tx, world: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = TODAY;
      systemAccounts.invalidateCache();
      try {
        const base = await createProductionWorld(tx, YEAR);
        const berasAccount = await leaf(tx, 'BERAS', 'ASSET');
        await tx.inventoryItem.update({ where: { id: base.items.beras.id }, data: { accountId: berasAccount.id } });
        // The STT accrual posts to ACCRUED_PAYABLE: a leaf of its own inside the rollback.
        const accrued = await leaf(tx, 'GRNI', 'LIABILITY');
        await tx.systemAccountMapping.deleteMany({ where: { role: 'ACCRUED_PAYABLE' } });
        await tx.systemAccountMapping.create({ data: { role: 'ACCRUED_PAYABLE', accountId: accrued.id } });
        systemAccounts.invalidateCache();
        const supplier = await tx.party.create({ data: { name: `IT-6.12 Supplier ${tag()}`, partyType: 'Supplier', isActive: true } });
        const customer = await tx.party.create({ data: { name: `IT-6.12 Customer ${tag()}`, partyType: 'Customer', isActive: true } });
        const world: World = { ...base, berasAccount, supplier, customer };
        await fn(tx, world);
        await assertLedgerInvariant(tx, Object.values(world.items).map((i) => i.id), { warehouses: true });
        await assertBalancesMatchAle(tx, world);
      } finally {
        state.tx = null;
        state.today = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);

let savepointSeq = 0;

/** The refusal `fn` throws, inside a savepoint so whatever it wrote before is rolled back as a route's transaction would be. */
async function refusalOf(tx: Tx, fn: () => Promise<unknown>): Promise<Error & { code?: string; status?: number }> {
  const name = `pct_${++savepointSeq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    return e as Error & { code?: string; status?: number };
  }
  throw new Error('expected a refusal');
}

/** Beras 1.000 kg @10.000 into warehouse A through an STT (DR the beras account / CR GRNI). */
async function receiveBeras(tx: Tx, w: World) {
  await submitGoodsReceiptInTx(tx, {
    date: worldDate(w, '03-02'),
    partyId: w.supplier.id,
    items: [{
      inventoryItemId: w.items.beras.id, warehouseId: w.warehouseA.id, itemName: w.items.beras.name,
      quantity: 1_000, unit: 'Kg', lockedUnitCost: 10_000,
    }],
  }, w.userId);
}

function runBody(w: World, berasOut = 1_000): SubmitProductionRunInput {
  return {
    date: worldDate(w),
    warehouseId: w.warehouseA.id,
    inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }],
    outputs: [{ itemId: w.items.beras.id, quantity: berasOut }],
  };
}

/** GKP 1.000 kg @12.000 turned into `berasOut` kg beras worth 12.000.000. */
async function produce(tx: Tx, w: World, berasOut = 1_000) {
  await seedWorldStock(tx, w, 'gkp', 1_000, 12_000);
  const run = await submitProductionRunInTx(tx, runBody(w, berasOut), w.userId);
  return run!;
}

/** A delivery order of `qty` kg beras from warehouse A, invoiced in full (the COGS journal). */
async function sellBeras(tx: Tx, w: World, qty: number) {
  const day = worldDate(w, '03-10');
  const doc = await submitDeliveryOrderInTx(tx, {
    date: day,
    partyId: w.customer.id,
    items: [{ inventoryItemId: w.items.beras.id, warehouseId: w.warehouseA.id, itemName: w.items.beras.name, quantity: qty, unit: 'Kg' }],
  }, w.userId);
  const invoice = await submitSalesInvoiceInTx(tx, {
    date: day,
    partyId: w.customer.id,
    items: doc.items.map((line) => ({
      itemName: w.items.beras.name, itemType: 'product' as const, inventoryItemId: w.items.beras.id, deliveryOrderItemId: line.id,
      quantity: Number(line.quantity), unit: 'Kg', rate: 15_000,
    })),
  }, w.userId);
  return { doc, invoice };
}

/** The run's active beras In row. */
async function berasOutputOf(tx: Tx, w: World, runId: string) {
  return tx.stockMovement.findFirstOrThrow({
    where: { referenceType: 'ProductionRun', referenceId: runId, itemId: w.items.beras.id, movementType: 'In', isCancelled: false },
  });
}

/** Live true-up journals of a reversed row, with their lines per fixture account. */
async function trueUpJournals(tx: Tx, w: World, movementId: string) {
  const journals = await tx.journalEntry.findMany({
    where: { sourceKey: sourceKeys.inventoryTrueUp(movementId), status: { not: 'Cancelled' } },
    include: { items: true },
  });
  return journals.map((j) => ({
    entryNumber: j.entryNumber,
    date: j.date.toISOString().slice(0, 10),
    lines: j.items.map((i) => ({
      account: i.accountId === w.berasAccount.id ? 'beras' : i.accountId === w.accounts.cogs.id ? 'cogs' : i.accountId,
      debit: money(i.debit.toString()),
      credit: money(i.credit.toString()),
    })).sort((a, b) => a.account.localeCompare(b.account)),
  }));
}

d('production cancel and edit after the output went out (E6-R10)', () => {
  it('PRD: beras 1.000 @10.000 + run 1.000 @12.000, 500 sold (COGS 5,5 jt), cancel -> 500 @10.000, GL 5 jt, CR COGS 0,5 jt', async () => {
    await inWorld(async (tx, w) => {
      await receiveBeras(tx, w);
      const run = await produce(tx, w);
      expect(await bookOf(tx, w.items.beras.id)).toEqual({ stock: '2000.000', value: '22000000.00', average: '11000.000000' });
      const output = await berasOutputOf(tx, w, run.id);

      const { invoice } = await sellBeras(tx, w, 500);
      const cogs = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-COGS-${invoice.invoiceNumber}` }, include: { items: true } });
      expect(money(cogs.items.find((i) => i.accountId === w.accounts.cogs.id)!.debit.toString())).toBe('5500000.00');
      expect(money(await glBalance(tx, w.berasAccount.id))).toBe('16500000.00');

      await cancelProductionRunInTx(tx, run.id, { userId: w.userId, reason: 'IT 6.12 batal' });

      expect(await bookOf(tx, w.items.beras.id)).toEqual({ stock: '500.000', value: '5000000.00', average: '10000.000000' });
      expect(money(await glBalance(tx, w.berasAccount.id))).toBe('5000000.00');
      expect(await trueUpJournals(tx, w, output.id)).toEqual([{
        entryNumber: expect.not.stringMatching(new RegExp(`^JV-${run.runNumber}`)),
        date: TODAY,
        lines: [
          { account: 'beras', debit: '500000.00', credit: '0.00' },
          { account: 'cogs', debit: '0.00', credit: '500000.00' },
        ],
      }]);
      // COGS of the 500 kg is what it would have been without the run: 500 x 10.000.
      expect(money(await glBalance(tx, w.accounts.cogs.id))).toBe('5000000.00');
      // The input is back at its value.
      expect(await bookOf(tx, w.items.gkp.id)).toEqual({ stock: '1000.000', value: '12000000.00', average: '12000.000000' });
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${run.runNumber}` } })).status).toBe('Cancelled');
      expect((await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } })).isCancelled).toBe(true);
    });
  });

  it('an output another run picked as its batch: cancel and edit are refused with PRODUCTION_OUTPUT_USED naming that run', async () => {
    await inWorld(async (tx, w) => {
      await receiveBeras(tx, w);
      const run = await produce(tx, w);
      const output = await berasOutputOf(tx, w, run.id);
      const consumer = (await submitProductionRunInTx(tx, {
        date: worldDate(w, '03-06'),
        warehouseId: w.warehouseA.id,
        inputs: [{ itemId: w.items.beras.id, quantity: 100, sourceMovementId: output.id }],
        outputs: [{ itemId: w.items.pk.id, quantity: 90 }],
      }, w.userId))!;
      const before = await bookOf(tx, w.items.beras.id);

      const cancel = await refusalOf(tx, () => cancelProductionRunInTx(tx, run.id, { userId: w.userId, reason: 'IT 6.12 batal' }));
      expect(cancel).toMatchObject({
        code: PRODUCTION_OUTPUT_USED,
        message: `Tidak dapat membatalkan produksi ${run.runNumber}: hasil produksinya sudah dipakai sebagai batch di transaksi lain (${consumer.runNumber}). Batalkan transaksi tersebut dulu.`,
      });
      const edit = await refusalOf(tx, () => editProductionRunInTx(tx, run.id, runBody(w, 900), w.userId));
      expect(edit).toMatchObject({
        code: PRODUCTION_OUTPUT_USED,
        message: `Tidak dapat mengedit produksi ${run.runNumber}: hasil produksinya sudah dipakai sebagai batch di transaksi lain (${consumer.runNumber}). Batalkan transaksi tersebut dulu.`,
      });
      // The negative-stock bypass does not lift it.
      const bypass = await refusalOf(tx, () => cancelProductionRunInTx(tx, run.id, {
        userId: w.userId, allowNegativeStock: true, negativeStockReason: 'IT 6.12 koreksi produksi',
      }));
      expect(bypass).toMatchObject({ code: PRODUCTION_OUTPUT_USED });

      expect(await bookOf(tx, w.items.beras.id)).toEqual(before);
      expect((await tx.stockMovement.findUniqueOrThrow({ where: { id: output.id } })).isCancelled).toBe(false);
      // A header-only edit moves no stock, so the picked batch does not stand in its way.
      await editProductionRunInTx(tx, run.id, { ...runBody(w), notes: 'IT 6.12 edit' }, w.userId);
      expect(await bookOf(tx, w.items.beras.id)).toEqual(before);
      expect((await tx.stockMovement.findUniqueOrThrow({ where: { id: output.id } })).isCancelled).toBe(false);
      expect((await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } })).isCancelled).toBe(false);

      // Once the consumer is cancelled the run cancels.
      await cancelProductionRunInTx(tx, consumer.id, { userId: w.userId, reason: 'IT 6.12 batal konsumen' });
      await cancelProductionRunInTx(tx, run.id, { userId: w.userId, reason: 'IT 6.12 batal' });
      expect(await bookOf(tx, w.items.beras.id)).toEqual({ stock: '1000.000', value: '10000000.00', average: '10000.000000' });
    });
  });

  it('an edit after a partial sale trues up the reversal and posts the new output afresh; the true-up journal survives a later cancel', async () => {
    await inWorld(async (tx, w) => {
      await receiveBeras(tx, w);
      const run = await produce(tx, w);
      const output = await berasOutputOf(tx, w, run.id);
      await sellBeras(tx, w, 500);

      await editProductionRunInTx(tx, run.id, runBody(w, 800), w.userId);

      // 500 kg @10.000 left after the true-up, plus 800 kg worth the 12.000.000 of the input.
      expect(await bookOf(tx, w.items.beras.id)).toEqual({ stock: '1300.000', value: '17000000.00', average: '13076.923077' });
      expect(money(await glBalance(tx, w.berasAccount.id))).toBe('17000000.00');
      const trueUps = await trueUpJournals(tx, w, output.id);
      expect(trueUps).toHaveLength(1);
      expect(trueUps[0]!.entryNumber.startsWith(`JV-${run.runNumber}`)).toBe(false);
      expect(trueUps[0]!.lines).toEqual([
        { account: 'beras', debit: '500000.00', credit: '0.00' },
        { account: 'cogs', debit: '0.00', credit: '500000.00' },
      ]);
      const revision = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${run.runNumber}-R1` }, include: { items: true } });
      expect(money(revision.items.find((i) => i.accountId === w.berasAccount.id)!.debit.toString())).toBe('12000000.00');
      const newOutput = await berasOutputOf(tx, w, run.id);
      expect(newOutput.id).not.toBe(output.id);
      expect(money(newOutput.valueDelta.toString())).toBe('12000000.00');

      // Nothing went out since the edit: the cancel takes the new output back exactly, no new true-up.
      await cancelProductionRunInTx(tx, run.id, { userId: w.userId, reason: 'IT 6.12 batal setelah edit' });
      expect(await bookOf(tx, w.items.beras.id)).toEqual({ stock: '500.000', value: '5000000.00', average: '10000.000000' });
      expect(money(await glBalance(tx, w.berasAccount.id))).toBe('5000000.00');
      expect(await trueUpJournals(tx, w, newOutput.id)).toEqual([]);
      expect(await trueUpJournals(tx, w, output.id)).toHaveLength(1);
      expect(money(await glBalance(tx, w.accounts.cogs.id))).toBe('5000000.00');
    });
  });

  it('a header-only edit after a partial sale keeps the stock, its value, the average and COGS', async () => {
    await inWorld(async (tx, w) => {
      await receiveBeras(tx, w);
      const run = await produce(tx, w);
      const output = await berasOutputOf(tx, w, run.id);
      await sellBeras(tx, w, 500);
      const before = await bookOf(tx, w.items.beras.id);
      expect(before).toEqual({ stock: '1500.000', value: '16500000.00', average: '11000.000000' });
      const cogsBefore = money(await glBalance(tx, w.accounts.cogs.id));

      await editProductionRunInTx(tx, run.id, { ...runBody(w), shift: 'Malam', notes: 'IT 6.12 ganti shift' }, w.userId);

      expect(await bookOf(tx, w.items.beras.id)).toEqual(before);
      expect(money(await glBalance(tx, w.berasAccount.id))).toBe('16500000.00');
      expect(money(await glBalance(tx, w.accounts.cogs.id))).toBe(cogsBefore);
      expect((await berasOutputOf(tx, w, run.id)).id).toBe(output.id);
      expect(await trueUpJournals(tx, w, output.id)).toEqual([]);
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${run.runNumber}` } })).status).not.toBe('Cancelled');
      expect(await tx.journalEntry.count({ where: { entryNumber: { startsWith: `JV-${run.runNumber}-R` } } })).toBe(0);
      const edited = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      expect({ shift: edited.shift, notes: edited.notes }).toEqual({ shift: 'Malam', notes: 'IT 6.12 ganti shift' });
      expect(await tx.productionRunItem.count({ where: { productionRunId: run.id } })).toBe(2);
    });
  });

  it('a second cancel is refused and reverses nothing again', async () => {
    await inWorld(async (tx, w) => {
      await receiveBeras(tx, w);
      const run = await produce(tx, w);
      const output = await berasOutputOf(tx, w, run.id);
      await sellBeras(tx, w, 500);
      await cancelProductionRunInTx(tx, run.id, { userId: w.userId, reason: 'IT 6.12 batal' });
      const after = await bookOf(tx, w.items.beras.id);

      const again = await refusalOf(tx, () => cancelProductionRunInTx(tx, run.id, { userId: w.userId, reason: 'IT 6.12 batal lagi' }));
      expect(again.message).toBe('Proses produksi sudah dibatalkan.');
      expect(await bookOf(tx, w.items.beras.id)).toEqual(after);
      expect(await trueUpJournals(tx, w, output.id)).toHaveLength(1);
      expect(await tx.stockMovement.count({ where: { referenceType: 'ProductionRun', referenceId: run.id, movementType: 'Revaluation' } })).toBe(1);
    });
  });
});
