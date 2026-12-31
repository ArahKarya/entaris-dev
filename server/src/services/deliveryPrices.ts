// Prices of delivery note lines, for the month-end accrual and the Invoice prefill (rule 13; plan section 1.4).
import type { Prisma, VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { isBillableNote, type NoteType } from './deliveryCost';
import { deliveryDays } from './deliveryDays';
import { assertPriceAboveZero, DO_PRICE_NOT_ALLOWED, storedDecimal } from './deliveryOrderRules';
import { refreshDeliveryAccrualInTx } from './revenueAccrual';
import { pendingLane } from './step12Pending';
import { resolveLineVat } from './vat/lineRate';
import { loadVatSettings, regimeOf } from './vat/regime';

type Tx = Prisma.TransactionClient;

/** Error code (400): a price below 0, a discount outside 0-100, or a line of another note. */
export const DO_PRICE_INVALID = 'DO_PRICE_INVALID';

export interface NotePriceInput {
  deliveryOrderItemId: string;
  /** null clears the price. */
  price: Decimal.Value | null;
  discountPct?: Decimal.Value | null;
  taxPct?: Decimal.Value | null;
}

export interface PriceableLine {
  deliveryOrderItemId: string;
  /** The part of the line to price, usually its open rest. */
  quantity: Decimal;
}

export type DeliveryPriceProblem = 'DO_PRICE_MISSING' | 'DO_VAT_MISSING';

export interface PricedLine extends PriceableLine {
  /** null: no price found; never guessed. */
  priceSource: 'SALES_ORDER' | 'NOTE' | null;
  problem: DeliveryPriceProblem | null;
  price: Decimal | null;
  /** Revenue after the line discount and its share of the order's header discount and charges. */
  netAmount: Decimal;
  /** VAT is on the amount before the header discount, as on the Invoice. */
  vatBase: Decimal;
  vatPct: Decimal;
  vatAmount: Decimal;
  vatStatus: VatStatus | null;
  revenueAccountId: string | null;
}

const same = (a: Prisma.Decimal | null, b: Decimal | null): boolean => (a === null || b === null ? a === b : new Decimal(a.toString()).eq(b));
const orNull = (v: Decimal.Value | null | undefined): Decimal | null => (v === undefined || v === null ? null : storedDecimal(v));

/** The prices a line stores, rounded as they are stored; without a price there is no discount and no rate. */
function storedPrice(input: NotePriceInput): { price: Decimal | null; discount: Decimal | null; taxPct: Decimal | null } {
  const price = orNull(input.price);
  if (price === null) return { price: null, discount: null, taxPct: null };
  const discount = orNull(input.discountPct);
  if (price.isNegative() || discount?.isNegative() || discount?.gt(100)) {
    throw new BusinessError('Harga tidak boleh negatif dan diskon harus 0 sampai 100%.', DO_PRICE_INVALID);
  }
  return { price, discount, taxPct: orNull(input.taxPct) };
}

/**
 * Saves the prices typed on a note without a Sales Order, with who and when, and brings the accrual of the
 * note in line. A line that belongs to a Sales Order takes its price from there and is refused. A value that
 * did not change keeps its first author. Lines left out stay as they are, and so does a line sent without a
 * price that has none: null clears a price, it is not one (a caller may send back the lines it read).
 */
export async function setNotePricesInTx(tx: Tx, noteId: string, sent: readonly NotePriceInput[], actorId: string): Promise<void> {
  if (sent.length === 0) return;
  await tx.$queryRaw`SELECT id FROM delivery_orders WHERE id = ${noteId} FOR UPDATE`;
  const note = await tx.deliveryOrder.findUnique({
    where: { id: noteId },
    select: { status: true, noteType: true, items: { include: { inventoryItem: { select: { vatStatus: true } } } } },
  });
  if (!note) throw new BusinessError('Surat Jalan tidak ditemukan.');
  const byId = new Map(note.items.map((l) => [l.id, l]));
  const lines = sent.filter((input) => {
    const line = byId.get(input.deliveryOrderItemId);
    return !line || line.price !== null || [input.price, input.discountPct, input.taxPct].some((v) => v !== null && v !== undefined);
  });
  if (lines.length === 0) return;
  if (note.status !== 'Submitted') throw new BusinessError('Harga hanya bisa diisi pada Surat Jalan yang sudah diposting.', DO_PRICE_NOT_ALLOWED);
  if (!isBillableNote(note.noteType as NoteType)) throw new BusinessError('Harga hanya diisi pada Surat Jalan penjualan.', DO_PRICE_NOT_ALLOWED);

  const day = (await deliveryDays(tx, [noteId])).get(noteId)!;
  const settings = await loadVatSettings(tx);
  let changed = false;
  for (const input of lines) {
    const line = byId.get(input.deliveryOrderItemId);
    if (!line) throw new BusinessError('Baris bukan milik Surat Jalan ini.', DO_PRICE_INVALID);
    if (line.salesOrderItemId) throw new BusinessError(`Harga '${line.itemName}' mengikuti Sales Order. Ubah harganya di Sales Order.`, DO_PRICE_NOT_ALLOWED);
    const next = storedPrice(input);
    assertPriceAboveZero({ itemName: line.itemName, inventoryItemId: line.inventoryItemId, price: next.price, priceDiscount: next.discount });
    if (next.taxPct !== null) {
      resolveLineVat({
        sentPct: next.taxPct, itemStatus: line.inventoryItem?.vatStatus ?? null, regime: regimeOf(settings, day), defaultPct: settings.defaultVatPct,
      });
    }
    if (same(line.price, next.price) && same(line.priceDiscount, next.discount) && same(line.priceTaxPct, next.taxPct)) continue;
    changed = true;
    await tx.deliveryOrderItem.update({
      where: { id: line.id },
      data: {
        price: next.price?.toFixed(2) ?? null, priceDiscount: next.discount?.toFixed(2) ?? null, priceTaxPct: next.taxPct?.toFixed(2) ?? null,
        priceSetBy: next.price === null ? null : actorId, priceSetAt: next.price === null ? null : new Date(),
      },
    });
  }
  if (changed) await refreshDeliveryAccrualInTx(tx, [noteId], { fromDay: day, byPerson: true, actorId });
}

/** The first match per line: the Sales Order line with its header share, then the price typed on the note. */
export async function priceDeliveryLines(_db: Tx, _lines: readonly PriceableLine[]): Promise<PricedLine[]> {
  return pendingLane('priceDeliveryLines', 'L6');
}
