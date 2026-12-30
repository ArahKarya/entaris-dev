// The VAT rate of one document line (rule 1). The forms show the same result; the server decides.
import type { VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import type { VatRegime } from './regime';

/** Error code (400): a rate above 0 on a day the company is not PKP. */
export const VAT_NOT_PKP = 'VAT_NOT_PKP';
/** Error code (400): a rate above 0 on an item that is exempt or not subject to VAT. */
export const VAT_ITEM_NOT_TAXABLE = 'VAT_ITEM_NOT_TAXABLE';
/** Error code (400): a taxable item without a rate while the company has no default rate. */
export const VAT_DEFAULT_NOT_SET = 'VAT_DEFAULT_NOT_SET';

export interface LineVatInput {
  /** The rate of the request; null or undefined = not sent, 0 is a rate. */
  sentPct?: Decimal.Value | null;
  /** The own rate of the source line: the order line of a note, the quotation line of an order. */
  sourcePct?: Decimal.Value | null;
  /** The VAT status stored on that source line. */
  sourceStatus?: VatStatus | null;
  /** The rate of the source document for all its lines (orders of before step 12), used when the line has none. */
  headerPct?: Decimal.Value | null;
  itemStatus: VatStatus | null;
  regime: VatRegime;
  defaultPct: Decimal.Value | null;
}

export interface LineVat {
  pct: Decimal;
  /** The status the rate belongs to, stored on the line. */
  status: VatStatus | null;
}

const isNotTaxed = (status: VatStatus | null): boolean => status === 'EXEMPT' || status === 'NOT_TAXABLE';

/** The source line keeps its rate and status when the item changed since. Without a stored status, a rate above 0 is never labelled exempt. */
function sourceLineVat(rate: Decimal, { sourceStatus, itemStatus }: LineVatInput): LineVat {
  return { pct: rate, status: sourceStatus ?? (rate.gt(0) && isNotTaxed(itemStatus) ? null : itemStatus) };
}

/** The rate of a line that neither the request nor the source line gives. */
function rateByItem({ headerPct, itemStatus, defaultPct }: LineVatInput): Decimal {
  if (isNotTaxed(itemStatus)) return new Decimal(0);
  if (headerPct !== undefined && headerPct !== null) return new Decimal(headerPct);
  if (itemStatus === null) return new Decimal(0);
  if (defaultPct === null) {
    throw new BusinessError('Tarif PPN bawaan perusahaan belum diisi. Isi di Pengaturan > Perusahaan, atau isi tarif di baris ini.', VAT_DEFAULT_NOT_SET);
  }
  return new Decimal(defaultPct);
}

function pkpVat(input: LineVatInput): LineVat {
  const { sentPct, sourcePct, itemStatus } = input;
  if (sentPct !== undefined && sentPct !== null) {
    const pct = new Decimal(sentPct);
    if (pct.gt(0) && isNotTaxed(itemStatus)) {
      throw new BusinessError('Barang atau jasa ini tidak dikenai PPN, jadi tarifnya harus 0. Ubah status PPN barang bila keliru.', VAT_ITEM_NOT_TAXABLE);
    }
    return { pct, status: itemStatus };
  }
  if (sourcePct !== undefined && sourcePct !== null) return sourceLineVat(new Decimal(sourcePct), input);
  return { pct: rateByItem(input), status: itemStatus };
}

/**
 * Order: the rate sent, the own rate of the source line, 0 for an item that is exempt or not taxable,
 * the rate of the source document, the company's default rate for a taxable item, else 0. Only a rate
 * someone sent is refused. Non PKP is always 0; UNSET takes the rate as given, as before step 12.
 */
export function resolveLineVat(input: LineVatInput): LineVat {
  const { sentPct, sourcePct, headerPct, itemStatus, regime } = input;
  if (regime === 'UNSET') return { pct: new Decimal(sentPct ?? sourcePct ?? headerPct ?? 0), status: itemStatus };
  if (regime === 'PKP') return pkpVat(input);
  if (new Decimal(sentPct ?? 0).gt(0)) {
    throw new BusinessError('Perusahaan belum berstatus PKP pada tanggal ini, jadi PPN harus 0.', VAT_NOT_PKP);
  }
  return { pct: new Decimal(0), status: itemStatus };
}
