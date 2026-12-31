// A Surat Jalan billed on an invoice that left some of its lines out (E4-R4, E3-R13; plan step 11, PR-11.S3).
// Core of scripts/repair/e11-delivery-order-split.ts. The goods left the stock, but no invoice bills those
// lines and their cost never reached the ledger. The accountant decides per note (question #10): the lines
// move to a new note that waits to be billed, or the note stays and e12-delivery-cost-transition posts their cost. No journal is
// posted and no stock changes: a movement keeps its quantity, value and date and only names the new note.

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { businessToday } from '../../utils/businessDate';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { assertPeriodOpen, businessDay, type PeriodRef } from '../../utils/periodGuard';
import { resolveCogsAccountId } from '../cogsAccount';
import { syncDeliveryBillingInTx } from '../deliveryBillingSync';
import { findInventoryGlDiffs, INVENTORY_GL_TOLERANCE } from '../inventory/inventoryGlCheck';
import { VALUATION_BASELINE_REFERENCE } from '../inventory/inventoryValueMath';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { relinkDeliveryMovements } from '../inventory/inventoryLedger';
import { lockArThenSalesInvoiceInTx } from '../salesInvoiceStatus';
import { unlinkTemporaryNotesFromDoInTx } from '../temporaryDeliveryNote';
import {
  activeInvoiceItems, billedByIds, classifyNote, findPartlyBilledNotes, itemAccounts, loadNotes, noteFacts, ownMovement, periodRefs, unbilledLines, unpostedCost,
  type BilledNote, type InventoryAccountRef, type NoteFacts, type NoteLine, type NoteVerdict, type SplitCause,
} from './deliveryOrderFacts';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep } from './repairBatch';
import type { CorrectionLine } from './repairCorrections';
import { decisionOf, loadRepairDecisions, recordRepairDecision, type LoadedRepairDecision } from './repairDecisions';
import { INVENTORY_VS_GL } from './repairImpact';
import { assertRepairPeriodsOpen, periodStatusNoLock, rowFingerprint, type ImpactRow, type PeriodStatus, type RepairPlanRow, type Tx } from './repairPlan';
import type { UndoHandler } from './repairUndo';

export const DELIVERY_ORDER_SPLIT_SCRIPT = 'e11-delivery-order-split';
const SPLIT_NOTE = 'split-note';
const SPLIT_TODAY = 'split-today';
const ACCEPT = 'accept';

/** RepairPlanRow.key of a note, and the key of its decision. */
export const deliveryOrderKey = (deliveryOrderId: string): string => `DO-${deliveryOrderId}`;
const noteIdOf = (key: string): string => key.slice('DO-'.length);

/** One unbilled line of an accepted note, in `detail.lines` of its decision (loadRepairDecisions): what waited for e12-delivery-cost-transition. */
export interface AcceptedLine {
  lineId: string;
  inventoryItemId: string | null;
  /** Inventory account that still holds the cost; null for a line without an inventory item. */
  accountId: string | null;
  accountNumber: string | null;
  movementId: string | null;
  quantity: string;
  /** Cost that left the value book and is not in the ledger's COGS, 2 decimals. */
  value: string;
}

/** What the reader of the CSV can do about the row. */
const WAY_OUT: Record<SplitCause, string> = {
  'partly-billed': 'split: the lines wait on a new note to be billed; accept: nothing changes here and e12-delivery-cost-transition posts their cost; they can be billed or closed afterwards',
  'from-invoice': 'made from its invoice, which moved the stock itself: never split',
  accepted: 'already accepted; undo that run to decide again',
  'document-inactive': 'the note or its invoice is a draft or cancelled, check the documents; accept covers the unbilled lines only',
  'no-line-billed': 'no line is linked to the invoice, which may bill the goods all the same: compare the two first',
  'billed-without-link': 'an invoice line without a link (invoice_lines_without_note) has the same item or name and may bill these goods: compare the two first',
  'no-movement': 'an unbilled line has no active stock-out of the note, so a new note could not be billed',
  'movement-journal': 'the stock-out has a journal of its own: billing it would post the cost twice',
  'ledger-short': 'the ledger does not hold the cost of all partly billed notes on this account (inventory_gap), some may be posted already, and a split or an accept would post it twice: check first',
  'free-invoice-line': 'an invoice line typed without an item (invoice_lines_without_note) may bill these goods under another name, and a split would bill them twice: check first',
};

