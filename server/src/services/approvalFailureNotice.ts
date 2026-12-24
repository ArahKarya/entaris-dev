// Tells the requester that their request was approved but could not be carried out. It keeps waiting,
// and until now only the approver saw why (plan step 13, PR-13.N1a).

import type { ApprovalRequest } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { requesterToTell } from './approvalOrigin';
import { notifyUsers } from './notificationService';

export const APPROVAL_FAILED_NOTICE = 'approval_failed';

/** A reason can repeat what the agent sent, and Telegram refuses a message over 4096 characters. */
const MAX_REASON = 500;
const sentence = (reason: string): string => {
  const text = reason.trim().replace(/\.?$/, '.');
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text;
};

/**
 * `what`: the request in the server's words. The same reason is told once, however often someone tries
 * again, and never to an account that was closed. Never throws.
 */
export async function notifyApprovalFailed(request: Pick<ApprovalRequest, 'id' | 'documentType' | 'requestedBy' | 'scheduledBy'>, what: string, reason: string): Promise<void> {
  const message = `${what} sudah disetujui, tetapi gagal dijalankan: ${sentence(reason)} Belum ada yang tercatat, dan permintaannya tetap menunggu.`;
  const userId = requesterToTell(request);
  try {
    const requester = await prisma.user.findUnique({ where: { id: userId }, select: { isActive: true } });
    if (!requester?.isActive) return;
    const told = await prisma.notification.findFirst({
      where: { userId, type: APPROVAL_FAILED_NOTICE, message, metadata: { path: ['requestId'], equals: request.id } },
      select: { id: true },
    });
    if (told) return;
    await notifyUsers(prisma, {
      userIds: [userId],
      type: APPROVAL_FAILED_NOTICE,
      title: 'Permintaan AIRA gagal dijalankan',
      message,
      metadata: { kind: 'approval', requestId: request.id, documentType: request.documentType },
    });
  } catch (err) {
    logger.error({ err, requestId: request.id }, 'Pemberitahuan gagal eksekusi tidak terkirim');
  }
}
