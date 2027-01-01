/**
 * Integration test: data part of the purchase line accounts migration (E5-R10, PR-7.7a1). The SQL is
 * read from prisma/migrations/20261130100000_purchase_line_accounts/migration.sql (its
 * purchase-line-accounts-data markers) and run inside a rollback transaction on invoices posted here
 * by the live submit with landed-cost lines (equal to the old spread by amount: no tax, no
 * potongan), then put back in the shape the old submit left (asBeforeLineAccounts):
 * - pool + item lines: the line without item and STT becomes is_landed_cost, and each STT line's
 *   landed_share equals the landed cost its journal posted (its Revaluation), rounding cent included;
 * - a line without item on an invoice without item lines, and a pool that nets to 0: no landed cost,
 *   landed_share 0 on the item lines;
 * - a cancelled invoice and an invoice whose shares are already stored are left as they are;
 * - a price-revised invoice: without landed cost filled with 0; with landed cost (item line or the
 *   landed line revised) held in purchase_upgrade_holds with landed_share left NULL and its journals
 *   untouched, since the old revise rewrote amounts without a new spread (the accountant decides);
 * - run twice: the same values;
 * - lines but no goods_receipt_item_id column (loose SQL not applied): RAISE.
 * Also GET /api/coa/flat?rule=purchase_line lists only the accounts PURCHASE_LINE_RULE accepts.
 * Fiscal year 2214.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import {
  assertApClean, createPurchaseFlowWorld, createPurchaseLineAccount, invoicePayload, piServiceLine, receiveGoods,
  type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import coaRouter from '../../routes/coa';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2214;
const DAY = `${YEAR}-03-10`;

const MIGRATION = join(__dirname, '../../../prisma/migrations/20261130100000_purchase_line_accounts/migration.sql');
const BEGIN = '-- purchase-line-accounts-data:begin';
const END = '-- purchase-line-accounts-data:end';

/** The DO block between the markers: the one source of the backfill SQL. */
function dataSql(): string {
  const text = readFileSync(MIGRATION, 'utf8');
  const sql = text.slice(text.indexOf(BEGIN) + BEGIN.length, text.indexOf(END)).trim();
  if (!sql.startsWith('DO ')) throw new Error('purchase-line-accounts data part is not a single DO block');
  return sql;
}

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

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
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

const money = (v: Decimal.Value | { toString(): string } | null) => (v === null ? null : new Decimal(v.toString()).toFixed(2));

/** Lines of an invoice as the backfill leaves them, keyed by item name. */
async function linesOf(tx: Tx, invoiceId: string) {
  const rows = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: invoiceId } });
  return rows.map((r) => ({
    id: r.id, itemName: r.itemName, goodsReceiptItemId: r.goodsReceiptItemId, isLandedCost: r.isLandedCost,
    landedShare: money(r.landedShare), accountId: r.accountId,
  }));
}

/**
 * The shape an invoice had before the line-account columns were filled: no landed_share, no
 * is_landed_cost (the live submit writes both since PR-7.7a2).
 */
async function asBeforeLineAccounts<T extends { id: string }>(tx: Tx, invoice: T): Promise<T> {
  await tx.purchaseInvoiceItem.updateMany({ where: { purchaseInvoiceId: invoice.id }, data: { landedShare: null, isLandedCost: false } });
  return invoice;
}

/** Landed cost the old journal posted per STT line: its PurchaseInvoice Revaluation on the STT movement. */
async function postedShares(tx: Tx, invoiceId: string, lines: { id: string; stockMovementId: string | null }[]) {
  const revals = await tx.stockMovement.findMany({
    where: { movementType: 'Revaluation', referenceType: 'PurchaseInvoice', referenceId: invoiceId, isCancelled: false },
  });
  return new Map(lines.map((l) => [l.id, money(revals.find((r) => r.adjustsMovementId === l.stockMovementId)?.valueDelta ?? 0)]));
}

/** Three STT lines of 100 kg at a locked 1.000 (so the PI delta per line is its landed share only). */
async function receiveThree(tx: Tx, w: PurchaseFlowWorld, day = DAY) {
  return receiveGoods(tx, w, { day, lines: [{ qty: 100, lockedUnitCost: 1000 }, { qty: 100, lockedUnitCost: 1000 }, { qty: 100, lockedUnitCost: 1000 }] });
}

