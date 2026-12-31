// The cost of the goods old notes delivered, in the year they were delivered (numbers 13, 24 and 26 of step
// 12). Core of scripts/repair/e12-delivery-cost-transition.ts; the writes are in deliveryCostTransitionApply.ts.
// Up to v4.2.5 a note moved the stock and its Invoice posted the cost. Three kinds of old notes remain:
//   DO-<note>       nobody posted the cost (cost_posted_by empty), or the split left the unbilled lines of a
//                   billed note where they are ('accept') and their cost waits
//   INV-<invoice>   the Invoice posted the cost in a later year than the goods left: its cost journal is
//                   replaced by one per note. Revenue, receivable and payments of the Invoice stay
//   ACCRUAL-FROM    the first month whose unbilled notes are accrued: the last month of the transition year
// Two lists have no decision: notes an old Invoice cancel released, and a Customer's goods on an own item.
import { Prisma } from '@prisma/client';
import { periodStatusNoLock, needsApproval, rowFingerprint, type RepairPlanRow, type Tx } from './repairPlan';
import type { CorrectionTarget } from '../correctionTarget';
import { sourceKeys } from '../ledger/journalSource';
import { yearNameOn } from './correctionDay';
import {
  accrualStart, costTargets, findLateInvoices, loadTransitionNotes, movementFacts, overBilledNotes, submittedNotes, totalCost, transitionYear,
  type AccountCost, type LateInvoice, type TransitionNote, type TransitionYear,
} from './deliveryCostTransitionFacts';
import { DELIVERY_ORDER_SPLIT_SCRIPT, deliveryOrderKey } from './deliveryOrderSplit';
import { documentScope, itemsOn, loadEarlierRepairs, named, undecided, undecidedRepairs, type DecidedRows } from './earlierRepairs';
import { DELIVERY_COST_TRANSITION_SCRIPT, INVENTORY_ALIGN_SCRIPT } from './registry';
import { loadRepairDecisions } from './repairDecisions';

export { DELIVERY_COST_TRANSITION_SCRIPT };

export const ACCRUAL_KEY = 'ACCRUAL-FROM';
export const invoiceKey = (invoiceId: string): string => `INV-${invoiceId}`;
export const POST_COST = 'post-note-cost';
export const RESTATE_INVOICE = 'restate-invoice-cost';
export const SET_ACCRUAL = 'set-accrual-start';

/** No journal can be dated where the cost belongs until a year is reopened or unlocked. */
const NO_OPEN_DAY = 'no-open-day';

export interface TransitionScope {
  /** Only the documents on these inventory accounts; the whole book without them. */
  accountIds?: readonly string[];
  /** Only these notes and the Invoices that posted their cost. */
  deliveryOrderIds?: readonly string[];
  /** false leaves the first accrued month out. */
  accrual?: false;
}

const money = (v: { toFixed(n: number): string }): Prisma.Decimal => new Prisma.Decimal(v.toFixed(2));
const costText = (costs: readonly AccountCost[]): string => costs.map((c) => `${c.accountNumber} ${c.cost.toFixed(2)}`).join(', ');
const targetText = (t: CorrectionTarget): string => (t.kind === 'REFUSED' ? t.code : `${t.day} ${t.contra === 'ORIGIN' ? 'cost account' : 'retained earnings'}`);
const refusalOf = (targets: readonly CorrectionTarget[]): string | null => {
  const refused = targets.find((t) => t.kind === 'REFUSED');
  return refused?.kind === 'REFUSED' ? `${refused.code}: ${refused.message}` : null;
};
const firstDay = (targets: readonly CorrectionTarget[]): string | null => targets.flatMap((t) => (t.kind === 'POST' ? t.day : [])).sort()[0] ?? null;

type TargetOf = (deliveryDay: string) => Promise<CorrectionTarget>;

/** The transition year of the plan and where each delivery day posts; every row shows the year. */
interface Anchor { year: string | null; targetOf: TargetOf }

/** Year columns of a row: the year it posts in, and the year the goods left. */
async function yearsOf(tx: Tx, postDay: string | null, originDay: string): Promise<Pick<RepairPlanRow, 'fiscalYear' | 'yearClosed' | 'originFiscalYear' | 'originClosed'>> {
  const origin = await periodStatusNoLock(tx, [{ date: new Date(originDay) }]);
  return { fiscalYear: postDay && await yearNameOn(tx, postDay), yearClosed: false, originFiscalYear: origin.fiscalYear, originClosed: origin.yearClosed };
}

