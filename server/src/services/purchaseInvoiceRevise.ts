// Price revision of a Submitted/Paid purchase invoice whose goods may already be consumed
// (cancel + recreate could drive stock negative). Delta = (new rate - old rate) x qty. A line with
// an inventory item follows the one purchase variance rule (services/purchasePriceVariance.ts,
// E3-R10), per item over all its lines on the invoice at once on the item's global stock: the part for
// goods still in stock is a Revaluation of the item through the value ledger (reference
// 'PurchaseRevision', adjusting the STT movement, which is never rewritten), the rest (goods already
// gone, or a decrease beyond stock_value) goes to 5.11, never to COGS. A line without item goes to
// its own account when that passes PURCHASE_LINE_RULE, else 5.11; a landed-cost line is refused
// (PI_REVISE_LANDED_LINE) and the landed shares stay as posted. Counter entry is always the mapped
// AP account: delta > 0 CRs it, delta < 0 DRs it. The journal carries sourceKeys.purchaseRevision,
// so cancelling the invoice voids it with its Revaluation rows.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { updateAccountBalance, recalcPartyOutstanding } from '../utils/accountBalance';
import { systemAccounts, mappedAccount } from '../services/systemAccounts';
import { generateDocumentNumber } from '../utils/documentNumber';
import { resolveJournalFiscalYear } from '../utils/periodGuard';
import { logger } from '../lib/logger';
import { lockInventoryRows } from './inventory/stockLocks';
import { inventoryAccountFor } from './inventory/itemAccount';
import { postPurchaseVarianceInTx, purchaseVarianceAccount, type PurchaseVarianceLine } from './purchasePriceVariance';
import { sourceKeys } from './ledger/journalSource';
import { PURCHASE_LINE_RULE, assertPostableAccount } from './ledger/accountGuard';

type Tx = Prisma.TransactionClient;

/** Error code (400): a landed-cost line cannot be revised yet (until the allocation table, 7.11a). */
export const PI_REVISE_LANDED_LINE = 'PI_REVISE_LANDED_LINE';

interface ReviseTargetLine { id: string; itemName: string; isLandedCost: boolean }

/**
 * Refuses (PI_REVISE_LANDED_LINE) a revision that names a landed-cost line of the invoice: its
 * value sits in the STT lines' landed shares (landed_share), which a revision keeps as posted;
 * revising it needs the allocation table of 7.11a. Shared by the post and the approval queue, so
 * an approver never receives a revision bound to fail. Ids not on the invoice are left to the caller.
 */
export function assertNoLandedLineRevised(
  items: readonly ReviseTargetLine[],
  lines: ReadonlyArray<{ itemId?: unknown }>,
): void {
  const byId = new Map(items.map((it) => [it.id, it]));
  for (const ln of lines) {
    const item = byId.get(String(ln.itemId));
    if (item?.isLandedCost) {
      throw new BusinessError(
        `Baris biaya perolehan "${item.itemName}" belum bisa direvisi harganya. Batalkan Invoice lalu buat ulang.`,
        PI_REVISE_LANDED_LINE,
      );
    }
  }
}

/** True when the line account passes PURCHASE_LINE_RULE (the one rule for service-line accounts). */
async function passesPurchaseLineRule(tx: Tx, accountId: string): Promise<boolean> {
  try {
    await assertPostableAccount(tx, accountId, PURCHASE_LINE_RULE);
    return true;
  } catch (e) {
    if (e instanceof BusinessError) return false;
    throw e;
  }
}

export interface ReviseLineInput {
  /** PurchaseInvoiceItem.id */
  itemId: string;
  /** Harga baru per unit (rate). */
  newRate: number;
}

export interface RevisePurchaseInvoiceInput {
  invoiceId: string;
  lines: ReviseLineInput[];
  reason: string;
}


/**
 * Narration of a price revision journal. The journal names no invoice line, so the value-ledger
 * migration (20261112200000_inventory_value_ledger, step 3) finds a revised invoice by this prefix:
 * keep 'Revisi harga <invoice number> (' unchanged.
 */
export const reviseJournalNarration = (invoiceNumber: string, supplierName: string, reason: string): string =>
  `Revisi harga ${invoiceNumber} (${supplierName}): ${reason}`;

