// Edit and delete of a vehicle tax record. Both lock the row first, as the pay and cancel in
// gaFinance.ts do, so a posting racing them runs before or after, never in between.
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { assertBillNotPosted, assertTaxNotPaidManually, isBillLinked, sameAmount, sameDay } from './gaBillGuard';
import { lockVehicleTax } from './gaFinance';
import { assertTaxNotRepeated } from './gaVehicleTaxDuplicate';

type Tx = Prisma.TransactionClient;
type TaxRow = Prisma.GaVehicleTaxGetPayload<object>;

export interface VehicleTaxEdit {
  type?: TaxRow['type'];
  periodYear?: number;
  amount?: number | null;
  paidAt?: string | null;
  dueDate?: string;
  status?: TaxRow['status'];
  documentId?: string | null;
  notes?: string | null;
  confirmDuplicate?: boolean;
}

async function lockedTax(tx: Tx, id: string): Promise<TaxRow | null> {
  await lockVehicleTax(tx, id);
  return tx.gaVehicleTax.findUnique({ where: { id } });
}

/**
 * Whether the edit changes a value the posting or the manual payment used. The edit form sends every
 * field, so equal values pass.
 */
function changesPostedValues(tax: TaxRow, input: VehicleTaxEdit): boolean {
  return (
    (input.type !== undefined && input.type !== tax.type) ||
    (input.periodYear !== undefined && input.periodYear !== tax.periodYear) ||
    (input.amount !== undefined && !sameAmount(input.amount, tax.amount)) ||
    (input.paidAt !== undefined && !sameDay(input.paidAt, tax.paidAt)) ||
    (input.status !== undefined && input.status !== tax.status)
  );
}

function assertStatusChangeAllowed(tax: TaxRow, status: VehicleTaxEdit['status']): void {
  if (!status || status === tax.status) return;
  if (tax.status === 'IN_PROCESS') {
    throw new BusinessError(
      `Status tidak bisa diubah ke ${status}: pajak ini ada di antrian Pengajuan Pembayaran → Tagihan EAM.`, undefined, 409,
    );
  }
  if (status === 'PAID') {
    throw new BusinessError('Status PAID hanya diisi saat tagihan dibayar lewat Pengajuan Pembayaran → Tagihan EAM.');
  }
}

/** Updates the record; null when it does not exist. */
export async function updateVehicleTaxInTx(tx: Tx, id: string, input: VehicleTaxEdit): Promise<TaxRow | null> {
  const tax = await lockedTax(tx, id);
  if (!tax) return null;
  const settled = isBillLinked(tax) || tax.status === 'PAID';
  if (settled && changesPostedValues(tax, input)) {
    await assertBillNotPosted(tx, tax, (number) =>
      `Pajak ini sudah diposting (${number}). Batalkan dulu tagihannya lewat Pengajuan Pembayaran → Tagihan EAM sebelum mengubah jenis, tahun, nominal, tanggal bayar, atau status.`);
    assertTaxNotPaidManually(tax);
  }
  assertStatusChangeAllowed(tax, input.status);
  const type = input.type ?? tax.type;
  const periodYear = input.periodYear ?? tax.periodYear;
  if (type !== tax.type || periodYear !== tax.periodYear) {
    await assertTaxNotRepeated(tx, { assetId: tax.assetId, type, periodYear, confirmed: input.confirmDuplicate, exceptTaxId: id });
  }

  const postedValues: Prisma.GaVehicleTaxUpdateInput = settled ? {} : {
    type: input.type,
    periodYear: input.periodYear,
    amount: input.amount,
    paidAt: input.paidAt === undefined ? undefined : input.paidAt ? new Date(input.paidAt) : null,
    status: input.status,
  };
  return tx.gaVehicleTax.update({
    where: { id },
    data: {
      ...postedValues,
      dueDate: input.dueDate ? new Date(input.dueDate) : undefined,
      document: input.documentId === undefined ? undefined : input.documentId ? { connect: { id: input.documentId } } : { disconnect: true },
      notes: input.notes,
    },
  });
}

export async function deleteVehicleTaxInTx(tx: Tx, id: string): Promise<void> {
  const tax = await lockedTax(tx, id);
  if (!tax) throw new BusinessError('Data pajak tidak ditemukan.');
  await assertBillNotPosted(tx, tax, (number) =>
    `Pajak ini sudah diposting (${number}). Batalkan dulu tagihannya lewat Pengajuan Pembayaran → Tagihan EAM sebelum menghapus.`);
  assertTaxNotPaidManually(tax);
  await tx.gaVehicleTax.delete({ where: { id } });
}
