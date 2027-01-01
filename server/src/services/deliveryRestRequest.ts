// Closing and reopening the rest of a delivery note from the screen, AIRA or the approval queue
// (DeliveryOrderCloseRemainder, for both). A role without approval.bypass queues it: the queue runs the same
// checks as the closing and stores the lines and the VAT it saw, and the approval closes exactly those lines.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { translateLabel } from '../i18n/translateFields';
import { BusinessError } from '../utils/errors';
import { businessToday } from '../utils/businessDate';
import type { Language } from '../utils/language';
import type { ApprovalComparison } from './approvalEditRequests';
import { closeDeliveryRestInTx, reopenDeliveryRestInTx, REST_CLOSE_KINDS, type RestCloseKind, type RestClosureResult } from './deliveryClose';
import { planRestClose, planRestReopen, REST_REASON_MIN, restValue } from './deliveryRestRules';

type Tx = Prisma.TransactionClient;
type Client = typeof import('../lib/prisma').prisma;

/** Error code (400): the VAT of the rest is no longer what the approver was shown. */
export const DO_REST_AMOUNT_CHANGED = 'DO_REST_AMOUNT_CHANGED';

const REASON_MAX = 500;
const reason = z.string({ message: `Alasan wajib diisi, minimal ${REST_REASON_MIN} karakter.` }).trim()
  .min(REST_REASON_MIN, `Alasan wajib diisi, minimal ${REST_REASON_MIN} karakter.`).max(REASON_MAX, `Alasan maksimal ${REASON_MAX} karakter.`);
/** Left out: today, or the day of the approval. */
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal harus berformat YYYY-MM-DD.').optional();

/** POST /delivery-orders/:id/close-remainder. Without `lines` the whole rest is closed. */
export const CloseDeliveryRestSchema = z.object({
  kind: z.enum(REST_CLOSE_KINDS, { message: 'Pilih jenis penutupan: kurang diterima atau tidak ditagih.' }),
  reason,
  date,
  lines: z.array(z.object({
    deliveryOrderItemId: z.string().uuid('Baris Surat Jalan tidak valid.'),
    quantity: z.coerce.number().positive('Jumlah harus lebih dari 0.'),
  })).min(1, 'Minimal satu item.').optional(),
});
/** POST /delivery-orders/:id/reopen-remainder. */
export const ReopenDeliveryRestSchema = z.object({ closureId: z.string().uuid('Penutupan sisa tidak valid.'), reason, date });

export type RestAction = 'close' | 'reopen';
/** `action` is put there by the route, never read from the body. */
export type RestRequest =
  | ({ action: 'close' } & z.infer<typeof CloseDeliveryRestSchema>)
  | ({ action: 'reopen' } & z.infer<typeof ReopenDeliveryRestSchema>);

const StoredRequestSchema = z.discriminatedUnion('action', [
  CloseDeliveryRestSchema.extend({ action: z.literal('close'), expectedVat: z.string() }),
  ReopenDeliveryRestSchema.extend({ action: z.literal('reopen') }),
]);

/** Closes or reopens at once. `noteId` must own the closing that is reopened. */
export async function runDeliveryRestInTx(tx: Tx, noteId: string, request: RestRequest, actorId: string): Promise<RestClosureResult> {
  const day = request.date ?? businessToday();
  if (request.action === 'close') {
    return closeDeliveryRestInTx(tx, { deliveryOrderId: noteId, kind: request.kind, reason: request.reason, day, lines: request.lines }, actorId);
  }
  await planRestReopen(tx, noteId, { closureId: request.closureId, reason: request.reason, day });
  return reopenDeliveryRestInTx(tx, { closureId: request.closureId, reason: request.reason, day }, actorId);
}

export interface DeliveryRestBefore {
  kind: 'DeliveryOrderCloseRemainder';
  action: RestAction;
  doNumber: string;
  customerName: string;
  closeKind: RestCloseKind;
  /** The VAT journal posted now, or the one a reopening takes back. */
  vat: string;
  /** Of a closing (restValue): the value of the rest, its VAT and both. Missing on requests stored before 5.0.0 D2. */
  net?: string;
  restVat?: string;
  total?: string;
  lines: { itemName: string; unit: string; quantity: string }[];
  /** Of a reopening: the day it was closed. */
  closedDay: string | null;
}

interface Prepared {
  number: string;
  before: DeliveryRestBefore;
  amount: number;
  summary: string;
  stored: Record<string, unknown>;
}

async function prepareClose(tx: Tx, noteId: string, request: Extract<RestRequest, { action: 'close' }>, day: string): Promise<Prepared> {
  const { note, lines, vat, kind } = await planRestClose(tx, { deliveryOrderId: noteId, kind: request.kind, reason: request.reason, day, lines: request.lines });
  const value = restValue(lines);
  return {
    number: note.doNumber, amount: value.total.toNumber(), summary: 'tutup sisa',
    before: {
      kind: 'DeliveryOrderCloseRemainder', action: 'close', doNumber: note.doNumber, customerName: note.customer.name, closeKind: kind, vat: vat.toFixed(2), closedDay: null,
      net: value.net.toFixed(2), restVat: value.vat.toFixed(2), total: value.total.toFixed(2),
      lines: lines.map((l) => ({ itemName: l.itemName, unit: l.unit, quantity: l.quantity.toString() })),
    },
    stored: { action: 'close', expectedVat: vat.toFixed(2), lines: lines.map((l) => ({ deliveryOrderItemId: l.deliveryOrderItemId, quantity: l.quantity.toNumber() })) },
  };
}

