// Notifications must never fail a business operation: every function catches and returns the
// created count (0 on failure). Call after the business transaction commits, with standalone `prisma`.

import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { pushTelegram, pushTelegramToUser, isPersonalTelegramOn } from './telegramService';
import { companyDefaultLanguage } from './companyLanguage';
import { notificationInIndonesian, translatorFor, wordsIn } from './notificationText';
import { resolveLanguage } from '../utils/language';
import { hasCap } from './permissionService';
import { PEOPLE_ONLY } from './serviceAccount';
import { businessToday, daysOverdue, purchaseOrderOverdueWhere } from './purchaseOrderOverdue';

type Db = Prisma.TransactionClient | typeof prisma;

interface NotifyOpts {
  // Saat true, jangan kirim ke Telegram di sini (notifyRole mengirim sekali
  // sendiri agar fan-out ke banyak user tidak jadi banyak pesan grup).
  skipTelegram?: boolean;
  /** Text for Telegram when the in-app message is longer than Telegram takes. */
  telegramMessage?: string;
  /** An approval_pending its reader cannot decide with a button. */
  withoutApprovalButtons?: boolean;
  /** Not mirrored to the Telegram group: another notice about the same thing is, or it only concerns its readers. */
  withoutGroup?: boolean;
}

interface NotifyInput {
  userIds: string[];
  type: string;
  title: string;
  message: string;
  /** What the shared Telegram group gets instead of `message`: its members have no rights in Entaris. */
  groupMessage?: string;
  /** What a private Telegram chat gets instead of `message`, with the Jalankan button for `runRequestId`. An account linked to a group gets `message`. */
  privateChat?: { message: string; runRequestId?: string };
  metadata?: Prisma.InputJsonValue;
}

/**
 * Whether the Telegram message about a request may carry decision buttons. Not when its value is unknown
 * (PR-13.A1a) or cannot be read: the approver then opens the request, through the link in the message.
 */
async function decidableOnTelegram(requestId: string): Promise<boolean> {
  try {
    const request = await prisma.approvalRequest.findUnique({ where: { id: requestId }, select: { amountState: true } });
    return request?.amountState !== 'tidak_diketahui';
  } catch (err) {
    logger.warn({ err, requestId }, 'Telegram: nilai pengajuan tidak terbaca; pesan dikirim tanpa tombol');
    return false;
  }
}

/** /start <kode> also links from a group, whose id is negative: everybody there would read the message. */
const isPrivateChatId = (chatId: string): boolean => /^\d+$/.test(chatId);

/** Buat notifikasi utk daftar user. Never throws — return jumlah yang dibuat. */
export async function notifyUsers(db: Db, input: NotifyInput, opts?: NotifyOpts): Promise<number> {
  if (!input.userIds || input.userIds.length === 0) return 0;
  try {
    const res = await db.notification.createMany({
      data: input.userIds.map((userId) => ({
        userId,
        type: input.type,
        title: input.title,
        message: input.message,
        metadata: input.metadata ?? {},
      })),
    });
    // Telegram echo: direct message to each recipient with a linked account; broadcast types are
    // optionally mirrored to the group (no-op without a group chat ID). notifyRole sets skipTelegram.
    // A closed account keeps its chat id, so only active people are written to.
    if (!opts?.skipTelegram) {
      void (async () => {
        try {
          if (await isPersonalTelegramOn()) {
            const linked = await prisma.user.findMany({
              where: { id: { in: input.userIds }, isActive: true, telegramChatId: { not: null } },
              select: { telegramChatId: true, role: true, language: true },
            });
            // Tombol aksi hanya utk approval_pending ke user dgn capability
            // 'approval.decide' (default Admin/super) — japri pemutus saja.
            const requestId = (input.metadata as any)?.requestId as string | undefined;
            const buttons = input.type === 'approval_pending' && !!requestId && linked.length > 0 && (await decidableOnTelegram(requestId));
            const companyLanguage = linked.some((u) => !u.language) ? await companyDefaultLanguage().catch(() => null) : null;
            const languageOf = (u: { language: string | null }) => resolveLanguage(u.language, companyLanguage);
            const inEnglish = linked.some((u) => languageOf(u) === 'en') ? await translatorFor(input.metadata) : null;
            for (const u of linked) {
              if (u.telegramChatId) {
                const withApprovalButtons = buttons && !opts?.withoutApprovalButtons && (await hasCap(u.role, 'approval.decide'));
                const own = isPrivateChatId(u.telegramChatId) ? input.privateChat : undefined;
                const text = { type: input.type, title: input.title, message: own?.message ?? opts?.telegramMessage ?? input.message };
                void pushTelegramToUser({
                  chatId: u.telegramChatId,
                  ...(inEnglish && languageOf(u) === 'en' ? inEnglish(text) : notificationInIndonesian(text)),
                  requestId,
                  say: wordsIn(languageOf(u)),
                  withApprovalButtons,
                  ...(own?.runRequestId ? { runRequestId: own.runRequestId } : {}),
                });
              }
            }
          }
          // Mirror grup (opsional) utk pengumuman broadcast.
          const broadcastTypes = ['approval_pending', 'invoice_overdue', 'low_stock', 'guarantee_due'];
          if (broadcastTypes.includes(input.type) && !opts?.withoutGroup) {
            void pushTelegram({ type: input.type, title: input.title, message: input.groupMessage ?? input.message });
          }
        } catch { /* never throw */ }
      })();
    }
    return res.count;
  } catch (err) {
    logger.error({ err, type: input.type }, 'notifyUsers gagal (diabaikan)');
    return 0;
  }
}