const closedNote = (todayOpen: boolean): string => `accept: nothing changes here and e12-delivery-cost-transition posts the cost; ${todayOpen
  ? 'split-today: the revenue falls in the current period; the cost stays with the day of the stock-out, which e12-delivery-cost-transition posts'
  : 'split-today is not offered, because today is in no open period'}`;

const zero = new Prisma.Decimal(0);
const sum = (values: readonly Prisma.Decimal[]): Prisma.Decimal => values.reduce((s, v) => s.plus(v), zero);

interface AccountCost extends InventoryAccountRef {
  cost: Prisma.Decimal;
}

/** Unposted cost of the unbilled lines per inventory account, by account number. */
function costByAccount(note: BilledNote, accountOf: (line: NoteLine) => InventoryAccountRef | null): AccountCost[] {
  const lines = unbilledLines(note).flatMap((l) => {
    const account = accountOf(l);
    return account ? [{ ...account, cost: unpostedCost(note, l) }] : [];
  });
  const accounts = new Map(lines.map((l) => [l.id, l]));
  return [...accounts.values()]
    .map((a) => ({ ...a, cost: sum(lines.filter((l) => l.id === a.id).map((l) => l.cost)) }))
    .filter((a) => !a.cost.isZero())
    .sort((a, b) => (a.accountNumber < b.accountNumber ? -1 : 1));
}

interface Candidate {
  note: BilledNote;
  period: PeriodStatus;
  /** What the note and its period tell. */
  facts: Omit<NoteFacts, 'ledgerShort' | 'accepted' | 'todayOpen'>;
  costs: AccountCost[];
}

/** What the plan adds to the facts of every note. */
interface Judgement {
  todayOpen: boolean;
  accepted: ReadonlyMap<string, LoadedRepairDecision>;
  /** Inventory accounts of shortAccounts. */
  short: ReadonlySet<string>;
}

function judge({ note, facts, costs }: Candidate, { todayOpen, accepted, short }: Judgement): NoteVerdict {
  return classifyNote({ ...facts, todayOpen, accepted: accepted.get(deliveryOrderKey(note.id))?.decision === ACCEPT, ledgerShort: costs.some((c) => short.has(c.id)) });
}

/** Ledger minus value book minus notes whose cost waits, by inventory account (the check Inventory vs GL). */
async function inventoryGaps(tx: Tx, candidates: readonly Candidate[]): Promise<Map<string, Prisma.Decimal>> {
  const accountIds = [...new Set(candidates.flatMap((c) => c.costs.map((a) => a.id)))];
  if (accountIds.length === 0) return new Map();
  const { accounts } = await findInventoryGlDiffs(tx, { accountIds });
  return new Map(accounts.map((a) => [a.accountId ?? '', new Prisma.Decimal(a.difference.toString())]));
}

/**
 * Effect of the valuation baseline rows on ledger minus value book, per inventory account: value the release set
 * without a journal, which e11-inventory-gl-align posts later (its `unexplained-before`), never a posted cost.
 */
async function baselineEffects(tx: Tx, accountIds: readonly string[]): Promise<Map<string, Prisma.Decimal>> {
  if (accountIds.length === 0) return new Map();
  const role = await inventoryAccountFor(tx, { accountId: null });
  const rows = await tx.$queryRaw<{ accountId: string; effect: string }[]>`
    SELECT COALESCE(i.account_id, ${role}) AS "accountId", SUM(-m.value_delta)::text AS effect
      FROM stock_movements m JOIN inventory_items i ON i.id = m.item_id
     WHERE m.reference_type = ${VALUATION_BASELINE_REFERENCE} AND NOT m.is_cancelled AND m.value_delta <> 0
       AND COALESCE(i.account_id, ${role}) = ANY(${[...accountIds]}::text[])
     GROUP BY 1`;
  return new Map(rows.map((r) => [r.accountId, new Prisma.Decimal(r.effect)]));
}

/**
 * Accounts whose gap does not cover the unposted cost of every partly billed note on them, whatever its
 * class. Past zero, some of that cost was already posted another way (a manual journal) and billing a new
 * note would post it again. Which note it was cannot be told, so all of them wait. A finished split lowers
 * both sides alike, so a resumed run finds the same accounts. A shortfall the valuation baseline explains is no
 * posted cost (owner decision 22: the default decisions finish the runbook): the account is short only when the
 * gap is short with and without that effect, so this never flags more than the gap alone.
 */
