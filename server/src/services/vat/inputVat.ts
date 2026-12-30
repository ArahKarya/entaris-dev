// Input VAT (rule 2): what is credited to 1.5.3 and what stays in the cost of the goods. Purchase lines and
// fixed assets use the same function.
import { Prisma, type VatTreatment } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import type { VatRegime } from './regime';

/** Error code (400): a PKP purchase with VAT on which nobody chose a treatment. Never defaulted: both wrong answers cost money. */
export const VAT_TREATMENT_REQUIRED = 'VAT_TREATMENT_REQUIRED';
/** Error code (400): SHARED without a percentage in the settings or on the line. */
export const VAT_SHARE_NOT_SET = 'VAT_SHARE_NOT_SET';

export interface InputVatSplit {
  credited: Decimal;
  inCost: Decimal;
}

export function splitInputVat({ vat, treatment, sharePct, regime }: {
  vat: Decimal.Value;
  treatment: VatTreatment | null;
  /** Only for SHARED: the part that is credited. */
  sharePct: Decimal.Value | null;
  regime: VatRegime;
}): InputVatSplit {
  const amount = new Decimal(vat);
  const split = (credited: Decimal): InputVatSplit => ({ credited, inCost: amount.minus(credited) });
  if (regime !== 'PKP' || amount.isZero()) return split(new Decimal(0));
  if (treatment === null) {
    throw new BusinessError('Pilih perlakuan PPN baris ini: dikreditkan, tidak dikreditkan, atau dipakai bersama.', VAT_TREATMENT_REQUIRED);
  }
  if (treatment === 'CREDITABLE') return split(amount);
  if (treatment === 'NON_CREDITABLE') return split(new Decimal(0));
  if (sharePct === null) {
    throw new BusinessError('Persentase PPN bersama belum diisi di Pengaturan > Perusahaan.', VAT_SHARE_NOT_SET);
  }
  return split(amount.times(sharePct).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
}

/** Cost of a purchase line. `amount` keeps its meaning, what is owed to the Supplier; a line from before step 12 has 0 credited. */
export function purchaseLineCost(line: { amount: { toString(): string }; vatCredited: { toString(): string } }): Decimal {
  return new Decimal(line.amount.toString()).minus(line.vatCredited.toString());
}

/** purchaseLineCost in SQL, for `purchase_invoice_items` under `alias` (a fixed identifier, never user input). */
export function purchaseLineCostSql(alias: string): Prisma.Sql {
  if (!/^[a-z_]+$/.test(alias)) throw new Error(`"${alias}" is not a table alias`);
  return Prisma.raw(`(${alias}.amount - ${alias}.vat_credited)`);
}
