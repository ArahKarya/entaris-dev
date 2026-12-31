/**
 * Accounts of purchase invoice lines that bring no goods (E5-R10, plan §2.7, owner decisions #9-#11).
 * A line without inventory item and without STT line (a service, or goods by name only) either is
 * landed cost (`isLandedCost`, spread over the STT lines of the same invoice by DPP) or is booked to
 * its own `accountId`, which must pass PURCHASE_LINE_RULE, or PURCHASE_ASSET_LINE_RULE when the account
 * is mapped to FIXED_ASSET (a fixed asset bought through the invoice, E8-R4; assertAssetLineTaxes). biayaLain follows
 * PURCHASE_LINE_RULE only: with `biayaLainAccountId` it goes to that account, else it is landed cost, which needs STT lines.
 * Nothing falls back to Persediaan any more. A landed-cost line that names `landedTargets` is spread
 * over those STT lines instead, from any Supplier (E5-R14, services/purchaseLandedTargets.ts); it
 * needs no STT line of its own invoice. The same check runs when a purchase invoice is posted,
 * queued for approval and resubmitted, so an approver never receives a payload bound to fail.
 */
import type { Prisma, VatTreatment } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import {
  ACCOUNT_CONTROL,
  ACCOUNT_GROUP,
  ACCOUNT_INACTIVE,
  ACCOUNT_NOT_FOUND,
  ACCOUNT_ROLE_REQUIRED,
  ACCOUNT_ROOT_TYPE,
  PURCHASE_ASSET_LINE_RULE,
  PURCHASE_LINE_INVENTORY,
  PURCHASE_LINE_RULE,
  assertPostableAccounts,
  loadAllowedRoleAccounts,
} from './ledger/accountGuard';
import { PI_LANDED_COST_NO_BASIS, type RawPurchaseItemInput } from './purchaseInvoiceCalc';
import { ITEM_CONSIGNED, assertNotConsigned } from './inventory/consignmentGuard';
import { PURCHASE_VAT_REFUSALS, loadPurchaseVatContext, purchaseLinesVat, type PurchaseLineVat } from './purchasing/purchaseLineVat';
import type { VatRegime } from './vat/regime';
import { allocateLanded, type LandedAllocation } from './purchaseLandedCost';
import {
  PI_LANDED_TARGET_AFTER_INVOICE,
  PI_LANDED_TARGET_INVALID,
  hasLandedTargets,
  loadLandedTargets,
  planExternalLanded,
  type ExternalLandedSource,
  type LandedTarget,
  type LandedTargetsLine,
} from './purchaseLandedTargets';

type Db = Prisma.TransactionClient;

/** Error code (400): a line without item and STT that is not landed cost names no account. */
export const PI_LINE_ACCOUNT_REQUIRED = 'PI_LINE_ACCOUNT_REQUIRED';
/** Error code (400): landed cost (a line, or biayaLain without account) on an invoice without STT lines. */
export const PI_LANDED_COST_NO_RECEIPT = 'PI_LANDED_COST_NO_RECEIPT';
/** Error code (400): a line with an inventory item or an STT line is marked as landed cost. */
export const PI_LANDED_COST_LINE_INVALID = 'PI_LANDED_COST_LINE_INVALID';
/** Error code (400): the lines on a fixed asset account together credit it. */
export const PI_ASSET_LINE_NEGATIVE = 'PI_ASSET_LINE_NEGATIVE';
/** Error code (400): a line on a fixed asset account has PPh, or PPN before the company's VAT status is set. */
export const PI_ASSET_LINE_TAX = 'PI_ASSET_LINE_TAX';

/** Codes this module refuses a payload with (the resubmit route answers them as 400). */
export const PI_LINE_ACCOUNT_REFUSALS: readonly string[] = [
  PI_LINE_ACCOUNT_REQUIRED,
  PI_LANDED_COST_NO_RECEIPT,
  PI_LANDED_COST_LINE_INVALID,
  PI_LANDED_COST_NO_BASIS,
  PI_LANDED_TARGET_INVALID,
  PI_LANDED_TARGET_AFTER_INVOICE,
  PI_ASSET_LINE_NEGATIVE,
  PI_ASSET_LINE_TAX,
  ACCOUNT_NOT_FOUND,
  ACCOUNT_GROUP,
  ACCOUNT_INACTIVE,
  ACCOUNT_ROOT_TYPE,
  ACCOUNT_CONTROL,
  ACCOUNT_ROLE_REQUIRED,
  PURCHASE_LINE_INVENTORY,
  ITEM_CONSIGNED,
  ...PURCHASE_VAT_REFUSALS,
];

/**
 * receipt = billed from an STT line; inventory = an item without STT (refused by the submit:
 * goods enter only via STT); landed = spread over the receipt lines; account = booked to its accountId.
 */
export type PurchaseLineKind = 'receipt' | 'inventory' | 'landed' | 'account';

