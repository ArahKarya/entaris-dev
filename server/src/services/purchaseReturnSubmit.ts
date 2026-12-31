/**
 * Purchase return submit (Retur Pembelian, E5-R15, plan step 7 §2.8). One return has one source:
 * a purchase invoice (goods already billed) or an STT (goods not billed yet), owner decision #18.
 * In the caller's transaction:
 *   - locks in the purchase order (services/inventory/stockLocks.ts): 1a the invoice, 1b the STT
 *     headers, 1c the STT lines whose returned quantity changes, 1e the RB number, 2 the items;
 *   - checks each line against what is left of its source (an invoice line: the quantity it covers
 *     less its active returns; an STT line: the remainder not billed yet) and the date against the
 *     source documents (PURCHASE_RETURN_BEFORE_SOURCE), with the period open and the stock there
 *     (no negative-stock bypass);
 *   - takes the goods out at the average through postOutbound, the batch being the STT movement
 *     (or the old invoice's own stock-in movement);
 *   - posts one journal JV-<RB> through postJournal (values in services/purchaseReturnLines.ts):
 *     DR Hutang Usaha up to the invoice outstanding, DR Uang Muka Pembelian for the rest (a Supplier
 *     credit, services/vendorCredit.ts), DR Hutang Belum Ditagih for an STT return, CR inventory,
 *     CR TAX_INPUT for the credited VAT of the returned part, the difference on 5.11; the payable lines carry the Supplier;
 *   - lowers the invoice outstanding (setPurchaseInvoiceOutstandingInTx) or, for an STT return,
 *     raises qty_returned_unbilled / accrual_returned and recounts the STT billing status.
 * Revaluations of the invoice are not taken back. Called by POST /api/purchase/returns
 * (routes/purchaseReturns.ts) and by the approval of a queued return (services/approvalDecision.ts).
 */
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { generateDocumentNumber } from '../utils/documentNumber';
import { assertPeriodOpen, businessDay } from '../utils/periodGuard';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { logger } from '../lib/logger';
import { mappedAccount } from './systemAccounts';
import { assertStockAvailable, lockInventoryRows, type LockedInventory } from './inventory/stockLocks';
import { postOutbound } from './inventory/inventoryLedger';
import { inventoryAccountFor } from './inventory/itemAccount';
import { postableMappedAccount } from './ledger/systemRoleAccounts';
import { postJournal } from './ledger/postJournal';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { assertPartySideLocked } from './ledger/partySides';
import { purchaseVarianceAccount } from './purchasePriceVariance';
import { setPurchaseInvoiceOutstandingInTx } from './purchaseInvoiceStatus';
import { syncReceiptBillingInTx } from './purchaseBillingSync';
import { createVendorCreditInTx } from './vendorCredit';
import { purchaseReturnJournalLines, repeatedReturnLineIds, splitReturnPayable } from './purchaseReturnLines';
import { loadInvoiceSource, loadReceiptSource, type ReturnLine, type ReturnSource } from './purchaseReturnSources';

export {
  PURCHASE_RETURN_CUSTOMER_OWNED, PURCHASE_RETURN_LEGACY_RECEIPT, PURCHASE_RETURN_LINE_NOT_FOUND, PURCHASE_RETURN_NO_WAREHOUSE,
  PURCHASE_RETURN_OVER_INVOICE, PURCHASE_RETURN_OVER_UNBILLED, PURCHASE_RETURN_SERVICE_LINE, PURCHASE_RETURN_SOURCE_STATUS,
} from './purchaseReturnSources';

type Tx = Prisma.TransactionClient;

/** Error code (400): the return names no source, or both an invoice and an STT. */
export const PURCHASE_RETURN_SOURCE = 'PURCHASE_RETURN_SOURCE';
/** Error code (400): no line, or a quantity that is not above 0 with at most 3 decimals. */
export const PURCHASE_RETURN_QTY = 'PURCHASE_RETURN_QTY';
/** Error code (400): one return names the same source line twice. */
export const PURCHASE_RETURN_DUPLICATE_LINE = 'PURCHASE_RETURN_DUPLICATE_LINE';
/** Error code (400): the return is dated before its STT or invoice. */
export const PURCHASE_RETURN_BEFORE_SOURCE = 'PURCHASE_RETURN_BEFORE_SOURCE';

export interface SubmitPurchaseReturnInput {
  /** YYYY-MM-DD. */
  date: string;
  purchaseInvoiceId?: string | null;
  goodsReceiptId?: string | null;
  /** Invoice lines for an invoice source, STT lines for an STT source; quantity in the stock unit. */
  items: Array<{ purchaseInvoiceItemId?: string | null; goodsReceiptItemId?: string | null; quantity: number }>;
  reason?: string | null;
  notes?: string | null;
}