function shortAccounts(candidates: readonly Candidate[], gaps: ReadonlyMap<string, Prisma.Decimal>, effects: ReadonlyMap<string, Prisma.Decimal>): Set<string> {
  const unposted = (id: string): Prisma.Decimal => sum(candidates.flatMap((c) => c.costs.filter((a) => a.id === id).map((a) => a.cost)));
  const short = (gap: Prisma.Decimal, id: string): boolean => gap.minus(unposted(id)).lt(INVENTORY_GL_TOLERANCE.negated());
  return new Set([...gaps].filter(([id, gap]) => short(gap, id) && short(gap.minus(effects.get(id) ?? zero), id)).map(([id]) => id));
}

/** Difference of Inventory vs GL per account of the note, before and after its decision, for the effective CSV; only a split changes it. */
export async function splitImpact(tx: Tx, { row, decision }: ApprovedRow): Promise<ImpactRow[]> {
  const candidates = await loadCandidates(tx, [noteIdOf(row.key)]);
  const gaps = await inventoryGaps(tx, candidates);
  return candidates.flatMap((c) => c.costs).map(({ id, accountNumber, cost }) => {
    const before = gaps.get(id) ?? zero;
    return { scope: 'register', role: INVENTORY_VS_GL, key: id, label: accountNumber, before, after: decision === ACCEPT ? before : before.minus(cost) };
  });
}

const lineText = (note: BilledNote) => (l: NoteLine): string => {
  const out = ownMovement(note, l);
  return `${l.itemName} ${l.quantity} ${l.unit}${out ? ` cost ${out.valueDelta.negated().toFixed(2)} (${out.movementNumber})` : ''}`;
};

function noteText({ facts }: Candidate, { cause }: NoteVerdict, todayOpen: boolean): string {
  if (facts.period === 'no-fiscal-year') return 'no fiscal year holds the date of the note: create it first';
  if (facts.period === null) return WAY_OUT[cause];
  if (cause === 'partly-billed') return closedNote(todayOpen);
  return cause === 'ledger-short' || cause === 'free-invoice-line' ? `${closedNote(todayOpen)}. But ${WAY_OUT[cause]}` : WAY_OUT[cause];
}

/** The columns the accountant reads. */
function detailOf(c: Candidate, verdict: NoteVerdict, gaps: ReadonlyMap<string, Prisma.Decimal>, { todayOpen, accepted }: Judgement): RepairPlanRow['detail'] {
  const { note, costs } = c;
  const { invoice } = note;
  const gapLess = (taken: (a: AccountCost) => Prisma.Decimal): string | null =>
    costs.map((a) => `${a.accountNumber} ${(gaps.get(a.id) ?? zero).minus(taken(a)).toFixed(2)}`).join(', ') || null;
  return {
    document: note.doNumber,
    date: businessDay(note.date),
    accounts: costs.map((a) => `${a.accountNumber} ${a.cost.toFixed(2)}`).join(', '),
    party: note.customer.name,
    invoice: invoice && `${invoice.invoiceNumber} ${invoice.status} ${businessDay(invoice.date)}`,
    billed: note.items.filter((l) => l.invoiceItems.length > 0).map(lineText(note)).join(', ') || null,
    unbilled: unbilledLines(note).map(lineText(note)).join(', '),
    invoice_lines_without_note: invoice?.items.map((i) => `${i.itemName} ${i.quantity} ${i.unit} ${i.amount.toFixed(2)}`).join(', ') || null,
    // Today's gap, which accept and skip leave as it is, and the gap after this split alone. The effective CSV has it after all decisions.
    inventory_gap: gapLess(() => zero),
    inventory_gap_if_split: gapLess((a) => a.cost),
    accepted_by_run: verdict.cause === 'accepted' ? accepted.get(deliveryOrderKey(note.id))?.runId ?? null : null,
    note: noteText(c, verdict, todayOpen),
  };
}