async function noteRow(tx: Tx, found: TransitionNote, cause: 'waiting' | 'accepted-rest', { year, targetOf }: Anchor): Promise<RepairPlanRow> {
  const { note, day } = found;
  const costs = cause === 'waiting' ? found.costs : found.rest;
  const target = await targetOf(day);
  const refusal = refusalOf([target]);
  const cls = refusal ? 'review' : 'repair';
  return {
    key: deliveryOrderKey(note.id), cls, action: POST_COST, cause: refusal ? NO_OPEN_DAY : cause, amount: money(totalCost(costs)),
    fingerprint: rowFingerprint(cls, POST_COST, [cause, year, note.doNumber, note.costPostedBy, note.cogsJournalId, note.billingStatus, day, targetText(target), movementFacts(found)]),
    ...await yearsOf(tx, firstDay([target]), day),
    detail: {
      document: note.doNumber, date: day, accounts: costText(costs), party: note.customer.name, posted_on: targetText(target),
      note: refusal ?? (cause === 'waiting' ? 'its cost was never posted' : 'the lines its Invoice left out, accepted in e11-delivery-order-split'),
      transition_year: year,
    },
  };
}

/** Why the cost of the Invoice cannot be handed back to its notes; null when it can. */
async function restateRefusal(tx: Tx, invoice: LateInvoice, accepted: (noteId: string) => boolean): Promise<{ cause: string; note: string } | null> {
  if (invoice.ownGoods) return { cause: 'invoice-own-goods', note: 'the Invoice also took goods out of stock itself, whose cost is in the same journal: correct it by hand' };
  const open = invoice.notes.filter(({ note, rest }) => rest.length > 0 && note.cogsJournalId === null && !accepted(note.id));
  if (open.length > 0) {
    return { cause: 'rest-not-accepted', note: `lines the Invoice left out were skipped in ${DELIVERY_ORDER_SPLIT_SCRIPT}, and the cost of a note is posted whole: undo that run and decide ${open.map((n) => n.note.doNumber).join(', ')}` };
  }
  const over = await overBilledNotes(tx, invoice.notes.map((n) => n.note.id));
  if (over.size > 0) return { cause: 'billed-more-than-delivered', note: 'the Invoice bills more than the note delivered: correct the Invoice first' };
  const period = await periodStatusNoLock(tx, invoice.journals.map(({ date, fiscalYearId }) => ({ date, fiscalYearId })));
  return period.cls ? { cause: NO_OPEN_DAY, note: 'the cost journal of the Invoice is in a closed or locked period: open it first' } : null;
}

async function invoiceRow(tx: Tx, invoice: LateInvoice, { year, targetOf }: Anchor, accepted: (noteId: string) => boolean): Promise<RepairPlanRow> {
  const targets = await Promise.all(invoice.notes.map((n) => targetOf(n.day)));
  const unopened = refusalOf(targets);
  const refusal = await restateRefusal(tx, invoice, accepted) ?? (unopened ? { cause: NO_OPEN_DAY, note: unopened } : null);
  const cls = refusal ? 'review' : 'repair';
  const total = invoice.notes.reduce((sum, n) => sum.plus(totalCost(n.costs)), new Prisma.Decimal(0));
  const voided = invoice.journals.map((j) => `${j.entryNumber} ${j.items.reduce((sum, i) => sum.plus(i.debit), new Prisma.Decimal(0)).toFixed(2)}`);
  const firstDelivery = invoice.notes.map((n) => n.day).sort()[0];
  return {
    key: invoiceKey(invoice.id), cls, action: RESTATE_INVOICE, cause: refusal?.cause ?? 'cost-in-later-year', amount: total,
    fingerprint: rowFingerprint(cls, RESTATE_INVOICE, [
      invoice.invoiceNumber, year, refusal?.cause ?? null, voided, invoice.notes.map((n, i) => [n.note.id, n.note.cogsJournalId, n.note.billingStatus, n.day, targetText(targets[i]), movementFacts(n)]),
    ]),
    ...await yearsOf(tx, firstDay(targets), firstDelivery),
    detail: {
      document: invoice.invoiceNumber, date: invoice.day, accounts: null, party: invoice.customer, voided: voided.join(', '),
      posted: invoice.notes.map((n, i) => `${n.note.doNumber} ${n.day}: ${targetText(targets[i])} ${totalCost(n.costs).toFixed(2)}`).join('; '),
      note: refusal?.note ?? 'the cost journal of the Invoice is voided and each note posts its own; the Invoice itself does not change',
      transition_year: year,
    },
  };
}

