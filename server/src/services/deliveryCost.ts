// The cost journal of a delivery note (rules 10 and 13; plan section 1.2). One writer: ensureNoteCostInTx.
// The stamp delivery_orders.cost_posted_by, never a date, tells whether and by whom the cost was posted.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { SystemAccountRole } from '../types/systemAccounts';
import { startOfBusinessDay } from '../utils/businessDate';
import type { CancelTrail } from '../utils/cancelClaim';
import { documentJournalNumber } from '../utils/documentNumber';
import { BusinessError } from '../utils/errors';
import { cancelDocumentJournals, voidJournalByIdInTx } from '../utils/journalCancel';
import type { JournalLineInput } from '../utils/journalLineRules';
import { businessDay, firstOpenBusinessDay, FISCAL_YEAR_MISSING, fiscalYearOn, fiscalYearRange } from '../utils/periodGuard';
import { accrualLockIds } from './accrual/accrualLocks';
import { deliveryDays } from './deliveryDays';
import { inventoryAccountFor } from './inventory/itemMasterGuard';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { sourceKeys } from './ledger/journalSource';
import { postJournal } from './ledger/postJournal';
import { lockPostingAccounts } from './ledger/postingLocks';
import { loadFormerRoleMoves } from './ledger/partyRules';
import { cogsAccountFor, postableMappedAccount } from './ledger/systemRoleAccounts';
import { freeGoodsVat, type FreeGoodsVatLine } from './vat/freeGoodsVat';

type Tx = Prisma.TransactionClient;

export const NOTE_TYPES = ['SALES', 'SAMPLE', 'DONATION', 'REPLACEMENT', 'CONSIGNMENT_RETURN'] as const;
export type NoteType = (typeof NOTE_TYPES)[number];

/**
 * Which path posted the cost of a note (delivery_orders.cost_posted_by); NULL = not posted yet. INVOICE together
 * with a cogs_journal_id is one state, not a mix: an old Invoice posted the lines it billed, and the note's own
 * journal (e12-delivery-cost-transition, after `accept` in e11-delivery-order-split) the rest it left out.
 */
export type CostPostedBy = 'NOTE' | 'TRANSITION' | 'BILLING' | 'INVOICE' | 'ZERO';

/** The account each note type debits for its cost, by role. */
export const NOTE_COST_ROLE = {
  SALES: 'COGS',
  SAMPLE: 'SAMPLE_EXPENSE',
  DONATION: 'DONATION_EXPENSE',
  REPLACEMENT: 'REPLACEMENT_EXPENSE',
  CONSIGNMENT_RETURN: 'COGS',
} as const satisfies Record<NoteType, SystemAccountRole>;

/** Only a sales note becomes an Invoice. */
export const isBillableNote = (type: NoteType): boolean => type === 'SALES';

/** Goods given away: the note carries the VAT itself (services/vat/freeGoodsVat.ts). */
export const isFreeGoodsNote = (type: NoteType): boolean => type === 'SAMPLE' || type === 'DONATION' || type === 'REPLACEMENT';

/**
 * Display number of the cost journal; its identity is sourceKeys.deliveryCost(noteId). Pass it through
 * documentJournalNumber (utils/documentNumber.ts), since a voided journal keeps its number.
 */
export const noteCostJournalBase = (type: NoteType, doNumber: string): string =>
  (NOTE_COST_ROLE[type] === 'COGS' ? `JV-COGS-${doNumber}` : `JV-${doNumber}`);

/** Error code (400): the cost of the note is not journalled yet and its year no longer takes it. */
export const DO_COST_PENDING = 'DO_COST_PENDING';

/** Error code (400): an item of the note got another inventory account after the note posted its cost. */
export const DO_ITEM_ACCOUNT_CHANGED = 'DO_ITEM_ACCOUNT_CHANGED';

const NOTE_TYPE_NAMES: Record<NoteType, string> = {
  SALES: 'HPP Surat Jalan',
  SAMPLE: 'Sampel dan promosi',
  DONATION: 'Sumbangan',
  REPLACEMENT: 'Pengganti barang rusak',
  CONSIGNMENT_RETURN: 'HPP pengembalian titipan',
};