/** Notifikasi ke semua user aktif dgn role tertentu (opsi exclude diri sendiri). */
export async function notifyRole(
  roles: string | string[],
  input: Omit<NotifyInput, 'userIds'> & { excludeUserId?: string },
): Promise<number> {
  try {
    const roleList = Array.isArray(roles) ? roles : [roles];
    const users = await prisma.user.findMany({
      where: { ...PEOPLE_ONLY, isActive: true, role: { in: roleList as any } },
      select: { id: true },
    });
    const userIds = users
      .map((u) => u.id)
      .filter((id) => id !== input.excludeUserId);
    // notifyUsers menangani japri ke tiap anggota role tertaut + mirror grup
    // opsional (utk tipe broadcast). Tak perlu skipTelegram lagi.
    return await notifyUsers(
      prisma,
      { userIds, type: input.type, title: input.title, message: input.message, groupMessage: input.groupMessage, metadata: input.metadata },
    );
  } catch (err) {
    logger.error({ err, type: input.type }, 'notifyRole gagal (diabaikan)');
    return 0;
  }
}

/** Notifikasi ke semua Admin aktif. */
export async function notifyAdmins(
  input: Omit<NotifyInput, 'userIds'> & { excludeUserId?: string },
): Promise<number> {
  return notifyRole('Admin', input);
}

/**
 * Scheduled checks (overdue invoices, low stock, guarantees, late POs), deduplicated against the
 * last 24 hours via metadata. Used by the daily cron and POST /notifications/check.
 */
