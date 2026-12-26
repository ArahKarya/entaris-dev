// The same tax twice (14.68): one vehicle, tax type and period year normally give one bill. A second one is
// refused until the sender confirms it, because it can be real (KIR is due twice a year). Requests that were
// rejected or cancelled do not count; an approved one counts through the tax record it created.
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;
type TaxType = Prisma.GaVehicleTaxGetPayload<object>['type'];

export const GA_VEHICLE_TAX_DUPLICATE = 'GA_VEHICLE_TAX_DUPLICATE';

const TYPE_LABEL: Record<TaxType, string> = {
  STNK_TAHUNAN: 'STNK Tahunan', STNK_5_TAHUNAN: 'STNK 5 Tahunan', KIR: 'KIR', PAJAK_KENDARAAN: 'Pajak Kendaraan',
};

const day = (date: Date): string => date.toISOString().slice(0, 10).split('-').reverse().join('/');

interface SameTax {
  assetId: string;
  type: TaxType;
  periodYear: number;
  confirmed: boolean | undefined;
  /** The record being edited. */
  exceptTaxId?: string;
}

/** Refuses (409) a tax or tax request that this vehicle already has for the same type and year, unless confirmed. */
export async function assertTaxNotRepeated(tx: Tx, { assetId, type, periodYear, confirmed, exceptTaxId }: SameTax): Promise<void> {
  // The lock makes the second of two simultaneous sends see the first one.
  await tx.$queryRaw`SELECT id FROM ga_assets WHERE id = ${assetId} FOR UPDATE`;
  if (confirmed) return;
  const where = { assetId, type, periodYear };
  const tax = await tx.gaVehicleTax.findFirst({
    where: { ...where, ...(exceptTaxId ? { id: { not: exceptTaxId } } : {}) }, orderBy: { dueDate: 'desc' }, select: { dueDate: true },
  });
  if (tax) {
    throw new BusinessError(
      `${TYPE_LABEL[type]} tahun ${periodYear} untuk kendaraan ini sudah tercatat dengan jatuh tempo ${day(tax.dueDate)}. Konfirmasi dulu bila ini memang tagihan lain.`,
      GA_VEHICLE_TAX_DUPLICATE, 409,
    );
  }
  const waiting = await tx.gaVehicleTaxRequest.findFirst({
    where: { ...where, status: 'SUBMITTED' }, orderBy: { createdAt: 'desc' }, select: { dueDate: true },
  });
  if (!waiting) return;
  throw new BusinessError(
    `${TYPE_LABEL[type]} tahun ${periodYear} untuk kendaraan ini sudah diajukan dengan jatuh tempo ${day(waiting.dueDate)} dan menunggu persetujuan. Konfirmasi dulu bila ini memang tagihan lain.`,
    GA_VEHICLE_TAX_DUPLICATE, 409,
  );
}
