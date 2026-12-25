// Tells everybody who may decide an approval request that it waits, and its requester what became of it
// (plan step 13, PR-13.N1b); before, only the role Admin heard of a new one. Requests of one person in
// quick succession are told together: an agent can submit twenty in a minute, and twenty messages hide
// the one that matters. Only people who can open the request (approval.view_all, or their own) are told
// what is in it.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { approversOf } from './approvalAuthority';
import { approvalsLink } from './approvalGate';
import { notifyUsers } from './notificationService';
import { hasCap, isSuperAdminRole } from './permissionService';
import { PEOPLE_ONLY } from './serviceAccount';

const TYPE = 'approval_pending';
/** While this many requests of one person, told one by one within the window, still wait for a decision, further ones go in one notice. */
const TOLD_ALONE = 3;
const WINDOW_MINUTES = 10;
/** Notices of one requester take turns; twenty at once must not run out of time waiting. */
const TX_LIMITS = { maxWait: 15_000, timeout: 15_000 };

export interface ApprovalNoticeInput {
  title: string;
  /** Ends with the link to the request. */
  message: string;
  /** Text for the Telegram group, when it should say less. */
  groupMessage?: string;
  /** Never told together with others: the notice carries a warning about an uncertain result. */
  alone?: boolean;
  now?: Date;
}

type Tx = Prisma.TransactionClient;
type Request = Pick<ApprovalRequest, 'id' | 'documentType' | 'amount' | 'amountState' | 'requestedBy' | 'requiredRole' | 'scheduledBy'> & Partial<Pick<ApprovalRequest, 'payload'>>;