/** COGS / inventory of today, for corrections.csv; inventory belongs to the transition, so 11.G1 does not post the group. */
function correctionOf(costs: Candidate['costs'], cogsNumber: string | null, doNumber: string): CorrectionLine[] | undefined {
  if (!cogsNumber || costs.length === 0) return undefined;
  const line = (accountNumber: string, amount: Prisma.Decimal): CorrectionLine => ({
    kind: 'doc', accountNumber, debit: amount.isPos() ? amount : zero, credit: amount.isPos() ? zero : amount.negated(), memo: `HPP baris tak tertagih ${doNumber}`,
  });
  return [line(cogsNumber, sum(costs.map((a) => a.cost))), ...costs.map((a) => line(a.accountNumber, a.cost.negated()))];
}

/** Everything a decision rests on. The amounts of the gap are not part of it: `cause` tells when they matter. */
function fingerprintOf(note: BilledNote, { cls, cause }: NoteVerdict): string {
  return rowFingerprint(cls, SPLIT_NOTE, {
    cause, note: [note.doNumber, note.status, note.date, note.fiscalYearId, note.partyId, note.invoiceId, note.salesOrderId],
    invoice: note.invoice?.status,
    lines: note.items.map((l) => [
      l.id, l.inventoryItemId, l.warehouseId, l.quantity.toFixed(3), l.unit, billedByIds(l), l.inventoryItem?.accountId,
      l.stockMovement && [l.stockMovement.id, l.stockMovement.isCancelled, l.stockMovement.referenceId, l.stockMovement.valueDelta.toFixed(2),
        l.stockMovement.date, l.stockMovement.fiscalYearId, l.stockMovement.journalEntryId],
    ]),
  });
}

async function loadCandidates(tx: Tx, ids: readonly string[]): Promise<Candidate[]> {
  const notes = await loadNotes(tx, ids);
  if (notes.length === 0) return [];
  const accountOf = await itemAccounts(tx, notes);
  const found: Candidate[] = [];
  for (const note of notes) {
    const period = await periodStatusNoLock(tx, periodRefs(note));
    found.push({ note, period, costs: costByAccount(note, accountOf), facts: { ...noteFacts(note), period: period.cls } });
  }
  return found;
}

/** Midnight UTC of the business day of the run, as document dates are stored. */
const todayOf = (now: Date): Date => new Date(`${businessToday(now)}T00:00:00.000Z`);

export interface SplitScope {
  /** Only these notes; the whole book without it. */
  deliveryOrderIds?: readonly string[];
}

/** Every partly billed note, classified. Reads only, without locks. */
export async function planDeliveryOrderSplit(tx: Tx, now: Date, { deliveryOrderIds }: SplitScope = {}): Promise<RepairPlanRow[]> {
  const candidates = await loadCandidates(tx, await findPartlyBilledNotes(tx, deliveryOrderIds));
  if (candidates.length === 0) return [];
  // The current run has no end yet, so its own decisions do not count here.
  const accepted = await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT, { unfinished: 'ignore' });
  const todayOpen = (await periodStatusNoLock(tx, [{ date: todayOf(now) }])).cls === null;
  const gaps = await inventoryGaps(tx, candidates);
  const effects = await baselineEffects(tx, [...gaps.keys()]);
  const judgement: Judgement = { todayOpen, accepted, short: shortAccounts(candidates, gaps, effects) };
  const cogsId = await resolveCogsAccountId(tx);
  const cogs = cogsId ? await tx.account.findUnique({ where: { id: cogsId }, select: { accountNumber: true } }) : null;
  const rows: RepairPlanRow[] = [];
  for (const c of candidates) {
    const { note, period, costs } = c;
    const verdict = judge(c, judgement);
    // The cost belongs to the year of the delivery, also when a stale stored year closes the row.
    const origin = await periodStatusNoLock(tx, [{ date: note.date }]);
    rows.push({
      key: deliveryOrderKey(note.id), cls: verdict.cls, action: SPLIT_NOTE, cause: verdict.cause, choices: verdict.choices, fingerprint: fingerprintOf(note, verdict),
      fiscalYear: period.fiscalYear, yearClosed: period.yearClosed, originFiscalYear: origin.fiscalYear, originClosed: origin.yearClosed,
      amount: sum(costs.map((a) => a.cost)),
      detail: detailOf(c, verdict, gaps, judgement),
      correction: verdict.cls === 'closed-year' && verdict.cause === 'partly-billed' ? correctionOf(costs, cogs?.accountNumber ?? null, note.doNumber) : undefined,
    });
  }
  return rows;
}

