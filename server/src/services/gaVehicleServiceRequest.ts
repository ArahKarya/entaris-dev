// Decisions on a vehicle service request. Each locks the request before it reads the status, so of two
// racing decisions only the first one applies and an approval creates one work order, never two. Each
// returns null when the request does not exist.
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

/** Next work order code WO-YYYY-NNNN (same advisory lock as routes/ga/maintenance.ts). */
async function generateWorkOrderCodeTx(tx: Tx): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `WO-${year}-`;
  const lockKey = 0xa70000 + (year - 2000);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockKey})`;

  const latest = await tx.gaWorkOrder.findFirst({
    where: { code: { startsWith: prefix } },
    orderBy: { code: 'desc' },
    select: { code: true },
  });
  const lastSeq = latest ? parseInt(latest.code.slice(prefix.length), 10) : 0;
  const next = Number.isFinite(lastSeq) ? lastSeq + 1 : 1;
  return `${prefix}${String(next).padStart(4, '0')}`;
}

const SERVICE_TYPE_LABEL: Record<string, string> = {
  OLI: 'Ganti Oli',
  TUNE_UP: 'Tune Up',
  SERVIS_BERKALA: 'Servis Berkala',
  PERBAIKAN: 'Perbaikan',
  GANTI_BAN: 'Ganti Ban',
  ELEKTRIKAL: 'Perbaikan Elektrikal',
  AC: 'Servis AC',
  LAINNYA: 'Servis Lainnya',
};

/** Routine services make a PREVENTIVE work order, the rest a CORRECTIVE one. */
const PREVENTIVE_SERVICE_TYPES = new Set(['OLI', 'TUNE_UP', 'SERVIS_BERKALA']);

async function lockedRequest(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM ga_vehicle_service_requests WHERE id = ${id} FOR UPDATE`;
  return tx.gaVehicleServiceRequest.findUnique({ where: { id } });
}

type ServiceRequest = NonNullable<Awaited<ReturnType<typeof lockedRequest>>>;

async function createWorkOrder(tx: Tx, sr: ServiceRequest): Promise<{ id: string; code: string }> {
  const asset = await tx.gaAsset.findUnique({
    where: { id: sr.assetId },
    select: { code: true, vehicleData: { select: { noPlat: true } } },
  });
  const plat = asset?.vehicleData?.noPlat || asset?.code || '';
  const label = SERVICE_TYPE_LABEL[sr.jenisService] || 'Servis Kendaraan';
  return tx.gaWorkOrder.create({
    data: {
      code: await generateWorkOrderCodeTx(tx),
      assetId: sr.assetId,
      type: PREVENTIVE_SERVICE_TYPES.has(sr.jenisService) ? 'PREVENTIVE' : 'CORRECTIVE',
      status: 'OPEN',
      priority: sr.urgensi,
      title: plat ? `${label} - ${plat}` : label,
      description:
        `${sr.deskripsi}\n\n[Dibuat otomatis dari pengajuan servis` +
        (sr.odometer != null ? ` | Odometer: ${sr.odometer} km` : '') +
        `]`,
      reportedById: sr.requestedById,
      reportedAt: sr.createdAt,
    },
    select: { id: true, code: true },
  });
}

/** Approves the request and creates its work order; a request that already has one keeps it. */
export async function approveServiceRequestInTx(tx: Tx, id: string, userId: string) {
  const request = await lockedRequest(tx, id);
  if (!request) return null;
  if (request.status !== 'SUBMITTED') throw new BusinessError(`Tidak bisa menyetujui dari status ${request.status}.`);
  const workOrder = request.workOrderId
    ? await tx.gaWorkOrder.findUnique({ where: { id: request.workOrderId }, select: { id: true, code: true } })
    : await createWorkOrder(tx, request);
  const workOrderId = workOrder?.id ?? request.workOrderId;
  const updated = await tx.gaVehicleServiceRequest.update({
    where: { id },
    data: { status: 'APPROVED', approvedById: userId, approvedAt: new Date(), workOrderId },
    select: { id: true, status: true },
  });
  return { ...updated, workOrderId, workOrderCode: workOrder?.code ?? null };
}

export async function rejectServiceRequestInTx(tx: Tx, id: string, userId: string, reason: string) {
  const request = await lockedRequest(tx, id);
  if (!request) return null;
  if (request.status !== 'SUBMITTED') throw new BusinessError(`Tidak bisa menolak dari status ${request.status}.`);
  return tx.gaVehicleServiceRequest.update({
    where: { id },
    data: { status: 'REJECTED', approvedById: userId, approvedAt: new Date(), rejectedReason: reason },
    select: { id: true, status: true },
  });
}

/** Cancels the request; only its requester may. */
export async function cancelServiceRequestInTx(tx: Tx, id: string, userId: string) {
  const request = await lockedRequest(tx, id);
  if (!request) return null;
  if (request.requestedById !== userId) throw new BusinessError('Hanya pengaju yang bisa membatalkan.', undefined, 403);
  if (request.status !== 'SUBMITTED') throw new BusinessError(`Tidak bisa membatalkan dari status ${request.status}.`);
  return tx.gaVehicleServiceRequest.update({ where: { id }, data: { status: 'CANCELLED' }, select: { id: true, status: true } });
}