const nameOf = async (tx: Pick<Tx, 'user'>, id: string): Promise<string> => (await tx.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? 'pengguna lain';

/** Those of `userIds` who already have TOLD_ALONE notices of their own about waiting requests of this person. */
async function toldEnough(tx: Tx, requestedBy: string, userIds: string[], since: Date): Promise<Set<string>> {
  const notices = await tx.notification.findMany({
    where: { userId: { in: userIds }, type: TYPE, createdAt: { gte: since }, metadata: { path: ['requestedBy'], equals: requestedBy } },
    select: { userId: true, metadata: true },
  });
  const told = notices.map((n) => ({ userId: n.userId, requestId: (n.metadata as { requestId: string }).requestId }));
  const waiting = await tx.approvalRequest.findMany({ where: { id: { in: told.map((n) => n.requestId) }, status: 'Pending' }, select: { id: true } });
  const waitingFor = (userId: string) => waiting.filter((r) => told.some((n) => n.userId === userId && n.requestId === r.id)).length;
  return new Set(userIds.filter((id) => waitingFor(id) >= TOLD_ALONE));
}

/** A notice without a request, so without Telegram buttons, to those who have no unread one like it. */
async function tellOnce(
  tx: Tx, userIds: string[], since: Date, [key, value]: [key: string, value: string], notice: { title: string; message: string }, opts: { withoutGroup: boolean },
): Promise<number> {
  if (userIds.length === 0) return 0;
  const having = await tx.notification.findMany({
    where: { userId: { in: userIds }, type: TYPE, isRead: false, createdAt: { gte: since }, metadata: { path: [key], equals: value } },
    select: { userId: true },
  });
  const had = new Set(having.map((n) => n.userId));
  return notifyUsers(tx, { userIds: userIds.filter((id) => !had.has(id)), type: TYPE, ...notice, metadata: { kind: 'approval', [key]: value } }, opts);
}

const burstNotice = (name: string) => {
  const link = approvalsLink();
  return {
    title: '🔔 Persetujuan: permintaan beruntun',
    message: `${name} mengajukan lebih dari ${TOLD_ALONE} permintaan dalam ${WINDOW_MINUTES} menit. Permintaan berikutnya tidak diberitahukan satu per satu: lihat semuanya di menu Persetujuan.${link ? `\n\n🔗 Buka: ${link}` : ''}`,
  };
};

const CANNOT_OPEN_NOTICE = {
  title: '🔔 Persetujuan: pengajuan belum bisa Anda buka',
  message: 'Ada pengajuan orang lain yang menunggu keputusan. Peran Anda boleh memutusnya, tetapi belum boleh membukanya. Minta Admin menambahkan hak "Lihat semua pengajuan" ke peran Anda.',
};

const MAKER_CANNOT_OPEN_NOTICE = {
  title: '🔔 Persetujuan: permintaan jadwal Anda belum ada pemutusnya',
  message: 'Ada permintaan dari jadwal yang Anda buat yang menunggu keputusan, tetapi belum ada orang yang bisa membuka dan memutusnya. Anda sendiri tidak lagi punya hak "Lihat semua pengajuan". Beri tahu Admin.',
};

/**
 * What the maker of a schedule may read of its requests, which are the service account's: the schedule
 * runs on after its maker lost approval.view_all, or left.
 */
async function makerReads(userId: string): Promise<'requests' | 'nothing' | 'left'> {
  const maker = await prisma.user.findUnique({ where: { id: userId }, select: { isActive: true, role: true } });
  if (!maker?.isActive) return 'left';
  return (await hasCap(maker.role, 'approval.view_all')) ? 'requests' : 'nothing';
}

async function activeSuperAdmins(): Promise<string[]> {
  const people = await prisma.user.findMany({ where: { ...PEOPLE_ONLY, isActive: true }, select: { id: true, role: true } });
  const roles = [...new Set(people.map((p) => p.role))];
  const superAdmins = new Set((await Promise.all(roles.map(async (role) => ((await isSuperAdminRole(role)) ? [role] : [])))).flat());
  return people.filter((p) => superAdmins.has(p.role)).map((p) => p.id);
}

/** Those of `userIds` who are active and do not have this notice about the request yet. */
async function notYetTold(userIds: string[], requestId: string, { type, message }: Pick<OutcomeNotice, 'type' | 'message'>): Promise<string[]> {
  const active = await prisma.user.findMany({ where: { id: { in: userIds }, isActive: true }, select: { id: true } });
  const having = await prisma.notification.findMany({
    where: { userId: { in: userIds }, type, message, metadata: { path: ['requestId'], equals: requestId } }, select: { userId: true },
  });
  const had = new Set(having.map((n) => n.userId));
  return active.map((u) => u.id).filter((id) => !had.has(id));
}

export interface OutcomeNotice {
  type: string;
  title: string;
  message: string;
  metadata: Prisma.InputJsonObject;
  /** The deciders were told as well, so nobody stands in for the maker of a schedule. */
  decidersKnow?: boolean;
  /** Only to active people who do not have the same notice yet. */
  once?: boolean;
}

/**
 * Tells the requester what became of their request. Nobody reads the inbox of the service account, so
 * whoever made the schedule hears it; the active super-admins do instead once that person may not open
 * its requests any more. Never throws.
 */
export async function notifyRequester(
  request: Pick<ApprovalRequest, 'id' | 'requestedBy' | 'scheduledBy'>, { type, title, message, metadata, decidersKnow, once }: OutcomeNotice,
): Promise<void> {
  try {
    const { requestedBy, scheduledBy } = request;
    const standIn = !!scheduledBy && (await makerReads(scheduledBy)) !== 'requests';
    if (standIn && decidersKnow) return;
    const notice = { type, title, message: standIn ? `${message}\n\nDiajukan jadwal buatan ${await nameOf(prisma, scheduledBy)}.` : message, metadata };
    const readers = standIn ? await activeSuperAdmins() : [scheduledBy ?? requestedBy];
    await notifyUsers(prisma, { userIds: once ? await notYetTold(readers, request.id, notice) : readers, ...notice });
  } catch (err) {
    logger.error({ err, requestId: request.id }, 'Pemberitahuan hasil ke pengaju tidak terkirim');
  }
}

/** Never throws; returns how many people were told. */
export async function notifyApprovers(request: Request, { title, message, groupMessage, alone, now = new Date() }: ApprovalNoticeInput): Promise<number> {
  try {
    const { requestedBy, scheduledBy } = request;
    const { others, cannotOpen, self } = await approversOf(prisma, request);
    const deciders = others.filter((id) => !cannotOpen.includes(id));
    // The requester decides only as a super-admin with a reason, the maker of a schedule not at all.
    const maker = deciders.length === 0 && !self && scheduledBy ? { id: scheduledBy, reads: await makerReads(scheduledBy) } : null;
    const fallback = maker?.reads === 'requests' ? maker.id : self;
    const readers = deciders.length > 0 ? deciders : fallback ? [fallback] : [];
    if (deciders.length === 0) logger.warn({ requestId: request.id }, 'Pengajuan menunggu tanpa orang lain yang bisa membuka dan memutusnya');
    const since = new Date(now.getTime() - WINDOW_MINUTES * 60_000);

    return await prisma.$transaction(async (tx) => {
      // So that requests submitted at once count each other's notices.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('approval_notice'), hashtext(${requestedBy}))`;
      const enough = alone ? new Set<string>() : await toldEnough(tx, requestedBy, readers, since);
      const oneByOne = readers.filter((id) => !enough.has(id));
      const note = await noteFor(tx, request, deciders.length > 0, !!self);
      const notice = {
        userIds: oneByOne, type: TYPE, title, message: `${message}${note}`, ...(groupMessage ? { groupMessage: `${groupMessage}${note}` } : {}),
        metadata: { kind: 'approval', requestId: request.id, documentType: request.documentType, requestedBy },
      };
      return (await notifyUsers(tx, notice, { withoutApprovalButtons: deciders.length === 0 }))
        + (await tellOnce(tx, [...enough], since, ['burstOf', requestedBy], burstNotice(await nameOf(tx, requestedBy)), { withoutGroup: oneByOne.length > 0 }))
        + (await tellOnce(tx, cannotOpen, since, ['cannotOpen', 'approval'], CANNOT_OPEN_NOTICE, { withoutGroup: true }))
        + (await tellOnce(tx, maker?.reads === 'nothing' ? [maker.id] : [], since, ['cannotOpen', 'schedule'], MAKER_CANNOT_OPEN_NOTICE, { withoutGroup: true }));
    }, TX_LIMITS);
  } catch (err) {
    logger.error({ err, requestId: request.id }, 'Pemberitahuan ke pemutus tidak terkirim');
    return 0;
  }
}

/** What the reader should know besides the request: who made its schedule, or why only they are told. */
async function noteFor(tx: Tx, { scheduledBy }: Request, someoneDecides: boolean, ownRequest: boolean): Promise<string> {
  if (someoneDecides) return scheduledBy ? `\n\nDiajukan jadwal buatan ${await nameOf(tx, scheduledBy)}.` : '';
  return ownRequest
    ? '\n\nIni permintaan Anda sendiri dan belum ada orang lain yang bisa membuka dan memutusnya. Memutusnya butuh alasan tertulis, di menu Persetujuan.'
    : '\n\nJadwalnya Anda yang membuat, jadi orang lain yang harus menyetujuinya, dan belum ada orang lain yang bisa membuka dan memutusnya. Beri satu orang lagi hak memutus dan melihat semua pengajuan, atau tolak permintaan ini.';
}
