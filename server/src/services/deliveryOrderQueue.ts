// Which new delivery notes wait for approval, and the request and notice they are queued with.
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { needsApproval, queueApproval, approvalsLink } from './approvalGate';
import { notifyApprovers } from './approvalNotice';
import { viaAiraNote, type RequestSession } from './approvalOrigin';
import type { NoteType } from './deliveryCost';
import { assertNegativeStockAllowed, assertNoteTypeRules, noteNeedsApproval } from './deliveryOrderRules';
import { givenAwayValue } from './givenAwayValue';
import { businessDayOf } from '../utils/businessDate';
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

const label = (reason: NoteQueueReason, type: NoteType) => (reason === 'NEGATIVE_STOCK'
  ? 'Surat Jalan (menunggu approval, stok minus)'
  : `Surat Jalan ${FREE_GOODS_NAMES[type] ?? type} (menunggu approval)`);

function noticeOf(reason: NoteQueueReason, requester: string, details: string) {
  return reason === 'NEGATIVE_STOCK'
    ? { title: '🔔 Persetujuan: Surat Jalan (stok minus)', message: `Surat Jalan dari ${requester} butuh persetujuan karena stok minus.${details}` }
    : { title: '🔔 Persetujuan: Surat Jalan tanpa ditagih', message: `Surat Jalan dari ${requester} butuh persetujuan karena barangnya tidak ditagih.${details}` };
}

const pendingMessage = (reason: NoteQueueReason): string => (reason === 'NEGATIVE_STOCK'
  ? 'Surat jalan menunggu persetujuan manajer (stok minus).'
  : 'Surat Jalan menunggu persetujuan manajer karena barangnya tidak ditagih.');

/** Cost plus the free-goods VAT of a PKP company, on the note's date. */
async function givenAwayAmount(tx: Prisma.TransactionClient, body: SubmitDeliveryOrderInput): Promise<number> {
  const { cost, vat } = await givenAwayValue(tx, body.items, businessDayOf(new Date(body.date)));
  return cost.plus(vat).toNumber();
}

/** Stores `payload` (the body as sent) as an approval request; the note is made when it is approved. */
export async function queueDeliveryOrder(
  input: { body: SubmitDeliveryOrderInput; payload: unknown; reason: NoteQueueReason; user: RequestSession },
) {
  const { body, reason, user } = input;
  const type = body.noteType ?? 'SALES';
  const request = await prisma.$transaction(async (tx) => {
    await assertNoteTypeRules(tx, type, body);
    await assertStockUnits(tx, body.items);
    return queueApproval(tx, {
      documentType: 'DeliveryOrder',
      payload: input.payload,
      // A sales note has no value yet; goods given away are approved on what their journal posts.
      amount: reason === 'FREE_GOODS' ? await givenAwayAmount(tx, body) : 0,
      requestedBy: user.userId,
      session: user,
      label: label(reason, type),
    });
  });
  const requester = await prisma.user.findUnique({ where: { id: user.userId }, select: { fullName: true } });
  const link = approvalsLink(request.id);
  const details = `${body.negativeStockReason ? `\nAlasan: ${body.negativeStockReason}` : ''}${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`;
  await notifyApprovers(request, noticeOf(reason, `${requester?.fullName ?? 'staf'}${viaAiraNote(user)}`, details));
  return { pendingApproval: true as const, request, message: pendingMessage(reason) };
}
