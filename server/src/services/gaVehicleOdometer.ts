// Keeps GaVehicleData.odometerTerakhir in sync with odometer readings from service, fuel,
// oil and inspection logs. The vehicle data row is created when missing, and the last
// odometer only ever moves up (a lower or equal reading never overwrites it).

import type { Prisma } from '@prisma/client';

type OdometerDb = Pick<Prisma.TransactionClient, 'gaVehicleData'>;

export async function bumpVehicleOdometer(
  db: OdometerDb,
  assetId: string,
  reading: number | null | undefined,
): Promise<void> {
  if (reading == null || !Number.isInteger(reading) || reading < 0) return;
  await db.gaVehicleData.upsert({
    where: { assetId },
    create: { assetId, odometerTerakhir: reading },
    update: {},
  });
  // Conditional write so concurrent logs cannot move the odometer backwards.
  await db.gaVehicleData.updateMany({
    where: { assetId, OR: [{ odometerTerakhir: null }, { odometerTerakhir: { lt: reading } }] },
    data: { odometerTerakhir: reading },
  });
}

export interface OdometerChange { before: number; after: number }

/**
 * Takes a deleted (or corrected) reading back out of the last odometer (14.71). Only when the stored value is
 * that reading: it then goes down to the highest log reading that is left, never below the mounted tyres or the
 * odometer at purchase. Without another log it stays, because the reading may have replaced a value typed on the
 * vehicle, which is not kept anywhere. Returns both values for the user to check, or null when the odometer did
 * not depend on this reading.
 */
export async function removeVehicleOdometerReading(
  tx: Prisma.TransactionClient,
  assetId: string,
  removed: number | null | undefined,
): Promise<OdometerChange | null> {
  if (removed == null) return null;
  await tx.$queryRaw`SELECT id FROM ga_vehicle_data WHERE asset_id = ${assetId} FOR UPDATE`;
  const data = await tx.gaVehicleData.findUnique({ where: { assetId }, select: { odometerTerakhir: true, odometerSaatBeli: true } });
  if (!data || data.odometerTerakhir !== removed) return null;
  const highest = { where: { assetId }, _max: { odometer: true } } as const;
  const [service, fuel, oil, inspection] = [
    await tx.gaVehicleServiceLog.aggregate(highest),
    await tx.gaVehicleFuelLog.aggregate(highest),
    await tx.gaVehicleOilLog.aggregate(highest),
    await tx.gaVehicleInspection.aggregate(highest),
  ];
  const readings = [service, fuel, oil, inspection].map((r) => r._max.odometer).filter((r): r is number => r != null);
  if (readings.length === 0) return { before: removed, after: removed };
  const left = Math.max(...readings);
  if (left >= removed) return null;
  const tires = await tx.gaVehicleTire.aggregate({ where: { assetId, status: 'ACTIVE' }, _max: { installedOdometer: true } });
  const after = Math.min(removed, Math.max(left, tires._max.installedOdometer ?? 0, data.odometerSaatBeli ?? 0));
  if (after !== removed) await tx.gaVehicleData.update({ where: { assetId }, data: { odometerTerakhir: after } });
  return { before: removed, after };
}

/** What a route answers about the odometer; the message is for clients that show the text as it is (AIRA). */
export function odometerChangeReply(change: OdometerChange | null): { vehicleOdometer: OdometerChange | null; message?: string } {
  if (!change) return { vehicleOdometer: null };
  const message = change.after === change.before
    ? 'Odometer kendaraan berasal dari catatan ini dan nilainya tetap. Minta pengguna mencocokkannya dan memperbaikinya di Data Kendaraan bila salah.'
    : 'Odometer kendaraan berasal dari catatan ini dan sekarang turun. Minta pengguna mencocokkannya dan memperbaikinya di Data Kendaraan bila salah.';
  return { vehicleOdometer: change, message };
}