export interface EnsureNoteCostInput {
  by: Exclude<CostPostedBy, 'INVOICE' | 'ZERO'>;
  actorId: string;
  /** YYYY-MM-DD; default the note date. */
  day?: string;
  /** Another debit account than the note type's (retained earnings, for a year whose deadline passed). */
  contraAccountId?: string;
}

const ZERO = new Decimal(0);
const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());

const lockNote = (tx: Tx, noteId: string) => tx.$queryRaw`SELECT id FROM delivery_orders WHERE id = ${noteId} FOR UPDATE`;

/** The account a note of this type debits. A group or inactive account is refused: call it before the first write. */
export const noteCostRoleAccount = (tx: Tx, type: NoteType) => postableMappedAccount(tx, NOTE_COST_ROLE[type]);

/** Every account the cost journal of a note may touch, for lockPostingAccounts. */
export async function noteCostAccountIds(tx: Tx, type: NoteType, itemIds: Iterable<string>): Promise<string[]> {
  const items = await tx.inventoryItem.findMany({ where: { id: { in: [...new Set(itemIds)] } }, select: { accountId: true } });
  const inventory = await Promise.all([...new Set(items.map((i) => i.accountId))].map((accountId) => inventoryAccountFor(tx, { accountId })));
  const tax = isFreeGoodsNote(type) ? await tx.systemAccountMapping.findMany({ where: { role: 'TAX_OUTPUT' }, select: { accountId: true } }) : [];
  return [(await noteCostRoleAccount(tx, type)).id, ...inventory.flatMap((id) => id ?? []), ...tax.map((t) => t.accountId)];
}

type TrueUpRow = { itemId: string; date: Date } | null | undefined;

/**
 * Locks once every account a cancel or an edit of the notes posts to or voids: their cost journals, the
 * accounts of a new one of `type` for `itemIds`, those of the month-end accrual after a change dated
 * `accrualFrom` (left out: any day), and COGS and inventory for the value true-ups, which also take a journal
 * number of the day they are dated.
 */
export async function lockNoteAccounts(
  tx: Tx, noteIds: readonly string[], opts: { trueUps?: readonly TrueUpRow[]; repost?: { type: NoteType; itemIds: Iterable<string> }; accrualFrom?: string } = {},
): Promise<void> {
  const trueUps = (opts.trueUps ?? []).flatMap((row) => row ?? []);
  const posted = await tx.journalItem.findMany({
    where: { journalEntry: { deliveryCostOf: { id: { in: [...noteIds] } } } }, select: { accountId: true }, distinct: ['accountId'],
  });
  await lockPostingAccounts(tx, {
    seriesDay: trueUps[0] && businessDay(trueUps[0].date),
    accountIds: [
      ...posted.map((p) => p.accountId),
      ...(trueUps.length > 0 ? await noteCostAccountIds(tx, 'SALES', trueUps.map((r) => r.itemId)) : []),
      ...(opts.repost ? await noteCostAccountIds(tx, opts.repost.type, opts.repost.itemIds) : []),
      ...(opts.repost && !isBillableNote(opts.repost.type) ? [] : await accrualLockIds(tx, noteIds, opts.accrualFrom)),
    ],
  });
}

/**
 * What the note's movements took out of the book, per inventory account. A row with a journal of its own
 * (the value true-up of an edit, reversalValueJournal.ts) is already in the ledger and is left out.
 */
async function costByInventoryAccount(tx: Tx, noteId: string): Promise<Map<string, Decimal>> {
  const rows = await tx.stockMovement.findMany({
    where: { referenceType: 'DeliveryOrder', referenceId: noteId, isCancelled: false, journalEntryId: null },
    select: { valueDelta: true, item: { select: { accountId: true } } },
  });
  const costs = new Map<string, Decimal>();
  for (const row of rows) {
    const accountId = await inventoryAccountFor(tx, row.item);
    if (!accountId) throw new BusinessError('Akun Persediaan belum dipetakan di Akun Sistem.');
    costs.set(accountId, (costs.get(accountId) ?? ZERO).minus(dec(row.valueDelta)));
  }
  return costs;
}

