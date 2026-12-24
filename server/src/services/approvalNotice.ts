// Tells everybody who may decide an approval request that it waits (plan step 13, PR-13.N1b); before,
// only the role Admin heard of it. Requests of one person in quick succession are told together: an
// agent can submit twenty in a minute, and twenty messages hide the one that matters.

import type { ApprovalRequest } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { approversOf } from './approvalAuthority';
import { approvalsLink } from './approvalGate';
import { notifyUsers } from './notificationService';

const TYPE = 'approval_pending';
/** This many requests of one person within the window are told one by one, the rest in one notice. */
const TOLD_ALONE = 3;
const WINDOW_MINUTES = 10;

export interface ApprovalNoticeInput {
  title: string;
  /** Ends with the link to the request. */
  message: string;
  /** Never told together with others: the notice carries a warning about an uncertain result. */
  alone?: boolean;
  now?: Date;
}

type Request = Pick<ApprovalRequest, 'id' | 'documentType' | 'amount' | 'requestedBy' | 'requiredRole' | 'scheduledBy'>;

const nameOf = async (id: string): Promise<string> => (await prisma.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? 'pengguna lain';

/** One notice for the rest of a burst, to each approver who has not one unread already. */
async function tellTogether(requestedBy: string, userIds: string[], since: Date): Promise<number> {
  const having = await prisma.notification.findMany({
    where: { userId: { in: userIds }, type: TYPE, isRead: false, createdAt: { gte: since }, metadata: { path: ['burstOf'], equals: requestedBy } },
    select: { userId: true },
  });
  const had = new Set(having.map((n) => n.userId));
  const link = approvalsLink();
  return notifyUsers(prisma, {
    userIds: userIds.filter((id) => !had.has(id)),
    type: TYPE,
    title: '🔔 Persetujuan: permintaan beruntun',
    message: `${await nameOf(requestedBy)} mengajukan lebih dari ${TOLD_ALONE} permintaan dalam ${WINDOW_MINUTES} menit. Permintaan berikutnya tidak diberitahukan satu per satu: lihat semuanya di menu Persetujuan.${link ? `\n\n🔗 Buka: ${link}` : ''}`,
    // Without a request id: no buttons in Telegram, the approver opens the list.
    metadata: { kind: 'approval', burstOf: requestedBy },
  });
}

/** Never throws; returns how many people were told. */
export async function notifyApprovers(request: Request, { title, message, alone, now = new Date() }: ApprovalNoticeInput): Promise<number> {
  try {
    const { requestedBy, scheduledBy } = request;
    const { others, self } = await approversOf(prisma, request);
    // The requester decides only as a super-admin with a reason, the maker of a schedule not at all.
    const userIds = others.length > 0 ? others : [self ?? scheduledBy].filter((id): id is string => !!id);
    if (userIds.length === 0) {
      logger.warn({ requestId: request.id }, 'Pengajuan menunggu tanpa seorang pun yang berhak memutus');
      return 0;
    }
    const since = new Date(now.getTime() - WINDOW_MINUTES * 60_000);
    if (!alone && (await prisma.approvalRequest.count({ where: { requestedBy, createdAt: { gte: since } } })) > TOLD_ALONE) {
      return await tellTogether(requestedBy, userIds, since);
    }
    const notice = {
      userIds, type: TYPE, title,
      metadata: { kind: 'approval', requestId: request.id, documentType: request.documentType },
    };
    if (others.length > 0) {
      const text = scheduledBy ? { message: `${message}\n\nDiajukan jadwal buatan ${await nameOf(scheduledBy)}.` } : { message };
      return await notifyUsers(prisma, { ...notice, ...text });
    }
    const why = self
      ? { message: `${message}\n\nIni permintaan Anda sendiri dan belum ada orang lain yang berhak memutusnya. Memutusnya butuh alasan tertulis, di menu Persetujuan.` }
      : { message: `${message}\n\nJadwalnya Anda yang membuat, jadi orang lain yang harus menyetujuinya, dan belum ada orang lain yang berhak. Beri satu orang lagi hak memutus pengajuan, atau tolak permintaan ini.` };
    return await notifyUsers(prisma, { ...notice, ...why }, { withoutApprovalButtons: true });
  } catch (err) {
    logger.error({ err, requestId: request.id }, 'Pemberitahuan ke pemutus tidak terkirim');
    return 0;
  }
}
