// The company's VAT status (rule 1): one setting per installation, one function for every caller.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';

type Db = Pick<Prisma.TransactionClient, 'companySettings'>;

/** UNSET: an upgraded installation that has not answered yet; everything stays as it was before step 12. */
export type VatRegime = 'PKP' | 'NON_PKP' | 'UNSET';

export interface VatSettings {
  taxStatus: 'PKP' | 'NON_PKP' | null;
  /** YYYY-MM-DD. */
  pkpSince: string | null;
  pkpUntil: string | null;
  defaultVatPct: Decimal | null;
  sharedVatCreditPct: Decimal | null;
}

const dayOf = (date: Date | null): string | null => date?.toISOString().slice(0, 10) ?? null;
const decimalOf = (value: Prisma.Decimal | null): Decimal | null => (value === null ? null : new Decimal(value.toString()));

export async function loadVatSettings(db: Db): Promise<VatSettings> {
  const row = await db.companySettings.findFirst({
    where: { slug: 'default' },
    select: { taxStatus: true, pkpSince: true, pkpUntil: true, defaultVatPct: true, sharedVatCreditPct: true },
  });
  return {
    taxStatus: row?.taxStatus ?? null,
    pkpSince: dayOf(row?.pkpSince ?? null),
    pkpUntil: dayOf(row?.pkpUntil ?? null),
    defaultVatPct: decimalOf(row?.defaultVatPct ?? null),
    sharedVatCreditPct: decimalOf(row?.sharedVatCreditPct ?? null),
  };
}

/** The regime of a document dated `day` (YYYY-MM-DD, its own date, never today). */
export function regimeOf({ taxStatus, pkpSince, pkpUntil }: Pick<VatSettings, 'taxStatus' | 'pkpSince' | 'pkpUntil'>, day: string): VatRegime {
  if (taxStatus === null) return 'UNSET';
  if (taxStatus === 'PKP') return pkpSince !== null && day >= pkpSince ? 'PKP' : 'NON_PKP';
  // Non PKP now, but it was PKP for a while: documents of those days keep that status.
  return pkpSince !== null && pkpUntil !== null && day >= pkpSince && day <= pkpUntil ? 'PKP' : 'NON_PKP';
}

export async function vatRegimeOn(db: Db, day: string): Promise<VatRegime> {
  return regimeOf(await loadVatSettings(db), day);
}
