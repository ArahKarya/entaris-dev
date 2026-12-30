// Which new delivery notes wait for approval, and the request and notice they are queued with.
import { prisma } from '../lib/prisma';
import { needsApproval, queueApproval, approvalsLink } from './approvalGate';
import { notifyApprovers } from './approvalNotice';
import { viaAiraNote, type RequestSession } from './approvalOrigin';
import type { NoteType } from './deliveryCost';
import { assertNegativeStockAllowed, assertNoteTypeRules, estimateNoteCost, noteNeedsApproval } from './deliveryOrderRules';
import type { SubmitDeliveryOrderInput } from './deliveryOrderSubmit';
import { assertStockUnits } from './inventory/stockUnit';
import { hasCap } from './permissionService';

/** NEGATIVE_STOCK: a sale of goods not in stock. FREE_GOODS: goods given away. */
export type NoteQueueReason = 'NEGATIVE_STOCK' | 'FREE_GOODS';

const FREE_GOODS_NAMES: Partial<Record<NoteType, string>> = { SAMPLE: 'Sampel', DONATION: 'Sumbangan', REPLACEMENT: 'Pengganti' };

/** Why the note of this user must wait for approval; null = it posts at once. */
export async function noteQueueReason(body: SubmitDeliveryOrderInput, role: string): Promise<NoteQueueReason | null> {
  const type = body.noteType ?? 'SALES';
  assertNegativeStockAllowed(type, body.allowNegativeStock);
  if (body.allowNegativeStock && !(await hasCap(role, 'inventory.negative_stock'))) return 'NEGATIVE_STOCK';
  return noteNeedsApproval(type) && (await needsApproval(role)) ? 'FREE_GOODS' : null;
}

function textsOf(reason: NoteQueueReason, type: NoteType) {
  if (reason === 'NEGATIVE_STOCK') {
    return {
      label: 'Surat Jalan (menunggu approval, stok minus)',
      title: '🔔 Persetujuan: Surat Jalan (stok minus)',
      cause: 'karena stok minus',
      message: 'Surat jalan menunggu persetujuan manajer (stok minus).',
    };
  }
  const name = FREE_GOODS_NAMES[type] ?? type;
  return {
    label: `Surat Jalan ${name} (menunggu approval)`,
    title: `🔔 Persetujuan: Surat Jalan ${name}`,
    cause: `karena barang keluar tanpa ditagih (${name})`,
    message: `Surat Jalan ${name} menunggu persetujuan manajer.`,
  };
}

/** Stores `payload` (the body as sent) as an approval request; the note is made when it is approved. */
export async function queueDeliveryOrder(
  input: { body: SubmitDeliveryOrderInput; payload: unknown; reason: NoteQueueReason; user: RequestSession },
) {
  const { body, reason, user } = input;
  const type = body.noteType ?? 'SALES';
  const texts = textsOf(reason, type);
  const request = await prisma.$transaction(async (tx) => {
    await assertNoteTypeRules(tx, type, body);
    await assertStockUnits(tx, body.items);
    return queueApproval(tx, {
      documentType: 'DeliveryOrder',
      payload: input.payload,
      // A sales note has no value yet; goods given away are approved on their cost.
      amount: reason === 'FREE_GOODS' ? await estimateNoteCost(tx, body.items) : 0,
      requestedBy: user.userId,
      session: user,
      label: texts.label,
    });
  });
  const requester = await prisma.user.findUnique({ where: { id: user.userId }, select: { fullName: true } });
  const link = approvalsLink(request.id);
  await notifyApprovers(request, {
    title: texts.title,
    message: `Surat Jalan dari ${requester?.fullName ?? 'staf'}${viaAiraNote(user)} butuh persetujuan ${texts.cause}.${body.negativeStockReason ? `\nAlasan: ${body.negativeStockReason}` : ''}${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`,
  });
  return { pendingApproval: true as const, request, message: texts.message };
}
