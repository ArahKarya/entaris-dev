// Requests to approve a data repair (rule 23): made by a dry run with --request-approval, decided by a Super
// Admin in person on Jejak Audit > Perbaikan Data, and used by one run (repairPermit.ts).

import type { Prisma, RepairApproval } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { USER_SUPER_ADMIN_ONLY, isSuperAdminInPerson, type SessionActor } from '../superAdminGuard';
import type { RepairAction } from './repairPermit';

type Tx = Prisma.TransactionClient;
type Db = Pick<Tx, 'repairApproval' | 'user'>;

/** An approval holds for seven days: long enough to sign a memo, and rows that changed meanwhile are refused anyway. */
export const APPROVAL_TTL_MS = 7 * 24 * 3_600_000;

/** Error code: the request is no longer in the state this decision needs. */
export const REPAIR_APPROVAL_STATE = 'REPAIR_APPROVAL_STATE';
export const REPAIR_APPROVAL_NOT_FOUND = 'REPAIR_APPROVAL_NOT_FOUND';

export const REPAIR_APPROVAL_STATUSES = ['Pending', 'Approved', 'Rejected', 'Used', 'Expired', 'Revoked'] as const;
export type RepairApprovalStatus = (typeof REPAIR_APPROVAL_STATUSES)[number];

/**
 * A repair of the upgrade itself, done before this screen existed: source 'upgrade' and Pending, with its memo
 * already on the row. It counts as unconfirmed until a Super Admin confirms it, which makes it Used.
 */
export const UNCONFIRMED_UPGRADE = { source: 'upgrade', status: 'Pending' } as const;

export interface RepairApprovalRequestInput {
  script: string;
  action: RepairAction;
  planHash: string;
  approvalHash?: string;
  rowCount: number;
  totalAmount?: Prisma.Decimal | null;
  summary: string;
  /** What the owner reads and the hashes stand for: rows, decisions, effect per account. */
  manifest: Prisma.InputJsonValue;
  requestedBy: string;
  now?: Date;
}

const expiredAt = (now: Date) => ({ status: 'Approved', expiresAt: { lte: now } });

/** Stores one Pending request and returns it; the open request for the same list when there is one. */
export async function requestRepairApproval(tx: Tx, input: RepairApprovalRequestInput): Promise<RepairApproval> {
  const { now = new Date(), approvalHash = input.planHash, ...rest } = input;
  await tx.repairApproval.updateMany({ where: { approvalHash, action: input.action, ...expiredAt(now) }, data: { status: 'Expired' } });
  const open = await tx.repairApproval.findFirst({ where: { approvalHash, action: input.action, status: { in: ['Pending', 'Approved'] } } });
  return open ?? tx.repairApproval.create({ data: { ...rest, approvalHash, requestedAt: now } });
}

async function lockRequest(tx: Tx, id: string): Promise<RepairApproval> {
  await tx.$queryRaw`SELECT id FROM repair_approvals WHERE id = ${id} FOR UPDATE`;
  const row = await tx.repairApproval.findUnique({ where: { id } });
  if (!row) throw new BusinessError('Permintaan persetujuan perbaikan data tidak ditemukan.', REPAIR_APPROVAL_NOT_FOUND, 404);
  return row;
}

async function assertApprover(tx: Tx, actor: SessionActor): Promise<void> {
  if (await isSuperAdminInPerson(actor, tx)) return;
  throw new BusinessError('Hanya Super Admin sendiri yang dapat memutuskan perbaikan data.', USER_SUPER_ADMIN_ONLY, 403);
}

const isUpgrade = (row: RepairApproval): boolean => row.source === UNCONFIRMED_UPGRADE.source;

function assertState(ok: boolean): void {
  if (!ok) throw new BusinessError('Permintaan ini sudah diputuskan atau tidak bisa diputuskan dengan cara ini. Muat ulang halaman.', REPAIR_APPROVAL_STATE, 409);
}

export interface ApprovalDecision {
  id: string;
  actor: SessionActor;
  note?: string | null;
  now?: Date;
}