interface PostedLine {
  line: ReturnLine;
  movementId: string;
  outValue: Decimal;
  accountId: string;
}

function parseInput(body: SubmitPurchaseReturnInput): { date: Date; quantities: Decimal[] } {
  const date = new Date(body.date);
  if (isNaN(date.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  if (!body.purchaseInvoiceId === !body.goodsReceiptId) {
    throw new BusinessError('Retur Pembelian harus merujuk tepat satu sumber: satu Invoice atau satu STT.', PURCHASE_RETURN_SOURCE);
  }
  if (body.items.length === 0) throw new BusinessError('Pilih minimal satu baris untuk diretur.', PURCHASE_RETURN_QTY);
  if (repeatedReturnLineIds(body.items).length > 0) {
    throw new BusinessError('Satu baris hanya boleh muncul sekali dalam satu retur.', PURCHASE_RETURN_DUPLICATE_LINE);
  }
  const quantities = body.items.map((it) => {
    const qty = new Decimal(it.quantity);
    if (!qty.isFinite() || qty.lte(0) || qty.decimalPlaces() > 3) {
      throw new BusinessError('Qty retur harus lebih dari 0 dengan paling banyak 3 desimal.', PURCHASE_RETURN_QTY);
    }
    return qty;
  });
  return { date, quantities };
}

/** `date >= max(STT date, invoice date)` by business day (postOutbound does not check it). */
function assertNotBeforeSource(date: Date, source: ReturnSource): void {
  const day = businessDay(date);
  const latest = [...source.sourceDates].sort((a, b) => businessDay(b.date).localeCompare(businessDay(a.date)))[0];
  if (latest && day < businessDay(latest.date)) {
    throw new BusinessError(
      `Tanggal retur ${day} sebelum tanggal ${latest.number} (${businessDay(latest.date)}). Retur tidak boleh bertanggal sebelum dokumen sumbernya.`,
      PURCHASE_RETURN_BEFORE_SOURCE,
    );
  }
}

/** Step 2 of the lock order, then the stock check without bypass (owner decision #18). */
async function lockAndCheckStock(tx: Tx, lines: readonly ReturnLine[], userId: string): Promise<LockedInventory> {
  const locked = await lockInventoryRows(tx, {
    itemIds: lines.map((l) => l.itemId),
    pairs: lines.map((l) => ({ itemId: l.itemId, warehouseId: l.warehouseId })),
  });
  await assertStockAvailable(
    tx,
    lines.map((l) => ({ itemId: l.itemId, warehouseId: l.warehouseId, quantity: l.quantity })),
    { context: 'purchaseReturn.submit', userId },
  );
  return locked;
}

async function postReturnMovements(
  tx: Tx,
  ret: { id: string; returnNumber: string; date: Date; fiscalYearId: string },
  lines: readonly ReturnLine[],
  ctx: { locked: LockedInventory; offsetAccountId: string; userId: string },
): Promise<PostedLine[]> {
  const posted: PostedLine[] = [];
  for (const line of lines) {
    const accountId = await inventoryAccountFor(tx, { accountId: ctx.locked.items.get(line.itemId)?.accountId ?? null });
    if (!accountId) throw new BusinessError('Akun Persediaan belum dipetakan di Akun Sistem.');
    const out = await postOutbound(tx, {
      movementType: 'Out', itemId: line.itemId, warehouseId: line.warehouseId, quantity: line.quantity,
      date: ret.date, fiscalYearId: ret.fiscalYearId, createdById: ctx.userId,
      referenceType: 'PurchaseReturn', referenceId: ret.id, referenceNumber: ret.returnNumber,
      sourceMovementId: line.sourceMovementId, offsetAccountId: ctx.offsetAccountId,
      notes: `Retur Pembelian ${ret.returnNumber}: ${line.itemName}`,
    });
    posted.push({ line, movementId: out.movement.id, outValue: out.valueDelta.neg(), accountId });
  }
  return posted;
}

async function createReturnRow(tx: Tx, body: SubmitPurchaseReturnInput, source: ReturnSource, head: {
  returnNumber: string; date: Date; fiscalYearId: string; userId: string; apReduce: Decimal; accrual: Decimal; credit: Decimal; vatCredited: Decimal;
}) {
  return tx.purchaseReturn.create({
    data: {
      returnNumber: head.returnNumber, date: head.date, partyId: source.partyId,
      purchaseInvoiceId: source.kind === 'invoice' ? source.id : null,
      goodsReceiptId: source.kind === 'receipt' ? source.id : null,
      status: 'Submitted', apReducedAmount: head.apReduce.toFixed(2), accrualReducedAmount: head.accrual.toFixed(2),
      creditCreatedAmount: head.credit.toFixed(2), vatCredited: head.vatCredited.toFixed(2), reason: body.reason || null, notes: body.notes || null,
      fiscalYearId: head.fiscalYearId, createdBy: head.userId, submittedAt: new Date(),
    },
    select: { id: true, returnNumber: true, date: true, fiscalYearId: true },
  });
}

/** An STT return raises what the STT lines gave back before billing, then the billing status is recounted. */
async function applyReceiptReturn(tx: Tx, source: ReturnSource): Promise<void> {
  for (const line of source.lines) {
    await tx.goodsReceiptItem.update({
      where: { id: line.goodsReceiptItemId! },
      data: { qtyReturnedUnbilled: { increment: line.quantity.toFixed(3) }, accrualReturned: { increment: line.apAmount.toFixed(2) } },
    });
  }
  await syncReceiptBillingInTx(tx, [source.id]);
}

/**
 * An invoice return lowers the outstanding by the Hutang Usaha part and turns the rest into a
 * Supplier credit (its Payment id is returned), then the Supplier's outstanding is recounted.
 */
async function applyInvoiceReturn(tx: Tx, source: ReturnSource, head: {
  returnNumber: string; date: Date; fiscalYearId: string; userId: string;
  split: { apReduce: Decimal; credit: Decimal }; paymentNumber?: string;
}): Promise<string | null> {
  if (head.split.apReduce.gt(0)) await setPurchaseInvoiceOutstandingInTx(tx, source.id, { delta: head.split.apReduce.neg() });
  const credit = head.split.credit.gt(0)
    ? await createVendorCreditInTx(tx, {
      partyId: source.partyId, amount: head.split.credit, date: head.date, fiscalYearId: head.fiscalYearId,
      referenceNo: head.returnNumber, notes: `Kredit dari Retur Pembelian ${head.returnNumber} (Invoice ${source.number})`,
      userId: head.userId, paymentNumber: head.paymentNumber,
    })
    : null;
  await assertPartySideLocked(tx, source.partyId, 'PAYABLE');
  await recalcPartyOutstanding(tx, source.partyId);
  return credit?.id ?? null;
}

/** Steps 1a-1c of the purchase lock order, the source read under them, then the date and period rules. */
async function loadCheckedSource(tx: Tx, body: SubmitPurchaseReturnInput) {
  const { date, quantities } = parseInput(body);
  const source = body.purchaseInvoiceId
    ? await loadInvoiceSource(tx, body.purchaseInvoiceId, body.items, quantities)
    : await loadReceiptSource(tx, body.goodsReceiptId!, body.items, quantities);
  assertNotBeforeSource(date, source);
  const fiscalYear = await assertPeriodOpen(tx, { date }, 'retur');
  return { date, source, fiscalYear };
}

/**
 * The checks of a submit without its writes, for a return queued for approval or resubmitted
 * (routes/purchaseReturns.ts, services/approvalResubmit.ts): the same refusals as the submit except
 * the stock, which is checked when the approval posts. Returns the payable value given back (Σ of the
 * lines' AP / Hutang Belum Ditagih value), the amount the approver sees.
 */
export async function previewPurchaseReturnInTx(tx: Tx, body: SubmitPurchaseReturnInput): Promise<{ amount: Decimal; sourceNumber: string; source: ReturnSource }> {
  const { source } = await loadCheckedSource(tx, body);
  return { amount: source.lines.reduce((s, l) => s.plus(l.apAmount), new Decimal(0)), sourceNumber: source.number, source };
}

export async function submitPurchaseReturnInTx(tx: Tx, body: SubmitPurchaseReturnInput, userId: string) {
  const { date, source, fiscalYear } = await loadCheckedSource(tx, body);
  const returnNumber = await generateDocumentNumber(tx, 'RB', date, fiscalYear.id); // 1e
  const locked = await lockAndCheckStock(tx, source.lines, userId); // 2

  const payable = source.lines.reduce((s, l) => s.plus(l.apAmount), new Decimal(0));
  const split = source.kind === 'invoice' ? splitReturnPayable(payable, source.outstanding) : { apReduce: new Decimal(0), credit: new Decimal(0) };
  const accrual = source.kind === 'receipt' ? payable : new Decimal(0);
  const vatCredited = source.lines.reduce((s, l) => s.plus(l.vatCredited), new Decimal(0));
  const ret = await createReturnRow(tx, body, source, { returnNumber, date, fiscalYearId: fiscalYear.id, userId, ...split, accrual, vatCredited });

  const [ap, vendorDeposit, accruedPayable, variance] = await Promise.all([
    mappedAccount(tx, 'AP'), mappedAccount(tx, 'VENDOR_DEPOSIT'), mappedAccount(tx, 'ACCRUED_PAYABLE'), purchaseVarianceAccount(tx),
  ]);
  const vat = vatCredited.isZero() ? null : { accountId: (await postableMappedAccount(tx, 'TAX_INPUT')).id, amount: vatCredited };
  const posted = await postReturnMovements(tx, ret, source.lines, {
    locked, userId, offsetAccountId: source.kind === 'invoice' ? ap.id : accruedPayable.id,
  });
  // The PAY number before the journal locks account rows (step 3 before step 4), as payment submit does.
  const paymentNumber = split.credit.gt(0) ? await generateDocumentNumber(tx, 'PAY', date, fiscalYear.id) : undefined;
  const journal = await postReturnJournal(tx, { returnNumber, date, fiscalYearId: fiscalYear.id, userId }, source, posted, {
    split, accrual, vat, accounts: { ap: ap.id, vendorDeposit: vendorDeposit.id, accruedPayable: accruedPayable.id, variance: variance.id },
  });

  let vendorDepositId: string | null = null;
  if (source.kind === 'invoice') {
    vendorDepositId = await applyInvoiceReturn(tx, source, { returnNumber, date, fiscalYearId: fiscalYear.id, userId, split, paymentNumber });
  } else {
    await applyReceiptReturn(tx, source);
  }

  await writeReturnLines(tx, ret.id, posted);
  const saved = await tx.purchaseReturn.update({
    where: { id: ret.id },
    data: { inventoryCredit: journal.inventory.toFixed(2), varianceAmount: journal.variance.toFixed(2), vendorDepositId },
    include: { items: true, supplier: { select: { name: true } } },
  });
  logger.info({
    returnNumber, source: source.number, apReduced: split.apReduce.toFixed(2), credit: split.credit.toFixed(2),
    accrual: accrual.toFixed(2), vatCredited: vatCredited.toFixed(2), inventory: journal.inventory.toFixed(2), variance: journal.variance.toFixed(2), userId,
  }, 'Purchase return submitted');
  return saved;
}

async function postReturnJournal(
  tx: Tx,
  head: { returnNumber: string; date: Date; fiscalYearId: string; userId: string },
  source: ReturnSource,
  posted: readonly PostedLine[],
  values: { split: { apReduce: Decimal; credit: Decimal }; accrual: Decimal; vat: { accountId: string; amount: Decimal } | null; accounts: { ap: string; vendorDeposit: string; accruedPayable: string; variance: string } },
): Promise<{ inventory: Decimal; variance: Decimal }> {
  const inventoryCredit = new Map<string, Decimal>();
  for (const p of posted) inventoryCredit.set(p.accountId, (inventoryCredit.get(p.accountId) ?? new Decimal(0)).plus(p.outValue));
  const inventory = [...inventoryCredit.values()].reduce((s, v) => s.plus(v), new Decimal(0));
  const { lines, variance } = purchaseReturnJournalLines({
    partyId: source.partyId, description: `Retur Pembelian ${head.returnNumber}`, accounts: values.accounts,
    apReduce: values.split.apReduce, credit: values.split.credit, accrual: values.accrual, vat: values.vat, inventoryCredit,
  });
  if (lines.length === 0) return { inventory, variance };
  // partyRule 'off': Hutang Belum Ditagih is no party role, yet carries the Supplier as the STT
  // accrual does (services/goodsReceiptSubmit.ts), so the per-Supplier check (PR-7.9e) stays clean.
  await postJournal(tx, {
    date: head.date, narration: `Retur Pembelian: ${head.returnNumber} - ${source.supplierName} (${source.number})`, lines,
    sourceType: 'SYSTEM_DOC', createdBy: head.userId, entryNumber: `JV-${head.returnNumber}`,
    accountRule: DOCUMENT_RULE, partyRule: 'off', expectFiscalYearId: head.fiscalYearId,
  });
  return { inventory, variance };
}

async function writeReturnLines(tx: Tx, purchaseReturnId: string, posted: readonly PostedLine[]): Promise<void> {
  await tx.purchaseReturnItem.createMany({
    data: posted.map(({ line, movementId, outValue }) => ({
      purchaseReturnId, purchaseInvoiceItemId: line.purchaseInvoiceItemId, goodsReceiptItemId: line.goodsReceiptItemId,
      inventoryItemId: line.itemId, warehouseId: line.warehouseId, itemName: line.itemName, unit: line.unit,
      quantity: line.quantity.toFixed(3), apUnitValue: line.apUnitValue.toFixed(6), apAmount: line.apAmount.toFixed(2),
      vatCredited: line.vatCredited.toFixed(2), stockMovementId: movementId, outValue: outValue.toFixed(2),
    })),
  });
}
