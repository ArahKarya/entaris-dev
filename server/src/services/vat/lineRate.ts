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
  /** The rate of the source line: the order line of a note, the quotation line of an order. */
  sourcePct?: Decimal.Value | null;
  itemStatus: VatStatus | null;
  regime: VatRegime;
  defaultPct: Decimal.Value | null;
}

export interface LineVat {
  pct: Decimal;
  /** The item status in force, stored on the line. */
  status: VatStatus | null;
}

function pkpRate({ sentPct, sourcePct, itemStatus, defaultPct }: LineVatInput): Decimal {
  const given = sentPct ?? sourcePct ?? null;
  if (itemStatus === 'EXEMPT' || itemStatus === 'NOT_TAXABLE') {
    if (given !== null && new Decimal(given).gt(0)) {
      throw new BusinessError('Barang atau jasa ini tidak dikenai PPN, jadi tarifnya harus 0. Ubah status PPN barang bila keliru.', VAT_ITEM_NOT_TAXABLE);
    }
    return new Decimal(0);
  }
  if (given !== null) return new Decimal(given);
  if (itemStatus === null) return new Decimal(0);
  if (defaultPct === null) {
    throw new BusinessError('Tarif PPN bawaan perusahaan belum diisi. Isi di Pengaturan > Perusahaan, atau isi tarif di baris ini.', VAT_DEFAULT_NOT_SET);
  }
  return new Decimal(defaultPct);
}

/**
 * Order: the rate sent, the rate of the source line, the item status (taxable = the company's default
 * rate, exempt and not taxable = 0), else 0. Non PKP is always 0; UNSET takes the rate as given, as before step 12.
 */
export function resolveLineVat(input: LineVatInput): LineVat {
  const { sentPct, sourcePct, itemStatus, regime } = input;
  if (regime === 'UNSET') return { pct: new Decimal(sentPct ?? sourcePct ?? 0), status: itemStatus };
  if (regime === 'PKP') return { pct: pkpRate(input), status: itemStatus };
  if (new Decimal(sentPct ?? 0).gt(0)) {
    throw new BusinessError('Perusahaan belum berstatus PKP pada tanggal ini, jadi PPN harus 0.', VAT_NOT_PKP);
  }
  return { pct: new Decimal(0), status: itemStatus };
}
