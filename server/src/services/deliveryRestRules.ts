// What may be closed of a delivery note and reopened, and on which day (rule 28; plan section 1.3 point 4).
// Reads only: the close and the reopening run it under the lock of the note, the approval queue without.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { businessToday } from '../utils/businessDate';
import { assertPeriodOpen } from '../utils/periodGuard';
import type { CloseRestInput, ReopenRestInput, RestCloseKind } from './deliveryClose';
import { deliveryDays } from './deliveryDays';
import { priceDeliveryLines, type PricedLine } from './deliveryLinePricing';
import { assertBillable, openQuantity } from './deliveryOrderBilling';
import { loadVatSettings, regimeOf } from './vat/regime';

type Tx = Prisma.TransactionClient;

/** Closing and reopening both need a written reason. */
export const REST_REASON_MIN = 10;
/** Error code (400): the reason is shorter than REST_REASON_MIN. */
export const DO_REST_REASON_REQUIRED = 'DO_REST_REASON_REQUIRED';
/** Error code (400): nothing of the note is left to close, or less than asked. */
export const DO_REST_NOTHING_OPEN = 'DO_REST_NOTHING_OPEN';
/** Error code (400): the day is before the delivery, the closing or the last reopening, or after today. */
export const DO_REST_DATE_RANGE = 'DO_REST_DATE_RANGE';
/** Error code (400): the closing is already reopened. */
export const DO_REST_REOPENED = 'DO_REST_REOPENED';

const ZERO = new Decimal(0);
const dayOf = (date: Date): string => date.toISOString().slice(0, 10);

const NOTE_INCLUDE = {
  customer: { select: { name: true } },
  items: { orderBy: { id: 'asc' } },
  restClosures: { orderBy: { no: 'asc' }, include: { lines: true, vatJournal: { include: { items: true } } } },
} satisfies Prisma.DeliveryOrderInclude;
export type RestNote = Prisma.DeliveryOrderGetPayload<{ include: typeof NOTE_INCLUDE }>;
export type RestClosure = RestNote['restClosures'][number];

/** One line of the rest to close, priced as the month-end accrual prices it. */
export interface RestLine extends PricedLine {
  itemName: string;
  unit: string;
}

export interface RestClosePlan {
  note: RestNote;
  kind: RestCloseKind;
  reason: string;
  day: string;
  lines: RestLine[];
  /** VAT that stays due; 0 for SHORT. */
  vat: Decimal;
}

export interface RestValue {
  net: Decimal;
  /** VAT of the rest as the Invoice would charge it, also when none stays due (SHORT). */
  vat: Decimal;
  total: Decimal;
}

/** What a closing gives up: the value of the rest plus its VAT. The approval amount and the AIRA summary both show it. */
export function restValue(lines: readonly Pick<PricedLine, 'netAmount' | 'vatAmount'>[]): RestValue {
  const net = lines.reduce((sum, l) => sum.plus(l.netAmount), ZERO);
  const vat = lines.reduce((sum, l) => sum.plus(l.vatAmount), ZERO);
  return { net, vat, total: net.plus(vat) };
}

export interface RestReopenPlan {
  note: RestNote;
  closure: RestClosure;
  reason: string;
  day: string;
}

function assertReason(reason: string): string {
  const text = reason.trim();
  if (text.length < REST_REASON_MIN) throw new BusinessError(`Alasan wajib diisi, minimal ${REST_REASON_MIN} karakter.`, DO_REST_REASON_REQUIRED);
  return text;
}

async function loadNote(tx: Tx, noteId: string): Promise<RestNote> {
  const note = await tx.deliveryOrder.findUnique({ where: { id: noteId }, include: NOTE_INCLUDE });
  if (!note) throw new BusinessError('Surat Jalan tidak ditemukan.');
  if (note.status !== 'Submitted') throw new BusinessError(`Surat Jalan ${note.doNumber} belum diposting atau sudah dibatalkan.`, DO_REST_NOTHING_OPEN);
  return note;
}

/** The day must be open even for a closing without a journal: it changes what later months accrue. */
async function assertDay(tx: Tx, day: string, from: string, tooEarly: (day: string, from: string) => string): Promise<void> {
  const today = businessToday();
  if (day > today) throw new BusinessError(`Tanggal ${day} melewati hari ini (${today}).`, DO_REST_DATE_RANGE);
  if (day < from) throw new BusinessError(tooEarly(day, from), DO_REST_DATE_RANGE);
  await assertPeriodOpen(tx, { date: new Date(day) }, 'Surat Jalan');
}

