import { randomUUID } from 'node:crypto';
import { Prisma, type VatTreatment } from '@prisma/client';
import Decimal from 'decimal.js';
import { assertDateOrder } from '../utils/dateOrder';
import { BusinessError } from '../utils/errors';
import { updateAccountBalance, recalcPartyOutstanding } from '../utils/accountBalance';
import { assertPartySideLocked } from './ledger/partySides';
import { postableMappedAccount } from './ledger/systemRoleAccounts';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { systemAccounts } from './systemAccounts';
import { computePurchaseInvoiceTotals } from './purchaseInvoiceCalc';
import { resolvePurchaseLineType, resolvePurchaseOrderIdFromReceipts } from './purchaseInvoiceLinks';
import { lockInventoryRows } from './inventory/stockLocks';
import { postPurchaseVarianceInTx, purchaseVarianceAccount, type PurchaseVarianceLine } from './purchasePriceVariance';
import {
  assertLinkedLinesMatch, assessSoftMatch, matchSnapshot, recordMatchOverride, resolveMatchOverride, type MatchApproval,
} from './purchaseInvoiceMatch';
import { lockPurchaseOrderLines } from './purchasing/purchaseOrderLocks';
import { planPurchaseInvoiceLines } from './purchaseInvoiceLineAccounts';
import { withPurchaseRates } from './purchasing/purchaseLineVat';
import { assertJournalLines } from '../utils/journalLineRules';
import { assertNoRepeatedReceiptLine, planReceiptBilling, type BillingMode, type ReceiptBillingPlan } from './purchaseBilling';
import { syncReceiptBillingInTx } from './purchaseBillingSync';
import { landedAllocationRows, postLandedAllocations, type LandedBasis } from './purchaseLandedCost';
import { externalAllocationRows, externalDeltaByTarget, landedTargetIdsOf } from './purchaseLandedTargets';

type Tx = Prisma.TransactionClient;

export interface SubmitPurchaseInvoiceInput {
  date: string;
  partyId: string;
  items: Array<{
    itemName: string;
    inventoryItemId?: string | null;
    warehouseId?: string | null;
    quantity: number;
    unit?: string | null;
    rate: number;
    discount?: number;
    taxPct?: number;
    pphPct?: number;
    potonganItem?: number;
    kualitas?: string | null;
    refaksi?: number | null;
    timbanganTruk?: number | null;
    timbanganDiterima?: number | null;
    nomorMobil?: string | null;
    description?: string | null;
    itemType?: string;
    /** Optional: link to STT/BPB line. When set, PI does NOT create a stock
     * movement for this line (STT already did). PI posts variance against
     * STT's provisional cost instead. */
    goodsReceiptItemId?: string | null;
    /** E5-R12: how an STT-linked line bills its STT line; empty = final (owner decision #13). */
    billingMode?: BillingMode | null;
    /** E5-R10: the account of a line without item and STT (required unless isLandedCost; PURCHASE_LINE_RULE). */
    accountId?: string | null;
    /** E5-R10: a line without item and STT that is landed cost, spread over the STT lines by DPP. */
    isLandedCost?: boolean;
    /** E5-R14: STT lines of any Supplier a landed-cost line is spread over instead of this invoice's own. */
    landedTargets?: Array<{ goodsReceiptItemId: string }> | null;
    /** E5-R14: the weight over landedTargets; DPP (default) or QTY. */
    landedBasis?: LandedBasis | null;
    /** Rule 2: what happens to the line's VAT; needed at a PKP company when the line has VAT. */
    vatTreatment?: VatTreatment | null;
  }>;
  dueDate?: string | null;
  notes?: string | null;
  terms?: string | null;
  biayaLain?: number;
  /** E5-R10: the account of biayaLain; without it biayaLain is landed cost (needs STT lines). */
  biayaLainAccountId?: string | null;
  taxPct?: number;
  potongan?: number;
  /** E5-R11: why the invoice may differ from the PO beyond the soft match rules (>= 10 characters). */
  matchOverrideReason?: string | null;
}

