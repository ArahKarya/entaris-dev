// Price revision of a Submitted/Paid purchase invoice whose goods may already be consumed (cancel +
// recreate could drive stock negative), recomputed in full (E5-R13, plan §2.6): each revised line
// gets its new amount from computePurchaseItem (rate, discount, PPN, PPh, potongan; never the
// quantity), and its delta is the new effective value minus the posted one (amount less credited PPN + the stored
// landed_share, services/purchaseInvoiceRevisionLines.ts). A goods line follows the one purchase
// variance rule (services/purchasePriceVariance.ts, E3-R10), per item over all its goods lines on
// the invoice at once on the item's global stock: the part for goods still in stock is a Revaluation
// (reference 'PurchaseRevision', adjusting the STT movement, or for an old invoice without STT the
// stock-in movement it wrote; the movement is never rewritten), the rest goes to 5.11, never to
// COGS. A line without item goes to its own account when that passes PURCHASE_LINE_RULE, else 5.11; a
// fixed asset line is not revised (assertNoAssetLineRevised, services/assets/assetPurchaseInvoice.ts).
// A landed-cost line's change is spread over the STT lines by their DPP (E5-R14) and posts through
// their deltas; the revision records it per source and STT line in purchase_landed_cost_allocations
// under its revision id. An invoice with landed cost on another Supplier's STT lines (PR-7.11b) is
// not revised (PI_REVISE_LANDED_EXTERNAL, owner decision #16). The change of the credited PPN goes to TAX_INPUT
// (rule 2). Counter entry is the mapped AP account.
// The journal JV-<invoice>-REV-<seq> goes through postJournal (keyed sourceKeys.purchaseRevision,
// family of JV-<invoice>, so cancelling the invoice voids it with its Revaluation rows); the
// revision is recorded in purchase_invoice_revisions. A decrease beyond the outstanding takes the
// outstanding to 0 and the rest becomes a Supplier credit (PR-8.P9, owner decision #17): the journal
// debits VENDOR_DEPOSIT with the Supplier for it, a VendorDeposit Payment without journal holds it
// (createDepositCreditInTx, PAY number taken before the journal locks accounts), the revision owns it
// (credit_payment_id), and a negative allocation row of the credit on the invoice keeps the active
// rows at grand total minus outstanding (services/purchaseRevisionCredit.ts). An invoice with a purchase
// return that is not cancelled is refused (PI_HAS_ACTIVE_RETURNS, services/purchaseReturnGuard.ts).

import { Prisma, type VatTreatment } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { generateDocumentNumber } from '../utils/documentNumber';
import { systemAccounts, mappedAccount } from '../services/systemAccounts';
import { resolveJournalFiscalYear } from '../utils/periodGuard';
import { businessDateValue } from '../utils/businessDate';
import { logger } from '../lib/logger';
import { lockInventoryRows } from './inventory/stockLocks';
import { inventoryAccountFor } from './inventory/itemAccount';
import { batchUnitCosts } from './inventory/inventoryLedger';
import { postPurchaseVarianceInTx, purchaseVarianceAccount, type PurchaseVarianceLine } from './purchasePriceVariance';
import { sourceKeys } from './ledger/journalSource';
import { DOCUMENT_RULE, PURCHASE_LINE_RULE, assertPostableAccount } from './ledger/accountGuard';
import { postableMappedAccount } from './ledger/systemRoleAccounts';
import { postJournal } from './ledger/postJournal';
import { loadPurchaseVatContext } from './purchasing/purchaseLineVat';
import { assertNoAssetLineRevised } from './assets/assetPurchaseInvoice';
import { assertPartySideLocked } from './ledger/partySides';
import { setPurchaseInvoiceOutstandingInTx } from './purchaseInvoiceStatus';
import { createDepositCreditInTx } from './depositCredit';
import { recordRevisionCreditAllocationInTx } from './paymentAllocation';
import { assertNoExternalLanded, landedAllocationRows, postLandedAllocations } from './purchaseLandedCost';
import { activePurchaseReturnNumbers, assertNoActivePurchaseReturns } from './purchaseReturnGuard';
import {
  matchOwnReceiptMovements,
  planPurchaseInvoiceRevision,
  type PlannedRevisionLine,
  type ReviseLineInput,
} from './purchaseInvoiceRevisionLines';
import { assertNoUpgradeHold } from './purchaseUpgradeHold';