d('purchase line accounts migration data (E5-R10)', () => {
  it('spreads the pool like the old submit: landed lines flagged, landed_share = the posted landed cost per line', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveThree(tx, w);
      const expense = await createPurchaseLineAccount(tx);
      const base = invoicePayload(w, { day: DAY, lines: stt.lines.map((l) => ({ goodsReceiptItemId: l.id, qty: 100, rate: 1000 })) });
      // Pool 999 (angkut, no item, no STT) + biayaLain 1 = 1.000 over three equal lines: 333,33 / 333,33 / 333,34.
      const pi = await asBeforeLineAccounts(tx, await submitPurchaseInvoiceInTx(tx, {
        ...base, biayaLain: 1, items: [...base.items, piServiceLine(expense.id, { itemName: 'Angkut gabah', rate: 999, isLandedCost: true })],
      }, w.userId));

      const before = await linesOf(tx, pi.id);
      expect(before.every((l) => l.landedShare === null && !l.isLandedCost)).toBe(true);

      await tx.$executeRawUnsafe(dataSql());

      const after = await linesOf(tx, pi.id);
      const posted = await postedShares(tx, pi.id, stt.lines);
      const sttLines = after.filter((l) => l.goodsReceiptItemId);
      expect(sttLines).toHaveLength(3);
      for (const l of sttLines) {
        expect(l.isLandedCost).toBe(false);
        expect(l.landedShare).toBe(posted.get(l.goodsReceiptItemId!));
      }
      expect(sttLines.map((l) => l.landedShare).sort()).toEqual(['333.33', '333.33', '333.34']);
      const angkut = after.find((l) => l.itemName === 'Angkut gabah')!;
      expect(angkut).toMatchObject({ isLandedCost: true, landedShare: null });
      expect(sttLines.reduce((s, l) => s.plus(l.landedShare!), new Decimal(0)).toFixed(2)).toBe('1000.00');

      // account_id of old lines is not changed.
      expect(after.map((l) => l.accountId).sort()).toEqual(before.map((l) => l.accountId).sort());

      // A second run changes nothing.
      await tx.$executeRawUnsafe(dataSql());
      expect(await linesOf(tx, pi.id)).toEqual(after);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('no item lines, or a pool that nets to 0: nothing is landed cost and item lines get landed_share 0', async () => {
    await inWorld(async (tx, w) => {
      const expense = await createPurchaseLineAccount(tx);
      // Service only: a line without item, but no item line to spread it over.
      const service = await submitPurchaseInvoiceInTx(tx, {
        date: DAY, partyId: w.supplierA.id, items: [piServiceLine(expense.id, { itemName: 'Servis mesin', rate: 5_000_000 })],
      }, w.userId);
      // STT line + 1.000 angkut + biayaLain −1.000: pool 0, the old submit spread nothing.
      const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 1000 }] });
      const base = invoicePayload(w, { day: DAY, lines: [{ goodsReceiptItemId: stt.lines[0]!.id, qty: 100, rate: 1000 }] });
      const zero = await asBeforeLineAccounts(tx, await submitPurchaseInvoiceInTx(tx, {
        ...base, biayaLain: -1000, items: [...base.items, piServiceLine(expense.id, { itemName: 'Angkut', rate: 1000, isLandedCost: true })],
      }, w.userId));

      await tx.$executeRawUnsafe(dataSql());

      expect(await linesOf(tx, service.id)).toEqual([expect.objectContaining({ isLandedCost: false, landedShare: null })]);
      const zeroLines = await linesOf(tx, zero.id);
      expect(zeroLines.find((l) => l.goodsReceiptItemId)).toMatchObject({ isLandedCost: false, landedShare: '0.00' });
      expect(zeroLines.find((l) => !l.goodsReceiptItemId)).toMatchObject({ isLandedCost: false, landedShare: null });
      expect(await postedShares(tx, zero.id, stt.lines)).toEqual(new Map([[stt.lines[0]!.id, '0.00']]));

      await tx.$executeRawUnsafe(dataSql());
      expect(await linesOf(tx, zero.id)).toEqual(zeroLines);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('leaves a cancelled invoice and an invoice whose shares are stored as they are', async () => {
    await inWorld(async (tx, w) => {
      const expense = await createPurchaseLineAccount(tx);
      const post = async () => {
        const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 1000 }] });
        const base = invoicePayload(w, { day: DAY, lines: [{ goodsReceiptItemId: stt.lines[0]!.id, qty: 100, rate: 1000 }] });
        return asBeforeLineAccounts(tx, await submitPurchaseInvoiceInTx(tx, {
          ...base, items: [...base.items, piServiceLine(expense.id, { itemName: 'Angkut', rate: 500, isLandedCost: true })],
        }, w.userId));
      };
      const cancelled = await post();
      await cancelPurchaseInvoiceInTx(tx, cancelled.id);
      const stored = await post();
      // As a 7.7a2 submit would leave it: shares written, here on purpose not the old rule's 500.
      await tx.purchaseInvoiceItem.updateMany({ where: { purchaseInvoiceId: stored.id, inventoryItemId: { not: null } }, data: { landedShare: 123.45 } });

      await tx.$executeRawUnsafe(dataSql());

      expect((await linesOf(tx, cancelled.id)).every((l) => l.landedShare === null && !l.isLandedCost)).toBe(true);
      const storedLines = await linesOf(tx, stored.id);
      expect(storedLines.find((l) => l.goodsReceiptItemId)?.landedShare).toBe('123.45');
      expect(storedLines.find((l) => !l.goodsReceiptItemId)?.isLandedCost).toBe(false);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('fills a price-revised invoice without landed cost: its item lines get landed_share 0', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 1000 }] });
      const pi = await asBeforeLineAccounts(tx, await submitPurchaseInvoiceInTx(tx, invoicePayload(w, { day: DAY, lines: [{ goodsReceiptItemId: stt.lines[0]!.id, qty: 100, rate: 1000 }] }), w.userId));
      const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      await revisePurchaseInvoiceInTx(tx, { invoiceId: pi.id, lines: [{ itemId: line.id, newRate: 1100 }], reason: 'Harga final dari Supplier naik' }, w.userId);

      await tx.$executeRawUnsafe(dataSql());

      expect(await linesOf(tx, pi.id)).toEqual([expect.objectContaining({ isLandedCost: false, landedShare: '0.00' })]);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('holds a price-revised invoice with landed cost for the accountant: no shares filled, journals untouched, once', async () => {
    await inWorld(async (tx, w) => {
      const expense = await createPurchaseLineAccount(tx);
      // Two STT lines 60.000 / 40.000 + angkut 10.000: the JV posted 6.000 / 4.000.
      const post = async () => {
        const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 600 }, { qty: 100, lockedUnitCost: 400 }] });
        const base = invoicePayload(w, {
          day: DAY, lines: [{ goodsReceiptItemId: stt.lines[0]!.id, qty: 100, rate: 600 }, { goodsReceiptItemId: stt.lines[1]!.id, qty: 100, rate: 400 }],
        });
        // Unflagged before the revisions: the old revise priced a landed line like any other (to 5.11).
        return asBeforeLineAccounts(tx, await submitPurchaseInvoiceInTx(tx, {
          ...base, items: [...base.items, piServiceLine(expense.id, { itemName: 'Angkut', rate: 10_000, isLandedCost: true })],
        }, w.userId));
      };
      // An item line revised (A 60.000 -> 90.000: the current amounts would give A 6.923,08)...
      const itemRevised = await post();
      const a = (await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: itemRevised.id, goodsReceiptItemId: { not: null } } }))
        .find((l) => new Decimal(l.amount.toString()).eq(60_000))!;
      await revisePurchaseInvoiceInTx(tx, { invoiceId: itemRevised.id, lines: [{ itemId: a.id, newRate: 900 }], reason: 'Harga final dari Supplier naik' }, w.userId);
      // ...and the landed-cost line revised (angkut 10.000 -> 15.000, the +5.000 went to 5.11).
      const poolRevised = await post();
      const angkut = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: poolRevised.id, inventoryItemId: null } });
      await revisePurchaseInvoiceInTx(tx, { invoiceId: poolRevised.id, lines: [{ itemId: angkut.id, newRate: 15_000 }], reason: 'Ongkos angkut final naik' }, w.userId);
      const held = [itemRevised.id, poolRevised.id];
      const journals = () => tx.journalItem.findMany({
        where: { journalEntry: { OR: [{ entryNumber: { startsWith: `JV-${itemRevised.invoiceNumber}` } }, { entryNumber: { startsWith: `JV-${poolRevised.invoiceNumber}` } }] } },
        select: { id: true, debit: true, credit: true, accountId: true }, orderBy: { id: 'asc' },
      });
      const before = await journals();
      expect(before.length).toBeGreaterThan(0);

      for (let run = 0; run < 2; run++) {
        await tx.$executeRawUnsafe(dataSql());
        for (const id of held) {
          expect((await linesOf(tx, id)).every((l) => l.landedShare === null && !l.isLandedCost)).toBe(true);
        }
        const holds = await tx.purchaseUpgradeHold.findMany({ where: { purchaseInvoiceId: { in: held } }, orderBy: { purchaseInvoiceId: 'asc' } });
        expect(holds).toHaveLength(2);
        for (const h of holds) {
          expect(h).toMatchObject({ source: 'purchase_line_accounts', reason: 'price-revised-landed-cost', decidedAt: null, decision: null });
          expect(Number((h.facts as { item_lines: number }).item_lines)).toBe(2);
        }
      }
      expect(await journals()).toEqual(before);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('raises when invoice lines exist but goods_receipt_item_id does not (loose SQL not applied)', async () => {
    let caught: unknown;
    try {
      await prisma.$transaction(async (tx) => {
        state.tx = tx;
        const w = await createPurchaseFlowWorld(tx, YEAR);
        const expense = await createPurchaseLineAccount(tx);
        await submitPurchaseInvoiceInTx(tx, {
          date: DAY, partyId: w.supplierA.id, items: [piServiceLine(expense.id, { itemName: 'Servis', rate: 1000 })],
        }, w.userId);
        // DDL is transactional: the rename is rolled back with everything else.
        await tx.$executeRawUnsafe('ALTER TABLE "purchase_invoice_items" RENAME COLUMN "goods_receipt_item_id" TO "goods_receipt_item_id_x"');
        await tx.$executeRawUnsafe(dataSql());
        throw new RollbackSentinel();
      }, { timeout: 60000 });
    } catch (e) {
      caught = e;
    } finally {
      state.tx = null;
      systemAccounts.invalidateCache();
    }
    expect(caught).not.toBeInstanceOf(RollbackSentinel);
    expect(String((caught as Error)?.message)).toMatch(/no goods_receipt_item_id column/);
  });
});