export interface SubmitPurchaseInvoiceOptions {
  /** Set when a queued invoice is approved: the approval note stands in for the override reason. */
  matchApproved?: MatchApproval | null;
}

/**
 * Submit a purchase invoice: hargaAkhir per item includes PPN/PPh/potonganItem. Lines without item
 * and STT are booked to their own account (PURCHASE_LINE_RULE), except those marked landed cost;
 * the landed-cost lines and a biayaLain without account are spread over the STT lines by DPP
 * (services/purchaseInvoiceLineAccounts.ts, E5-R10). The JE posts DR per item inventory account and
 * per line account / CR AP; nothing falls back to Persediaan. An STT line is billed partially or
 * finally (E5-R12, services/purchaseBilling.ts planReceiptBilling): the invoice line covers part or
 * all of the STT line's unbilled remainder and reverses that part of its accrual on ACCRUED_PAYABLE;
 * the STT's qty_invoiced and billing status follow (purchaseBillingSync.ts). The price variance of
 * an STT line (invoice cost + landed share − the accrual it reverses) follows the one purchase
 * variance rule (services/purchasePriceVariance.ts, E3-R10), per item over all its STT lines at once
 * with the covered quantity as basis: the part for goods still in stock is a Revaluation of the item
 * (reference 'PurchaseInvoice', adjusting the STT movement, which is never rewritten) on the item's
 * inventory account, the rest (goods already gone, or a decrease beyond stock_value) goes to
 * PURCHASE_PRICE_VARIANCE (5.11) in the same journal, never to COGS. Lines from an STT follow the hard match rules first
 * (services/purchaseInvoiceMatch.ts), then the soft ones under the PO line locks: a price above the
 * PO tolerance or over-billing a PO line needs `matchOverrideReason`, or the approval note when
 * `options.matchApproved` is set. The journal is checked DR = CR before it is written. Where each
 * landed-cost line and biayaLain went is recorded per STT line in purchase_landed_cost_allocations
 * (services/purchaseLandedCost.ts, E5-R14), with the Revaluation that carried it; posting is the same.
 * A landed-cost line with `landedTargets` is spread over those STT lines of any Supplier instead
 * (services/purchaseLandedTargets.ts): their STT headers are locked with this invoice's own (step
 * 1b), their items join the one lockInventoryRows, and each target's share is a price variance of
 * its batch ('PurchaseLandedCost', basis its STT quantity) in the same per-item split, the part for
 * goods gone to 5.11. AP goes to this invoice's Supplier; the targets' accruals are not touched.
 * VAT that may be credited (rule 2, services/purchasing/purchaseLineVat.ts) is debited to TAX_INPUT and
 * never enters a line's cost; everywhere below, cost = amount − credited VAT.
 */