export async function revisePurchaseInvoiceInTx(
  tx: Tx,
  input: RevisePurchaseInvoiceInput,
  userId: string,
) {
  if (!input.reason || input.reason.trim().length < 10) {
    throw new BusinessError('Alasan revisi harga wajib diisi (minimal 10 karakter).');
  }

  // The invoice row first (step 1 of the lock order in services/inventory/stockLocks.ts, as PI
  // cancel claims it before its items): a concurrent cancel or revise of this invoice waits here,
  // and the status read below comes after the lock. Then its items, before reading their stock and
  // average and before the journal locks its accounts: the WAC correction works on figures no
  // concurrent posting can change.
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${input.invoiceId} FOR UPDATE`;
  const lineItems = await tx.purchaseInvoiceItem.findMany({
    where: { purchaseInvoiceId: input.invoiceId },
    select: { inventoryItemId: true },
  });
  await lockInventoryRows(tx, { itemIds: lineItems.flatMap((l) => (l.inventoryItemId ? [l.inventoryItemId] : [])) });

  const invoice = await tx.purchaseInvoice.findUnique({
    where: { id: input.invoiceId },
    include: {
      supplier: { select: { name: true } },
      items: {
        include: {
          goodsReceiptItem: { select: { stockMovementId: true } },
          inventoryItem: { select: { id: true, name: true, currentStock: true, accountId: true } },
        },
      },
    },
  });
  if (!invoice) throw new BusinessError('Invoice pembelian tidak ditemukan.');
  if (invoice.status === 'Cancelled') throw new BusinessError('Invoice sudah dibatalkan, tidak bisa direvisi.');
  if (invoice.status === 'Draft') throw new BusinessError('Invoice masih Draft. Edit langsung, bukan revisi harga.');

  // The revision journal is dated now and belongs to the fiscal year of that date, not the
  // invoice's: a PI from a closed year can still be revised, its correction lands in the open
  // year. Rejected only when the revision date's own year is closed or missing.
  const now = new Date();
  const journalFy = await resolveJournalFiscalYear(tx, now);

  const lineMap = new Map(invoice.items.map((it) => [it.id, it]));

  // Resolve accounts once.
  const varianceAccount = await purchaseVarianceAccount(tx);
  const apAccount = await mappedAccount(tx, 'AP');
  const defaultInv = await systemAccounts.getAccount('INVENTORY');

  // Journal lines accumulator (net per account → satu baris per akun).
  const drByAccount = new Map<string, Decimal>();
  const crByAccount = new Map<string, Decimal>();
  const addDR = (acc: string, v: Decimal) => drByAccount.set(acc, (drByAccount.get(acc) ?? new Decimal(0)).plus(v));
  const addCR = (acc: string, v: Decimal) => crByAccount.set(acc, (crByAccount.get(acc) ?? new Decimal(0)).plus(v));

  let totalDelta = new Decimal(0);
  const perLineLog: Array<Record<string, unknown>> = [];
  // The revised inventory lines (by invoice line id); split per item further down.
  const revisedInventory = new Map<string, { delta: Decimal; log: Record<string, unknown> }>();
  const addSigned = (accountId: string, v: Decimal) => (v.gt(0) ? addDR(accountId, v) : v.lt(0) ? addCR(accountId, v.abs()) : undefined);

  for (const ln of input.lines) {
    const item = lineMap.get(ln.itemId);
    if (!item) throw new BusinessError(`Baris invoice ${ln.itemId} tidak ditemukan di PI ini.`);
    assertNoLandedLineRevised([item], [ln]);

    const qty = new Decimal(item.quantity.toString());
    const oldRate = new Decimal(item.rate.toString());
    const newRate = new Decimal(ln.newRate);
    if (newRate.lt(0)) throw new BusinessError('Harga baru tidak boleh negatif.');
    const lineDelta = newRate.minus(oldRate).mul(qty).toDecimalPlaces(2);
    if (lineDelta.isZero()) continue; // tidak ada perubahan untuk baris ini

    totalDelta = totalDelta.plus(lineDelta);
    const log = { itemName: item.itemName, oldRate: oldRate.toString(), newRate: newRate.toString(), qty: qty.toString() };

    if (item.inventoryItemId && item.inventoryItem) {
      revisedInventory.set(item.id, { delta: lineDelta, log });
    } else {
      // No inventory item (a service or cost line): to the line's own account when it passes
      // PURCHASE_LINE_RULE, else 5.11 (an old line stored on Persediaan must not move 1.4.x without
      // stock_value; plan §2.6, owner decision #9).
      const lineAccountId = (await passesPurchaseLineRule(tx, item.accountId)) ? item.accountId : varianceAccount.id;
      addSigned(lineAccountId, lineDelta);
      perLineLog.push({ ...log, lineAccountId });
    }

    // Update baris PI: rate + amount. amount baru = amount lama + lineDelta
    // (delta murni dari perubahan rate × qty; komponen pajak/potongan lain
    // tidak ikut berubah di revisi harga sederhana ini).
    const newAmount = new Decimal(item.amount.toString()).plus(lineDelta).toDecimalPlaces(2);
    await tx.purchaseInvoiceItem.update({
      where: { id: item.id },
      data: { rate: newRate.toNumber(), amount: newAmount.toNumber() },
    });
  }

  // Every inventory line of a revised item, in invoice order, split together on the item's stock
  // as submit does (plan §2.5): a line left unchanged keeps its share with delta 0, so a revision
  // and a cancel + resubmit at the same prices split the same way between 1.4.x and 5.11. Spread
  // over the physical quantity a line covers: the STT quantity it bills (refaksi included), or its
  // own quantity for a line without STT.
  const revisedItemIds = new Set(invoice.items.flatMap((it) => (revisedInventory.has(it.id) && it.inventoryItemId ? [it.inventoryItemId] : [])));
  const varianceByItem = new Map<string, { item: { accountId: string | null }; lines: PurchaseVarianceLine[]; logs: Array<Record<string, unknown> | null> }>();
  for (const it of invoice.items) {
    if (!it.inventoryItemId || !it.inventoryItem || it.isLandedCost || !revisedItemIds.has(it.inventoryItemId)) continue;
    const qtyBasis = new Decimal((it.receiptQtyCovered ?? it.quantity).toString());
    const revised = revisedInventory.get(it.id);
    if (!revised && qtyBasis.lte(0)) continue;
    const group = varianceByItem.get(it.inventoryItemId) ?? { item: it.inventoryItem, lines: [], logs: [] };
    group.lines.push({
      delta: revised?.delta ?? new Decimal(0), qtyBasis, adjustsMovementId: it.goodsReceiptItem?.stockMovementId ?? null,
      notes: `Revisi harga Invoice pembelian ${invoice.invoiceNumber}: ${it.itemName}`,
    });
    group.logs.push(revised?.log ?? null);
    varianceByItem.set(it.inventoryItemId, group);
  }

  // Part still in stock -> Revaluation + the item's inventory account; part for goods already gone
  // (or a decrease beyond stock_value) -> 5.11 Selisih Harga Pembelian.
  for (const [itemId, group] of varianceByItem) {
    const posted = await postPurchaseVarianceInTx(tx, {
      itemId, lines: group.lines, referenceType: 'PurchaseRevision', referenceId: invoice.id,
      referenceNumber: invoice.invoiceNumber, date: now, fiscalYearId: journalFy.id, userId,
    });
    const invAccId = (await inventoryAccountFor(tx, group.item)) ?? defaultInv.id;
    addSigned(invAccId, posted.inventory);
    addSigned(varianceAccount.id, posted.variance);
    perLineLog.push(...posted.lines.flatMap((postedLine, n) => {
      const log = group.logs[n];
      return log ? [{
        ...log,
        qtyBasis: new Decimal(group.lines[n].qtyBasis).toString(),
        toStock: postedLine.inventory.toString(),
        toVariance: postedLine.variance.toString(),
      }] : [];
    }));
  }

  if (totalDelta.isZero()) {
    throw new BusinessError('Tidak ada perubahan harga (semua baris sama dengan harga lama).');
  }

  // Lawan delta → Hutang Usaha (2.1.1).
  if (totalDelta.gt(0)) addCR(apAccount.id, totalDelta);
  else addDR(apAccount.id, totalDelta.abs());

  // Build JE lines dari akumulator.
  const jeItems: { accountId: string; debit: number; credit: number; partyId?: string | null; description: string }[] = [];
  for (const [accId, v] of drByAccount) {
    if (v.isZero()) continue;
    jeItems.push({ accountId: accId, debit: v.toDecimalPlaces(2).toNumber(), credit: 0, partyId: accId === apAccount.id ? invoice.partyId : null, description: `Revisi harga ${invoice.invoiceNumber}` });
  }
  for (const [accId, v] of crByAccount) {
    if (v.isZero()) continue;
    jeItems.push({ accountId: accId, debit: 0, credit: v.toDecimalPlaces(2).toNumber(), partyId: accId === apAccount.id ? invoice.partyId : null, description: `Revisi harga ${invoice.invoiceNumber}` });
  }

  // Sanity: JE balance.
  const sumDr = jeItems.reduce((s, i) => s.plus(i.debit), new Decimal(0));
  const sumCr = jeItems.reduce((s, i) => s.plus(i.credit), new Decimal(0));
  if (sumDr.minus(sumCr).abs().gt(0.01)) {
    throw new BusinessError(`Jurnal revisi tidak balance (DR ${sumDr} vs CR ${sumCr}). Revisi dibatalkan.`);
  }

  const entryNumber = await generateDocumentNumber(tx, 'JV', now, journalFy.id);
  const je = await tx.journalEntry.create({
    data: {
      entryNumber,
      sourceType: 'SYSTEM_DOC',
      sourceKey: sourceKeys.purchaseRevision(invoice.id, entryNumber),
      date: now,
      narration: reviseJournalNarration(invoice.invoiceNumber, invoice.supplier.name, input.reason.trim()),
      status: 'Submitted',
      submittedAt: now,
      fiscalYearId: journalFy.id,
      createdBy: userId,
      items: { create: jeItems.map((i) => ({ accountId: i.accountId, debit: i.debit, credit: i.credit, partyId: i.partyId ?? null, description: i.description })) },
    },
  });

  await tx.accountingLedgerEntry.createMany({
    data: jeItems.map((i) => ({
      date: now,
      accountId: i.accountId,
      partyId: i.partyId ?? null,
      debit: i.debit,
      credit: i.credit,
      referenceType: 'JournalEntry',
      referenceId: je.id,
      description: i.description,
      fiscalYearId: journalFy.id,
    })),
  });
  for (const i of jeItems) {
    await updateAccountBalance(tx, i.accountId, i.debit, i.credit);
  }

  // Update header grandTotal + outstanding.
  const newGrandTotal = new Decimal(invoice.grandTotal.toString()).plus(totalDelta).toDecimalPlaces(2);
  const newOutstanding = Decimal.max(
    new Decimal(invoice.outstanding.toString()).plus(totalDelta),
    new Decimal(0),
  ).toDecimalPlaces(2);
  // Status: kalau outstanding > 0 dan sebelumnya Paid → jadi PartiallyPaid.
  let newStatus = invoice.status;
  if (newOutstanding.gt(0) && (invoice.status === 'Paid')) newStatus = 'PartiallyPaid';
  else if (newOutstanding.isZero() && invoice.status === 'PartiallyPaid') newStatus = 'Paid';

  await tx.purchaseInvoice.update({
    where: { id: invoice.id },
    data: {
      grandTotal: newGrandTotal.toNumber(),
      outstanding: newOutstanding.toNumber(),
      status: newStatus,
      notes: (invoice.notes ? invoice.notes + ' | ' : '') + `[Revisi harga ${now.toISOString().slice(0, 10)}] ${input.reason.trim()}`,
    },
  });

  await recalcPartyOutstanding(tx, invoice.partyId);

  logger.info(
    { invoiceNumber: invoice.invoiceNumber, totalDelta: totalDelta.toString(), jvNumber: entryNumber, lines: perLineLog, reason: input.reason.trim(), userId },
    'Purchase invoice price revised',
  );

  return tx.purchaseInvoice.findUnique({
    where: { id: invoice.id },
    include: { items: true, supplier: { select: { name: true } } },
  });
}