/** First day of the last month of the transition year. */
export const accrualDayOf = (year: TransitionYear): string => `${year.endDay.slice(0, 7)}-01`;

async function accrualRows(tx: Tx, year: TransitionYear | null, targetOf: TargetOf): Promise<RepairPlanRow[]> {
  const settings = await accrualStart(tx);
  if (!year || !settings) return [];
  const from = accrualDayOf(year);
  if (settings.from === from) return [];
  if (settings.from !== null) return [accrualDiffersRow(year, settings.from)];
  const refusal = refusalOf([await targetOf(year.endDay)]);
  const cls = refusal ? 'review' : 'repair';
  return [{
    key: ACCRUAL_KEY, cls, action: SET_ACCRUAL, cause: refusal ? NO_OPEN_DAY : 'accrual-not-started', amount: null, fingerprint: rowFingerprint(cls, SET_ACCRUAL, from),
    fiscalYear: year.name, yearClosed: false, originFiscalYear: year.name, originClosed: false,
    detail: {
      document: 'delivery_accrual_from', date: from, accounts: null, party: null, note: refusal ?? `notes not billed at the end of ${from.slice(0, 7)} and later months are accrued`,
      transition_year: year.name,
    },
  }];
}

const listRow = (key: string, cause: string, detail: RepairPlanRow['detail']): RepairPlanRow => ({
  key, cls: 'review', action: 'list', cause, amount: null, fingerprint: rowFingerprint('review', 'list', [cause, detail]),
  fiscalYear: null, yearClosed: false, originFiscalYear: null, originClosed: false, detail,
});

/** A first accrued month somebody set before the transition: no decision, the owner moves it in Settings or accepts it. */
function accrualDiffersRow(year: TransitionYear, stored: string): RepairPlanRow {
  const [month, last] = [stored.slice(0, 7), accrualDayOf(year).slice(0, 7)];
  const note = month < last
    ? `delivery_accrual_from is ${month}, before ${last}: unbilled notes of those months are accrued, while the cost of every note of ${year.name} is posted on ${year.endDay}`
    : `${last} is not accrued because delivery_accrual_from is ${month}: the revenue of notes unbilled at its end falls in the year of their Invoice, their cost in ${year.name}. Set ${last} in Settings, or accept it`;
  return {
    ...listRow(ACCRUAL_KEY, 'accrual-start-differs', { document: 'delivery_accrual_from', date: stored, accounts: null, party: null, note, transition_year: year.name }),
    fiscalYear: year.name, originFiscalYear: year.name,
  };
}

/** Notes made from a direct Invoice that was cancelled: they deliver nothing and are never billed. */
async function releasedNoteRows(tx: Tx, noteIds: readonly string[] | undefined): Promise<RepairPlanRow[]> {
  const ids = await submittedNotes(tx, noteIds, { costPostedBy: 'ZERO', billingStatus: 'NotBillable', noteType: 'SALES' });
  return (await loadTransitionNotes(tx, ids)).map(({ note, day }) => listRow(deliveryOrderKey(note.id), 'released-by-invoice-cancel', {
    document: note.doNumber, date: day, accounts: null, party: note.customer.name, note: 'its Invoice was cancelled and took the goods back, so the note delivers nothing: cancel it from the menu',
  }));
}

/** Customers' goods received before the consignment variants: they still share an item with own stock. */
async function consignedStockRows(tx: Tx, itemIds: readonly string[] | undefined): Promise<RepairPlanRow[]> {
  const lines = await tx.goodsReceiptItem.findMany({
    where: {
      goodsReceipt: { isCustomerOwned: true, status: 'Submitted' },
      inventoryItem: { consignmentOwnerId: null, currentStock: { gt: 0 }, ...(itemIds ? { id: { in: [...itemIds] } } : {}) },
    },
    select: { quantity: true, inventoryItem: { select: { id: true, code: true, name: true, unit: true, currentStock: true } }, goodsReceipt: { select: { sttNumber: true } } },
    orderBy: [{ inventoryItemId: 'asc' }, { id: 'asc' }],
  });
  return [...new Set(lines.map((l) => l.inventoryItem.id))].map((id) => {
    const own = lines.filter((l) => l.inventoryItem.id === id);
    const { code, name, unit, currentStock } = own[0].inventoryItem;
    return listRow(`ITEM-${id}`, 'consigned-on-own-item', {
      document: `${code} ${name}`, date: null, accounts: null, party: null, stock: `${currentStock.toFixed(3)} ${unit}`,
      received: named(own.map((l) => `${l.goodsReceipt.sttNumber} ${l.quantity.toFixed(3)}`)),
      note: 'goods of a Customer on an item of your own: count what is left, and receive it again on the item of that Customer',
    });
  });
}

