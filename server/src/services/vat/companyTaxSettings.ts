// What a person saves about the company's VAT status and its two start dates (PUT /settings/company).
// A field left out keeps its value; nothing here is cleared unless null is sent.
import type { CompanyTaxStatus, Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { mappedAccount } from '../systemAccounts';
import { assertAccrualStartFree, assertRegimeChange, holdPostings } from './companyTaxChange';
import type { VatSettings } from './regime';

type Tx = Prisma.TransactionClient;

/** Error code (400): PKP without the day it started. */
export const COMPANY_PKP_SINCE_REQUIRED = 'COMPANY_PKP_SINCE_REQUIRED';
/** Error code (400): the last PKP day lies before the first. */
export const COMPANY_PKP_DATES = 'COMPANY_PKP_DATES';
/** Error code (403): the two start dates belong to the Super Admin. */
export const COMPANY_START_DATES_SUPER_ADMIN = 'COMPANY_START_DATES_SUPER_ADMIN';
/** Error code (400): the setup of a new installation is finished or skipped without a tax status. */
export const COMPANY_TAX_STATUS_REQUIRED = 'COMPANY_TAX_STATUS_REQUIRED';

const DAY_FIELDS = ['pkpSince', 'pkpUntil', 'deliveryAccrualFrom', 'purchaseMonthDepreciationFrom'] as const;
const PCT_FIELDS = ['defaultVatPct', 'sharedVatCreditPct'] as const;
/** Fields checked against posted documents, closed years and each other. */
const CHECKED_FIELDS = ['taxStatus', 'pkpSince', 'pkpUntil', 'deliveryAccrualFrom'] as const;
const SUPER_ADMIN_FIELDS = ['deliveryAccrualFrom', 'purchaseMonthDepreciationFrom'] as const;

type DayField = (typeof DAY_FIELDS)[number];
type PctField = (typeof PCT_FIELDS)[number];

/** Days as YYYY-MM-DD. */
export interface CompanyTaxInput extends Partial<Record<DayField, string | null>>, Partial<Record<PctField, number | null>> {
  taxStatus?: CompanyTaxStatus;
}

export type CompanyTaxData = Partial<Record<DayField, Date | null>> & Partial<Record<PctField, number | null>> & { taxStatus?: CompanyTaxStatus };

type StoredDays = Record<DayField, string | null> & { taxStatus: CompanyTaxStatus | null };

const dayOf = (date: Date | null | undefined): string | null => date?.toISOString().slice(0, 10) ?? null;

async function storedDays(tx: Tx): Promise<StoredDays> {
  const row = await tx.companySettings.findFirst({
    where: { slug: 'default' },
    select: { taxStatus: true, pkpSince: true, pkpUntil: true, deliveryAccrualFrom: true, purchaseMonthDepreciationFrom: true },
  });
  return {
    taxStatus: row?.taxStatus ?? null, pkpSince: dayOf(row?.pkpSince), pkpUntil: dayOf(row?.pkpUntil),
    deliveryAccrualFrom: dayOf(row?.deliveryAccrualFrom), purchaseMonthDepreciationFrom: dayOf(row?.purchaseMonthDepreciationFrom),
  };
}

function withInput(stored: StoredDays, input: CompanyTaxInput): StoredDays {
  const days = Object.fromEntries(DAY_FIELDS.map((f) => [f, input[f] === undefined ? stored[f] : input[f]])) as Record<DayField, string | null>;
  return { ...days, taxStatus: input.taxStatus ?? stored.taxStatus };
}

function assertDates({ taxStatus, pkpSince, pkpUntil }: Pick<VatSettings, 'taxStatus' | 'pkpSince' | 'pkpUntil'>): void {
  if (taxStatus === 'PKP' && pkpSince === null) {
    throw new BusinessError('Isi tanggal mulai PKP perusahaan.', COMPANY_PKP_SINCE_REQUIRED);
  }
  if (pkpUntil !== null && (pkpSince === null || pkpUntil < pkpSince)) {
    throw new BusinessError('Tanggal akhir PKP harus sama dengan atau sesudah tanggal mulai PKP.', COMPANY_PKP_DATES);
  }
}

/** The columns to write, after every rule. `isSuperAdmin`: the person who saves. */
export async function companyTaxData(tx: Tx, input: CompanyTaxInput, isSuperAdmin: boolean): Promise<CompanyTaxData> {
  if (CHECKED_FIELDS.some((f) => input[f] !== undefined)) await holdPostings(tx);
  const stored = await storedDays(tx);
  const next = withInput(stored, input);
  if (!isSuperAdmin && SUPER_ADMIN_FIELDS.some((f) => next[f] !== stored[f])) {
    throw new BusinessError('Hanya Super Admin yang dapat mengubah tanggal mulai akrual pendapatan dan penyusutan bulan beli.', COMPANY_START_DATES_SUPER_ADMIN, 403);
  }
  const statusChanges = (['taxStatus', 'pkpSince', 'pkpUntil'] as const).some((f) => next[f] !== stored[f]);
  if (statusChanges) {
    assertDates(next);
    if (next.taxStatus === 'PKP') {
      await mappedAccount(tx, 'TAX_INPUT');
      await mappedAccount(tx, 'TAX_OUTPUT');
    }
    await assertRegimeChange(tx, stored, next);
  }
  if (next.deliveryAccrualFrom !== stored.deliveryAccrualFrom) await assertAccrualStartFree(tx, stored.deliveryAccrualFrom, next.deliveryAccrualFrom);

  const days = DAY_FIELDS.flatMap((f) => (input[f] === undefined ? [] : [[f, input[f] === null ? null : new Date(`${input[f]}T00:00:00.000Z`)]]));
  const pcts = PCT_FIELDS.flatMap((f) => (input[f] === undefined ? [] : [[f, input[f]]]));
  return { ...(input.taxStatus !== undefined && { taxStatus: input.taxStatus }), ...Object.fromEntries([...days, ...pcts]) };
}

/** A new installation answers the tax status before its setup counts as done, also when the rest is skipped. */
export function assertTaxStatusAnswered(row: { taxStatus: CompanyTaxStatus | null } | null): void {
  if (row?.taxStatus) return;
  throw new BusinessError('Pilih status pajak perusahaan (PKP atau Non PKP) sebelum menyelesaikan penyiapan.', COMPANY_TAX_STATUS_REQUIRED);
}