export interface AccountableLine extends RawPurchaseItemInput, LandedTargetsLine {
  itemName: string;
  inventoryItemId?: string | null;
  goodsReceiptItemId?: string | null;
  accountId?: string | null;
  isLandedCost?: boolean;
  /** Rule 2: needed when the line has VAT and the company is PKP on the Invoice date. */
  vatTreatment?: VatTreatment | null;
}

export interface AccountableInvoice<L extends AccountableLine> {
  /** The invoice date; landed-cost targets must be received on or before it. */
  date?: string | null;
  items: readonly L[];
  biayaLain?: number | null;
  biayaLainAccountId?: string | null;
}

export interface PurchaseLinePlan {
  /** Per input line, in order. */
  kinds: PurchaseLineKind[];
  /** Per input line: how its VAT is split. */
  vat: PurchaseLineVat[];
  /** Per input line: what it costs, its amount less the credited VAT. */
  costs: Decimal[];
  /** Landed-cost share per input line: a Decimal on receipt lines (0 without a pool), null elsewhere. */
  landedShares: (Decimal | null)[];
  /** The account biayaLain is booked to; null when it is 0 or landed cost. */
  biayaLainAccountId: string | null;
  /** The landed-cost pool: Σ cost of the landed lines + biayaLain without account. */
  landedPool: Decimal;
  /** Per pool source in allocation order: the input line index of a landed line, null for biayaLain. */
  landedSources: (number | null)[];
  /** The pool per source and receipt line (E5-R14), in receipt-line order; its shares are landedShares. */
  landedAllocation: LandedAllocation;
  /** Cross-Supplier landed-cost lines (with landedTargets), each spread over its own targets. */
  external: ExternalLandedSource[];
  /** The targets those lines name, by STT line id. */
  landedTargets: Map<string, LandedTarget>;
}

export function purchaseLineKind(line: AccountableLine): PurchaseLineKind {
  if (line.goodsReceiptItemId) return 'receipt';
  if (line.inventoryItemId) return 'inventory';
  return line.isLandedCost ? 'landed' : 'account';
}

type OwnAccountLine = AccountableLine & { accountId: string };

/** A line with an account of its own, and its index in the input. */
interface IndexedLine { line: OwnAccountLine; index: number }

/**
 * Taxes a line on a fixed asset account may have. Its PPN is split like that of any other line, so only the
 * part that is not credited becomes cost; while the company has not answered its VAT status nothing is split
 * and the tax report would count PPN that is in the cost. Withheld PPh is always refused: it would lower the
 * cost of the asset without a payable.
 */
function assertAssetLineTaxes(lines: readonly IndexedLine[], regime: VatRegime): void {
  const withheld = lines.find(({ line }) => (line.pphPct ?? 0) > 0);
  if (withheld) {
    throw new BusinessError(
      `Baris aset tetap "${withheld.line.itemName}" tidak bisa memakai PPh. PPh yang dipotong: minta akuntan mencatat pembeliannya dengan jurnal, lalu tautkan jurnal itu saat mendaftarkan asetnya.`,
      PI_ASSET_LINE_TAX,
    );
  }
  const taxed = regime === 'UNSET' ? lines.find(({ line }) => (line.taxPct ?? 0) > 0) : undefined;
  if (taxed) {
    throw new BusinessError(
      `Baris aset tetap "${taxed.line.itemName}" belum bisa memakai PPN karena status PKP perusahaan belum diisi di Pengaturan > Perusahaan. Isi statusnya dulu.`,
      PI_ASSET_LINE_TAX,
    );
  }
}

/**
 * What the lines on fixed asset accounts may book (PR-10.A5). A deduction line is fine next to a larger line
 * on the same account; a net credit is not, because no asset can be registered for it and the register would
 * stay above the ledger.
 */
function assertAssetLinesDebit(lines: readonly IndexedLine[], costs: readonly Decimal[]): void {
  for (const accountId of new Set(lines.map(({ line }) => line.accountId))) {
    const onAccount = lines.filter(({ line }) => line.accountId === accountId);
    const net = onAccount.reduce((sum, { index }) => sum.plus(costs[index]!), new Decimal(0));
    if (net.gte(0)) continue;
    throw new BusinessError(
      `Baris aset tetap "${onAccount.map(({ line }) => line.itemName).join(', ')}" mengurangi akun asetnya sebesar Rp ${net.neg().toFixed(2)}, padahal tidak ada aset yang bisa didaftarkan dari situ. Potongan harga aset dicatat di Invoice pembelian asetnya, atau di akun beban.`,
      PI_ASSET_LINE_NEGATIVE,
    );
  }
}

/**
 * Checks the line accounts and the account of biayaLain, and returns the lines that buy a fixed asset. Only a
 * line may take such an account: the asset is registered from the invoice's lines
 * (services/assets/assetPurchaseInvoice.ts).
 */
