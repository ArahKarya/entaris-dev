// The unbilled rest of delivery notes for the screens, valued as the month-end accrual values it. Reads only.
import type { Prisma, PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessToday } from '../utils/businessDate';
import { openDeliveryQuantities } from './deliveryBillingSync';
import { deliveryDays } from './deliveryDays';
import { priceDeliveryLines, type DeliveryPriceProblem } from './deliveryLinePricing';

type Db = Prisma.TransactionClient | PrismaClient;

export interface RestLineView {
  deliveryOrderItemId: string;
  open: string;
  price: string | null;
  priceSource: 'SALES_ORDER' | 'NOTE' | null;
  net: string;
  vatPct: string;
  vat: string;
  problem: DeliveryPriceProblem | null;
}

export interface RestClosureView {
  id: string;
  no: number;
  kind: string;
  reason: string;
  closedDay: string;
  closedByName: string | null;
  /** VAT journal of the closing; 0 without one. */
  vat: string;
  reopenedDay: string | null;
  reopenedByName: string | null;
  reopenReason: string | null;
  lines: { deliveryOrderItemId: string; quantity: string }[];
}

export interface DeliveryRestView {
  lines: RestLineView[];
  net: string;
  vat: string;
  closures: RestClosureView[];
  accruals: { month: string; net: string; vat: string; accrualNumber: string; reversalNumber: string }[];
}

const sum = (values: readonly { toString(): string }[]): string => values.reduce<Decimal>((total, v) => total.plus(v.toString()), new Decimal(0)).toFixed(2);
const dayOf = (date: Date | null): string | null => date && date.toISOString().slice(0, 10);

/** Open lines of the notes as they are now, priced. A closing dated today counts; nothing can be dated later. */
async function openLines(db: Db, noteIds: readonly string[]) {
  const tx = db as Prisma.TransactionClient;
  const open = (await openDeliveryQuantities(tx, noteIds, businessToday())).filter((l) => l.open.gt(0));
  const priced = await priceDeliveryLines(tx, open.map((l) => ({ deliveryOrderItemId: l.deliveryOrderItemId, quantity: l.open })));
  return priced.map((line, i) => ({ ...line, deliveryOrderId: open[i].deliveryOrderId }));
}

async function closuresOf(db: Db, noteId: string): Promise<RestClosureView[]> {
  const rows = await db.deliveryRestClosure.findMany({
    where: { deliveryOrderId: noteId }, orderBy: { no: 'asc' }, include: { lines: true, vatJournal: { select: { items: { select: { debit: true } } } } },
  });
  const users = await db.user.findMany({ where: { id: { in: rows.flatMap((r) => [r.closedBy, ...(r.reopenedBy ? [r.reopenedBy] : [])]) } }, select: { id: true, fullName: true } });
  const nameOf = (id: string | null) => users.find((u) => u.id === id)?.fullName ?? null;
  return rows.map((r) => ({
    id: r.id, no: r.no, kind: r.kind, reason: r.reason, closedDay: dayOf(r.closedDay)!, closedByName: nameOf(r.closedBy), vat: sum((r.vatJournal?.items ?? []).map((l) => l.debit)),
    reopenedDay: dayOf(r.reopenedDay), reopenedByName: nameOf(r.reopenedBy), reopenReason: r.reopenReason,
    lines: r.lines.map((l) => ({ deliveryOrderItemId: l.deliveryOrderItemId, quantity: l.quantity.toString() })),
  }));
}

export async function readDeliveryRest(db: Db, noteId: string): Promise<DeliveryRestView> {
  const lines = await openLines(db, [noteId]);
  const pairs = await db.deliveryAccrual.findMany({
    where: { deliveryOrderId: noteId, status: 'Active' }, orderBy: [{ month: 'asc' }, { seq: 'asc' }],
    select: { month: true, net: true, vat: true, accrualJournal: { select: { entryNumber: true } }, reversalJournal: { select: { entryNumber: true } } },
  });
  return {
    lines: lines.map((l) => ({
      deliveryOrderItemId: l.deliveryOrderItemId, open: l.quantity.toString(), price: l.price?.toFixed(2) ?? null, priceSource: l.priceSource,
      net: l.netAmount.toFixed(2), vatPct: l.vatPct.toString(), vat: l.vatAmount.toFixed(2), problem: l.problem,
    })),
    net: sum(lines.map((l) => l.netAmount)), vat: sum(lines.map((l) => l.vatAmount)),
    closures: await closuresOf(db, noteId),
    accruals: pairs.map((p) => ({
      month: p.month.toISOString().slice(0, 7), net: p.net.toFixed(2), vat: p.vat.toFixed(2), accrualNumber: p.accrualJournal.entryNumber, reversalNumber: p.reversalJournal.entryNumber,
    })),
  };
}

export interface UnbilledNote {
  id: string;
  doNumber: string;
  deliveryDay: string;
  customer: { id: string; name: string };
  billingStatus: string;
  net: string;
  vat: string;
  problem: DeliveryPriceProblem | null;
}

export async function listUnbilledNotes(db: Db, partyId?: string): Promise<{ data: UnbilledNote[]; net: string; vat: string }> {
  const notes = await db.deliveryOrder.findMany({
    where: { status: 'Submitted', noteType: 'SALES', billingStatus: { in: ['Unbilled', 'Partial'] }, ...(partyId && { partyId }) },
    select: { id: true, doNumber: true, billingStatus: true, customer: { select: { id: true, name: true } } },
  });
  const ids = notes.map((n) => n.id);
  const [days, lines] = [await deliveryDays(db, ids), await openLines(db, ids)];
  const data = notes.flatMap((note): UnbilledNote[] => {
    const own = lines.filter((l) => l.deliveryOrderId === note.id);
    return own.length > 0 ? [{
      ...note, deliveryDay: days.get(note.id)!, net: sum(own.map((l) => l.netAmount)), vat: sum(own.map((l) => l.vatAmount)),
      problem: own.find((l) => l.problem)?.problem ?? null,
    }] : [];
  }).sort((a, b) => a.deliveryDay.localeCompare(b.deliveryDay) || a.doNumber.localeCompare(b.doNumber));
  return { data, net: sum(data.map((n) => n.net)), vat: sum(data.map((n) => n.vat)) };
}
