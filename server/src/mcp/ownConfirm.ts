// The press on "Jalankan" (plan step 13 §2.2, option konfirmasi_sendiri and cloud connections): a request with confirm_mode
// 'self' is run by the person it was made for, and by nobody else. The run itself is the one of an
// approved request (mcp/approve.ts), so claim, fixed key and Perlu Cek hold here too. A press may do no
// more than a call of that person could do now, so the call is decided again.

import type { ApprovalRequest } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AIRA_GUARDS_UNREADABLE, AIRA_GUARDS_UNREADABLE_MESSAGE, AIRA_SWITCHES } from '../services/airaSwitches';
import { APPROVAL_ROLE_REQUIRED, canRunOwnRequests, requiredRoleMessage, otherRequiredRole } from '../services/approvalAuthority';
import { APPROVAL_ALREADY_DECIDED } from '../services/approvalClaim';
import { STALE_STATUS } from '../utils/cancelClaim';
import { BusinessError } from '../utils/errors';
import { CLOUD_CHANNEL, CONFIRM_LEVEL, CONFIRM_SELF } from './constants';
import type { QueuedToolPayload } from './queue';
import { decideCall, loadTools } from './toolAccess';

/** Not a request this person runs with their own press, or no longer (403). */
export const AIRA_CONFIRM_NOT_ALLOWED = 'AIRA_CONFIRM_NOT_ALLOWED';
/** The time to press has passed (409); nothing ran. */
export const AIRA_CONFIRM_EXPIRED = 'AIRA_CONFIRM_EXPIRED';

const EXPIRED = 'Permintaan ini sudah kedaluwarsa dan tidak dijalankan. Minta AIRA mengajukannya lagi.';
const EXPIRED_AFTER_TRY = 'Permintaan ini sudah kedaluwarsa. Percobaan sebelumnya gagal atau terputus: pastikan datanya belum tercatat sebelum meminta AIRA mengajukannya lagi.';
const CHANGED = 'Tidak bisa Anda jalankan sendiri lagi: level AIRA, hak, atau pengaturan Anda berubah sejak permintaan ini dibuat. Minta AIRA mengajukannya lagi.';
const CHANGED_AFTER_TRY = 'Tidak bisa Anda jalankan sendiri lagi: level AIRA, hak, atau pengaturan Anda berubah sejak permintaan ini dibuat. Percobaan sebelumnya gagal atau terputus: pastikan datanya belum tercatat sebelum meminta AIRA mengajukannya lagi.';
const OTHER_ROLE = (role: string): string => `${requiredRoleMessage(role)} Minta AIRA mengajukannya lagi.`;
const OTHER_ROLE_AFTER_TRY = (role: string): string => `${requiredRoleMessage(role)} Percobaan sebelumnya gagal atau terputus: pastikan datanya belum tercatat sebelum meminta AIRA mengajukannya lagi.`;
const HELD = `Admin menyalakan pengaman "${AIRA_SWITCHES.tahan_sesudah_tak_pasti.name}", dan hasil panggilan AIRA Anda sebelumnya ke tool ini belum pasti. Minta pemutus persetujuan menutupnya (Perlu Cek, atau Belum pasti di riwayat panggilan), lalu tekan Jalankan lagi.`;

const NO_RIGHT = 'Peran Anda tidak punya hak ubah Persetujuan, jadi tidak bisa menekan Jalankan. Minta administrator menambahkannya.';

const refuse = (message: string): BusinessError => new BusinessError(message, AIRA_CONFIRM_NOT_ALLOWED, 403);

/**
 * Ends the time to press at `now`. Called before anybody is told to submit the call again because a rule
 * leaves it to another role: once that rule is gone, the first request would run next to the second.
 * False when it was pressed, decided or over already.
 */
export async function endOwnConfirm(id: string, now: Date): Promise<boolean> {
  const { count } = await prisma.approvalRequest.updateMany({
    where: { id, status: 'Pending', confirmMode: CONFIRM_SELF, expiresAt: { gt: now } }, data: { expiresAt: now },
  });
  return count > 0;
}

/**
 * Throws unless `actorUserId` may run `request` with their own press at `now`: it is theirs, not
 * expired, not reserved for another role, they are active with AIRA access and the approvals edit right
 * (the same wherever the button is: screen, chat panel, Telegram), and a call with the same
 * arguments would still run or wait for this same press. Whether the option is still on does not
 * matter. AIRA, the token or the tool being switched off is only warned about (mcp/originState.ts).
 * A request reserved for another role is over from then on.
 */
export async function assertMayConfirm(request: ApprovalRequest, actorUserId: string, now: Date): Promise<void> {
  if (request.confirmMode !== CONFIRM_SELF) throw refuse('Permintaan ini diputus orang lain, bukan dijalankan sendiri oleh pengajunya.');
  if (request.requestedBy !== actorUserId) throw refuse('Hanya pengajunya yang bisa menjalankan permintaan ini.');
  const payload = request.payload as unknown as (QueuedToolPayload & { lastErrorAt?: string }) | null;
  const tried = !!payload?.lastErrorAt; // it ran before: "submit it again" alone could record it twice
  if (!request.expiresAt || request.expiresAt <= now) throw new BusinessError(tried ? EXPIRED_AFTER_TRY : EXPIRED, AIRA_CONFIRM_EXPIRED, 409);
  const actor = await prisma.user.findUnique({ where: { id: actorUserId }, select: { id: true, role: true, isActive: true, airaEnabled: true, airaTier: true } });
  if (!actor?.isActive || !actor.airaEnabled) throw refuse('Akun Anda tidak aktif atau Akses AIRA Anda sudah dicabut.');
  if (!(await canRunOwnRequests(actor.role))) throw refuse(NO_RIGHT);
  // A rule or role changed since then (mcp/queue.ts): submitted again, the required role decides it.
  const requiredRole = await otherRequiredRole(prisma, request, actor.role);
  if (requiredRole && !(await endOwnConfirm(request.id, now))) throw new BusinessError(APPROVAL_ALREADY_DECIDED, STALE_STATUS, 409);
  if (requiredRole) throw new BusinessError((tried ? OTHER_ROLE_AFTER_TRY : OTHER_ROLE)(requiredRole), APPROVAL_ROLE_REQUIRED, 403);

  const entry = (await loadTools()).find((e) => e.tool.name === payload?.tool);
  // Never from a group chat: there level Langsung counts as Standar and the request goes to somebody else.
  // A request of a cloud client keeps its ceiling, so a tool set to auto does not let a lowered level press.
  const maxTier = request.channel === CLOUD_CHANNEL ? CONFIRM_LEVEL : null;
  const verdict = entry && await decideCall(entry, { ...actor, groupFloor: false, maxTier }, payload?.args ?? {});
  if (verdict?.decision === 'retry') throw new BusinessError(AIRA_GUARDS_UNREADABLE_MESSAGE, AIRA_GUARDS_UNREADABLE, 409);
  if (verdict?.decision === 'execute' || (verdict?.decision === 'queue' && verdict.confirmSelf)) return;
  if (verdict?.decision === 'queue' && verdict.heldBy === 'tahan_sesudah_tak_pasti') throw refuse(HELD);
  throw refuse(tried ? CHANGED_AFTER_TRY : CHANGED);
}