d('GET /api/coa/flat?rule=purchase_line (PURCHASE_LINE_RULE picker)', () => {
  it('lists expense and prepaid accounts only; an unknown rule is refused', async () => {
    await inWorld(async (tx, w) => {
      const expense = await createPurchaseLineAccount(tx);
      const prepaid = await createPurchaseLineAccount(tx, { prepaid: true });
      const plainAsset = await tx.account.create({
        data: { name: 'IT-PLA aset', accountNumber: `IT-PLA-ASET-${Date.now()}`, accountType: 'ASSET', rootType: 'ASSET' },
      });

      const all = await callRoute(coaRouter, 'get', '/flat');
      expect(all.status).toBe(200);
      const allIds = new Set(all.body.map((a: { id: string }) => a.id));
      for (const id of [expense.id, prepaid.id, plainAsset.id, w.accounts.inventory.id]) expect(allIds.has(id)).toBe(true);

      const r = await callRoute(coaRouter, 'get', '/flat', { query: { rule: 'purchase_line' } });
      expect(r.status).toBe(200);
      const ids = new Set(r.body.map((a: { id: string }) => a.id));
      expect(ids.has(expense.id)).toBe(true);
      expect(ids.has(prepaid.id)).toBe(true);
      expect(ids.has(plainAsset.id)).toBe(false);
      expect(ids.has(w.accounts.inventory.id)).toBe(false);
      expect(r.body.every((a: { rootType: string; isGroup: boolean }) => !a.isGroup && (a.rootType === 'EXPENSE' || a.rootType === 'ASSET'))).toBe(true);
      expect(r.body.filter((a: { rootType: string }) => a.rootType === 'ASSET').map((a: { id: string }) => a.id)).not.toContain(plainAsset.id);

      const bad = await callRoute(coaRouter, 'get', '/flat', { query: { rule: 'toString' } });
      expect(bad).toEqual({ status: 400, body: { error: 'Aturan daftar akun tidak dikenal.' } });
    });
  });
});
