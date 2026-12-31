// Surat Jalan Belum Ditagih: every sales note with a rest that no Invoice billed at the end of a day, with the value
// of the rest as the month-end accrual prices it and the cost that left the stock with it. Information; reads only.
import type { Prisma, PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { addDays, daysBetween, startOfBusinessDay } from '../../utils/businessDate';
import { accrualScope, monthOf, type AccrualScope } from '../accrual/accrualMonths';
import { openDeliveryQuantities, type OpenLine } from '../deliveryBillingSync';
import { deliveryDays } from '../deliveryDays';
import { priceDeliveryLines, type DeliveryPriceProblem, type PricedLine } from '../deliveryLinePricing';

type Db = Prisma.TransactionClient | PrismaClient;

/**
 * ACCRUED: a month-end journal holds its revenue at that date. WAITING: the next month end takes it up. OFF: the
 * accrual is not started. BEFORE_START: delivered before the first year it covers. PROBLEM: see `problem`.
 */
export type UnbilledAccrualStatus = 'ACCRUED' | 'WAITING' | 'OFF' | 'BEFORE_START' | 'PROBLEM';

export interface UnbilledLine {
  deliveryOrderItemId: string;
  itemName: string;
  unit: string;
  open: number;
  priceSource: PricedLine['priceSource'];
  net: number;
  cost: number;
}

export interface UnbilledDelivery {
  id: string;
  doNumber: string;
  deliveryDay: string;
  customerName: string;
  ageDays: number;
  lines: UnbilledLine[];
  /** Before VAT; lines without a price count as 0. */
  net: number;
  cost: number;
  problem: DeliveryPriceProblem | null;
  accrual: UnbilledAccrualStatus;
  /** YYYY-MM of the journal when `accrual` is ACCRUED. */
  accruedMonth: string | null;
}

export interface UnbilledDeliveries {
  asOf: string;
  rows: UnbilledDelivery[];
  totals: { count: number; net: number; cost: number };
}

const NOTE_SELECT = {
  id: true, doNumber: true, customer: { select: { name: true } },
  items: { select: { id: true, itemName: true, unit: true, stockMovement: { select: { valueDelta: true } } } },
} satisfies Prisma.DeliveryOrderSelect;
type Note = Prisma.DeliveryOrderGetPayload<{ select: typeof NOTE_SELECT }>;

const sum = (values: readonly number[]): number => values.reduce((total, v) => total.plus(v), new Decimal(0)).toNumber();

/** Active notes that may have had a rest then: open now, or closed by a document dated after `after`. */
function mayBeOpen(after: Date, day: string): Prisma.DeliveryOrderWhereInput {
  return {
    status: 'Submitted', noteType: 'SALES',
    OR: [
      { billingStatus: { in: ['Unbilled', 'Partial'] } },
      { items: { some: { invoiceItems: { some: { salesInvoice: { status: { not: 'Cancelled' }, date: { gte: after } } } } } } },
      { items: { some: { returnItems: { some: { salesReturn: { status: { not: 'Cancelled' }, date: { gte: after } } } } } } },
      { restClosures: { some: { closedDay: { gt: new Date(`${day}T00:00:00.000Z`) } } } },
    ],
  };
}

/** Note id -> the latest month whose accrual is in force at that moment (its reversal is dated later). */
async function accruedMonths(db: Db, noteIds: readonly string[], after: Date): Promise<Map<string, string>> {
  const pairs = await db.deliveryAccrual.findMany({
    where: {
      deliveryOrderId: { in: [...noteIds] }, status: 'Active', accrualJournal: { date: { lt: after } }, reversalJournal: { date: { gte: after } },
    },
    select: { deliveryOrderId: true, month: true }, orderBy: { month: 'asc' },
  });
  return new Map(pairs.map((p) => [p.deliveryOrderId, monthOf(p.month.toISOString())]));
}

function accrualStatus(scope: AccrualScope | null, deliveryDay: string, month: string | null, problem: DeliveryPriceProblem | null): UnbilledAccrualStatus {
  if (month) return 'ACCRUED';
  if (!scope) return 'OFF';
  if (deliveryDay < scope.notesFrom) return 'BEFORE_START';
  return problem ? 'PROBLEM' : 'WAITING';
}

/** The lines of one note that are open, with the part of the stock-out's value that belongs to the rest. */
function lineRows(note: Note, open: ReadonlyMap<string, OpenLine>, priced: ReadonlyMap<string, PricedLine>): UnbilledLine[] {
  return note.items.flatMap((item): UnbilledLine[] => {
    const [rest, price] = [open.get(item.id), priced.get(item.id)];
    if (!rest || !price) return [];
    const value = new Decimal(item.stockMovement?.valueDelta?.toString() ?? 0).negated();
    return [{
      deliveryOrderItemId: item.id, itemName: item.itemName, unit: item.unit, open: rest.open.toNumber(), priceSource: price.priceSource,
      net: price.netAmount.toNumber(), cost: value.times(rest.open).div(rest.quantity).toDecimalPlaces(2).toNumber(),
    }];
  });
}

/** At the end of `day` (YYYY-MM-DD), by the dates of the documents; oldest delivery first. */
export async function unbilledDeliveries(db: Db, day: string): Promise<UnbilledDeliveries> {
  const tx = db as Prisma.TransactionClient;
  const after = startOfBusinessDay(addDays(day, 1));
  const notes = await db.deliveryOrder.findMany({ where: mayBeOpen(after, day), select: NOTE_SELECT });
  const days = await deliveryDays(db, notes.map((n) => n.id));
  const delivered = notes.filter((n) => days.get(n.id)! <= day);
  const openLines = (await openDeliveryQuantities(tx, delivered.map((n) => n.id), day)).filter((l) => l.open.gt(0));
  const open = new Map(openLines.map((l) => [l.deliveryOrderItemId, l]));
  const prices = await priceDeliveryLines(tx, openLines.map((l) => ({ deliveryOrderItemId: l.deliveryOrderItemId, quantity: l.open })), { upTo: day });
  const priced = new Map(prices.map((p) => [p.deliveryOrderItemId, p]));
  const [scope, months] = [await accrualScope(tx), await accruedMonths(db, delivered.map((n) => n.id), after)];

  const rows = delivered.flatMap((note): UnbilledDelivery[] => {
    const lines = lineRows(note, open, priced);
    if (lines.length === 0) return [];
    const deliveryDay = days.get(note.id)!;
    const problem = lines.map((l) => priced.get(l.deliveryOrderItemId)?.problem).find(Boolean) ?? null;
    const accruedMonth = months.get(note.id) ?? null;
    return [{
      id: note.id, doNumber: note.doNumber, deliveryDay, customerName: note.customer.name, ageDays: daysBetween(deliveryDay, day), lines,
      net: sum(lines.map((l) => l.net)), cost: sum(lines.map((l) => l.cost)), problem, accrual: accrualStatus(scope, deliveryDay, accruedMonth, problem), accruedMonth,
    }];
  }).sort((a, b) => a.deliveryDay.localeCompare(b.deliveryDay) || a.doNumber.localeCompare(b.doNumber));
  return { asOf: day, rows, totals: { count: rows.length, net: sum(rows.map((r) => r.net)), cost: sum(rows.map((r) => r.cost)) } };
}
