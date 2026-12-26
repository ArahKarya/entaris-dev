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

/**
 * Takes a deleted (or corrected) reading back out of the last odometer (14.71). Only when the stored value is
 * that reading: it then becomes the highest reading that is left, or the odometer at purchase. A value that
 * came from elsewhere, such as one typed on the vehicle, stays.
 */
export async function removeVehicleOdometerReading(
  tx: Prisma.TransactionClient,
  assetId: string,
  removed: number | null | undefined,
): Promise<void> {
  if (removed == null) return;
  await tx.$queryRaw`SELECT id FROM ga_vehicle_data WHERE asset_id = ${assetId} FOR UPDATE`;
  const data = await tx.gaVehicleData.findUnique({ where: { assetId }, select: { odometerTerakhir: true, odometerSaatBeli: true } });
  if (!data || data.odometerTerakhir !== removed) return;
  const highest = { where: { assetId }, _max: { odometer: true } } as const;
  const [service, fuel, oil, inspection] = [
    await tx.gaVehicleServiceLog.aggregate(highest),
    await tx.gaVehicleFuelLog.aggregate(highest),
    await tx.gaVehicleOilLog.aggregate(highest),
    await tx.gaVehicleInspection.aggregate(highest),
  ];
  const readings = [service, fuel, oil, inspection].map((r) => r._max.odometer).concat(data.odometerSaatBeli)
    .filter((r): r is number => r != null);
  const left = readings.length ? Math.max(...readings) : null;
  if (left !== null && left >= removed) return;
  await tx.gaVehicleData.update({ where: { assetId }, data: { odometerTerakhir: left } });
}