export async function runNotificationChecks(): Promise<{ created: number }> {
  const now = new Date();
  const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const targetUsers = await prisma.user.findMany({
    where: { ...PEOPLE_ONLY, isActive: true, role: { in: ['Admin', 'Accountant'] } },
    select: { id: true },
  });
  const userIds = targetUsers.map((u) => u.id);
  if (userIds.length === 0) return { created: 0 };

  let created = 0;

  const overdueSales = await prisma.salesInvoice.findMany({
    where: { status: { notIn: ['Paid', 'Cancelled', 'Draft'] }, dueDate: { lt: now } },
    include: { customer: { select: { name: true } } },
  });

  const existingInvoiceNotifs = await prisma.notification.findMany({
    where: { type: 'invoice_overdue', createdAt: { gte: oneDayAgo } },
    select: { metadata: true },
  });
  const existingInvoiceIds = new Set(
    existingInvoiceNotifs.map((n) => (n.metadata as any)?.invoiceId).filter(Boolean),
  );

  for (const inv of overdueSales) {
    if (existingInvoiceIds.has(inv.id)) continue;
    created += await notifyUsers(prisma, {
      userIds,
      type: 'invoice_overdue',
      title: 'Invoice Penjualan Jatuh Tempo',
      message: `Invoice ${inv.invoiceNumber} untuk ${inv.customer.name} sudah melewati jatuh tempo.`,
      metadata: { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, invoiceType: 'sales' },
    });
  }

  const overduePurchase = await prisma.purchaseInvoice.findMany({
    where: { status: { notIn: ['Paid', 'Cancelled', 'Draft'] }, dueDate: { lt: now } },
    include: { supplier: { select: { name: true } } },
  });
  for (const inv of overduePurchase) {
    if (existingInvoiceIds.has(inv.id)) continue;
    created += await notifyUsers(prisma, {
      userIds,
      type: 'invoice_overdue',
      title: 'Invoice Pembelian Jatuh Tempo',
      message: `Invoice ${inv.invoiceNumber} untuk ${inv.supplier.name} sudah melewati jatuh tempo.`,
      metadata: { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, invoiceType: 'purchase' },
    });
  }

  const lowItems = await prisma.$queryRaw<any[]>`
    SELECT id, code, name, unit, current_stock AS "currentStock", minimum_stock AS "minimumStock"
    FROM inventory_items
    WHERE is_active = true AND minimum_stock > 0 AND current_stock <= minimum_stock
  `;
  const existingStockNotifs = await prisma.notification.findMany({
    where: { type: 'low_stock', createdAt: { gte: oneDayAgo } },
    select: { metadata: true },
  });
  const existingItemIds = new Set(
    existingStockNotifs.map((n) => (n.metadata as any)?.itemId).filter(Boolean),
  );
  for (const item of lowItems) {
    if (existingItemIds.has(item.id)) continue;
    created += await notifyUsers(prisma, {
      userIds,
      type: 'low_stock',
      title: 'Stok Rendah',
      message: `Stok ${item.name} (${item.code}) tersisa ${Number(item.currentStock)} ${item.unit}, di bawah minimum ${Number(item.minimumStock)} ${item.unit}.`,
      metadata: { itemId: item.id, itemCode: item.code },
    });
  }

  // Project guarantees near or past their return due date.
  const dueSoon = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const dueGuarantees = await prisma.projectGuarantee.findMany({
    where: { status: 'Disetor', expectedReturnDate: { not: null, lte: dueSoon } },
    include: {
      party: { select: { name: true } },
      settlements: { where: { isCancelled: false }, select: { returnAmount: true, forfeitAmount: true } },
    },
  });
  const existingGuaranteeNotifs = await prisma.notification.findMany({
    where: { type: 'guarantee_due', createdAt: { gte: oneDayAgo } },
    select: { metadata: true },
  });
  const existingGuaranteeIds = new Set(
    existingGuaranteeNotifs.map((n) => (n.metadata as any)?.guaranteeId).filter(Boolean),
  );
  for (const g of dueGuarantees) {
    if (existingGuaranteeIds.has(g.id)) continue;
    const settled = g.settlements.reduce(
      (sum, s) => sum + Number(s.returnAmount) + Number(s.forfeitAmount),
      0,
    );
    const outstanding = Number(g.amount) - settled;
    if (outstanding <= 0.01) continue;

    const dueDate = g.expectedReturnDate!;
    const overdue = dueDate < now;
    const dueStr = dueDate.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
    created += await notifyUsers(prisma, {
      userIds,
      type: 'guarantee_due',
      title: overdue ? 'Uang Jaminan Lewat Jatuh Tempo' : 'Uang Jaminan Mendekati Jatuh Tempo',
      message: `${g.guaranteeNumber} (${g.projectName}) ke ${g.party.name}: sisa Rp ${outstanding.toLocaleString('id-ID')}, ${overdue ? 'jatuh tempo pengembalian sudah lewat' : 'jatuh tempo pengembalian'} ${dueStr}. Tagih pengembalian ke pemberi proyek.`,
      metadata: { guaranteeId: g.id, guaranteeNumber: g.guaranteeNumber },
    });
  }

  // Late POs: Submitted, not closed, target date before today (WIB), not fully received.
  created += await notifyOverduePurchaseOrders(userIds, now, oneDayAgo);

  return { created };
}

async function notifyOverduePurchaseOrders(userIds: string[], now: Date, since: Date): Promise<number> {
  try {
    const overduePOs = await prisma.purchaseOrder.findMany({
      where: purchaseOrderOverdueWhere(now, prisma.purchaseOrderItem.fields.quantity),
      select: { id: true, poNumber: true, expectedDeliveryDate: true, supplier: { select: { name: true } } },
      orderBy: { expectedDeliveryDate: 'asc' },
      take: 200,
    });
    if (overduePOs.length === 0) return 0;
    const existing = await prisma.notification.findMany({
      where: { type: 'po_overdue', createdAt: { gte: since } },
      select: { metadata: true },
    });
    const notified = new Set(existing.map((n) => (n.metadata as any)?.purchaseOrderId).filter(Boolean));
    const today = businessToday(now);
    let created = 0;
    for (const po of overduePOs) {
      if (notified.has(po.id)) continue;
      const days = daysOverdue(po.expectedDeliveryDate!, today);
      created += await notifyUsers(prisma, {
        userIds,
        type: 'po_overdue',
        title: 'PO Terlambat Diterima',
        message: `${po.poNumber}${po.supplier ? ` (${po.supplier.name})` : ''} melewati target terima ${days} hari dan belum diterima penuh.`,
        metadata: { purchaseOrderId: po.id, poNumber: po.poNumber, daysOverdue: days },
      });
    }
    return created;
  } catch (err) {
    logger.error({ err }, 'po_overdue check gagal (diabaikan)');
    return 0;
  }
}
