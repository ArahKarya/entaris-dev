// Edit and delete of a vehicle service log. Both lock the row first, as the posts and cancels in
// gaVehicleServiceJournal.ts and gaFinance.ts do, so a posting racing them runs before or after.
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { assertBillNotPosted, isBillLinked, sameAmount, sameDay } from './gaBillGuard';
import { removeVehicleOdometerReading, type OdometerChange } from './gaVehicleOdometer';
import { lockServiceLog } from './gaVehicleServiceJournal';

type Tx = Prisma.TransactionClient;
type ServiceLogRow = Prisma.GaVehicleServiceLogGetPayload<object>;

export interface ServiceLogEdit {
  tanggal?: string;
  odometer?: number | null;
  jenisService?: ServiceLogRow['jenisService'];
  deskripsi?: string;
  bengkel?: string | null;
  biaya?: number | null;
}

async function lockedServiceLog(tx: Tx, id: string): Promise<ServiceLogRow> {
  await lockServiceLog(tx, id);
  const log = await tx.gaVehicleServiceLog.findUnique({ where: { id } });
  if (!log) throw new BusinessError('Service log tidak ditemukan.');
  return log;
}

/** Whether the edit changes a value the posting used. Equal values pass, so a client may resend them. */
const changesPostedValues = (log: ServiceLogRow, input: ServiceLogEdit): boolean =>
  (input.biaya !== undefined && !sameAmount(input.biaya, log.biaya)) ||
  (input.tanggal !== undefined && !sameDay(input.tanggal, log.tanggal)) ||
  (input.deskripsi !== undefined && input.deskripsi !== log.deskripsi);

export async function updateServiceLogInTx(tx: Tx, id: string, input: ServiceLogEdit): Promise<{ log: ServiceLogRow; odometer: OdometerChange | null }> {
  const log = await lockedServiceLog(tx, id);
  const posted = isBillLinked(log);
  if (posted && changesPostedValues(log, input)) {
    await assertBillNotPosted(tx, log, (number) =>
      `Service log ini sudah diposting (${number}). Batalkan dulu tagihannya lewat Pengajuan Pembayaran → Tagihan EAM sebelum mengubah biaya, tanggal, atau deskripsi.`);
  }
  const postedValues: Prisma.GaVehicleServiceLogUpdateInput = posted ? {} : {
    tanggal: input.tanggal === undefined ? undefined : new Date(input.tanggal),
    deskripsi: input.deskripsi,
    biaya: input.biaya,
  };
  const updated = await tx.gaVehicleServiceLog.update({
    where: { id },
    data: { ...postedValues, odometer: input.odometer, jenisService: input.jenisService, bengkel: input.bengkel },
  });
  const odometer = updated.odometer === log.odometer ? null : await removeVehicleOdometerReading(tx, log.assetId, log.odometer);
  return { log: updated, odometer };
}

export async function deleteServiceLogInTx(tx: Tx, id: string): Promise<OdometerChange | null> {
  const log = await lockedServiceLog(tx, id);
  await assertBillNotPosted(tx, log, (number) =>
    `Service log ini sudah diposting (${number}). Batalkan dulu tagihannya lewat Pengajuan Pembayaran → Tagihan EAM sebelum menghapus.`);
  await tx.gaVehicleServiceLog.delete({ where: { id } });
  return removeVehicleOdometerReading(tx, log.assetId, log.odometer);
}
