// What 11.S3 reads about a Surat Jalan billed on an invoice that left some of its lines out, and the class
// it gives the note (plan step 11, PR-11.S3). Reads only, without locks.

import { Prisma } from '@prisma/client';
import { deliveryBillingSql } from '../audit/salesPaymentAuditSql';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import type { PeriodRef } from '../../utils/periodGuard';
import type { PeriodStatus, RepairClass, Tx } from './repairPlan';

/** Lines of Invoices that still bill: a cancelled one keeps its lines, but they bill nothing any more. */
export const activeInvoiceItems = { salesInvoice: { status: { not: 'Cancelled' } } } satisfies Prisma.SalesInvoiceItemWhereInput;

const lineSelect = {
  id: true, inventoryItemId: true, warehouseId: true, itemName: true, quantity: true, unit: true,
  invoiceItems: { where: activeInvoiceItems, orderBy: { id: 'asc' }, select: { id: true } },
  inventoryItem: { select: { accountId: true, name: true } },
  stockMovement: {
    select: {
      id: true, movementNumber: true, movementType: true, date: true, quantity: true, valueDelta: true, isCancelled: true,
      referenceType: true, referenceId: true, referenceNumber: true, journalEntryId: true, fiscalYearId: true,
    },
  },
} satisfies Prisma.DeliveryOrderItemSelect;

const noteSelect = {
  id: true, doNumber: true, date: true, status: true, partyId: true, fiscalYearId: true, invoiceId: true, salesOrderId: true,
  billingStatus: true, costPostedBy: true, cogsJournalId: true,
  nomorMobil: true, driverName: true, recipientName: true,
  customer: { select: { name: true } },
  invoice: {
    select: {
      invoiceNumber: true, status: true, date: true,
      // The lines that name no note line: one of them may bill these goods all the same.
      items: { where: { deliveryOrderItemId: null }, select: { inventoryItemId: true, itemName: true, itemType: true, serviceItemId: true, quantity: true, unit: true, amount: true } },
    },
  },
  items: { orderBy: { id: 'asc' }, select: lineSelect },
} satisfies Prisma.DeliveryOrderSelect;

export type BilledNote = Prisma.DeliveryOrderGetPayload<{ select: typeof noteSelect }>;
export type NoteLine = BilledNote['items'][number];

/** The notes with a line that delivery-billing of the sales audit reports as unbilled; `ids` narrows them. */
export async function findPartlyBilledNotes(tx: Tx, ids?: readonly string[]): Promise<string[]> {
  const found = await tx.$queryRaw<{ key: string; cause: string }[]>(deliveryBillingSql());
  const lines = await tx.deliveryOrderItem.findMany({
    where: {
      id: { in: found.filter((r) => r.cause === 'invoiced-line-unbilled').map((r) => r.key) },
      ...(ids ? { deliveryOrderId: { in: [...ids] } } : {}),
    },
    select: { deliveryOrderId: true }, distinct: ['deliveryOrderId'],
  });
  return lines.map((l) => l.deliveryOrderId).sort();
}

export function loadNotes(tx: Tx, ids: readonly string[]): Promise<BilledNote[]> {
  return tx.deliveryOrder.findMany({ where: { id: { in: [...ids] } }, orderBy: { id: 'asc' }, select: noteSelect });
}

export const unbilledLines = (note: BilledNote): NoteLine[] => note.items.filter((l) => l.invoiceItems.length === 0);

/** Ids of the invoice lines that bill the note line, null for none: what fingerprints and audit rows store. */
export const billedByIds = (line: Pick<NoteLine, 'invoiceItems'>): string | null => line.invoiceItems.map((i) => i.id).join(',') || null;

/** The Out the note itself posted for the line and that is still active: what an invoice takes the COGS from. */
export function ownMovement(note: Pick<BilledNote, 'id'>, { stockMovement: out }: NoteLine): NoteLine['stockMovement'] {
  const own = out && !out.isCancelled && out.movementType === 'Out' && out.referenceType === 'DeliveryOrder' && out.referenceId === note.id;
  return own ? out : null;
}

/** Cost of the line that left the value book and never reached the ledger. */
export function unpostedCost(note: Pick<BilledNote, 'id'>, line: NoteLine): Prisma.Decimal {
  const out = ownMovement(note, line);
  return out && out.journalEntryId === null ? out.valueDelta.negated() : new Prisma.Decimal(0);
}

/** The note and the movements of its unbilled lines, each with its date and stored fiscal year (plan §2.4). */
export function periodRefs(note: BilledNote): PeriodRef[] {
  const outs = unbilledLines(note).flatMap((l) => ownMovement(note, l) ?? []);
  return [note, ...outs].map(({ date, fiscalYearId }) => ({ date, fiscalYearId }));
}

export interface InventoryAccountRef {
  id: string;
  accountNumber: string;
}

