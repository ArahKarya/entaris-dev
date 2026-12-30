// Prices of delivery note lines, for the month-end accrual and the Invoice prefill (rule 13; plan section 1.4).
import type { Prisma, VatStatus } from '@prisma/client';
import type Decimal from 'decimal.js';
import { pendingLane } from './step12Pending';

type Tx = Prisma.TransactionClient;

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

/** Saves the prices typed on a note without a Sales Order, with who and when. */
export async function setNotePricesInTx(_tx: Tx, _noteId: string, _lines: readonly NotePriceInput[], _actorId: string): Promise<void> {
  return pendingLane('setNotePricesInTx', 'L1');
}

/** The first match per line: the Sales Order line with its header share, then the price typed on the note. */
export async function priceDeliveryLines(_db: Tx, _lines: readonly PriceableLine[]): Promise<PricedLine[]> {
  return pendingLane('priceDeliveryLines', 'L6');
}
