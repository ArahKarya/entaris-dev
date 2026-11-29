/**
 * Integration test: the read-only purchase audit (scripts/repair/e5-purchase-audit.ts, core in
 * services/purchasing/purchaseAudit.ts; plan step 7, PR-7.0).
 *
 * Fixture year 2211, created inside one rollback transaction. Legacy states are made by writing the
 * PO / STT / invoice / journal / approval rows directly, as older code left them; stock goes in
 * through seedStock and out through the manual movement service (value ledger), and the ledger
 * invariant is asserted at the end. The audit then runs after SET TRANSACTION READ ONLY, so any
 * write by a section would fail the test. Assertions are limited to the fixture rows (keys).
 * - Each section reports its fixture row(s) with the expected cause.
 * - line-billed-twice (stt-billing) cannot be built: the unique STT line link still stands until
 *   the partial-billing migration (7.9a), so only its absence is checked.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { systemAccounts } from '../../services/systemAccounts';
import { createManualMovementInTx } from '../../services/inventory/manualMovement';
import { runPurchaseAudit, type PurchaseAuditRow, type PurchaseAuditSectionResult } from '../../services/purchasing/purchaseAudit';

const Y = 2211;
const DAY = `${Y}-03-10`;
const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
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

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const at = new Date(`${DAY}T00:00:00.000Z`);

async function mappedAccountId(tx: Tx, role: string): Promise<string> {
  const m = await tx.systemAccountMapping.findFirst({ where: { role }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
  if (!m) throw new Error(`No ${role} mapping (run the seed).`);
  return m.accountId;
}

/** Every legacy state the audit looks for, one per cause, all under the fixture tag. */
async function buildWorld(tx: Tx) {
  const { userId } = await createCapUser(tx, []);
  const fy = await createFiscalYear(tx, { year: Y });
  const base = { fiscalYearId: fy.id, createdBy: userId, date: at };
  const supplier = await tx.party.create({ data: { name: `IT Supplier ${tag}`, partyType: 'Supplier' } });
  const [w1, w2] = await Promise.all(['A', 'B'].map((s) => tx.warehouse.create({ data: { code: `IT-${tag}-${s}`, name: `Gudang ${s} ${tag}` } })));
  const [itemA, itemB] = await Promise.all(['A', 'B'].map((s) => tx.inventoryItem.create({ data: { code: `IT-${tag}-${s}`, name: `Gabah ${s} ${tag}`, unit: 'Kg' } })));
  const inventoryAccountId = await mappedAccountId(tx, 'INVENTORY');
  const apAccountId = await mappedAccountId(tx, 'AP');
  const expense = await tx.account.create({ data: { name: `Beban uji ${tag}`, accountNumber: `IT-${tag}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });

  const po = await tx.purchaseOrder.create({ data: { ...base, poNumber: `PO-${tag}`, partyId: supplier.id, status: 'Submitted' } });
  const poLine = (data: { inventoryItemId: string | null; quantity: number; unit: string; estimatedRate: number; discount?: number; qtyReceived: number }) =>
    tx.purchaseOrderItem.create({ data: { purchaseOrderId: po.id, itemName: `Baris ${tag}`, ...data } });
  const l1 = await poLine({ inventoryItemId: itemA!.id, quantity: 100, unit: 'Kg', estimatedRate: 5000, qtyReceived: 130 });
  const l2 = await poLine({ inventoryItemId: itemA!.id, quantity: 100, unit: 'Kg', estimatedRate: 6000, discount: 2, qtyReceived: 0 });
  const l3 = await poLine({ inventoryItemId: null, quantity: 50, unit: 'Pcs', estimatedRate: 1000, qtyReceived: 0 });

  const stt = (n: string) => tx.goodsReceipt.create({ data: { ...base, sttNumber: `STT-${tag}-${n}`, partyId: supplier.id, purchaseOrderId: po.id } });
  const stt1 = await stt('1');
  const stt2 = await stt('2');
  const sttLine = (goodsReceiptId: string, data: { purchaseOrderItemId: string; inventoryItemId: string; quantity: number; lockedUnitCost: number }) =>
    tx.goodsReceiptItem.create({ data: { goodsReceiptId, warehouseId: w1!.id, itemName: `Baris ${tag}`, unit: 'Kg', ...data } });
  const g1 = await sttLine(stt1.id, { purchaseOrderItemId: l1.id, inventoryItemId: itemA!.id, quantity: 110, lockedUnitCost: 5000 });
  const g3 = await sttLine(stt1.id, { purchaseOrderItemId: l1.id, inventoryItemId: itemB!.id, quantity: 10, lockedUnitCost: 4000 });
  const g2 = await sttLine(stt2.id, { purchaseOrderItemId: l3.id, inventoryItemId: itemB!.id, quantity: 5, lockedUnitCost: 1000 });

  const invoice = (n: string, status: 'Submitted' | 'Cancelled') =>
    tx.purchaseInvoice.create({ data: { ...base, invoiceNumber: `PI-${tag}-${n}`, partyId: supplier.id, status, grandTotal: 1000, outstanding: 1000 } });
  const pi1 = await invoice('1', 'Submitted');
  const pi2 = await invoice('2', 'Cancelled');
  // Billed on STT line g1 with another item and warehouse, more than received and above the PO price.
  const p1 = await tx.purchaseInvoiceItem.create({ data: {
    purchaseInvoiceId: pi1.id, goodsReceiptItemId: g1.id, inventoryItemId: itemB!.id, warehouseId: w2!.id, itemName: `Gabah ${tag}`,
    quantity: 115, unit: 'Kg', rate: 5200, amount: 598000, accountId: inventoryAccountId,
  } });
  // A service line without item and STT that went to the inventory account.
  const p2 = await tx.purchaseInvoiceItem.create({ data: {
    purchaseInvoiceId: pi1.id, itemName: `Ongkos ${tag}`, quantity: 1, unit: 'Ls', rate: 1000, amount: 1000, accountId: inventoryAccountId,
  } });

  const journal = (n: string, narration: string, sourceType: 'MANUAL' | null, debitAccountId: string, partyId: string | null) =>
    tx.journalEntry.create({ data: {
      ...base, entryNumber: `JV-${tag}-${n}`, narration, status: 'Submitted', sourceType,
      items: { create: [
        { accountId: debitAccountId, partyId, debit: 1000, credit: 0 },
        { accountId: expense.id, debit: 0, credit: 1000 },
      ] },
    } });
  const revCancelled = await journal('R1', `Revisi harga ${pi2.invoiceNumber} (${supplier.name}): uji`, null, inventoryAccountId, null);
  const revLegacy = await journal('R2', `Revisi harga ${pi1.invoiceNumber} — ${supplier.name}: uji`, null, inventoryAccountId, null);
  const manualReturn = await journal('M1', `Retur barang ke supplier ${tag}`, 'MANUAL', apAccountId, supplier.id);

  const queuedInvoice = await tx.approvalRequest.create({ data: {
    documentType: 'PurchaseInvoice', status: 'Pending', requestedBy: userId, documentNumber: 'Invoice Pembelian (menunggu approval)',
    payload: { partyId: supplier.id, date: DAY, items: [{ itemName: 'Jasa', quantity: 1, rate: 1 }, { goodsReceiptItemId: g1.id, quantity: 1, rate: 1 }] },
  } });
  const queuedRevision = await tx.approvalRequest.create({ data: {
    documentType: 'PurchaseInvoiceRevisePrice', status: 'NeedsRevision', requestedBy: userId, documentId: pi1.id, documentNumber: pi1.invoiceNumber,
    payload: { lines: [{ itemId: p1.id, newRate: 5300 }], reason: 'uji revisi harga' },
  } });

  await seedStock(tx, { itemId: itemA!.id, warehouseId: w1!.id, qty: 100, avg: 5000, date: `${Y}-02-01`, fiscalYearId: fy.id, userId });
  const stockOut = await createManualMovementInTx(tx, {
    itemId: itemA!.id, warehouseId: w1!.id, movementType: 'Out', quantity: 10, date: DAY, offsetAccountId: expense.id, notes: `Retur ke supplier ${tag}`,
  }, userId);

  return {
    supplier, items: [itemA!.id, itemB!.id], l1, l2, l3, stt1, g1, g2, g3, pi1, p1, p2, revCancelled, revLegacy, manualReturn,
    queuedInvoice, queuedRevision, stockOutId: stockOut.id,
  };
}

const causesOf = (results: readonly PurchaseAuditSectionResult[], section: string, key: string): string[] =>
  results.find((s) => s.id === section)!.rows.filter((r) => r.key === key).map((r) => r.cause).sort();

const rowOf = (results: readonly PurchaseAuditSectionResult[], section: string, key: string, cause: string): PurchaseAuditRow | undefined =>
  results.find((s) => s.id === section)!.rows.find((r) => r.key === key && r.cause === cause);

d('purchase audit (read-only)', () => {
  it('reports every fixture state in its section and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await buildWorld(tx);
      await assertLedgerInvariant(tx, w.items);

      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const results = await runPurchaseAudit(tx);
      expect(results.map((s) => s.unavailable)).toEqual(results.map(() => null));

      // po-over-received: L1 received 130 of 100, and its counter says 130 while its STT lines hold 120.
      expect(causesOf(results, 'po-over-received', w.l1.id)).toEqual(['counter-drift', 'over-received']);
      expect(causesOf(results, 'po-over-received', w.l2.id)).toEqual([]);

      // stt-po-mismatch: g3 is item B on an item-A PO line; g2 sits on a PO line without item, Kg vs Pcs.
      expect(causesOf(results, 'stt-po-mismatch', w.g3.id)).toEqual(['item-mismatch']);
      expect(causesOf(results, 'stt-po-mismatch', w.g2.id)).toEqual(['po-line-no-item', 'unit-mismatch']);
      expect(causesOf(results, 'stt-po-mismatch', w.g1.id)).toEqual([]);
      expect(causesOf(results, 'stt-po-mismatch', w.l3.id)).toEqual(['open-po-line-no-item']);

      // pi-stt-mismatch: p1 bills g1 with item B, warehouse B, 115 of 110 kg at 5.200 vs PO 5.000 (+2%).
      expect(causesOf(results, 'pi-stt-mismatch', w.p1.id)).toEqual(['item-mismatch', 'price-over-po', 'qty-over-receipt', 'warehouse-mismatch']);
      expect(rowOf(results, 'pi-stt-mismatch', w.p1.id, 'price-over-po')?.amount).toBe('23000.00');
      expect(rowOf(results, 'pi-stt-mismatch', w.l1.id, 'po-over-billed')?.quantity).toBe('115.000');

      // pi-service-lines: p2 has no item and no STT line and sits on the INVENTORY account.
      expect(causesOf(results, 'pi-service-lines', w.p2.id)).toEqual(['inventory-account']);
      expect(causesOf(results, 'pi-service-lines', w.p1.id)).toEqual([]);

      // stt-billing: STT 1 has g1 billed and g3 not; Supplier accrual ledger 0 vs unbilled g3 + g2 = 40.000 + 5.000.
      expect(rowOf(results, 'stt-billing', w.stt1.id, 'will-be-partial')?.amount).toBe('40000.00');
      expect(rowOf(results, 'stt-billing', w.supplier.id, 'accrual-gl-diff')?.amount).toBe('-45000.00');
      expect(results.find((s) => s.id === 'stt-billing')!.rows.filter((r) => r.cause === 'line-billed-twice' && r.document.includes(tag))).toEqual([]);

      // legacy-revisions: both narration formats; the one on the cancelled invoice is still active.
      expect(causesOf(results, 'legacy-revisions', w.revCancelled.id)).toEqual(['cancelled-invoice-active-revision']);
      expect(causesOf(results, 'legacy-revisions', w.revLegacy.id)).toEqual(['legacy-revision']);
      expect(rowOf(results, 'legacy-revisions', w.revLegacy.id, 'legacy-revision')?.amount).toBe('1000.00');

      // approval-queue: a service line without account and an STT line already billed; every queued price revision.
      expect(causesOf(results, 'approval-queue', w.queuedInvoice.id)).toEqual(['receipt-line-billed', 'service-line-no-account']);
      expect(rowOf(results, 'approval-queue', w.queuedInvoice.id, 'service-line-no-account')?.supplier).toBe(w.supplier.name);
      expect(causesOf(results, 'approval-queue', w.queuedRevision.id)).toEqual(['revise-price-requeue']);

      // return-like: the manual stock-out noted as a return, and the manual "retur" journal to the Supplier.
      expect(causesOf(results, 'return-like', w.stockOutId)).toEqual(['manual-stock-out-return']);
      expect(rowOf(results, 'return-like', w.manualReturn.id, 'manual-journal-return')?.supplier).toBe(w.supplier.name);

      // po-discount: L2, 100 kg still to receive at 6.000 less 2% = 12.000.
      expect(rowOf(results, 'po-discount', w.l2.id, 'open-discounted-line')?.amount).toBe('12000.00');
      expect(causesOf(results, 'po-discount', w.l1.id)).toEqual([]);

      // The audit really ran read-only: the same transaction refuses a write (and is then rolled back).
      await expect(tx.$executeRaw`UPDATE parties SET name = name WHERE id = ${w.supplier.id}`).rejects.toThrow(/read-only/);
    });
  });
});