function linesToClose(note: RestNote, asked: CloseRestInput['lines']): { deliveryOrderItemId: string; quantity: Decimal }[] {
  const open = new Map(note.items.map((l) => [l.id, openQuantity(l)]));
  if (!asked) return note.items.flatMap((l) => (open.get(l.id)!.gt(0) ? [{ deliveryOrderItemId: l.id, quantity: open.get(l.id)! }] : []));
  if (new Set(asked.map((l) => l.deliveryOrderItemId)).size !== asked.length) throw new BusinessError('Satu baris Surat Jalan ditutup dua kali di permintaan ini.', DO_REST_NOTHING_OPEN);
  return asked.map((line) => {
    const item = note.items.find((l) => l.id === line.deliveryOrderItemId);
    if (!item) throw new BusinessError('Baris bukan milik Surat Jalan ini.', DO_REST_NOTHING_OPEN);
    const quantity = new Decimal(line.quantity).toDecimalPlaces(3);
    const rest = Decimal.max(open.get(item.id)!, 0);
    if (quantity.lte(0) || quantity.gt(rest)) {
      throw new BusinessError(`Sisa "${item.itemName}" di Surat Jalan ${note.doNumber} hanya ${rest.toString()} ${item.unit}, tidak bisa ditutup ${quantity.toString()}.`, DO_REST_NOTHING_OPEN);
    }
    return { deliveryOrderItemId: item.id, quantity };
  });
}

const PRICE_MESSAGES = {
  DO_PRICE_MISSING: (n: string) => `Harga Surat Jalan ${n} belum diisi, jadi PPN sisanya belum bisa dihitung. Isi harganya dulu.`,
  DO_VAT_MISSING: (n: string) => `Tarif PPN Surat Jalan ${n} belum jelas. Isi status PPN barangnya atau tarif di Surat Jalan itu.`,
} as const;

/**
 * VAT of the rest, which stays due when it was received and is not charged: what the accrual booked, also while the
 * tax status is not answered yet. A company without VAT needs no price.
 */
async function restVat(tx: Tx, note: RestNote, kind: RestCloseKind, lines: readonly RestLine[], deliveryDay: string): Promise<Decimal> {
  if (kind === 'SHORT' || regimeOf(await loadVatSettings(tx), deliveryDay) === 'NON_PKP') return ZERO;
  const problem = lines.find((l) => l.problem)?.problem;
  if (problem) throw new BusinessError(PRICE_MESSAGES[problem](note.doNumber), problem);
  return lines.reduce((sum, l) => sum.plus(l.vatAmount), ZERO);
}

/** Checks a closing and prices what it closes. */
export async function planRestClose(tx: Tx, input: CloseRestInput): Promise<RestClosePlan> {
  const reason = assertReason(input.reason);
  const note = await loadNote(tx, input.deliveryOrderId);
  assertBillable(note);
  const quantities = linesToClose(note, input.lines);
  if (quantities.length === 0) throw new BusinessError(`Surat Jalan ${note.doNumber} tidak punya sisa yang belum ditagih.`, DO_REST_NOTHING_OPEN);

  const deliveryDay = (await deliveryDays(tx, [note.id])).get(note.id)!;
  const reopened = note.restClosures.flatMap((c) => (c.reopenedDay ? [dayOf(c.reopenedDay)] : [])).sort().at(-1);
  await assertDay(tx, input.day, deliveryDay, (day, from) => `Tanggal ${day} sebelum barang dikirim (${from}).`);
  if (reopened && input.day < reopened) throw new BusinessError(`Tanggal ${input.day} sebelum sisa ini terakhir dibuka kembali (${reopened}).`, DO_REST_DATE_RANGE);

  const items = new Map(note.items.map((l) => [l.id, l]));
  const lines = (await priceDeliveryLines(tx, quantities)).map((l) => {
    const { itemName, unit } = items.get(l.deliveryOrderItemId)!;
    return { ...l, itemName, unit };
  });
  return { note, kind: input.kind, reason, day: input.day, lines, vat: await restVat(tx, note, input.kind, lines, deliveryDay) };
}

/** Checks a reopening. `noteId`: the note the caller holds; the closing must be its own. */
export async function planRestReopen(tx: Tx, noteId: string, input: ReopenRestInput): Promise<RestReopenPlan> {
  const reason = assertReason(input.reason);
  const note = await loadNote(tx, noteId);
  const closure = note.restClosures.find((c) => c.id === input.closureId);
  if (!closure) throw new BusinessError('Penutupan sisa tidak ditemukan di Surat Jalan ini.');
  if (closure.reopenedDay) throw new BusinessError('Sisa ini sudah dibuka kembali.', DO_REST_REOPENED);
  await assertDay(tx, input.day, dayOf(closure.closedDay), (day, from) => `Tanggal ${day} sebelum sisa ini ditutup (${from}).`);
  return { note, closure, reason, day: input.day };
}