export { PI_REVISE_LANDED_EXTERNAL, assertNoExternalLanded } from './purchaseLandedCost';
export { PI_REVISE_AMOUNT_DRIFT, PI_REVISE_LANDED_NO_RECEIPT, assertLandedLinesRevisable, type ReviseLineInput } from './purchaseInvoiceRevisionLines';

type Tx = Prisma.TransactionClient;

/** Error code (400): the revision computes another total than the preview the approver saw. */
export const REVISION_PREVIEW_CHANGED = 'REVISION_PREVIEW_CHANGED';
/** Error code (400): a queued revision from before the preview was stored; it must be sent again. */
export const REVISION_PREVIEW_MISSING = 'REVISION_PREVIEW_MISSING';
/** Error code (400): a goods line of an old invoice without STT whose own stock-in movement is gone. */
export const PI_REVISE_NO_RECEIPT_MOVEMENT = 'PI_REVISE_NO_RECEIPT_MOVEMENT';

/** Largest difference between the stored preview and the posted total (owner decision #14). */
const PREVIEW_TOLERANCE = new Decimal('0.01');

export interface RevisePurchaseInvoiceInput {
  invoiceId: string;
  lines: ReviseLineInput[];
  reason: string;
  /** The preview total delta the approver saw (queued revisions); refused when the result differs. */
  expectedTotalDelta?: number | null;
  /** The Supplier credit part of that preview (toCredit); refused when the result differs (PR-8.P9). */
  expectedToCredit?: number | null;
  /** The part of that preview on PPN Masukan (toInputVat); refused when the result differs. Null: not checked. */
  expectedToInputVat?: number | null;
}

/** Terms of a revised line before or after the revision, as decimal strings. */
export interface RevisionLineTermsView {
  rate: string;
  discount: string;
  taxPct: string;
  pphPct: string;
  potonganItem: string;
  amount: string;
  /** CREDITABLE, NON_CREDITABLE or SHARED; null without PPN or on a line from before step 12. */
  vatTreatment: VatTreatment | null;
  /** The part of the amount on PPN Masukan. */
  vatCredited: string;
}

/** A line named in the revision: what the approver sees per line (stored by the queue as previewLines). */
export interface RevisionSummaryLine {
  itemId: string;
  itemName: string;
  old: RevisionLineTermsView;
  new: RevisionLineTermsView;
  /** New cost − posted one (amount less credited PPN, plus landed share), 2 dp. */
  delta: string;
}

/** What a revision posted, returned with the invoice (and by the preview). */
export interface RevisionSummary {
  seq: number;
  entryNumber: string | null;
  /** The change of what is owed: toInputVat + the parts below. */
  totalDelta: string;
  /** The part on PPN Masukan (TAX_INPUT). */
  toInputVat: string;
  toStock: string;
  toVariance: string;
  toLineAccounts: string;
  /** The part of a decrease beyond the outstanding that became a Supplier credit (PR-8.P9), 2 dp. */
  toCredit: string;
  /** PAY number of that credit; null without one. */
  creditPaymentNumber: string | null;
  grandTotal: string;
  outstanding: string;
  /** The revised lines, old and new terms. */
  lines: RevisionSummaryLine[];
}

const termsView = (t: PlannedRevisionLine['old']): RevisionLineTermsView => ({
  rate: t.rate.toString(), discount: t.discount.toString(), taxPct: t.taxPct.toString(), pphPct: t.pphPct.toString(),
  potonganItem: t.potonganItem.toString(), amount: t.amount.toFixed(2),
  vatTreatment: t.vat.treatment, vatCredited: t.vat.credited.toFixed(2),
});

/**
 * Narration of a price revision journal. The revision backfill (migrations *_purchase_invoice_revisions
 * and *_purchase_invoice_revisions_backfill) and the cancel guard find a revised invoice by this
 * prefix: keep 'Revisi harga <invoice number> (' unchanged.
 */
export const reviseJournalNarration = (invoiceNumber: string, supplierName: string, reason: string): string =>
  `Revisi harga ${invoiceNumber} (${supplierName}): ${reason}`;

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

