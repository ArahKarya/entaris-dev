// Prices of delivery note lines (rule 13; plan section 1.4): one function for the month-end accrual, the VAT of
// a rest that is not charged and the Invoice prefill, so they never differ.
import type { Prisma, VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { businessDay } from '../utils/periodGuard';
import { deliveryDays } from './deliveryDays';
import { lineAmount } from './salesDocTotals';
import { headerShare, loadOrderBilling, type OrderBilling } from './salesOrderBilling';
import { mappedAccount } from './systemAccounts';
import { resolveLineVat, VAT_DEFAULT_NOT_SET, type LineVat } from './vat/lineRate';
import { loadVatSettings, regimeOf, type VatRegime, type VatSettings } from './vat/regime';

type Tx = Prisma.TransactionClient;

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

const ZERO = new Decimal(0);
const HUNDRED = 100;
const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());

const LINE_SELECT = {
  id: true, deliveryOrderId: true, price: true, priceDiscount: true, priceTaxPct: true,
  inventoryItem: { select: { vatStatus: true } }, deliveryOrder: { select: { customer: { select: { isWapu: true } } } },
  salesOrderItem: {
    select: {
      rate: true, discount: true, taxPct: true, vatStatus: true, salesOrderId: true,
      salesOrder: { select: { date: true, taxPct: true } },
    },
  },
} satisfies Prisma.DeliveryOrderItemSelect;
type NoteLine = Prisma.DeliveryOrderItemGetPayload<{ select: typeof LINE_SELECT }>;

/** The price of a line: its Sales Order line first, then the one typed on the note. */
interface FoundPrice {
  source: 'SALES_ORDER' | 'NOTE';
  price: Decimal;
  discount: Decimal;
  vatPct: Decimal | null;
  vatStatus: VatStatus | null;
  headerPct: Decimal | null;
  /** Day of the Sales Order. */
  orderedOn: string | null;
}

function findPrice(line: NoteLine): FoundPrice | null {
  const ordered = line.salesOrderItem;
  if (ordered) {
    return {
      source: 'SALES_ORDER', price: dec(ordered.rate), discount: dec(ordered.discount),
      vatPct: ordered.taxPct && dec(ordered.taxPct), vatStatus: ordered.vatStatus, headerPct: dec(ordered.salesOrder.taxPct),
      orderedOn: businessDay(ordered.salesOrder.date),
    };
  }
  if (line.price === null) return null;
  return {
    source: 'NOTE', price: dec(line.price), discount: line.priceDiscount ? dec(line.priceDiscount) : ZERO,
    vatPct: line.priceTaxPct && dec(line.priceTaxPct), vatStatus: null, headerPct: null, orderedOn: null,
  };
}

interface VatContext {
  regime: VatRegime;
  settings: VatSettings;
}

/**
 * The rate agreed on the source at a PKP company: the line's own (0 is one), else that of the whole order. An
 * order rate of 0 is no answer, it is also what an order without one holds; nor is the 0 of an order made
 * while the company was not PKP.
 */
function agreedPct({ vatPct, headerPct, orderedOn }: FoundPrice, settings: VatSettings): Decimal | null {
  const forced = vatPct?.isZero() && orderedOn !== null && regimeOf(settings, orderedOn) === 'NON_PKP';
  if (vatPct && !forced) return vatPct;
  return headerPct?.gt(0) ? headerPct : null;
}

/**
 * The rate the Invoice gives the line (services/vat/salesLineVat.ts): the agreed one, 0 for a Customer that
 * collects the VAT itself (WAPU), else that of the item. null: a PKP company, and nothing says whether the
 * line is taxed.
 */
function vatOf(found: FoundPrice, { inventoryItem, deliveryOrder }: NoteLine, { regime, settings }: VatContext): LineVat | null {
  const itemStatus = inventoryItem?.vatStatus ?? null;
  const base = { sourceStatus: found.vatStatus, itemStatus, regime, defaultPct: settings.defaultVatPct };
  if (regime !== 'PKP') return resolveLineVat({ ...base, sourcePct: found.vatPct, headerPct: found.headerPct });
  const sourcePct = agreedPct(found, settings);
  if (sourcePct === null && deliveryOrder.customer.isWapu) return resolveLineVat({ ...base, sentPct: 0 });
  if (sourcePct === null && itemStatus === null && found.vatStatus === null) return null;
  try {
    return resolveLineVat({ ...base, sourcePct });
  } catch (error) {
    if (error instanceof BusinessError && error.code === VAT_DEFAULT_NOT_SET) return null;
    throw error;
  }
}

/** Splits `total` over `weights` by running totals, so the cents add up; nothing without weight. */
export function spread(total: Decimal, weights: readonly Decimal[]): Decimal[] {
  const all = weights.reduce((sum, w) => sum.plus(w), ZERO);
  if (all.isZero()) return weights.map(() => ZERO);
  const upTo = (n: number) => total.times(weights.slice(0, n).reduce((sum, w) => sum.plus(w), ZERO)).div(all).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return weights.map((_, i) => upTo(i + 1).minus(upTo(i)));
}