/** Item account by inventory item id: its own, else the INVENTORY role's. Null where neither exists. */
export async function itemAccounts(tx: Tx, notes: readonly BilledNote[]): Promise<(line: NoteLine) => InventoryAccountRef | null> {
  const role = await inventoryAccountFor(tx, { accountId: null });
  const idOf = (line: NoteLine): string | null => (line.inventoryItemId ? line.inventoryItem?.accountId ?? role : null);
  const ids = [...new Set(notes.flatMap((n) => n.items.flatMap((l) => idOf(l) ?? [])))];
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: ids } }, select: { id: true, accountNumber: true } })).map((a) => [a.id, a]));
  return (line) => accounts.get(idOf(line) ?? '') ?? null;
}

export type SplitCause =
  | 'partly-billed' // nothing speaks against a split
  | 'from-invoice' | 'accepted' // not this script's, or decided before
  | 'document-inactive' | 'no-line-billed' | 'billed-without-link' | 'no-movement' | 'movement-journal'
  | 'ledger-short' | 'free-invoice-line'; // a split is possible, but not without a look

/** What decides about one note. */
export interface NoteFacts {
  /** An `accept` of an earlier run is in force. */
  accepted: boolean;
  /** Made from its invoice, which moved the stock itself. */
  fromInvoice: boolean;
  /** Note and invoice are both posted and not cancelled. */
  active: boolean;
  anyBilled: boolean;
  /** An invoice line without a note line has the item or the name of an unbilled line. */
  unlinked: boolean;
  /** The invoice has a line with neither a note line, an item nor a service: goods typed by hand, or freight. */
  freeLine: boolean;
  /** Every unbilled inventory line has the active Out of the note. */
  moved: boolean;
  /** One of those movements has a journal of its own. */
  journalled: boolean;
  /** The ledger does not hold the cost of all unbilled lines on one of the note's accounts. */
  ledgerShort: boolean;
  period: PeriodStatus['cls'];
  /** A document can be dated on the day of the run. */
  todayOpen: boolean;
}

export interface NoteVerdict {
  cls: Extract<RepairClass, 'repair' | 'review' | 'closed-year' | 'period-locked' | 'no-fiscal-year' | 'handled-elsewhere'>;
  cause: SplitCause;
  choices?: readonly string[];
}

/** Why the unbilled lines may not simply wait on a note of their own, whatever the period. */
function doubt(f: NoteFacts): SplitCause | null {
  if (!f.active) return 'document-inactive';
  if (!f.anyBilled) return 'no-line-billed';
  if (f.unlinked) return 'billed-without-link';
  if (!f.moved) return 'no-movement';
  return f.journalled ? 'movement-journal' : null;
}

/** Class and decisions of one note, the default first (question #10); the first rule that holds wins. */
export function classifyNote(f: NoteFacts): NoteVerdict {
  if (f.accepted) return { cls: 'handled-elsewhere', cause: 'accepted' };
  if (f.fromInvoice) return { cls: 'handled-elsewhere', cause: 'from-invoice' };
  const cause = doubt(f);
  if (f.period === 'no-fiscal-year') return { cls: f.period, cause: cause ?? 'partly-billed' };
  if (cause) return { cls: f.period ?? 'review', cause, choices: ['skip', 'accept'] };
  const check = f.ledgerShort ? 'ledger-short' : f.freeLine ? 'free-invoice-line' : null;
  if (f.period) return { cls: f.period, cause: check ?? 'partly-billed', choices: f.todayOpen ? ['accept', 'split-today'] : ['accept'] };
  if (check) return { cls: 'review', cause: check, choices: ['skip', 'split', 'accept'] };
  return { cls: 'repair', cause: 'partly-billed', choices: ['split', 'accept'] };
}

const plainName = (name: string): string => name.trim().toLowerCase();

type DirectLine = NonNullable<BilledNote['invoice']>['items'][number];

/** The invoice line has the item of the note line or, typed without an item, its name on the note or in the item master. */
function mayBill(direct: DirectLine, line: NoteLine): boolean {
  if (direct.inventoryItemId !== null) return direct.inventoryItemId === line.inventoryItemId;
  return [line.itemName, line.inventoryItem?.name ?? line.itemName].map(plainName).includes(plainName(direct.itemName));
}

/** The facts the note itself tells; the caller adds those about the run, the period and the ledger. */
export function noteFacts(note: BilledNote): Pick<NoteFacts, 'fromInvoice' | 'active' | 'anyBilled' | 'unlinked' | 'freeLine' | 'moved' | 'journalled'> {
  const open = unbilledLines(note);
  const direct = note.invoice?.items ?? [];
  return {
    fromInvoice: note.items.some((l) => l.stockMovement?.referenceType === 'SalesInvoice'),
    active: note.status === 'Submitted' && note.invoice !== null && !['Draft', 'Cancelled'].includes(note.invoice.status),
    anyBilled: open.length < note.items.length,
    unlinked: open.some((l) => direct.some((i) => mayBill(i, l))),
    freeLine: direct.some((i) => i.inventoryItemId === null && i.serviceItemId === null && i.itemType !== 'service'),
    moved: open.every((l) => !l.inventoryItemId || ownMovement(note, l) !== null),
    journalled: open.some((l) => (ownMovement(note, l)?.journalEntryId ?? null) !== null),
  };
}
