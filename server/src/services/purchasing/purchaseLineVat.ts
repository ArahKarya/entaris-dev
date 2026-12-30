// Input VAT of purchase documents (rules 1 and 2), shared by the Purchase Order, the Invoice and its revision.
import type { Prisma, VatTreatment } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayOf } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { computePurchaseItem, type RawPurchaseItemInput } from '../purchaseInvoiceCalc';
import { splitInputVat, VAT_SHARE_NOT_SET, VAT_TREATMENT_REQUIRED } from '../vat/inputVat';
import { resolveLineVat, VAT_DEFAULT_NOT_SET } from '../vat/lineRate';
import { loadVatSettings, regimeOf, type VatRegime } from '../vat/regime';

type Db = Prisma.TransactionClient;

/** Error code (400): VAT is to be credited on a day the company is not PKP. */
export const VAT_CREDIT_NOT_PKP = 'VAT_CREDIT_NOT_PKP';
/** Error code (400): a deduction line (negative amount) with VAT that is to be credited. */
export const VAT_CREDIT_NEGATIVE = 'VAT_CREDIT_NEGATIVE';

export const PURCHASE_VAT_REFUSALS: readonly string[] = [
  VAT_TREATMENT_REQUIRED, VAT_SHARE_NOT_SET, VAT_DEFAULT_NOT_SET, VAT_CREDIT_NOT_PKP, VAT_CREDIT_NEGATIVE,
];

/** What decides the VAT of a document's lines, by the document's own day. */
export interface PurchaseVatContext {
  regime: VatRegime;
  /** The part of SHARED VAT that is credited, from the settings. */
  sharedPct: Decimal | null;
}

/** The VAT columns of a purchase line. A null amount means the VAT is in the cost and was not split, as on lines from before step 12. */
export interface PurchaseLineVat {
  treatment: VatTreatment | null;
  sharePct: Decimal | null;
  vatAmount: Decimal | null;
  credited: Decimal;
}

export interface VatChoiceLine {
  itemName: string;
  vatTreatment?: VatTreatment | null;
}

export const VAT_CONTEXT_UNSET: PurchaseVatContext = { regime: 'UNSET', sharedPct: null };
const ZERO = new Decimal(0);

export const creditsVat = (treatment: VatTreatment | null | undefined): boolean => treatment === 'CREDITABLE' || treatment === 'SHARED';

function dayOfDocument(date: string | Date | null | undefined): string {
  const parsed = new Date(date ?? Date.now());
  if (Number.isNaN(parsed.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  return businessDayOf(parsed);
}

export async function loadPurchaseVatContext(db: Db, date: string | Date | null | undefined): Promise<PurchaseVatContext> {
  const settings = await loadVatSettings(db);
  return { regime: regimeOf(settings, dayOfDocument(date)), sharedPct: settings.sharedVatCreditPct };
}

/** Throws when a line with VAT has no treatment on a day the company is PKP. */
export function assertTreatmentChosen(line: VatChoiceLine): void {
  if (line.vatTreatment) return;
  throw new BusinessError(
    `Pilih perlakuan PPN baris "${line.itemName}": dikreditkan, tidak dikreditkan, atau dipakai bersama.`, VAT_TREATMENT_REQUIRED,
  );
}

function assertMayCredit(line: VatChoiceLine, vat: Decimal, regime: VatRegime): void {
  if (!creditsVat(line.vatTreatment)) return;
  if (regime !== 'PKP') {
    throw new BusinessError(
      `Perusahaan tidak berstatus PKP pada tanggal dokumen, jadi PPN baris "${line.itemName}" masuk harga barang dan tidak bisa dikreditkan.`,
      VAT_CREDIT_NOT_PKP,
    );
  }
  if (vat.isNegative()) {
    throw new BusinessError(
      `Baris pengurang "${line.itemName}" tidak bisa memakai PPN yang dikreditkan. Kurangi harga atau isi diskon di baris barangnya.`,
      VAT_CREDIT_NEGATIVE,
    );
  }
}

/** Splits the VAT `vat` of one line into what is credited and what stays in its cost. */
export function purchaseLineVat(line: VatChoiceLine, vat: Decimal, { regime, sharedPct }: PurchaseVatContext): PurchaseLineVat {
  if (!vat.isZero()) assertMayCredit(line, vat, regime);
  if (regime === 'UNSET') return { treatment: null, sharePct: null, vatAmount: null, credited: ZERO };
  if (vat.isZero()) return { treatment: null, sharePct: null, vatAmount: ZERO, credited: ZERO };
  if (regime === 'PKP') assertTreatmentChosen(line);
  const treatment = regime === 'PKP' ? line.vatTreatment! : 'NON_CREDITABLE';
  const sharePct = treatment === 'SHARED' ? sharedPct : null;
  const { credited } = splitInputVat({ vat, treatment, sharePct, regime });
  return { treatment, sharePct, vatAmount: vat.isNegative() ? null : vat, credited };
}

/** The VAT and the cost (amount less credited VAT) of every line of a purchase document. */
export function purchaseLinesVat(
  lines: readonly (VatChoiceLine & RawPurchaseItemInput)[],
  context: PurchaseVatContext,
): { vat: PurchaseLineVat[]; costs: Decimal[] } {
  const computed = lines.map((line) => computePurchaseItem(line));
  const vat = lines.map((line, i) => purchaseLineVat(line, computed[i]!.ppnAmount, context));
  return { vat, costs: computed.map((c, i) => c.hargaAkhir.minus(vat[i]!.credited)) };
}

interface RatedLine {
  taxPct?: number | null;
  inventoryItemId?: string | null;
  goodsReceiptItemId?: string | null;
}

/**
 * Fills the rate of lines that sent none: the rate of the Purchase Order line behind the STT line, else the rate
 * that belongs to the item's VAT status. A rate that was sent is what the Supplier charges and is never changed.
 */
export async function withPurchaseRates<L extends RatedLine>(db: Db, date: string | Date, lines: readonly L[]): Promise<L[]> {
  const open = lines.filter((l) => l.taxPct === undefined || l.taxPct === null);
  if (open.length === 0) return [...lines];
  const settings = await loadVatSettings(db);
  const regime = regimeOf(settings, dayOfDocument(date));
  if (regime === 'UNSET') return [...lines];
  const receiptLineIds = open.flatMap((l) => l.goodsReceiptItemId ?? []);
  const itemIds = open.flatMap((l) => l.inventoryItemId ?? []);
  const [receiptLines, items] = await Promise.all([
    receiptLineIds.length === 0 ? [] : db.goodsReceiptItem.findMany({
      where: { id: { in: receiptLineIds } }, select: { id: true, purchaseOrderItem: { select: { taxPct: true } } },
    }),
    itemIds.length === 0 ? [] : db.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, vatStatus: true } }),
  ]);
  const orderRate = new Map(receiptLines.map((r) => [r.id, r.purchaseOrderItem?.taxPct.toString()]));
  const statusOf = new Map(items.map((i) => [i.id, i.vatStatus]));
  // A Non PKP company still pays the VAT its Supplier charges; without a default rate it enters the rate itself.
  const defaultPct = settings.defaultVatPct ?? (regime === 'PKP' ? null : 0);
  return lines.map((line) => (line.taxPct === undefined || line.taxPct === null ? {
    ...line,
    taxPct: resolveLineVat({
      sourcePct: orderRate.get(line.goodsReceiptItemId ?? ''), itemStatus: statusOf.get(line.inventoryItemId ?? '') ?? null, regime: 'PKP', defaultPct,
    }).pct.toNumber(),
  } : line));
}