function unpriced(line: PriceableLine, problem: DeliveryPriceProblem, found: FoundPrice | null): PricedLine {
  return {
    deliveryOrderItemId: line.deliveryOrderItemId, quantity: line.quantity, priceSource: found?.source ?? null, problem, price: found?.price ?? null,
    netAmount: ZERO, vatBase: ZERO, vatPct: ZERO, vatAmount: ZERO, vatStatus: null, revenueAccountId: null,
  };
}

/**
 * Per line its part of the header discount and charges of its Sales Order, by the value this note delivers of
 * it, after what earlier Invoices of the order billed and took (billingShareOf, the Invoice prefill).
 */
function headerParts(lines: readonly { stored: NoteLine; amount: Decimal }[], orders: ReadonlyMap<string, OrderBilling>): Decimal[] {
  const parts = new Map<number, Decimal>();
  for (const orderId of new Set(lines.flatMap((l) => l.stored.salesOrderItem?.salesOrderId ?? []))) {
    const own = lines.flatMap((l, index) => (l.stored.salesOrderItem?.salesOrderId === orderId ? [{ index, amount: l.amount }] : []));
    const order = orders.get(orderId)!;
    const amount = own.reduce((sum, l) => sum.plus(l.amount), ZERO);
    const charges = headerShare(order.biayaLain, order.subtotal, order.billedAmount, amount, order.billedBiayaLain);
    const discount = headerShare(order.potongan, order.subtotal, order.billedAmount, amount, order.billedPotongan);
    spread(charges.minus(discount), own.map((l) => l.amount)).forEach((part, i) => parts.set(own[i].index, part));
  }
  return lines.map((_, i) => parts.get(i) ?? ZERO);
}

/** Prices the lines of one note; VAT and header parts are rounded per note, as on the Invoice of the note. */
function priceNote(
  lines: readonly { input: PriceableLine; stored: NoteLine }[], ctx: VatContext & { orders: ReadonlyMap<string, OrderBilling>; revenueAccountId: string },
): PricedLine[] {
  const found = lines.map(({ input, stored }) => {
    const price = findPrice(stored);
    const vat = price && vatOf(price, stored, ctx);
    const amount = price ? lineAmount(input.quantity, price.price, price.discount) : ZERO;
    return { stored, price, vat, amount };
  });
  const header = headerParts(found, ctx.orders);
  const taxed = found.map((l) => l.amount.times(l.vat?.pct ?? 0));
  const vatAmounts = spread(taxed.reduce((sum, t) => sum.plus(t), ZERO).div(HUNDRED).toDecimalPlaces(2, Decimal.ROUND_HALF_UP), taxed);
  return lines.map(({ input }, i) => {
    const { price, vat, amount } = found[i];
    if (!price) return unpriced(input, 'DO_PRICE_MISSING', null);
    if (!vat) return unpriced(input, 'DO_VAT_MISSING', price);
    return {
      deliveryOrderItemId: input.deliveryOrderItemId, quantity: input.quantity, priceSource: price.source, problem: null, price: price.price,
      netAmount: amount.plus(header[i]), vatBase: amount, vatPct: vat.pct, vatAmount: vatAmounts[i], vatStatus: vat.status, revenueAccountId: ctx.revenueAccountId,
    };
  });
}

/**
 * The lines in the order given, each with its first match: the Sales Order line with its header share, then the
 * price typed on the note. The VAT status of the company is taken on the delivery day. `upTo` (YYYY-MM-DD): the
 * last day of the Invoices that count as earlier ones of an order; all of them when left out.
 */
export async function priceDeliveryLines(db: Tx, lines: readonly PriceableLine[], { upTo }: { upTo?: string } = {}): Promise<PricedLine[]> {
  if (lines.length === 0) return [];
  const stored = new Map((await db.deliveryOrderItem.findMany({
    where: { id: { in: lines.map((l) => l.deliveryOrderItemId) } }, select: LINE_SELECT,
  })).map((l) => [l.id, l]));
  const noteIds = [...new Set([...stored.values()].map((l) => l.deliveryOrderId))];
  const [days, settings, sales] = [await deliveryDays(db, noteIds), await loadVatSettings(db), await mappedAccount(db, 'SALES')];
  const orders = await loadOrderBilling(db, [...stored.values()].map((l) => l.salesOrderItem?.salesOrderId ?? null), upTo);
  const priced = new Map(noteIds.flatMap((noteId) => {
    const own = lines.flatMap((input) => {
      const line = stored.get(input.deliveryOrderItemId);
      return line?.deliveryOrderId === noteId ? [{ input, stored: line }] : [];
    });
    return priceNote(own, { regime: regimeOf(settings, days.get(noteId)!), settings, orders, revenueAccountId: sales.id })
      .map((line) => [line.deliveryOrderItemId, line] as const);
  }));
  return lines.map((line) => {
    const result = priced.get(line.deliveryOrderItemId);
    if (!result) throw new BusinessError('Baris Surat Jalan tidak ditemukan.');
    return result;
  });
}