async function prepareReopen(tx: Tx, noteId: string, request: Extract<RestRequest, { action: 'reopen' }>, day: string): Promise<Prepared> {
  const { note, closure } = await planRestReopen(tx, noteId, { closureId: request.closureId, reason: request.reason, day });
  const items = new Map(note.items.map((l) => [l.id, l]));
  const vat = (closure.vatJournal?.items ?? []).reduce((sum, l) => sum.plus(l.debit.toString()), new Decimal(0));
  return {
    number: note.doNumber, amount: vat.toNumber(), summary: 'buka kembali sisa',
    before: {
      kind: 'DeliveryOrderCloseRemainder', action: 'reopen', doNumber: note.doNumber, customerName: note.customer.name,
      closeKind: closure.kind as RestCloseKind, vat: vat.toFixed(2), closedDay: closure.closedDay.toISOString().slice(0, 10),
      lines: closure.lines.map((l) => ({ itemName: items.get(l.deliveryOrderItemId)!.itemName, unit: items.get(l.deliveryOrderItemId)!.unit, quantity: l.quantity.toString() })),
    },
    stored: { action: 'reopen' },
  };
}

/** Checks the request as the closing would and returns what the queue stores (approvalEditRequests.queueEditApproval). */
export async function prepareDeliveryRestApproval(db: Client, noteId: string, request: RestRequest): Promise<Prepared> {
  const day = request.date ?? businessToday();
  return db.$transaction((tx) => (request.action === 'close' ? prepareClose(tx, noteId, request, day) : prepareReopen(tx, noteId, request, day)));
}

/** Runs an approved request on the lines it stored; a rest or VAT that changed since is refused and the request stays Pending. */
export async function executeDeliveryRestRequest(tx: Tx, noteId: string, body: unknown, creatorId: string): Promise<{ id: string; number: string }> {
  const parsed = StoredRequestSchema.safeParse(body);
  if (!parsed.success) throw new BusinessError(`Pengajuan tutup sisa Surat Jalan tidak valid: ${parsed.error.issues[0]?.message}`);
  const request = parsed.data;
  const { closureId } = await runDeliveryRestInTx(tx, noteId, request, creatorId);
  const closure = await tx.deliveryRestClosure.findUniqueOrThrow({
    where: { id: closureId }, select: { deliveryOrder: { select: { id: true, doNumber: true } }, vatJournal: { select: { items: { select: { debit: true } } } } },
  });
  if (request.action === 'close') {
    const vat = (closure.vatJournal?.items ?? []).reduce((sum, l) => sum.plus(l.debit.toString()), new Decimal(0));
    if (!vat.eq(request.expectedVat)) {
      throw new BusinessError(`PPN sisa Surat Jalan ${closure.deliveryOrder.doNumber} sekarang Rp ${vat.toFixed(2)}, bukan Rp ${request.expectedVat} seperti saat diajukan. Ajukan ulang.`, DO_REST_AMOUNT_CHANGED);
    }
  }
  return { id: closure.deliveryOrder.id, number: closure.deliveryOrder.doNumber };
}

const KIND_NAMES: Record<RestCloseKind, string> = { SHORT: 'Kurang diterima', NOT_CHARGED: 'Diterima, tidak ditagih' };
/** Stands in for the date of a request that names none. */
const TODAY_ON_APPROVAL = 'hari ini saat disetujui';

/** The value of the rest, its VAT and both: what the closing gives up (restValue). */
function valueRows({ net, restVat, total }: DeliveryRestBefore) {
  const money = (label: string, value: string | undefined) => ({ label, before: Number(value ?? 0), after: Number(value ?? 0), kind: 'currency' as const, changed: false });
  return [money('Nilai sisa', net), money('PPN sisa', restVat), money('Nilai sisa + PPN', total)];
}

export function buildDeliveryRestComparison(before: DeliveryRestBefore, body: Record<string, unknown>, lang: Language | null = null): ApprovalComparison {
  const closing = before.action === 'close';
  const word = (text: string): string => (lang === 'en' ? translateLabel(text) : text);
  const vat = Number(before.vat);
  const text = (label: string, value: string) => ({ label, before: null, after: value, kind: 'text' as const, changed: false });
  return {
    title: closing ? 'Tutup Sisa Surat Jalan' : 'Buka Kembali Sisa Surat Jalan',
    targetNumber: before.doNumber, targetType: 'DeliveryOrder', targetId: null,
    amountLabel: closing ? 'Nilai sisa + PPN yang ditutup' : 'PPN yang dibalik',
    sections: [
      {
        title: 'Ringkasan',
        rows: [
          { label: 'Customer', before: before.customerName, after: before.customerName, kind: 'text', changed: false },
          text('Jenis penutupan', word(KIND_NAMES[before.closeKind])),
          ...(closing && before.total !== undefined ? valueRows(before) : []),
          { label: 'PPN sisa tidak ditagih', before: closing ? 0 : vat, after: closing ? vat : 0, kind: 'currency', changed: vat !== 0 },
          ...(before.closedDay ? [{ label: 'Tanggal penutupan', before: null, after: before.closedDay, kind: 'date' as const, changed: false }] : []),
          { label: 'Tanggal', before: null, after: typeof body.date === 'string' ? body.date : word(TODAY_ON_APPROVAL), kind: 'date', changed: false },
          text('Alasan', String(body.reason ?? '')),
        ],
      },
      {
        title: 'Sisa per barang',
        rows: before.lines.map((l) => ({
          label: `${l.itemName} (${l.unit})`, before: closing ? Number(l.quantity) : 0, after: closing ? 0 : Number(l.quantity), kind: 'number' as const, changed: true,
        })),
      },
    ],
  };
}