/** VAT of goods given away, stored on the note lines; nothing for the other types. */
async function storeFreeGoodsVat(tx: Tx, noteId: string, day: string): Promise<Decimal> {
  const lines = await tx.deliveryOrderItem.findMany({
    where: { deliveryOrderId: noteId },
    select: { id: true, inventoryItemId: true, stockMovement: { select: { valueDelta: true, isCancelled: true } } },
    orderBy: { id: 'asc' },
  });
  const costOf = (m: (typeof lines)[number]['stockMovement']) => (m && !m.isCancelled ? dec(m.valueDelta).negated() : ZERO);
  const vat: FreeGoodsVatLine[] = await freeGoodsVat(tx, {
    day, lines: lines.map((l) => ({ deliveryOrderItemId: l.id, inventoryItemId: l.inventoryItemId, cost: costOf(l.stockMovement) })),
  });
  for (const line of vat) {
    await tx.deliveryOrderItem.update({
      where: { id: line.deliveryOrderItemId },
      data: { vatStatus: line.status, vatBase: line.base.toFixed(2), vatPct: line.pct.toFixed(2), vatAmount: line.vat.toFixed(2) },
    });
  }
  return vat.reduce((sum, line) => sum.plus(line.vat), ZERO);
}

/** A journal line of a signed amount: a negative debit is a credit. */
const debitLine = (accountId: string, amount: Decimal, description: string): JournalLineInput => (amount.gte(0)
  ? { accountId, debit: amount.toFixed(2), credit: 0, description }
  : { accountId, debit: 0, credit: amount.negated().toFixed(2), description });

/**
 * Posts the cost of a note once: -value_delta of its active movements that have no journal of their own,
 * and for goods given away the VAT due on that cost. No journal when both are 0 (cost_posted_by ZERO) or
 * when the cost is already posted. Fixed number, so no journal number lock; the accounts are locked in id
 * order by postJournal, or before it by the caller's lockPostingAccounts.
 */
export async function ensureNoteCostInTx(tx: Tx, noteId: string, input: EnsureNoteCostInput): Promise<{ journalId: string | null }> {
  await lockNote(tx, noteId);
  const note = await tx.deliveryOrder.findUniqueOrThrow({
    where: { id: noteId },
    select: { doNumber: true, date: true, noteType: true, status: true, costPostedBy: true, cogsJournalId: true, customer: { select: { name: true } } },
  });
  if (note.costPostedBy !== null) return { journalId: note.cogsJournalId };
  if (note.status !== 'Submitted') throw new Error(`ensureNoteCostInTx: note ${note.doNumber} is ${note.status}`);

  const type = note.noteType as NoteType;
  const date = input.day === undefined ? note.date : new Date(input.day);
  const costs = await costByInventoryAccount(tx, noteId);
  const vat = isFreeGoodsNote(type) ? await storeFreeGoodsVat(tx, noteId, businessDay(date)) : ZERO;
  if (vat.isZero() && [...costs.values()].every((c) => c.isZero())) {
    await stampCost(tx, noteId, { costPostedBy: 'ZERO', cogsJournalId: null });
    return { journalId: null };
  }

  const cost = [...costs.values()].reduce((sum, c) => sum.plus(c), ZERO);
  const costAccountId = input.contraAccountId ?? (await noteCostRoleAccount(tx, type)).id;
  const label = `${NOTE_TYPE_NAMES[type]}: ${note.doNumber}`;
  const { journal } = await postJournal(tx, {
    date,
    narration: `${label} - ${note.customer.name}`,
    entryNumber: await documentJournalNumber(tx, noteCostJournalBase(type, note.doNumber)),
    lines: [
      debitLine(costAccountId, cost.plus(vat), label),
      ...[...costs].map(([accountId, amount]) => debitLine(accountId, amount.negated(), `Persediaan keluar: ${note.doNumber}`)),
      ...(vat.isZero() ? [] : [debitLine((await postableMappedAccount(tx, 'TAX_OUTPUT')).id, vat.negated(), `PPN Keluaran: ${note.doNumber}`)]),
    ],
    dropEmptyLines: true,
    sourceType: 'SYSTEM_DOC',
    sourceKey: sourceKeys.deliveryCost(noteId),
    createdBy: input.actorId,
    accountRule: DOCUMENT_RULE,
    partyRule: 'off',
  });
  await stampCost(tx, noteId, { costPostedBy: input.by, cogsJournalId: journal.id });
  return { journalId: journal.id };
}

