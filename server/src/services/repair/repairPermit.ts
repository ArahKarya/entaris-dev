// The approval every data repair needs (rule 23): a repair_approvals row for exactly this list, approved by a
// Super Admin in person and used once. The hash of the list comes from repairApproval.ts; the rows are made
// and approved in repairApprovalRequests.ts.
import { randomUUID } from 'node:crypto';
import type { Prisma, RepairApproval } from '@prisma/client';
import { BusinessError } from '../../utils/errors';

export type RepairAction = 'run' | 'undo' | 'close';

/** Error codes; every one is raised before the repair writes anything. */
export const REPAIR_APPROVAL_MISSING = 'REPAIR_APPROVAL_MISSING';
export const REPAIR_APPROVAL_NOT_APPROVED = 'REPAIR_APPROVAL_NOT_APPROVED';
export const REPAIR_APPROVAL_EXPIRED = 'REPAIR_APPROVAL_EXPIRED';
export const REPAIR_APPROVAL_USED = 'REPAIR_APPROVAL_USED';
export const REPAIR_APPROVAL_MISMATCH = 'REPAIR_APPROVAL_MISMATCH';

export interface RepairPermitInput {
  script: string;
  action: RepairAction;
  planHash: string;
  approvalId: string;
  /** Hash of the plan with its decisions (approvalHashOf); left out for a list without decisions, where it equals planHash. */
  approvalHash?: string;
  /** Id of the run that uses it, stored on the row; a new one when left out. */
  runId?: string;
  now?: Date;
}

export interface RepairPermit {
  memoNumber: string;
  /** Full name of the approver. */
  approvedBy: string;
  /** User id of the approver. */
  approvedById: string;
}

type Tx = Prisma.TransactionClient;

function assertUsable(row: RepairApproval, input: RepairPermitInput): void {
  const { now = new Date() } = input;
  if (row.status === 'Used') {
    throw new BusinessError(`Persetujuan perbaikan ini sudah dipakai oleh run ${row.runId}. Minta persetujuan baru.`, REPAIR_APPROVAL_USED);
  }
  if (row.status === 'Expired' || (row.status === 'Approved' && row.expiresAt !== null && row.expiresAt <= now)) {
    throw new BusinessError('Persetujuan perbaikan ini sudah kedaluwarsa. Minta persetujuan baru.', REPAIR_APPROVAL_EXPIRED);
  }
  if (row.status !== 'Approved' || !row.approvedBy || !row.memoNumber) {
    throw new BusinessError('Perbaikan data ini belum disetujui Super Admin. Minta persetujuannya di Jejak Audit > Perbaikan Data.', REPAIR_APPROVAL_NOT_APPROVED);
  }
}

function assertSameList(row: RepairApproval, input: RepairPermitInput): void {
  const same = row.script === input.script && row.action === input.action
    && row.planHash === input.planHash && row.approvalHash === (input.approvalHash ?? input.planHash);
  if (same) return;
  throw new BusinessError('Daftar perbaikan berbeda dengan yang disetujui. Buat dry run baru dan minta persetujuan baru.', REPAIR_APPROVAL_MISMATCH);
}

async function permitOf(tx: Tx, row: RepairApproval): Promise<RepairPermit> {
  const approver = row.approvedBy ? await tx.user.findUnique({ where: { id: row.approvedBy }, select: { fullName: true } }) : null;
  return { memoNumber: row.memoNumber ?? '', approvedBy: approver?.fullName ?? row.approvedBy ?? '', approvedById: row.approvedBy ?? '' };
}

async function findApproval(tx: Tx, id: string): Promise<RepairApproval> {
  const row = await tx.repairApproval.findUnique({ where: { id } });
  if (row) return row;
  throw new BusinessError('Perbaikan data membutuhkan persetujuan Super Admin. Jalankan dry run dengan --request-approval dulu.', REPAIR_APPROVAL_MISSING);
}

/** The checks of requireRepairApproval without using the approval up: for a refusal before the work starts. */
export async function checkRepairApproval(tx: Tx, input: RepairPermitInput): Promise<RepairPermit> {
  const row = await findApproval(tx, input.approvalId);
  assertUsable(row, input);
  assertSameList(row, input);
  return permitOf(tx, row);
}

/**
 * Throws unless the approval is valid for this list, then marks it used. Call it in the first transaction
 * that writes, before its first write; the row stays locked until that transaction ends.
 */
export async function requireRepairApproval(tx: Tx, input: RepairPermitInput): Promise<RepairPermit> {
  await tx.$queryRaw`SELECT id FROM repair_approvals WHERE id = ${input.approvalId} FOR UPDATE`;
  const permit = await checkRepairApproval(tx, input);
  await tx.repairApproval.update({
    where: { id: input.approvalId },
    data: { status: 'Used', runId: input.runId ?? randomUUID(), usedAt: input.now ?? new Date() },
  });
  return permit;
}

/** The approval a run was started with, for its resume: used by that run, for the same list. */
export async function permitOfRun(tx: Tx, input: RepairPermitInput & { runId: string }): Promise<RepairPermit> {
  const row = await findApproval(tx, input.approvalId);
  if (row.status !== 'Used' || row.runId !== input.runId) {
    throw new BusinessError(`Run ${input.runId} tidak dimulai dengan persetujuan ini.`, REPAIR_APPROVAL_MISMATCH);
  }
  assertSameList(row, input);
  return permitOf(tx, row);
}
