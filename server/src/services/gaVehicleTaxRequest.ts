// Decisions on a vehicle tax request. Each locks the request before it reads the status, so of two
// racing decisions only the first one applies and an approval creates one tax bill, never two. Each
// returns null when the request does not exist.
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

async function lockedRequest(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM ga_vehicle_tax_requests WHERE id = ${id} FOR UPDATE`;
  return tx.gaVehicleTaxRequest.findUnique({ where: { id } });
}

/** Approves the request and creates its tax record as IN_PROCESS, which puts it in the EAM bill queue. */
export async function approveTaxRequestInTx(tx: Tx, id: string, userId: string) {
  const request = await lockedRequest(tx, id);
  if (!request) return null;
  if (request.status !== 'SUBMITTED') throw new BusinessError(`Tidak bisa menyetujui dari status ${request.status}.`);
  const tax = await tx.gaVehicleTax.create({
    data: {
      assetId: request.assetId,
      type: request.type,
      periodYear: request.periodYear,
      amount: request.estimatedAmount,
      dueDate: request.dueDate,
      status: 'IN_PROCESS',
      notes: request.deskripsi ? `Dari pengajuan: ${request.deskripsi}` : 'Dibuat dari pengajuan pajak.',
      createdById: request.requestedById,
    },
  });
  return tx.gaVehicleTaxRequest.update({
    where: { id },
    data: { status: 'APPROVED', approvedById: userId, approvedAt: new Date(), taxId: tax.id },
    select: { id: true, status: true, taxId: true },
  });
}

export async function rejectTaxRequestInTx(tx: Tx, id: string, userId: string, reason: string) {
  const request = await lockedRequest(tx, id);
  if (!request) return null;
  if (request.status !== 'SUBMITTED') throw new BusinessError(`Tidak bisa menolak dari status ${request.status}.`);
  return tx.gaVehicleTaxRequest.update({
    where: { id },
    data: { status: 'REJECTED', approvedById: userId, approvedAt: new Date(), rejectedReason: reason },
    select: { id: true, status: true },
  });
}

/** Cancels the request; only its requester may. */
export async function cancelTaxRequestInTx(tx: Tx, id: string, userId: string) {
  const request = await lockedRequest(tx, id);
  if (!request) return null;
  if (request.requestedById !== userId) throw new BusinessError('Hanya pengaju yang bisa membatalkan.', undefined, 403);
  if (request.status !== 'SUBMITTED') throw new BusinessError(`Tidak bisa membatalkan dari status ${request.status}.`);
  return tx.gaVehicleTaxRequest.update({ where: { id }, data: { status: 'CANCELLED' }, select: { id: true, status: true } });
}