/** null: no lock date. undefined: no open year after the lock date. */
async function firstOpenDayOrNone(tx: Tx): Promise<string | null | undefined> {
  try {
    return await firstOpenBusinessDay(tx);
  } catch (error) {
    if (error instanceof BusinessError && error.code === FISCAL_YEAR_MISSING) return undefined;
    throw error;
  }
}

/**
 * The day a waiting cost can still be posted: the delivery day, or the first open day after it in the same
 * year. null when that year is missing, closed, or locked to its end.
 */
export async function openCostDay(tx: Tx, deliveryDay: string): Promise<string | null> {
  const year = await fiscalYearOn(tx, startOfBusinessDay(deliveryDay));
  if (!year || year.isClosed) return null;
  const firstOpen = await firstOpenDayOrNone(tx);
  if (firstOpen === undefined) return null;
  if (firstOpen === null || firstOpen <= deliveryDay) return deliveryDay;
  return firstOpen <= fiscalYearRange(year).endDay ? firstOpen : null;
}

/** Posts the cost of old notes an Invoice bills before the transition did; refused when their year no longer takes it. */
export async function postWaitingCostsInTx(tx: Tx, noteIds: readonly string[], actorId: string): Promise<void> {
  const waiting = await tx.deliveryOrder.findMany({
    where: { id: { in: [...noteIds] }, costPostedBy: null }, select: { id: true, doNumber: true }, orderBy: { id: 'asc' },
  });
  const days = await deliveryDays(tx, waiting.map((n) => n.id));
  for (const note of waiting) {
    const day = await openCostDay(tx, days.get(note.id)!);
    if (day === null) {
      throw new BusinessError(
        `HPP Surat Jalan ${note.doNumber} belum diposting dan tahun bukunya sudah tertutup atau terkunci. Jalankan Jurnal Peralihan dulu, lalu tagih lagi.`,
        DO_COST_PENDING,
      );
    }
    await ensureNoteCostInTx(tx, note.id, { by: 'BILLING', actorId, day });
  }
}

/**
 * Refuses to take back the cost of a note after one of its items got another inventory account: the void would
 * put the value on the old account while the goods come back on the new one. The item master refuses that
 * change while the note can be cancelled (itemMasterGuard.ts), but not while an Invoice bills it. A moved
 * INVENTORY role is no such change: its residue is swept (services/systemAccountRemap.ts).
 */
export async function assertCostAccountsKept(tx: Tx, noteId: string): Promise<void> {
  const note = await tx.deliveryOrder.findUniqueOrThrow({
    where: { id: noteId }, select: { doNumber: true, cogsJournal: { select: { items: { select: { accountId: true } } } } },
  });
  if (!note.cogsJournal) return;
  const posted = new Set(note.cogsJournal.items.map((l) => l.accountId));
  const rows = await tx.stockMovement.findMany({
    where: { referenceType: 'DeliveryOrder', referenceId: noteId, isCancelled: false, journalEntryId: null, valueDelta: { not: 0 } },
    select: { item: { select: { name: true, accountId: true } } },
  });
  for (const { item } of rows) {
    const accountId = await inventoryAccountFor(tx, item);
    if (accountId === null || posted.has(accountId)) continue;
    const roleMoved = item.accountId === null
      && (await loadFormerRoleMoves(tx)).some((m) => m.role === 'INVENTORY' && posted.has(m.accountId));
    if (roleMoved) continue;
    throw new BusinessError(
      `Akun persediaan '${item.name}' sudah diganti setelah Surat Jalan ${note.doNumber} dijurnal, jadi Surat Jalan ini tidak bisa diubah atau dibatalkan. Kembalikan akun item itu dulu, atau buat retur.`,
      DO_ITEM_ACCOUNT_CHANGED,
    );
  }
}

/** Under the note's row lock; the condition is the last guard against a second cost journal. */
async function stampCost(tx: Tx, noteId: string, data: { costPostedBy: CostPostedBy; cogsJournalId: string | null }): Promise<void> {
  const { count } = await tx.deliveryOrder.updateMany({ where: { id: noteId, costPostedBy: null }, data });
  if (count !== 1) throw new Error(`stampCost: the cost of note ${noteId} is already posted`);
}

