// Tells everybody who may decide an approval request that it waits (plan step 13, PR-13.N1b); before,
// only the role Admin heard of it. Requests of one person in quick succession are told together: an
// agent can submit twenty in a minute, and twenty messages hide the one that matters. Only people who
// can open the request (approval.view_all) are told what is in it.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { approversOf } from './approvalAuthority';
import { approvalsLink } from './approvalGate';
import { notifyUsers } from './notificationService';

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
  /** Never told together with others: the notice carries a warning about an uncertain result. */
  alone?: boolean;
  now?: Date;
}

type Tx = Prisma.TransactionClient;
type Request = Pick<ApprovalRequest, 'id' | 'documentType' | 'amount' | 'requestedBy' | 'requiredRole' | 'scheduledBy'>;

const nameOf = async (tx: Tx, id: string): Promise<string> => (await tx.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? 'pengguna lain';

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

/** Never throws; returns how many people were told. */
export async function notifyApprovers(request: Request, { title, message, alone, now = new Date() }: ApprovalNoticeInput): Promise<number> {
  try {
    const { requestedBy, scheduledBy } = request;
    const { others, cannotOpen, self } = await approversOf(prisma, request);
    const deciders = others.filter((id) => !cannotOpen.includes(id));
    // The requester decides only as a super-admin with a reason, the maker of a schedule not at all.
    const readers = deciders.length > 0 ? deciders : [self ?? scheduledBy].filter((id): id is string => !!id);
    if (deciders.length === 0) logger.warn({ requestId: request.id }, 'Pengajuan menunggu tanpa orang lain yang bisa membuka dan memutusnya');
    const since = new Date(now.getTime() - WINDOW_MINUTES * 60_000);

    return await prisma.$transaction(async (tx) => {
      // So that requests submitted at once count each other's notices.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('approval_notice'), hashtext(${requestedBy}))`;
      const enough = alone ? new Set<string>() : await toldEnough(tx, requestedBy, readers, since);
      const oneByOne = readers.filter((id) => !enough.has(id));
      const notice = {
        userIds: oneByOne, type: TYPE, title, message: `${message}${await noteFor(tx, request, deciders.length > 0, !!self)}`,
        metadata: { kind: 'approval', requestId: request.id, documentType: request.documentType, requestedBy },
      };
      return (await notifyUsers(tx, notice, { withoutApprovalButtons: deciders.length === 0 }))
        + (await tellOnce(tx, [...enough], since, ['burstOf', requestedBy], burstNotice(await nameOf(tx, requestedBy)), { withoutGroup: oneByOne.length > 0 }))
        + (await tellOnce(tx, cannotOpen, since, ['cannotOpen', 'approval'], CANNOT_OPEN_NOTICE, { withoutGroup: true }));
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