export async function submitPurchaseInvoiceInTx(
  tx: Tx,
  body: SubmitPurchaseInvoiceInput,
  userId: string,
  options: SubmitPurchaseInvoiceOptions = {},
) {
  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  assertDateOrder('invoiceDue', body.date, body.dueDate);
  const fiscalYear = await getOpenFiscalYear(tx, parsedDate);

  const party = await tx.party.findUnique({ where: { id: body.partyId } });
  if (!party) throw new BusinessError('Data supplier tidak ditemukan.');
  if (!party.isActive) throw new BusinessError('Supplier sudah tidak aktif.');

  const apAccount = await systemAccounts.getAccount('AP');
  const inventoryAccount = await systemAccounts.getAccount('INVENTORY');
  // Lazy-loaded, only needed on the STT-linked path.
  let accruedAccount: { id: string; name: string } | null = null;

  // Pre-validate any STT-linked items. Reject early if STT cancelled, customer-owned or of another
  // supplier; a line with nothing left to bill is refused by the hard match rules below.
  const sttItemIds = body.items
    .map((i) => i.goodsReceiptItemId)
    .filter((id): id is string => !!id);
  // Before the locks: a queued payload approved now skips the schema rule.
  assertNoRepeatedReceiptLine(body.items);
  const sttItemMap = new Map<string, any>();
  const headerLineIds = [...sttItemIds, ...landedTargetIdsOf(body.items)];
  if (headerLineIds.length > 0) {
    // Lock the STT headers before reading them (step 1b), the billed ones and the landed-cost
    // targets of any Supplier together by id: a concurrent STT cancel holds the same row lock, so
    // this read sees it committed (and rejects), and a later cancel waits and sees the PI link or
    // the allocation row.
    await tx.$queryRaw`
      SELECT id FROM goods_receipts
      WHERE id IN (SELECT goods_receipt_id FROM goods_receipt_items WHERE id IN (${Prisma.join(headerLineIds)}))
      ORDER BY id FOR UPDATE`;
  }
  if (sttItemIds.length > 0) {
    // Step 1c: the STT lines whose qty_invoiced this invoice raises. Two invoices on one STT line
    // queue here, so the second reads the remainder the first committed.
    await tx.$queryRaw`SELECT id FROM goods_receipt_items WHERE id IN (${Prisma.join(sttItemIds)}) ORDER BY id FOR UPDATE`;
    const sttItems = await tx.goodsReceiptItem.findMany({
      where: { id: { in: sttItemIds } },
      include: { goodsReceipt: true },
    });
    for (const grItem of sttItems) {
      if (grItem.goodsReceipt.status === 'Cancelled') {
        throw new BusinessError(`STT ${grItem.goodsReceipt.sttNumber} sudah dibatalkan.`);
      }
      if (grItem.goodsReceipt.isCustomerOwned) {
        throw new BusinessError(
          `STT ${grItem.goodsReceipt.sttNumber} adalah barang titipan customer (repros). Tidak bisa ditagih sebagai pembelian.`,
        );
      }
      if (grItem.goodsReceipt.partyId !== body.partyId) {
        throw new BusinessError(
          `Supplier baris dari STT ${grItem.goodsReceipt.sttNumber} berbeda dengan supplier invoice.`,
        );
      }
      sttItemMap.set(grItem.id, grItem);
    }
    // Step 1d of the purchase lock order (inventory/stockLocks.ts): the PO lines the STT lines
    // fulfil, so two invoices over one PO line count each other's quantity (soft rules below).
    await lockPurchaseOrderLines(
      tx,
      sttItems.map((g) => g.purchaseOrderItemId).filter((id): id is string => !!id),
    );
  }

  // Hard match rules (E5-R11) under the STT header locks: lines from an STT take its item and
  // warehouse (another value is refused), and their quantity stays within the unbilled remainder.
  // From here on `lines` replaces body.items, so a linked line sent without an item is not mistaken
  // for a landed-cost line.
  const { lines: matched } = await assertLinkedLinesMatch(tx, body);
  // A queued request keeps the rates its approver saw; the route filled them in before it was queued.
  const lines = options.matchApproved ? matched : await withPurchaseRates(tx, body.date, matched);
  // Soft match rules (E5-R11) under the PO line locks: price above the PO tolerance or a PO line
  // billed past its quantity needs a reason, or the approval note of a queued invoice.
  const soft = await assessSoftMatch(tx, lines);
  const matchOverride = resolveMatchOverride(soft.variances, {
    reason: body.matchOverrideReason, userId, approval: options.matchApproved,
  });
  const snapshot = soft.match.status === 'unlinked' ? null : matchSnapshot(soft.match, soft.variances, matchOverride);
  // Line accounts and the landed-cost spread (E5-R10, E5-R14), on the resolved lines.
  const plan = await planPurchaseInvoiceLines(tx, { ...body, items: lines });

  // Lock the received items and the landed-cost targets' items before the invoice number, the
  // Revaluation numbers and the journal accounts (LOCK ORDER in services/inventory/stockLocks.ts):
  // the price-variance Revaluations below read stock and stock_value under it.
  const receivedItemIds = [
    ...Array.from(sttItemMap.values()).map((gri) => gri.inventoryItemId as string),
    ...Array.from(plan.landedTargets.values()).map((t) => t.inventoryItemId),
  ];
  await lockInventoryRows(tx, { itemIds: receivedItemIds });

  // Goods enter only via STT/BPB: every line with inventoryItemId must link to a submitted
  // goodsReceiptItemId (no double stock-in). Service / free-account lines need no link.
  const orphanInventoryLines = lines.filter(
    (it) => it.inventoryItemId && !it.goodsReceiptItemId,
  );
  if (orphanInventoryLines.length > 0) {
    const orphanIds = orphanInventoryLines
      .map((l) => l.inventoryItemId)
      .filter((id): id is string => !!id);
    const offenders = await tx.inventoryItem.findMany({
      where: { id: { in: orphanIds } },
      select: { id: true, name: true },
    });
    const names = orphanInventoryLines
      .map((l) => offenders.find((o) => o.id === l.inventoryItemId)?.name ?? l.itemName)
      .filter((n, i, arr) => arr.indexOf(n) === i)
      .join(', ');
    throw new BusinessError(
      `Item persediaan "${names}" tidak bisa ditagih langsung. ` +
      `Buat STT dulu. Invoice hanya bisa dibuat dari STT yang sudah diposting. ` +
      `Stok masuk lewat STT, bukan invoice.`,
    );
  }

  const totals = computePurchaseInvoiceTotals({ ...body, items: lines });
  const itemsWithAmount = lines.map((item, i) => ({
    ...item,
    effectiveQty: totals.lines[i].effectiveQuantity,
    computedAmount: totals.lines[i].hargaAkhir,
    cost: plan.costs[i],
    vat: plan.vat[i],
    kind: plan.kinds[i],
    landedShare: plan.landedShares[i],
  }));
  // What each STT line bills (E5-R12): covered quantity and the accrual it reverses, after the
  // accrual the line's other active invoice lines reversed already.
  const accrualOthers = await accrualReversedByReceiptLine(tx, [...sttItemMap.keys()]);
  const billing: (ReceiptBillingPlan | null)[] = itemsWithAmount.map((item) => {
    if (item.kind !== 'receipt') return null;
    const gri = sttItemMap.get(item.goodsReceiptItemId!);
    return planReceiptBilling({
      quantity: new Decimal(gri.quantity.toString()),
      qtyInvoiced: new Decimal(gri.qtyInvoiced.toString()),
      qtyReturnedUnbilled: new Decimal(gri.qtyReturnedUnbilled.toString()),
      lockedUnitCost: new Decimal(gri.lockedUnitCost.toString()),
      accrualReversedOthers: accrualOthers.get(gri.id) ?? new Decimal(0),
      accrualReturned: new Decimal(gri.accrualReturned.toString()),
      billedQty: item.effectiveQty,
      mode: item.billingMode,
    });
  });
  const headerPotongan = totals.potonganItemTotal;
  const grandTotal = totals.grandTotal;
  const grandTotalNum = grandTotal.toNumber();
  // Line ids fixed here, so the landed-cost allocation rows can name their source lines.
  const lineIds = lines.map(() => randomUUID());
  const invoiceNumber = await generateDocumentNumber(tx, 'PI', parsedDate, fiscalYear.id);

  // Pre-fetch inventory items (of the lines and of the received STT lines) to resolve per-item accounts.
  const invItemIds = [...lines.map((i) => i.inventoryItemId).filter(Boolean) as string[], ...receivedItemIds];
  const inventoryItems = invItemIds.length > 0
    ? await tx.inventoryItem.findMany({ where: { id: { in: invItemIds } } })
    : [];
  const invItemMap = new Map(inventoryItems.map((i) => [i.id, i]));

  // Header PO link from the billed STTs (only when they all share one PO).
  const linkedReceipts = new Map<string, { purchaseOrderId: string | null }>();
  for (const gri of sttItemMap.values()) linkedReceipts.set(gri.goodsReceiptId, gri.goodsReceipt);
  const purchaseOrderId = resolvePurchaseOrderIdFromReceipts([...linkedReceipts.values()]);

  const invoice = await tx.purchaseInvoice.create({
    data: {
      invoiceNumber,
      date: parsedDate,
      purchaseOrderId,
      dueDate: body.dueDate ? new Date(body.dueDate) : null,
      partyId: body.partyId,
      grandTotal: grandTotalNum,
      outstanding: grandTotalNum,
      taxPct: 0,
      potongan: headerPotongan.toNumber(),
      biayaLain: body.biayaLain ?? 0,
      biayaLainAccountId: plan.biayaLainAccountId,
      matchOverrideReason: matchOverride?.reason ?? null,
      matchOverrideBy: matchOverride?.by ?? null,
      matchStatus: snapshot ? (snapshot as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      status: 'Submitted',
      notes: body.notes || null,
      terms: body.terms || null,
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      items: {
        create: itemsWithAmount.map((item, i) => {
          const plan = billing[i];
          const linkedItem = item.inventoryItemId ? invItemMap.get(item.inventoryItemId) : null;
          // A line booked to its own account keeps it; goods lines take the item account; landed-cost
          // lines end up in the STT items' inventory, so they keep the default inventory account.
          const itemAccountId = item.kind === 'account' ? item.accountId! : linkedItem?.accountId || inventoryAccount.id;
          return {
            id: lineIds[i],
            itemName: item.itemName,
            itemType: resolvePurchaseLineType(item),
            inventoryItemId: item.inventoryItemId || null,
            warehouseId: item.warehouseId || null,
            quantity: item.effectiveQty.toNumber(),
            unit: item.unit || 'pcs',
            rate: item.rate,
            discount: item.discount ?? 0,
            amount: item.computedAmount.toNumber(),
            taxPct: item.taxPct ?? 0,
            vatTreatment: item.vat.treatment,
            vatSharePct: item.vat.sharePct?.toString() ?? null,
            vatAmount: item.vat.vatAmount?.toFixed(2) ?? null,
            vatCredited: item.vat.credited.toFixed(2),
            pphPct: item.pphPct ?? 0,
            potonganItem: item.potonganItem ?? 0,
            kualitas: item.kualitas ?? null,
            refaksi: item.refaksi ?? null,
            timbanganTruk: item.timbanganTruk ?? null,
            timbanganDiterima: item.timbanganDiterima ?? null,
            nomorMobil: item.nomorMobil ?? null,
            accountId: itemAccountId,
            description: item.description || null,
            goodsReceiptItemId: item.goodsReceiptItemId || null,
            isLandedCost: item.kind === 'landed',
            landedShare: item.landedShare?.toNumber() ?? null,
            isFinalBilling: plan?.closes ?? false,
            receiptQtyCovered: plan?.covered.toString() ?? null,
            accrualReversed: plan?.accrualReversed.toString() ?? null,
          };
        }),
      },
    },
    include: { supplier: true, items: true },
  });
  if (matchOverride && snapshot) {
    await recordMatchOverride(tx, { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, snapshot, override: matchOverride });
  }

  // DR per account: STT lines post the stock part of their price variance to the item's inventory
  // account (the accrual reversal is a separate line), lines with their own account and a biayaLain
  // with account are booked there. STT-linked lines were accrued at STT submit; the PI reverses the
  // part of the accrual its lines cover, and the price variance (cost + landed share − reversed
  // accrual, "Resiko Macan" and landed-cost lines / biayaLain included) is split between the goods
  // still in stock and PURCHASE_PRICE_VARIANCE (E3-R10).
  const debitByAccount = new Map<string, { amount: Decimal; names: string[] }>();
  // Lines booked to their own account (never inventory: PURCHASE_LINE_RULE), kept apart so their
  // journal lines carry no landed-cost marker (invoiceCancellation.ts LANDED_LINE_MARKERS).
  const expenseByAccount = new Map<string, { amount: Decimal; names: string[] }>();
  const addTo = (map: typeof debitByAccount, accountId: string, amount: Decimal, name: string) => {
    const existing = map.get(accountId);
    if (existing) {
      existing.amount = existing.amount.plus(amount);
      existing.names.push(name);
    } else {
      map.set(accountId, { amount, names: [name] });
    }
  };
  let accruedReversal = new Decimal(0); // DR Hutang Belum Tagih (Σ accrual reversed per line)
  // Part of the price variance for goods already gone or beyond stock_value: DR (+) / CR (−) 5.11.
  let toVariance = new Decimal(0);
  const varianceNames: string[] = [];
  // The STT lines of each received item, all of them in one variance split (plan §2.5): two lines
  // of one item never count the same stock twice. A line without delta still takes its share.
  const varianceByItem = new Map<string, { lines: PurchaseVarianceLine[]; names: string[]; receiptLineIds: string[] }>();
  // The Revaluation that carried each STT line's change (its landed share included), by STT line.
  const revaluationOf = new Map<string, string | null>();

  for (const [i, line] of itemsWithAmount.entries()) {
    if (line.kind === 'account') {
      addTo(expenseByAccount, line.accountId!, line.cost, line.itemName);
      continue;
    }
    if (line.kind !== 'receipt') continue; // landed: inside the STT lines' shares

    // STT booked stock at sttQty (physical qty before refaksi); the paid qty may be smaller but
    // movement qty stays sttQty. The line covers part (partial) or the rest (final, refaksi
    // included) of the STT line and reverses that part of its accrual; price variance
    // = effectiveAmount − reversed accrual, spread over the covered quantity.
    const grItem = sttItemMap.get(line.goodsReceiptItemId!);
    const plan = billing[i];
    if (!grItem || !plan) continue; // shouldn't happen (pre-validated)
    const effectiveAmount = line.cost.plus(line.landedShare ?? 0);
    const delta = effectiveAmount.minus(plan.accrualReversed).toDecimalPlaces(2);
    accruedReversal = accruedReversal.plus(plan.accrualReversed);
    const group = varianceByItem.get(grItem.inventoryItemId) ?? { lines: [], names: [], receiptLineIds: [] };
    group.lines.push({
      delta, qtyBasis: plan.covered, adjustsMovementId: grItem.stockMovementId ?? null,
      notes: `Selisih harga Invoice pembelian ${invoice.invoiceNumber} atas STT ${grItem.goodsReceipt.sttNumber}`,
    });
    group.names.push(line.itemName);
    group.receiptLineIds.push(grItem.id);
    varianceByItem.set(grItem.inventoryItemId, group);
  }
  // Cross-Supplier landed cost (E5-R14): each target's share changes its batch, in the same split
  // as this invoice's own STT lines of that item; its own Supplier's accrual is not touched.
  for (const [targetId, delta] of externalDeltaByTarget(plan.external)) {
    const target = plan.landedTargets.get(targetId)!;
    const group = varianceByItem.get(target.inventoryItemId) ?? { lines: [], names: [], receiptLineIds: [] };
    group.lines.push({
      delta: delta.toDecimalPlaces(2), qtyBasis: target.quantity, adjustsMovementId: target.stockMovementId,
      referenceType: 'PurchaseLandedCost',
      notes: `Biaya perolehan Invoice pembelian ${invoice.invoiceNumber} atas STT ${target.sttNumber}`,
    });
    group.names.push(`STT ${target.sttNumber}`);
    group.receiptLineIds.push(targetId);
    varianceByItem.set(target.inventoryItemId, group);
  }
  for (const [itemId, group] of varianceByItem) {
    if (group.lines.every((l) => new Decimal(l.delta).isZero())) continue;
    const posted = await postPurchaseVarianceInTx(tx, {
      itemId, lines: group.lines, referenceType: 'PurchaseInvoice', referenceId: invoice.id,
      referenceNumber: invoice.invoiceNumber, date: parsedDate, fiscalYearId: fiscalYear.id, userId,
    });
    const drAccountId = invItemMap.get(itemId)?.accountId || inventoryAccount.id;
    for (const [n, postedLine] of posted.lines.entries()) {
      revaluationOf.set(group.receiptLineIds[n]!, postedLine.revaluation?.movement.id ?? null);
      // A negative part (inventory down) becomes a CR when the journal is built.
      if (!postedLine.inventory.isZero()) addTo(debitByAccount, drAccountId, postedLine.inventory, `adj-landed ${group.names[n]}`);
      if (!postedLine.variance.isZero()) {
        toVariance = toVariance.plus(postedLine.variance);
        varianceNames.push(group.names[n]);
      }
    }
  }
  // Where the landed-cost pool went (E5-R14): one row per source and STT line; amounts as posted above.
  const receiptIndexes = itemsWithAmount.flatMap((line, i) => (line.kind === 'receipt' ? [i] : []));
  await postLandedAllocations(tx, {
    purchaseInvoiceId: invoice.id,
    rows: landedAllocationRows(
      plan.landedAllocation,
      plan.landedSources.map((i) => (i === null ? null : lineIds[i]!)),
      receiptIndexes.map((i) => {
        const goodsReceiptItemId = lines[i]!.goodsReceiptItemId!;
        return { goodsReceiptItemId, stockMovementId: revaluationOf.get(goodsReceiptItemId) ?? null };
      }),
    ).concat(externalAllocationRows(plan.external, lineIds, revaluationOf)),
  });
  if (plan.biayaLainAccountId) {
    addTo(expenseByAccount, plan.biayaLainAccountId, new Decimal(body.biayaLain ?? 0), 'Biaya lain');
  }

  // Accrual account is needed only for STT-linked lines.
  if (!accruedReversal.isZero()) {
    accruedAccount = await systemAccounts.getAccount('ACCRUED_PAYABLE');
  }

  // A Persediaan account with a negative delta (landed cost below provisional) moves to
  // creditJournalItems so the JE stays balanced.
  const creditJournalItems: { accountId: string; partyId?: string | null; debit: number; credit: number; description: string }[] = [];
  for (const [accountId, data] of Array.from(debitByAccount.entries())) {
    if (data.amount.isNegative()) {
      creditJournalItems.push({
        accountId,
        debit: 0,
        credit: data.amount.abs().toDecimalPlaces(2).toNumber(),
        description: `Persediaan adj. landed cost ${data.names.join(', ')}: ${invoice.invoiceNumber}`,
      });
      debitByAccount.delete(accountId);
    }
  }

  const jvNumber = `JV-${invoice.invoiceNumber}`;
  const debitJournalItems: { accountId: string; partyId?: string | null; debit: number; credit: number; description: string }[] =
    Array.from(debitByAccount.entries()).map(([accountId, data]) => ({
      accountId,
      debit: data.amount.toDecimalPlaces(2).toNumber(),
      credit: 0,
      description: `Persediaan ${data.names.join(', ')}: ${invoice.invoiceNumber}`,
    }));

  // Lines with their own account: DR, or CR for a negative total (e.g. a deduction for hauling done
  // with the company's own truck).
  for (const [accountId, data] of expenseByAccount) {
    const amount = data.amount.abs().toDecimalPlaces(2).toNumber();
    const description = `${data.names.join(', ')}: ${invoice.invoiceNumber}`;
    if (data.amount.isNegative()) creditJournalItems.push({ accountId, debit: 0, credit: amount, description });
    else debitJournalItems.push({ accountId, debit: amount, credit: 0, description });
  }

  // Price variance of goods already gone (or a decrease beyond their value) goes to 5.11, resolved
  // only when there is some: an invoice at the STT cost needs no mapping. The description carries
  // no landed-cost marker (it moves no stock_value).
  if (!toVariance.isZero()) {
    const varianceAccount = await purchaseVarianceAccount(tx);
    const amount = toVariance.abs().toDecimalPlaces(2).toNumber();
    const description = `Selisih harga pembelian ${varianceNames.join(', ')}: ${invoice.invoiceNumber}`;
    if (toVariance.gt(0)) debitJournalItems.push({ accountId: varianceAccount.id, debit: amount, credit: 0, description });
    else creditJournalItems.push({ accountId: varianceAccount.id, debit: 0, credit: amount, description });
  }

  const vatCredited = plan.vat.reduce((sum, v) => sum.plus(v.credited), new Decimal(0));
  if (!vatCredited.isZero()) {
    debitJournalItems.push({
      accountId: (await postableMappedAccount(tx, 'TAX_INPUT')).id, debit: vatCredited.toNumber(), credit: 0, description: `PPN Masukan: ${invoice.invoiceNumber}`,
    });
  }

  // STT-linked accrual reversal: DR Hutang Belum Tagih @ Σ accrual reversed. A final billing after
  // rounded partial ones can take back a cent more than it left (then a CR).
  if (!accruedReversal.isZero() && accruedAccount) {
    const amount = accruedReversal.abs().toNumber();
    (accruedReversal.gt(0) ? debitJournalItems : creditJournalItems).push({
      accountId: accruedAccount.id,
      partyId: body.partyId,
      debit: accruedReversal.gt(0) ? amount : 0,
      credit: accruedReversal.gt(0) ? 0 : amount,
      description: `Reverse accrual STT: ${invoice.invoiceNumber}`,
    });
  }

  // Always: CR Hutang Usaha @ grand total.
  creditJournalItems.push({
    accountId: apAccount.id,
    partyId: body.partyId,
    debit: 0,
    credit: grandTotalNum,
    description: `Hutang: ${invoice.invoiceNumber}`,
  });

  const allJeItems = [...debitJournalItems, ...creditJournalItems];
  // DR = CR before the journal is written (E5-R11), with a clear error instead of the deferred
  // balance trigger failing the COMMIT. Zero lines are left to the existing writer as before, and
  // so is a journal with no amount at all (every line at rate 0: 0 = 0, as the old submit wrote it),
  // which the rule's "at least 2 lines with an amount" would otherwise refuse.
  if (allJeItems.some((it) => it.debit !== 0 || it.credit !== 0)) {
    assertJournalLines(allJeItems, { dropEmptyLines: true });
  }

  const journalEntry = await tx.journalEntry.create({
    data: {
      entryNumber: jvNumber,
      date: parsedDate,
      narration: `Pembelian: ${invoice.invoiceNumber} - ${invoice.supplier.name}`,
      status: 'Submitted',
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      items: { create: allJeItems },
    },
  });

  const ledgerData = allJeItems.map((it) => ({
    date: parsedDate,
    accountId: it.accountId,
    partyId: it.partyId ?? null,
    debit: it.debit,
    credit: it.credit,
    referenceType: 'JournalEntry',
    referenceId: journalEntry.id,
    description: it.description,
    fiscalYearId: fiscalYear.id,
  }));
  await tx.accountingLedgerEntry.createMany({ data: ledgerData });

  for (const it of allJeItems) {
    await updateAccountBalance(tx, it.accountId, it.debit, it.credit);
  }
  // The type is re-read under the party row lock: a type change committed meanwhile is seen here.
  await assertPartySideLocked(tx, body.partyId, 'PAYABLE');
  await recalcPartyOutstanding(tx, body.partyId);

  // qty_invoiced of the billed STT lines, the STTs' billing status and their display link (E5-R12).
  await syncReceiptBillingInTx(tx, Array.from(sttItemMap.values()).map((gri) => gri.goodsReceiptId));

  return invoice;
}

/** Σ accrual_reversed of the active invoice lines on each STT line (before this invoice exists). */
async function accrualReversedByReceiptLine(tx: Tx, goodsReceiptItemIds: readonly string[]): Promise<Map<string, Decimal>> {
  if (goodsReceiptItemIds.length === 0) return new Map();
  const rows = await tx.purchaseInvoiceItem.groupBy({
    by: ['goodsReceiptItemId'],
    where: { goodsReceiptItemId: { in: [...goodsReceiptItemIds] }, purchaseInvoice: { status: { not: 'Cancelled' } } },
    _sum: { accrualReversed: true },
  });
  return new Map(rows.map((r) => [r.goodsReceiptItemId!, new Decimal(r._sum.accrualReversed?.toString() ?? 0)]));
}