/**
 * Voids the note's cost journal and clears its stamp, so the cost can be posted again. A note whose cost an
 * old Invoice posted keeps that stamp (releaseInvoiceCostInTx clears it) and loses only a journal of its own.
 */
export async function voidNoteCostInTx(tx: Tx, noteId: string, trail: CancelTrail | undefined): Promise<void> {
  await lockNote(tx, noteId);
  const note = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: noteId }, select: { costPostedBy: true, cogsJournalId: true } });
  if (note.cogsJournalId) await voidJournalByIdInTx(tx, note.cogsJournalId, 'Surat Jalan', trail);
  await tx.deliveryOrder.update({
    where: { id: noteId },
    data: { cogsJournalId: null, costPostedBy: note.costPostedBy === 'INVOICE' ? 'INVOICE' : null },
  });
  await tx.deliveryOrderItem.updateMany({
    where: { deliveryOrderId: noteId, vatStatus: { not: null } }, data: { vatStatus: null, vatBase: null, vatPct: null, vatAmount: null },
  });
}

/**
 * The notes whose cost the Invoice posted (cost_posted_by INVOICE), in id order. A note made afterwards from a
 * direct Invoice is not one of them: its goods left on the Invoice's own movement and never on the note.
 */
async function invoiceCostNotes(tx: Tx, invoiceId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT dn.id FROM delivery_orders dn
     WHERE dn.cost_posted_by = 'INVOICE' AND dn.status = 'Submitted'
       AND (dn.invoice_id = ${invoiceId} OR EXISTS (
             SELECT 1 FROM delivery_order_items l JOIN sales_invoice_items s ON s.delivery_order_item_id = l.id
              WHERE l.delivery_order_id = dn.id AND s.sales_invoice_id = ${invoiceId}))
       AND (EXISTS (SELECT 1 FROM stock_movements m
                     WHERE m.reference_type = 'DeliveryOrder' AND m.reference_id = dn.id AND NOT m.is_cancelled)
            OR NOT EXISTS (SELECT 1 FROM delivery_order_items l WHERE l.delivery_order_id = dn.id AND l.inventory_item_id IS NOT NULL))
     ORDER BY dn.id`;
  return rows.map((r) => r.id);
}

/**
 * Takes the cost off an old Invoice: voids JV-COGS-<invoice> and its satellites, clears the INVOICE stamp and
 * returns the ids of its notes, whose own cost the caller then posts. Nothing for an Invoice of notes that
 * posted their own cost. Call it before the Invoice lines lose their links to the notes.
 */
export async function releaseInvoiceCostInTx(tx: Tx, invoiceId: string, trail: CancelTrail | undefined): Promise<string[]> {
  const noteIds = await invoiceCostNotes(tx, invoiceId);
  if (noteIds.length === 0) return [];
  for (const id of noteIds) await lockNote(tx, id);
  const invoice = await tx.salesInvoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { invoiceNumber: true } });
  await cancelDocumentJournals(tx, [`JV-COGS-${invoice.invoiceNumber}`], trail);
  for (const id of noteIds) await voidNoteCostInTx(tx, id, trail);
  await tx.deliveryOrder.updateMany({ where: { id: { in: noteIds } }, data: { costPostedBy: null } });
  return noteIds;
}

/**
 * Account the cost of the note was debited to; a return credits it. Read from the journal, not from today's
 * mapping. A note whose cost an old Invoice posted, or that has none, answers cost of goods sold. `unbilled`: for
 * the goods no Invoice bills; the note's own journal then holds the cost of that rest, also beside an old Invoice.
 */
export async function noteCostAccount(tx: Tx, noteId: string, { unbilled = false } = {}): Promise<string> {
  const note = await tx.deliveryOrder.findUniqueOrThrow({
    where: { id: noteId },
    select: { costPostedBy: true, cogsJournal: { select: { items: { select: { accountId: true, debit: true } } } } },
  });
  const debits = note.costPostedBy === 'INVOICE' && !unbilled ? [] : (note.cogsJournal?.items ?? []).filter((l) => l.debit.gt(0));
  const [largest] = [...debits].sort((a, b) => b.debit.comparedTo(a.debit));
  return largest?.accountId ?? (await cogsAccountFor(tx)).id;
}