/** Purchase lock order 1a -> 1b -> 1c -> 2 (services/inventory/stockLocks.ts), then the invoice read under it. */
async function lockAndLoadInvoice(tx: Tx, invoiceId: string) {
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${invoiceId} FOR UPDATE`;
  const links = await tx.purchaseInvoiceItem.findMany({
    where: { purchaseInvoiceId: invoiceId },
    select: { inventoryItemId: true, goodsReceiptItemId: true, goodsReceiptItem: { select: { goodsReceiptId: true } } },
  });
  const receiptIds = [...new Set(links.flatMap((l) => (l.goodsReceiptItem ? [l.goodsReceiptItem.goodsReceiptId] : [])))];
  const receiptLineIds = [...new Set(links.flatMap((l) => (l.goodsReceiptItemId ? [l.goodsReceiptItemId] : [])))];
  if (receiptIds.length > 0) {
    await tx.$queryRaw`SELECT id FROM goods_receipts WHERE id IN (${Prisma.join(receiptIds)}) ORDER BY id FOR UPDATE`;
  }
  if (receiptLineIds.length > 0) {
    await tx.$queryRaw`SELECT id FROM goods_receipt_items WHERE id IN (${Prisma.join(receiptLineIds)}) ORDER BY id FOR UPDATE`;
  }
  await lockInventoryRows(tx, { itemIds: links.flatMap((l) => (l.inventoryItemId ? [l.inventoryItemId] : [])) });

  const invoice = await tx.purchaseInvoice.findUnique({
    where: { id: invoiceId },
    include: {
      supplier: { select: { name: true } },
      items: {
        include: {
          goodsReceiptItem: { select: { stockMovementId: true } },
          inventoryItem: { select: { id: true, accountId: true } },
        },
      },
    },
  });
  if (!invoice) throw new BusinessError('Invoice pembelian tidak ditemukan.');
  if (invoice.status === 'Cancelled') throw new BusinessError('Invoice sudah dibatalkan, tidak bisa direvisi.');
  if (invoice.status === 'Draft') throw new BusinessError('Invoice masih Draft. Ubah langsung, bukan revisi harga.');
  // Under the invoice row lock (1a), which a return submit takes first too (owner decision #19).
  assertNoActivePurchaseReturns(invoice, await activePurchaseReturnNumbers(tx, invoice.id), 'revise');
  return invoice;
}

type LoadedInvoice = Awaited<ReturnType<typeof lockAndLoadInvoice>>;

/**
 * The movement each goods line adjusts: its STT movement, or for a line without STT (an invoice
 * that brought its own goods in) the stock-in movement it wrote. A revised line of the latter kind
 * whose movement is gone (an invoice from before the value ledger) is refused.
 */
async function adjustedMovements(tx: Tx, invoice: LoadedInvoice, planned: readonly PlannedRevisionLine[]): Promise<Map<string, string | null>> {
  const own = planned.filter((p) => p.kind === 'inventory');
  const movements = own.length === 0 ? [] : await tx.stockMovement.findMany({
    where: { referenceType: 'PurchaseInvoice', referenceId: invoice.id, movementType: 'In', isCancelled: false },
    select: { id: true, itemId: true, warehouseId: true, quantity: true },
    orderBy: { movementNumber: 'asc' },
  });
  const byItem = new Map(invoice.items.map((it) => [it.id, it]));
  const matched = matchOwnReceiptMovements(own.map((p) => byItem.get(p.line.id)!), movements);
  const out = new Map<string, string | null>();
  for (const p of planned) {
    if (p.kind === 'receipt') out.set(p.line.id, byItem.get(p.line.id)?.goodsReceiptItem?.stockMovementId ?? null);
    if (p.kind !== 'inventory') continue;
    const movementId = matched.get(p.line.id) ?? null;
    if (!movementId && !p.delta.isZero()) {
      throw new BusinessError(
        `Baris "${p.line.itemName}" tidak punya mutasi stok masuk dari Invoice ini, jadi harganya tidak bisa direvisi. Minta akuntan membuat jurnal koreksi.`,
        PI_REVISE_NO_RECEIPT_MOVEMENT,
      );
    }
    out.set(p.line.id, movementId);
  }
  return out;
}

interface LinePosting {
  toStock: Decimal;
  /** To 5.11: the goods part beyond stock, or a line whose own account fails PURCHASE_LINE_RULE. */
  toVariance: Decimal;
  /** To the line's own account (a service line passing PURCHASE_LINE_RULE). */
  toLineAccount: Decimal;
  lineAccountId: string | null;
  revaluationId: string | null;
  qtyBasis: Decimal | null;
}

export async function revisePurchaseInvoiceInTx(
  tx: Tx,
  input: RevisePurchaseInvoiceInput,
  userId: string,
) {
  const reason = (input.reason ?? '').trim();
  if (reason.length < 10) throw new BusinessError('Alasan revisi harga wajib diisi (minimal 10 karakter).');

  const invoice = await lockAndLoadInvoice(tx, input.invoiceId);
  await assertNoUpgradeHold(tx, invoice.id, 'revise');
  await assertNoExternalLanded(tx, invoice);
  const plan = planPurchaseInvoiceRevision(invoice.items, input.lines, await loadPurchaseVatContext(tx, invoice.date));
  const revisedAccountLines = new Set(plan.lines.flatMap((p) => (p.revised && p.kind === 'account' ? [p.line.id] : [])));
  await assertNoAssetLineRevised(tx, invoice, invoice.items.flatMap((it) => (revisedAccountLines.has(it.id) ? [it.accountId] : [])));
  const totalDelta = plan.totalDelta;
  if (input.expectedTotalDelta != null && totalDelta.minus(input.expectedTotalDelta).abs().gt(PREVIEW_TOLERANCE)) {
    throw new BusinessError(
      `Selisih revisi Invoice ${invoice.invoiceNumber} kini Rp ${totalDelta.toFixed(2)}, bukan Rp ${new Decimal(input.expectedTotalDelta).toFixed(2)} seperti saat diajukan. Ajukan ulang revisinya.`,
      REVISION_PREVIEW_CHANGED,
    );
  }
  // The split can change while the total does not: a line that becomes shared takes the percentage of today.
  if (input.expectedToInputVat != null && plan.vatDelta.minus(input.expectedToInputVat).abs().gt(PREVIEW_TOLERANCE)) {
    throw new BusinessError(
      `Bagian PPN Masukan revisi Invoice ${invoice.invoiceNumber} kini Rp ${plan.vatDelta.toFixed(2)}, bukan Rp ${new Decimal(input.expectedToInputVat).toFixed(2)} seperti saat diajukan. Ajukan ulang revisinya.`,
      REVISION_PREVIEW_CHANGED,
    );
  }
  // What the outstanding cannot absorb of a decrease becomes a Supplier credit (PR-8.P9).
  const outstanding = new Decimal(invoice.outstanding.toString());
  const toCredit = totalDelta.isNegative() && totalDelta.neg().gt(outstanding)
    ? totalDelta.neg().minus(outstanding).toDecimalPlaces(2)
    : new Decimal(0);
  // A payment between the preview and the approval turns part of the same decrease into a credit
  // the approver never saw: refused like a changed total.
  if (input.expectedToCredit != null && toCredit.minus(input.expectedToCredit).abs().gt(PREVIEW_TOLERANCE)) {
    throw new BusinessError(
      `Revisi Invoice ${invoice.invoiceNumber} kini menjadi kredit Supplier Rp ${toCredit.toFixed(2)}, bukan Rp ${new Decimal(input.expectedToCredit).toFixed(2)} seperti saat diajukan (sisa hutangnya berubah). Ajukan ulang revisinya.`,
      REVISION_PREVIEW_CHANGED,
    );
  }

  // Dated now, in the fiscal year of that date (not the invoice's): a PI from a closed year can still
  // be revised, its correction lands in the open year (owner decision #14).
  const now = new Date();
  const journalFy = await resolveJournalFiscalYear(tx, now);
  const movementOf = await adjustedMovements(tx, invoice, plan.lines);
  const apAccount = await mappedAccount(tx, 'AP');
  const defaultInv = await systemAccounts.getAccount('INVENTORY');
  const varianceAccountId = (await purchaseVarianceAccount(tx)).id;

  const byAccount = new Map<string, Decimal>();
  const add = (accountId: string, v: Decimal) => byAccount.set(accountId, (byAccount.get(accountId) ?? new Decimal(0)).plus(v));
  const postings = new Map<string, LinePosting>();
  const none = (): LinePosting => ({
    toStock: new Decimal(0), toVariance: new Decimal(0), toLineAccount: new Decimal(0), lineAccountId: null, revaluationId: null, qtyBasis: null,
  });

  // A line without item: its own account when that passes PURCHASE_LINE_RULE, else 5.11 (an old line
  // stored on Persediaan must not move 1.4.x without stock_value; plan §2.6, owner decision #9).
  for (const p of plan.lines) {
    if (p.kind !== 'account' || p.delta.isZero()) continue;
    const accountId = invoice.items.find((it) => it.id === p.line.id)!.accountId;
    const own = await passesPurchaseLineRule(tx, accountId);
    const lineAccountId = own ? accountId : varianceAccountId;
    add(lineAccountId, p.delta);
    postings.set(p.line.id, own ? { ...none(), lineAccountId, toLineAccount: p.delta } : { ...none(), lineAccountId, toVariance: p.delta });
  }

  // Every goods line of an item with a change, split together on the item's stock as submit does
  // (plan §2.5): a line left unchanged takes part with delta 0, so the item's stock/5.11 split is
  // the one a cancel + resubmit of these deltas would make (landed shares aside, see
  // purchaseInvoiceRevisionLines.ts). Spread over the physical quantity a line covers
  // (the STT quantity it bills, refaksi included), or its own quantity for a line without STT.
  const isGoods = (p: PlannedRevisionLine) => p.kind === 'receipt' || p.kind === 'inventory';
  const changedItems = new Set(plan.lines.flatMap((p) => (isGoods(p) && !p.delta.isZero() ? [p.line.inventoryItemId!] : [])));
  const groups = new Map<string, { accountId: string | null; lines: PurchaseVarianceLine[]; ids: string[] }>();
  for (const p of plan.lines) {
    if (!isGoods(p) || !changedItems.has(p.line.inventoryItemId!)) continue;
    const it = invoice.items.find((i) => i.id === p.line.id)!;
    const qtyBasis = new Decimal((p.kind === 'receipt' ? it.receiptQtyCovered ?? it.quantity : it.quantity).toString());
    if (p.delta.isZero() && qtyBasis.lte(0)) continue;
    const group = groups.get(p.line.inventoryItemId!) ?? { accountId: it.inventoryItem?.accountId ?? null, lines: [], ids: [] };
    group.lines.push({
      delta: p.delta, qtyBasis, adjustsMovementId: movementOf.get(p.line.id) ?? null,
      notes: `Revisi harga Invoice pembelian ${invoice.invoiceNumber}: ${it.itemName}`,
    });
    group.ids.push(p.line.id);
    groups.set(p.line.inventoryItemId!, group);
  }
  for (const [itemId, group] of groups) {
    const posted = await postPurchaseVarianceInTx(tx, {
      itemId, lines: group.lines, referenceType: 'PurchaseRevision', referenceId: invoice.id,
      referenceNumber: invoice.invoiceNumber, date: now, fiscalYearId: journalFy.id, userId,
    });
    add((await inventoryAccountFor(tx, { accountId: group.accountId })) ?? defaultInv.id, posted.inventory);
    if (!posted.variance.isZero()) add(varianceAccountId, posted.variance);
    posted.lines.forEach((l, n) => postings.set(group.ids[n], {
      ...none(), toStock: l.inventory, toVariance: l.variance, revaluationId: l.revaluation?.movement.id ?? null, qtyBasis: new Decimal(group.lines[n].qtyBasis),
    }));
  }
  if (!plan.vatDelta.isZero()) add((await postableMappedAccount(tx, 'TAX_INPUT')).id, plan.vatDelta);
  add(apAccount.id, totalDelta.neg().minus(toCredit));
  const creditAccount = toCredit.gt(0) ? await mappedAccount(tx, 'VENDOR_DEPOSIT') : null;
  if (creditAccount) add(creditAccount.id, toCredit);
  // Lock order step 3: the credit's PAY number before the journal locks account rows.
  const creditNumber = creditAccount ? await generateDocumentNumber(tx, 'PAY', now, journalFy.id) : null;

  const seq = ((await tx.purchaseInvoiceRevision.aggregate({ where: { purchaseInvoiceId: invoice.id }, _max: { seq: true } }))._max.seq ?? 0) + 1;
  const description = `Revisi harga ${invoice.invoiceNumber}`;
  const journalLines = [...byAccount].filter(([, v]) => !v.toDecimalPlaces(2).isZero()).map(([accountId, v]) => ({
    accountId,
    debit: v.gt(0) ? v.toDecimalPlaces(2).toString() : '0',
    credit: v.lt(0) ? v.neg().toDecimalPlaces(2).toString() : '0',
    partyId: accountId === apAccount.id || accountId === creditAccount?.id ? invoice.partyId : null,
    description,
  }));
  // Two changes that cancel out on every account (e.g. +x and −x on one item fully in stock) leave
  // nothing to journal; their Revaluation rows still carry the change and its cancel.
  const entryNumber = journalLines.length > 0 ? `JV-${invoice.invoiceNumber}-REV-${seq}` : null;
  const journal = entryNumber ? (await postJournal(tx, {
    date: now, narration: reviseJournalNarration(invoice.invoiceNumber, invoice.supplier.name, reason), lines: journalLines,
    sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.purchaseRevision(invoice.id, entryNumber), createdBy: userId,
    entryNumber, accountRule: DOCUMENT_RULE, partyRule: 'strict', expectFiscalYearId: journalFy.id,
  })).journal : null;

  // Revised lines take their new terms; a receipt line whose landed share moved takes the new share.
  for (const p of plan.lines) {
    const shareMoved = !p.next.landedShare.eq(p.old.landedShare);
    if (!p.revised && !shareMoved) continue;
    await tx.purchaseInvoiceItem.update({
      where: { id: p.line.id },
      data: {
        ...(p.revised ? {
          rate: p.next.rate.toNumber(), discount: p.next.discount.toNumber(), taxPct: p.next.taxPct.toNumber(),
          pphPct: p.next.pphPct.toNumber(), potonganItem: p.next.potonganItem.toNumber(), amount: p.next.amount.toNumber(),
          vatTreatment: p.next.vat.treatment, vatSharePct: p.next.vat.sharePct?.toString() ?? null,
          vatAmount: p.next.vat.vatAmount?.toFixed(2) ?? null, vatCredited: p.next.vat.credited.toFixed(2),
        } : {}),
        ...(shareMoved ? { landedShare: p.next.landedShare.toNumber() } : {}),
      },
    });
  }
  const balance = await setPurchaseInvoiceOutstandingInTx(tx, invoice.id, { delta: totalDelta.plus(toCredit), grandTotalDelta: totalDelta });
  await tx.purchaseInvoice.update({
    where: { id: invoice.id },
    data: {
      potongan: plan.potonganTotal.toNumber(),
      notes: (invoice.notes ? invoice.notes + ' | ' : '') + `[Revisi harga ${now.toISOString().slice(0, 10)}] ${reason}`,
    },
  });
  await assertPartySideLocked(tx, invoice.partyId, 'PAYABLE');
  await recalcPartyOutstanding(tx, invoice.partyId);
  const credit = creditNumber ? await createDepositCreditInTx(tx, {
    side: 'VENDOR', source: { kind: 'PurchaseRevision' }, partyId: invoice.partyId, amount: toCredit, date: now,
    fiscalYearId: journalFy.id, referenceNo: invoice.invoiceNumber, paymentNumber: creditNumber, userId,
    notes: `Kredit Supplier dari revisi harga ${invoice.invoiceNumber} (${entryNumber}): ${reason}`,
  }) : null;

  const snapshot = await revisionSnapshot(tx, plan.lines, postings, movementOf);
  const record = await tx.purchaseInvoiceRevision.create({
    data: {
      purchaseInvoiceId: invoice.id, seq, journalEntryId: journal?.id ?? null, reason, totalDelta: totalDelta.toNumber(),
      vatCreditedDelta: plan.vatDelta.toFixed(2),
      lines: snapshot as unknown as Prisma.InputJsonValue, status: 'Active', isLegacy: false, createdBy: userId,
      creditPaymentId: credit?.id ?? null,
    },
  });
  if (credit) {
    await recordRevisionCreditAllocationInTx(tx, { creditPaymentId: credit.id, invoiceId: invoice.id, amount: toCredit, allocationDate: businessDateValue(now) });
  }
  // The change of the landed-cost spread, per revised landed line and STT line, with the
  // Revaluation of this revision that carried the STT line's delta (E5-R14).
  if (plan.landed) {
    const byLine = new Map(invoice.items.map((it) => [it.id, it]));
    await postLandedAllocations(tx, {
      purchaseInvoiceId: invoice.id,
      revisionId: record.id,
      rows: landedAllocationRows(plan.landed.allocation, plan.landed.sourceLineIds, plan.landed.targetLineIds.map((id) => ({
        goodsReceiptItemId: byLine.get(id)!.goodsReceiptItemId!,
        stockMovementId: postings.get(id)?.revaluationId ?? null,
      }))),
    });
  }

  const sum = (pick: (p: LinePosting) => Decimal) => [...postings.values()].reduce((s, p) => s.plus(pick(p)), new Decimal(0));
  const revision: RevisionSummary = {
    seq, entryNumber, totalDelta: totalDelta.toFixed(2), toInputVat: plan.vatDelta.toFixed(2),
    toStock: sum((p) => p.toStock).toFixed(2), toVariance: sum((p) => p.toVariance).toFixed(2),
    toLineAccounts: sum((p) => p.toLineAccount).toFixed(2),
    toCredit: toCredit.toFixed(2), creditPaymentNumber: credit?.paymentNumber ?? null,
    grandTotal: balance.grandTotal.toFixed(2), outstanding: balance.outstanding.toFixed(2),
    lines: plan.lines.filter((p) => p.revised).map((p) => ({
      itemId: p.line.id, itemName: p.line.itemName, old: termsView(p.old), new: termsView(p.next), delta: p.delta.toFixed(2),
    })),
  };
  const { lines: _lines, ...logged } = revision;
  logger.info({ invoiceNumber: invoice.invoiceNumber, jvNumber: entryNumber, ...logged, userId }, 'Purchase invoice price revised');

  const updated = await tx.purchaseInvoice.findUniqueOrThrow({
    where: { id: invoice.id },
    include: { items: true, supplier: { select: { name: true } } },
  });
  return { ...updated, revision };
}

/**
 * Per-line snapshot of purchase_invoice_revisions.lines: old and new terms, delta, qty basis, the
 * stock and 5.11 parts, the Revaluation, and after posting the batch's book unit cost
 * (batchUnitCosts, owner decision #23) and the item's average cost.
 */
async function revisionSnapshot(
  tx: Tx,
  lines: readonly PlannedRevisionLine[],
  postings: ReadonlyMap<string, LinePosting>,
  movementOf: ReadonlyMap<string, string | null>,
) {
  const touched = lines.filter((p) => p.revised || postings.has(p.line.id));
  const movementIds = touched.flatMap((p) => { const m = movementOf.get(p.line.id); return m ? [m] : []; });
  const movements = movementIds.length === 0 ? [] : await tx.stockMovement.findMany({
    where: { id: { in: movementIds } }, select: { id: true, quantity: true, unitCost: true, totalValue: true, valueDelta: true },
  });
  const bookCost = await batchUnitCosts(tx, movements);
  const itemIds = [...new Set(touched.flatMap((p) => (p.line.inventoryItemId ? [p.line.inventoryItemId] : [])))];
  const items = itemIds.length === 0 ? [] : await tx.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, averageCost: true } });
  const avgOf = new Map(items.map((i) => [i.id, i.averageCost.toString()]));
  const terms = (t: PlannedRevisionLine['old']) => ({
    rate: t.rate.toString(), discount: t.discount.toString(), taxPct: t.taxPct.toString(), pphPct: t.pphPct.toString(),
    potonganItem: t.potonganItem.toString(), amount: t.amount.toFixed(2), landedShare: t.landedShare.toFixed(2),
    vatTreatment: t.vat.treatment, vatSharePct: t.vat.sharePct?.toString() ?? null, vatCredited: t.vat.credited.toFixed(2),
  });
  return touched.map((p) => {
    const posting = postings.get(p.line.id);
    const movementId = movementOf.get(p.line.id) ?? null;
    return {
      itemId: p.line.id, itemName: p.line.itemName, kind: p.kind, revised: p.revised,
      old: terms(p.old), new: terms(p.next), delta: p.delta.toFixed(2),
      qtyBasis: posting?.qtyBasis?.toString() ?? null,
      toStock: posting?.toStock.toFixed(2) ?? '0.00', varianceAmount: posting?.toVariance.toFixed(2) ?? '0.00',
      lineAccountId: posting?.lineAccountId ?? null, revaluationId: posting?.revaluationId ?? null, adjustsMovementId: movementId,
      bookUnitCost: movementId ? bookCost.get(movementId)?.toString() ?? null : null,
      averageCost: p.line.inventoryItemId ? avgOf.get(p.line.inventoryItemId) ?? null : null,
    };
  });
}
