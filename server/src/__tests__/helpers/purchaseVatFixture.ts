import Decimal from 'decimal.js';
import { vi } from 'vitest';
import type { PrismaClient, VatTreatment } from '@prisma/client';
import { systemAccounts } from '../../services/systemAccounts';
import { postOutbound } from '../../services/inventory/inventoryLedger';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { submitPurchaseInvoiceInTx, type SubmitPurchaseInvoiceInput } from '../../services/purchaseInvoiceSubmit';
import { submitPurchaseOrderInTx } from '../../services/purchaseOrderSubmit';
import { mappedAccount } from '../../services/systemAccounts';
import type { Tx } from './routeHarness';
import { createPurchaseFlowWorld, type PurchaseFlowWorld } from './purchaseFlowFixture';

/** Purchase VAT scenarios (step 12, rules 1 and 2) on the purchase-flow world, in a transaction that rolls back. */
export interface CompanyVat {
  taxStatus: 'PKP' | 'NON_PKP' | null;
  sharedPct?: number;
  defaultPct?: number | null;
}

export async function setCompanyVat(tx: Tx, year: number, vat: CompanyVat): Promise<void> {
  const data = {
    taxStatus: vat.taxStatus, pkpSince: vat.taxStatus === 'PKP' ? new Date(`${year}-01-01`) : null, pkpUntil: null,
    defaultVatPct: vat.taxStatus === null ? null : vat.defaultPct === undefined ? 11 : vat.defaultPct,
    sharedVatCreditPct: vat.sharedPct ?? null,
  };
  await tx.companySettings.upsert({ where: { slug: 'default' }, update: data, create: { slug: 'default', companyName: 'IT', ...data } });
}

class RollbackSentinel extends Error {}

export async function inPurchaseWorld(
  prisma: PrismaClient, state: { tx: Tx | null }, year: number, fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>,
): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createPurchaseFlowWorld(tx, year);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(`${year}-06-15T03:00:00Z`));
        await fn(tx, w);
      } finally {
        vi.useRealTimers();
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** An ordered PO of 100 kg at 10,000 with VAT. */
export async function orderWithVat(tx: Tx, w: PurchaseFlowWorld, day: string, vatTreatment?: VatTreatment | null, taxPct: number | undefined = 11) {
  const po = await submitPurchaseOrderInTx(tx, {
    date: day, partyId: w.supplierA.id,
    items: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 100, unit: w.item.unit, estimatedRate: 10_000, taxPct, vatTreatment }],
  }, w.userId);
  const [item] = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: po.id } });
  return { po, item: item! };
}

/** An STT of `qty` kg: at the typed cost, or priced by the PO. */
export async function receive(tx: Tx, w: PurchaseFlowWorld, day: string, opts: { qty?: number; cost?: number; order?: { po: { id: string }; item: { id: string } } } = {}) {
  const stt = await submitGoodsReceiptInTx(tx, {
    date: day, partyId: w.supplierA.id, purchaseOrderId: opts.order?.po.id ?? null,
    items: [{
      inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, quantity: opts.qty ?? 100, unit: w.item.unit,
      lockedUnitCost: opts.order ? 0 : opts.cost ?? 10_000, purchaseOrderItemId: opts.order?.item.id ?? null,
    }],
  }, w.userId);
  const line = await tx.goodsReceiptItem.findFirstOrThrow({ where: { goodsReceiptId: stt.id } });
  return { stt, line };
}

/** Goods used up: only the stock side, for the split between stock and 5.11. */
export async function consume(tx: Tx, w: PurchaseFlowWorld, day: string, qty: number): Promise<void> {
  await postOutbound(tx, {
    movementType: 'Out', itemId: w.item.id, warehouseId: w.warehouse.id, quantity: new Decimal(qty), date: new Date(day),
    fiscalYearId: w.fyId, createdById: w.userId, referenceType: 'ManualOut', referenceId: 'it-vat', referenceNumber: 'IT-VAT',
  } as Parameters<typeof postOutbound>[1]);
}

export interface BillLine { rate?: number; taxPct?: number; vatTreatment?: VatTreatment | null; qty?: number }

/** The payload that bills an STT line; `extra` adds lines such as freight. */
export function billPayload(w: PurchaseFlowWorld, day: string, receiptLineId: string, line: BillLine, extra: SubmitPurchaseInvoiceInput['items'] = []): SubmitPurchaseInvoiceInput {
  return {
    date: day, partyId: w.supplierA.id,
    items: [{
      itemName: w.item.name, quantity: line.qty ?? 100, unit: w.item.unit, rate: line.rate ?? 10_000, goodsReceiptItemId: receiptLineId,
      ...('taxPct' in line ? { taxPct: line.taxPct } : { taxPct: 11 }), ...('vatTreatment' in line ? { vatTreatment: line.vatTreatment } : {}),
    }, ...extra],
  };
}

export async function bill(tx: Tx, w: PurchaseFlowWorld, day: string, receiptLineId: string, line: BillLine, extra: SubmitPurchaseInvoiceInput['items'] = []) {
  return submitPurchaseInvoiceInTx(tx, billPayload(w, day, receiptLineId, line, extra), w.userId);
}

const NAMES = ['AP', 'ACCRUED_PAYABLE', 'TAX_INPUT'] as const;

/** The journal of a document as account name -> signed amount (debit +), e.g. `{ stock: '44000.00', AP: '-1110000.00' }`. */
export async function journalOf(tx: Tx, w: PurchaseFlowWorld, entryNumber: string): Promise<Record<string, string>> {
  const nameOf = new Map<string, string>([[w.accounts.inventory.id, 'stock'], [w.accounts.ppv.id, 'variance']]);
  for (const role of NAMES) nameOf.set((await mappedAccount(tx, role)).id, role);
  const items = await tx.journalItem.findMany({ where: { journalEntry: { entryNumber } } });
  const sums = items.reduce<Record<string, Decimal>>((acc, it) => {
    const name = nameOf.get(it.accountId) ?? it.accountId;
    return { ...acc, [name]: (acc[name] ?? new Decimal(0)).plus(it.debit.toString()).minus(it.credit.toString()) };
  }, {});
  return Object.fromEntries(Object.entries(sums).filter(([, v]) => !v.isZero()).map(([k, v]) => [k, v.toFixed(2)]));
}

/** The balance of PPN Masukan from the ledger rows of the test year that still count. */
export async function inputVatBalance(tx: Tx, w: PurchaseFlowWorld): Promise<string> {
  const account = await mappedAccount(tx, 'TAX_INPUT');
  const sum = await tx.accountingLedgerEntry.aggregate({ where: { accountId: account.id, fiscalYearId: w.fyId, isCancelled: false }, _sum: { debit: true, credit: true } });
  return new Decimal(sum._sum.debit?.toString() ?? 0).minus(sum._sum.credit?.toString() ?? 0).toFixed(2);
}

export async function stockOf(tx: Tx, w: PurchaseFlowWorld): Promise<{ qty: string; value: string; average: string }> {
  const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } });
  return { qty: Number(item.currentStock).toString(), value: Number(item.stockValue).toFixed(2), average: Number(item.averageCost).toFixed(2) };
}