export async function approveRepairRequest(tx: Tx, input: ApprovalDecision & { memoNumber: string }): Promise<RepairApproval> {
  const { id, actor, memoNumber, note, now = new Date() } = input;
  await assertApprover(tx, actor);
  const row = await lockRequest(tx, id);
  assertState(row.status === 'Pending' && !isUpgrade(row));
  return tx.repairApproval.update({
    where: { id },
    data: {
      status: 'Approved', memoNumber, note: note ?? null, approvedBy: actor.userId, approvedAt: now, expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS),
    },
  });
}

export async function rejectRepairRequest(tx: Tx, { id, actor, note }: ApprovalDecision): Promise<RepairApproval> {
  await assertApprover(tx, actor);
  const row = await lockRequest(tx, id);
  assertState(row.status === 'Pending' && !isUpgrade(row));
  return tx.repairApproval.update({ where: { id }, data: { status: 'Rejected', note } });
}

/** Takes back an approval that was not used yet. */
export async function revokeRepairApproval(tx: Tx, { id, actor, note }: ApprovalDecision): Promise<RepairApproval> {
  await assertApprover(tx, actor);
  const row = await lockRequest(tx, id);
  assertState(row.status === 'Approved');
  return tx.repairApproval.update({ where: { id }, data: { status: 'Revoked', note } });
}

/** Confirms a repair the upgrade made under a memo: the Super Admin takes it over as approved by them. */
export async function confirmUpgradeRepair(tx: Tx, { id, actor, note, now = new Date() }: ApprovalDecision): Promise<RepairApproval> {
  await assertApprover(tx, actor);
  const row = await lockRequest(tx, id);
  assertState(row.status === 'Pending' && isUpgrade(row) && !!row.memoNumber);
  return tx.repairApproval.update({
    where: { id },
    data: {
      status: 'Used', approvedBy: actor.userId, approvedAt: now, note: note ?? row.note, runId: row.runId ?? `upgrade-${row.id}`, usedAt: row.usedAt ?? row.requestedAt,
    },
  });
}

export interface RepairApprovalView extends Omit<RepairApproval, 'manifest' | 'requestedBy' | 'approvedBy'> {
  requestedBy: string;
  approvedBy: string | null;
}

/** Names instead of user ids (the text itself when it is no user), and Expired as soon as the time is over. */
async function viewsOf(db: Db, rows: readonly Omit<RepairApproval, 'manifest'>[], now: Date): Promise<RepairApprovalView[]> {
  const ids = [...new Set(rows.flatMap((r) => [r.requestedBy, r.approvedBy]).filter((id): id is string => !!id))];
  const users = new Map((await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } })).map((u) => [u.id, u.fullName]));
  const nameOf = (id: string): string => users.get(id) ?? id;
  return rows.map((r) => ({
    ...r,
    status: r.status === 'Approved' && r.expiresAt !== null && r.expiresAt <= now ? 'Expired' : r.status,
    requestedBy: nameOf(r.requestedBy), approvedBy: r.approvedBy === null ? null : nameOf(r.approvedBy),
  }));
}

const NEWEST_FIRST = [{ requestedAt: 'desc' }, { id: 'desc' }] satisfies Prisma.RepairApprovalOrderByWithRelationInput[];

/** Newest first; `open` keeps the requests that wait for a decision or for their run. */
export async function listRepairApprovals(
  db: Db, { skip, take, open, now = new Date() }: { skip: number; take: number; open: boolean; now?: Date },
): Promise<{ data: RepairApprovalView[]; total: number }> {
  const where: Prisma.RepairApprovalWhereInput = open
    ? { OR: [{ status: 'Pending' }, { status: 'Approved', OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }] }
    : {};
  const [rows, total] = await Promise.all([
    db.repairApproval.findMany({ where, orderBy: NEWEST_FIRST, skip, take, omit: { manifest: true } }),
    db.repairApproval.count({ where }),
  ]);
  return { data: await viewsOf(db, rows, now), total };
}

export async function getRepairApproval(db: Db, id: string, now: Date = new Date()): Promise<(RepairApprovalView & Pick<RepairApproval, 'manifest'>) | null> {
  const row = await db.repairApproval.findUnique({ where: { id } });
  if (!row) return null;
  const { manifest, ...rest } = row;
  const [view] = await viewsOf(db, [rest], now);
  return { ...view, manifest };
}