async function notesInScope(tx: Tx, { accountIds, deliveryOrderIds }: TransitionScope): Promise<readonly string[] | undefined> {
  return deliveryOrderIds ?? (accountIds && (await documentScope(tx, accountIds)).notes.deliveryOrderIds);
}

/** Every row of the transition. Reads only, without locks. */
export async function planDeliveryCostTransition(tx: Tx, now: Date, scope: TransitionScope = {}): Promise<RepairPlanRow[]> {
  const year = await transitionYear(tx, now);
  const targetOf = costTargets(tx, year, now);
  const anchor: Anchor = { year: year?.name ?? null, targetOf };
  const noteIds = await notesInScope(tx, scope);
  // The current run has no end yet; the split must have one (transitionPrerequisites).
  const decisions = await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT, { unfinished: 'ignore' });
  const accepted = (id: string): boolean => decisions.get(deliveryOrderKey(id))?.decision === 'accept';

  const invoices = await findLateInvoices(tx, year, noteIds);
  const restated = new Set(invoices.flatMap((i) => i.notes.map((n) => n.note.id)));
  const waiting = await loadTransitionNotes(tx, await submittedNotes(tx, noteIds, { costPostedBy: null }));
  const billed = (await submittedNotes(tx, noteIds, { costPostedBy: 'INVOICE', cogsJournalId: null })).filter((id) => accepted(id) && !restated.has(id));
  const rests = (await loadTransitionNotes(tx, billed)).filter((n) => n.rest.length > 0);

  const rows: RepairPlanRow[] = scope.accrual === false ? [] : await accrualRows(tx, year, targetOf);
  for (const note of waiting) rows.push(await noteRow(tx, note, 'waiting', anchor));
  for (const note of rests) rows.push(await noteRow(tx, note, 'accepted-rest', anchor));
  for (const invoice of invoices) rows.push(await invoiceRow(tx, invoice, anchor, accepted));
  rows.push(...await releasedNoteRows(tx, noteIds));
  if (!scope.deliveryOrderIds) rows.push(...await consignedStockRows(tx, scope.accountIds && await itemsOn(tx, scope.accountIds)));
  return rows;
}

/**
 * Why the transition may not start: rows of the scripts before it without a decision, or an alignment that
 * already took the cost of an accepted note off the ledger, which would then be posted twice.
 */
export async function transitionPrerequisites(tx: Tx, now: Date, { accountIds, deliveryOrderIds }: TransitionScope): Promise<string[]> {
  const scope = await documentScope(tx, accountIds);
  const earlier = await loadEarlierRepairs(tx, now, deliveryOrderIds ? { ...scope, notes: { deliveryOrderIds } } : scope);
  const prefix = sourceKeys.repair(INVENTORY_ALIGN_SCRIPT, 'inv-align', 'x').slice(0, -1);
  const aligned = await tx.journalEntry.findMany({
    where: {
      status: 'Submitted', sourceKey: { startsWith: prefix, contains: '-accepted-note-' }, ...(accountIds ? { items: { some: { accountId: { in: [...accountIds] } } } } : {}),
    },
    select: { entryNumber: true }, orderBy: { entryNumber: 'asc' },
  });
  return [
    ...undecidedRepairs(earlier),
    ...(aligned.length > 0 ? [`${INVENTORY_ALIGN_SCRIPT} already posted the cost of accepted Surat Jalan, undo that run first: ${named(aligned.map((j) => j.entryNumber))}`] : []),
  ];
}

/** What an alignment has to wait for: rows without a decision, and rows whose year must be opened first. */
export function transitionBlockers({ rows, decisions }: DecidedRows): string[] {
  const open = [...undecided({ rows, decisions }), ...rows.filter((r) => !needsApproval(r) && r.cause === NO_OPEN_DAY).map((r) => String(r.detail.document ?? r.key))];
  return open.length === 0 ? [] : [`old Surat Jalan whose cost is not posted in its year, run ${DELIVERY_COST_TRANSITION_SCRIPT} first: ${named(open)}`];
}