async function assertLineAccounts(db: Db, lines: readonly IndexedLine[], biayaLainAccountId: string | null): Promise<IndexedLine[]> {
  const assetAccounts = lines.length > 0 ? await loadAllowedRoleAccounts(db, [PURCHASE_ASSET_LINE_RULE]) : new Map();
  const assetLines = lines.filter(({ line }) => assetAccounts.has(line.accountId));
  const otherIds = [
    ...lines.filter(({ line }) => !assetAccounts.has(line.accountId)).map(({ line }) => line.accountId),
    ...(biayaLainAccountId ? [biayaLainAccountId] : []),
  ];
  if (otherIds.length > 0) await assertPostableAccounts(db, otherIds, PURCHASE_LINE_RULE);
  if (assetLines.length > 0) await assertPostableAccounts(db, assetLines.map(({ line }) => line.accountId), PURCHASE_ASSET_LINE_RULE);
  return assetLines;
}

/**
 * Classifies the lines, checks their accounts (assertLineAccounts) and spreads the landed
 * cost over the receipt lines (allocateLandedCost). Reads only (no lock): the accounts are locked
 * by the journal writer later, in the lock order of services/inventory/stockLocks.ts.
 */
export async function planPurchaseInvoiceLines<L extends AccountableLine>(
  db: Db,
  body: AccountableInvoice<L>,
): Promise<PurchaseLinePlan> {
  const kinds = body.items.map(purchaseLineKind);
  const hasReceipt = kinds.includes('receipt');
  const accountLines: IndexedLine[] = [];

  body.items.forEach((line, i) => {
    if (line.isLandedCost && (kinds[i] === 'receipt' || kinds[i] === 'inventory')) {
      throw new BusinessError(
        `Baris "${line.itemName}" berbarang atau dari STT, jadi tidak bisa ditandai biaya perolehan.`,
        PI_LANDED_COST_LINE_INVALID,
      );
    }
    if (kinds[i] === 'landed' && !hasReceipt && !hasLandedTargets(line)) {
      throw new BusinessError(
        `Baris biaya perolehan "${line.itemName}" butuh baris dari STT di Invoice yang sama; tanpa STT pilih akun beban.`,
        PI_LANDED_COST_NO_RECEIPT,
      );
    }
    if (kinds[i] !== 'account') return;
    if (!line.accountId) {
      throw new BusinessError(
        `Baris "${line.itemName}" tanpa barang persediaan wajib memilih akun beban, biaya dibayar dimuka, atau aset tetap.`,
        PI_LINE_ACCOUNT_REQUIRED,
      );
    }
    accountLines.push({ line: { ...line, accountId: line.accountId }, index: i });
  });

  const biayaLain = new Decimal(body.biayaLain ?? 0);
  const biayaLainAccountId = !biayaLain.isZero() && body.biayaLainAccountId ? body.biayaLainAccountId : null;
  if (!biayaLain.isZero() && !biayaLainAccountId && !hasReceipt) {
    throw new BusinessError(
      'Biaya lain pada Invoice tanpa baris STT wajib memilih akun beban atau biaya dibayar dimuka.',
      PI_LANDED_COST_NO_RECEIPT,
    );
  }
  const assetLines = await assertLineAccounts(db, accountLines, biayaLainAccountId);
  await assertNotConsigned(db, body.items.map((line) => line.inventoryItemId), 'Invoice Pembelian');
  const vatContext = await loadPurchaseVatContext(db, body.date);
  assertAssetLineTaxes(assetLines, vatContext.regime);
  const { vat, costs } = purchaseLinesVat(body.items, vatContext);
  assertAssetLinesDebit(assetLines, costs);

  // Read after the accounts, under the STT header locks of the submit (lock step 1b).
  const landedTargets = await loadLandedTargets(db, body);
  const external = planExternalLanded(body.items, costs, landedTargets);

  // Pool sources: the landed lines without targets in order, then biayaLain without account.
  const landedSources: (number | null)[] = kinds.flatMap((kind, i) => (kind === 'landed' && !hasLandedTargets(body.items[i]!) ? [i] : []));
  const sourceAmounts = landedSources.map((i) => costs[i!]!);
  if (!biayaLainAccountId && !biayaLain.isZero()) {
    landedSources.push(null);
    sourceAmounts.push(biayaLain);
  }
  const landedPool = sourceAmounts.reduce((sum, a) => sum.plus(a), new Decimal(0));
  const receiptLines = body.items.filter((_, i) => kinds[i] === 'receipt');
  const landedAllocation = allocateLanded(receiptLines, sourceAmounts);
  let next = 0;
  const landedShares = kinds.map((kind) => (kind === 'receipt' ? landedAllocation.shares[next++]! : null));
  return { kinds, vat, costs, landedShares, biayaLainAccountId, landedPool, landedSources, landedAllocation, external, landedTargets };
}