/** Fiscal years first, as a year close takes them, then step 1 of stockLocks.ts: AR, the invoices, the notes. */
async function lockNotes(tx: Tx, noteIds: readonly string[]): Promise<void> {
  const ids = [...noteIds];
  await tx.$queryRaw`SELECT id FROM fiscal_years ORDER BY start_date FOR SHARE`;
  const billed = await tx.deliveryOrder.findMany({ where: { id: { in: ids }, invoiceId: { not: null } }, select: { invoiceId: true } });
  await lockArThenSalesInvoiceInTx(tx, [...new Set(billed.flatMap((n) => n.invoiceId ?? []))]);
  await tx.$queryRaw`SELECT id FROM delivery_orders WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
}

/** The notes with their lines and movements in the order of `ids`, as the audit row keeps them. */
async function stateOf(tx: Tx, ids: readonly string[]): Promise<Record<string, unknown>[]> {
  const notes = await loadNotes(tx, ids);
  return ids.flatMap((id) => notes.find((n) => n.id === id) ?? []).map((n) => ({
    id: n.id, doNumber: n.doNumber, date: n.date, status: n.status, partyId: n.partyId, fiscalYearId: n.fiscalYearId, invoiceId: n.invoiceId, salesOrderId: n.salesOrderId,
    billingStatus: n.billingStatus, costPostedBy: n.costPostedBy,
    lines: n.items.map((l) => ({
      id: l.id, inventoryItemId: l.inventoryItemId, warehouseId: l.warehouseId, quantity: l.quantity, unit: l.unit, invoiceItemId: billedByIds(l), movement: l.stockMovement,
    })),
  }));
}

/** Moves lines to another note with their movements; each group of movements gets the number it is given. */
async function moveLines(tx: Tx, input: {
  lineIds: readonly string[]; from: string; to: string; movements: readonly { id: string; number: string | null }[];
}): Promise<void> {
  const { lineIds, from, to, movements } = input;
  const { count } = await tx.deliveryOrderItem.updateMany({
    where: { id: { in: [...lineIds] }, deliveryOrderId: from, invoiceItems: { none: activeInvoiceItems } }, data: { deliveryOrderId: to },
  });
  if (count !== lineIds.length) throw new Error(`Lines of ${deliveryOrderKey(from)} changed under the lock: ${count} of ${lineIds.length} left`);
  for (const number of new Set(movements.map((m) => m.number))) {
    await relinkDeliveryMovements(tx, movements.filter((m) => m.number === number).map((m) => m.id), { id: from }, { id: to, doNumber: number });
  }
}

/** The unbilled lines on a note of their own: of the day of the old one, or of today. */
async function splitNote(tx: Tx, note: BilledNote, decision: string, ctx: RepairRunContext): Promise<void> {
  const date = decision === SPLIT_TODAY ? todayOf(ctx.now) : note.date;
  await assertRepairPeriodsOpen(tx, decision === SPLIT_TODAY ? [{ date }] : periodRefs(note));
  const year = await assertPeriodOpen(tx, { date }, 'surat jalan');
  const before = await stateOf(tx, [note.id]);
  const created = await tx.deliveryOrder.create({
    data: {
      doNumber: await generateDocumentNumber(tx, 'DO', date, year.id), date, partyId: note.partyId, status: 'Submitted', notes: `Pecahan dari ${note.doNumber}`,
      nomorMobil: note.nomorMobil, driverName: note.driverName, recipientName: note.recipientName, salesOrderId: note.salesOrderId,
      fiscalYearId: year.id, createdBy: ctx.operatorId, submittedAt: ctx.now,
    },
    select: { id: true, doNumber: true },
  });
  const lines = unbilledLines(note);
  const outs = lines.flatMap((l) => ownMovement(note, l) ?? []);
  const lineIds = lines.map((l) => l.id);
  await moveLines(tx, { lineIds, from: note.id, to: created.id, movements: outs.map((m) => ({ id: m.id, number: created.doNumber })) });
  await syncDeliveryBillingInTx(tx, [note.id, created.id]);
  await recordRepairItem(tx, ctx, {
    action: decision, entityType: 'DeliveryOrder', entityId: note.id, before, after: await stateOf(tx, [note.id, created.id]),
    undo: {
      kind: 'merge-delivery-order', newId: created.id, lineIds, movementIds: outs.map((m) => m.id), referenceNumbers: outs.map((m) => m.referenceNumber),
    } satisfies MergeSpec,
  });
}

/** Keeps the note as it is and leaves the transition the cost per line; the batch has already recorded the decision without them. */
async function acceptNote(tx: Tx, note: BilledNote, item: ApprovedRow, ctx: RepairRunContext): Promise<void> {
  const accountOf = await itemAccounts(tx, [note]);
  const lines = unbilledLines(note).map((l): AcceptedLine => {
    const account = accountOf(l);
    return {
      lineId: l.id, inventoryItemId: l.inventoryItemId, accountId: account?.id ?? null, accountNumber: account?.accountNumber ?? null,
      movementId: ownMovement(note, l)?.id ?? null, quantity: l.quantity.toFixed(3), value: unpostedCost(note, l).toFixed(2),
    };
  });
  const decision = decisionOf(item);
  await recordRepairDecision(tx, ctx, { ...decision, detail: { ...decision.detail, lines } });
}

export function deliveryOrderSplitStep(): RepairStep {
  const idsOf = (items: readonly ApprovedRow[]): string[] => items.map((i) => noteIdOf(i.row.key));
  return {
    ledger: false,
    lock: (tx, items) => lockNotes(tx, idsOf(items)),
    current: async (tx, items) => {
      const causes = new Map(items.map((i) => [i.row.key, i.row.cause]));
      return new Map((await loadCandidates(tx, idsOf(items))).map(({ note, facts }) => {
        const key = deliveryOrderKey(note.id);
        // The ledger was compared for all notes together when the apply read the plan again; todayOpen only decides the choices, which the approval has fixed.
        const verdict = classifyNote({ ...facts, accepted: false, todayOpen: false, ledgerShort: causes.get(key) === 'ledger-short' });
        return [key, fingerprintOf(note, verdict)];
      }));
    },
    apply: async (tx, item, ctx) => {
      const [note] = await loadNotes(tx, idsOf([item]));
      await (item.decision === ACCEPT ? acceptNote(tx, note, item, ctx) : splitNote(tx, note, item.decision, ctx));
    },
  };
}

const mergeSpec = z.object({
  kind: z.literal('merge-delivery-order'), newId: z.string(), lineIds: z.array(z.string()), movementIds: z.array(z.string()),
  /** Old reference number per movement. */
  referenceNumbers: z.array(z.string().nullable()),
});
type MergeSpec = z.infer<typeof mergeSpec>;

/**
 * Undo kind `merge-delivery-order`: the lines go back to their note and the new one is cancelled, not
 * deleted, because its number may be on paper; as with any cancelled note, the temporary notes linked to it
 * are open again. Refused once either note, a line or a movement changed, so
 * also when the new note is billed.
 */
export const mergeDeliveryOrder: UndoHandler = {
  periods: async (tx, item) => {
    const { newId } = mergeSpec.parse(item.undo);
    // A split of today never needed the period of the old note to be open.
    const notes = await loadNotes(tx, item.action === SPLIT_TODAY ? [newId] : [item.entityId, newId]);
    return notes.flatMap((n): PeriodRef[] => (item.action === SPLIT_TODAY ? [{ date: n.date, fiscalYearId: n.fiscalYearId }] : periodRefs(n)));
  },
  lock: (tx, items) => lockNotes(tx, items.flatMap((i) => [i.entityId, mergeSpec.parse(i.undo).newId])),
  current: (tx, item) => stateOf(tx, [item.entityId, mergeSpec.parse(item.undo).newId]),
  undo: async (tx, item: RepairItemRecord, { now }) => {
    const { newId, lineIds, movementIds, referenceNumbers } = mergeSpec.parse(item.undo);
    await moveLines(tx, { lineIds, from: newId, to: item.entityId, movements: movementIds.map((id, i) => ({ id, number: referenceNumbers[i] })) });
    await unlinkTemporaryNotesFromDoInTx(tx, newId);
    await tx.deliveryOrder.update({ where: { id: newId }, data: { status: 'Cancelled', cancelledAt: now } });
    await syncDeliveryBillingInTx(tx, [item.entityId, newId]);
  },
};
