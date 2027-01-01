// The writes and the undo of e12-delivery-cost-transition (plan: deliveryCostTransition.ts). A note posts its
// cost through ensureNoteCostInTx; only the lines an Invoice left out take a journal written here, because
// that note keeps the stamp INVOICE for the lines the Invoice posted.
import Decimal from 'decimal.js';
import { z } from 'zod';
import { cancelTrail } from '../../utils/cancelClaim';
import { documentJournalNumber } from '../../utils/documentNumber';
import { journalFamilyWhere } from '../../utils/journalFamily';
import type { PeriodRef } from '../../utils/periodGuard';
import type { CorrectionTarget } from '../correctionTarget';
import { ensureNoteCostInTx, noteCostAccountIds, noteCostJournalBase, noteCostRoleAccount, releaseInvoiceCostInTx, voidNoteCostInTx, type NoteType } from '../deliveryCost';
import { syncDeliveryBillingInTx } from '../deliveryBillingSync';
import { deliveryDays } from '../deliveryDays';
import { DOCUMENT_RULE } from '../ledger/accountGuard';
import { sourceKeys } from '../ledger/journalSource';
import { lockPostingAccounts } from '../ledger/postingLocks';
import { postJournal } from '../ledger/postJournal';
import { postableMappedAccount } from '../ledger/systemRoleAccounts';
import { lockArThenSalesInvoiceInTx } from '../salesInvoiceStatus';
import { assertAccrualStartFree } from '../vat/companyTaxChange';
import { yearNameOn } from './correctionDay';
import { ACCRUAL_KEY, invoiceKey, planDeliveryCostTransition, type TransitionScope } from './deliveryCostTransition';
import {
  accrualStart, costTargets, findLateInvoices, loadJournals, loadTransitionNotes, notesOfInvoices, TRANSITION_YEAR_KEY, transitionYear, type AccountCost, type CostJournal,
} from './deliveryCostTransitionFacts';
import { deliveryOrderKey } from './deliveryOrderSplit';
import { effectiveLines } from './effectiveLines';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import { recordRepairDecision } from './repairDecisions';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import type { EffectiveLine } from './repairManifest';
import type { Tx } from './repairPlan';
import type { UndoHandlers } from './repairUndo';

type Target = Extract<CorrectionTarget, { kind: 'POST' }>;
type TargetOf = (deliveryDay: string) => Promise<Target>;

const idsWith = (prefix: string, items: readonly ApprovedRow[]): string[] => items.flatMap(({ row: { key } }) => (key.startsWith(prefix) ? [key.slice(prefix.length)] : []));
const noteIdsOf = (items: readonly ApprovedRow[]): string[] => idsWith(deliveryOrderKey(''), items);
const invoiceIdsOf = (items: readonly ApprovedRow[]): string[] => idsWith(invoiceKey(''), items);

/** costTargets for rows the plan offered: a day that is refused by now is an error. */
async function openTargets(tx: Tx, now: Date): Promise<TargetOf> {
  const targetOf = costTargets(tx, await transitionYear(tx, now), now);
  return async (day) => {
    const target = await targetOf(day);
    if (target.kind === 'REFUSED') throw new Error(`The cost of ${day} cannot be posted: ${target.code}: ${target.message}`);
    return target;
  };
}

const retainedEarnings = async (tx: Tx): Promise<string> => (await postableMappedAccount(tx, 'RETAINED_EARNINGS')).id;
const debitAccount = async (tx: Tx, type: NoteType, { contra }: Target): Promise<string> =>
  (contra === 'ORIGIN' ? (await noteCostRoleAccount(tx, type)).id : retainedEarnings(tx));

async function noteTypes(tx: Tx, ids: readonly string[]): Promise<Map<string, NoteType>> {
  const rows = await tx.deliveryOrder.findMany({ where: { id: { in: [...ids] } }, select: { id: true, noteType: true } });
  return new Map(rows.map((r) => [r.id, r.noteType as NoteType]));
}

const costLines = (debitId: string, costs: readonly AccountCost[]) => {
  const signed = (accountId: string, amount: Decimal) => (amount.gte(0)
    ? { accountId, debit: amount.toFixed(2), credit: '0' } : { accountId, debit: '0', credit: amount.negated().toFixed(2) });
  return [signed(debitId, costs.reduce((sum, c) => sum.plus(c.cost), new Decimal(0))), ...costs.map((c) => signed(c.accountId, c.cost.negated()))];
};

// ---- preview ----

export async function previewTransition(tx: Tx, item: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  if (item.row.key === ACCRUAL_KEY) return [];
  const targetOf = await openTargets(tx, now);
  const lines: EffectiveLine[] = [];
  const [invoiceId] = invoiceIdsOf([item]);
  const [invoice] = invoiceId ? (await findLateInvoices(tx, await transitionYear(tx, now), (await notesOfInvoices(tx, [invoiceId])).get(invoiceId))).filter((i) => i.id === invoiceId) : [];
  for (const j of invoice?.journals ?? []) lines.push(...await effectiveLines(tx, j.items.map((i) => ({ accountId: i.accountId, debit: i.credit, credit: i.debit })), j.fiscalYear.name));
  const notes = invoice?.notes ?? await loadTransitionNotes(tx, noteIdsOf([item]));
  const types = await noteTypes(tx, notes.map((n) => n.note.id));
  for (const { note, day, costs, rest } of notes) {
    const target = await targetOf(day);
    const own = !invoice && note.costPostedBy === 'INVOICE' ? rest : costs;
    if (own.length > 0) lines.push(...await effectiveLines(tx, costLines(await debitAccount(tx, types.get(note.id)!, target), own), await yearNameOn(tx, target.day)));
  }
  return lines;
}

// ---- apply ----

/** Fiscal years, AR and the Invoices, the notes, then every account of the batch once. */
async function lockDocuments(tx: Tx, invoiceIds: readonly string[], noteIds: readonly string[], journalIds: readonly string[]): Promise<void> {
  await tx.$queryRaw`SELECT id FROM fiscal_years ORDER BY start_date FOR SHARE`;
  if (invoiceIds.length > 0) await lockArThenSalesInvoiceInTx(tx, invoiceIds);
  await tx.$queryRaw`SELECT id FROM delivery_orders WHERE id = ANY(${[...noteIds]}::text[]) ORDER BY id FOR UPDATE`;
  const journals = await tx.journalItem.findMany({
    where: { OR: [{ journalEntryId: { in: [...journalIds] } }, { journalEntry: { deliveryCostOf: { id: { in: [...noteIds] } } } }] }, select: { accountId: true }, distinct: ['accountId'],
  });
  const lines = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: { in: [...noteIds] } }, select: { inventoryItemId: true, deliveryOrder: { select: { noteType: true } } } });
  const accountIds: string[] = [];
  for (const type of new Set(lines.map((l) => l.deliveryOrder.noteType as NoteType))) {
    accountIds.push(...await noteCostAccountIds(tx, type, lines.filter((l) => l.deliveryOrder.noteType === type).flatMap((l) => l.inventoryItemId ?? [])));
  }
  await lockPostingAccounts(tx, { accountIds: [...accountIds, await retainedEarnings(tx), ...journals.map((j) => j.accountId)] });
}

async function lock(tx: Tx, items: readonly ApprovedRow[]): Promise<void> {
  if (items.some((i) => i.row.key === ACCRUAL_KEY)) await tx.$queryRaw`SELECT id FROM company_settings WHERE slug = 'default' FOR UPDATE`;
  const invoiceIds = invoiceIdsOf(items);
  const ofInvoices = [...(await notesOfInvoices(tx, invoiceIds)).values()].flat();
  const invoices = await tx.salesInvoice.findMany({ where: { id: { in: invoiceIds } }, select: { invoiceNumber: true } });
  const journals = invoices.length === 0 ? [] : await loadJournals(tx, { OR: invoices.map((i) => journalFamilyWhere(`JV-COGS-${i.invoiceNumber}`)), status: { not: 'Cancelled' } });
  await lockDocuments(tx, invoiceIds, [...noteIdsOf(items), ...ofInvoices], journals.map((j) => j.id));
}

/** What the undo compares: a bill, a return, a closing or a cancel since the run shows here. */
async function stateOf(tx: Tx, noteIds: readonly string[], journalIds: readonly string[]) {
  const notes = await tx.deliveryOrder.findMany({
    where: { id: { in: [...noteIds] } }, orderBy: { id: 'asc' },
    select: {
      id: true, status: true, costPostedBy: true, cogsJournalId: true, billingStatus: true,
      items: { select: { id: true, qtyInvoiced: true, qtyReturnedUnbilled: true, qtyClosed: true }, orderBy: { id: 'asc' } },
    },
  });
  const journals = await tx.journalEntry.findMany({ where: { id: { in: [...journalIds] } }, select: { id: true, status: true }, orderBy: { id: 'asc' } });
  return {
    notes: notes.map(({ items, ...note }) => ({
      ...note, lines: items.map((l) => [l.id, l.qtyInvoiced.toFixed(3), l.qtyReturnedUnbilled.toFixed(3), l.qtyClosed.toFixed(3)]),
    })),
    journals,
  };
}

async function postNoteCost(tx: Tx, noteId: string, target: Target, ctx: RepairRunContext): Promise<string | null> {
  const { journalId } = await ensureNoteCostInTx(tx, noteId, {
    by: 'TRANSITION', actorId: ctx.operatorId, day: target.day, ...(target.contra === 'ORIGIN' ? {} : { contraAccountId: await retainedEarnings(tx) }),
  });
  return journalId;
}

/** The journal of the lines the Invoice left out; the note names it, so a return of them credits its account. */
async function postRestCost(tx: Tx, noteId: string, target: Target, ctx: RepairRunContext): Promise<string> {
  const [{ note, rest }] = await loadTransitionNotes(tx, [noteId]);
  const type = (await noteTypes(tx, [noteId])).get(noteId)!;
  const { journal } = await postJournal(tx, {
    date: new Date(target.day), narration: `HPP Surat Jalan (sisa belum ditagih): ${note.doNumber} - ${note.customer.name}`,
    entryNumber: await documentJournalNumber(tx, noteCostJournalBase(type, note.doNumber)), lines: costLines(await debitAccount(tx, type, target), rest),
    dropEmptyLines: true, sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.deliveryCost(noteId), createdBy: ctx.operatorId, accountRule: DOCUMENT_RULE, partyRule: 'off', now: ctx.now,
  });
  await tx.deliveryOrder.update({ where: { id: noteId }, data: { cogsJournalId: journal.id } });
  await syncDeliveryBillingInTx(tx, [noteId]);
  return journal.id;
}

/** A voided journal the undo posts again; `noteId` of the rest journal a note had of its own. */
const voidedSpec = z.object({ journalId: z.string(), noteId: z.string().nullable() });
const undoSpec = z.object({ kind: z.literal('void-journal'), noteIds: z.array(z.string()), journalIds: z.array(z.string()), voided: z.array(voidedSpec) });
type UndoSpec = z.infer<typeof undoSpec>;

async function applyNote(tx: Tx, noteId: string, item: ApprovedRow, ctx: RepairRunContext): Promise<StepResult> {
  const before = await stateOf(tx, [noteId], []);
  const day = (await deliveryDays(tx, [noteId])).get(noteId)!;
  const target = await (await openTargets(tx, ctx.now))(day);
  const journalId = item.row.cause === 'accepted-rest' ? await postRestCost(tx, noteId, target, ctx) : await postNoteCost(tx, noteId, target, ctx);
  const journalIds = journalId ? [journalId] : [];
  await recordRepairItem(tx, ctx, {
    action: item.row.action, entityType: 'DeliveryOrder', entityId: noteId, before, after: await stateOf(tx, [noteId], journalIds),
    undo: { kind: 'void-journal', noteIds: [noteId], journalIds, voided: [] } satisfies UndoSpec,
  });
  return { journalIds };
}

async function applyInvoice(tx: Tx, invoiceId: string, item: ApprovedRow, ctx: RepairRunContext): Promise<StepResult> {
  const candidates = (await notesOfInvoices(tx, [invoiceId])).get(invoiceId)!;
  const invoice = (await findLateInvoices(tx, await transitionYear(tx, ctx.now), candidates)).find((i) => i.id === invoiceId);
  if (!invoice) throw new Error(`Invoice ${invoiceId} has no cost journal after the transition year`);
  const voided = [
    ...invoice.journals.map((j) => ({ journalId: j.id, noteId: null })),
    ...invoice.notes.flatMap(({ note }) => (note.cogsJournalId ? [{ journalId: note.cogsJournalId, noteId: note.id }] : [])),
  ];
  const oldIds = voided.map((v) => v.journalId);
  const targetOf = await openTargets(tx, ctx.now);

  const before = await stateOf(tx, candidates, oldIds);
  const noteIds = await releaseInvoiceCostInTx(tx, invoiceId, cancelTrail(ctx.operatorId, `HPP dipindah ke Surat Jalan (${ctx.approvalRef})`));
  const days = await deliveryDays(tx, noteIds);
  const journalIds: string[] = [];
  for (const id of noteIds) journalIds.push(...[await postNoteCost(tx, id, await targetOf(days.get(id)!), ctx)].flatMap((j) => j ?? []));
  await recordRepairItem(tx, ctx, {
    action: item.row.action, entityType: 'SalesInvoice', entityId: invoiceId, before, after: await stateOf(tx, noteIds, [...oldIds, ...journalIds]),
    undo: { kind: 'void-journal', noteIds, journalIds, voided } satisfies UndoSpec,
  });
  return { journalIds: [...oldIds, ...journalIds] };
}

async function applyAccrual(tx: Tx, item: ApprovedRow, ctx: RepairRunContext): Promise<StepResult> {
  const settings = await accrualStart(tx);
  if (!settings) throw new Error('company_settings has no default row');
  const from = String(item.row.detail.date);
  await assertAccrualStartFree(tx, settings.from, from);
  await tx.companySettings.update({ where: { id: settings.id }, data: { deliveryAccrualFrom: new Date(from) } });
  await recordRepairItem(tx, ctx, {
    action: item.row.action, entityType: 'CompanySettings', entityId: settings.id, before: { from: settings.from }, after: { from }, undo: { kind: 'restore-columns' },
  });
  return { journalIds: [] };
}

export function deliveryCostTransitionStep(): RepairStep {
  return {
    ledger: true,
    lock,
    current: async (tx, items, ctx) => {
      const ofInvoices = [...(await notesOfInvoices(tx, invoiceIdsOf(items))).values()].flat();
      const scope: TransitionScope = { deliveryOrderIds: [...noteIdsOf(items), ...ofInvoices], ...(items.some((i) => i.row.key === ACCRUAL_KEY) ? {} : { accrual: false }) };
      return new Map((await planDeliveryCostTransition(tx, ctx.now, scope)).map((r) => [r.key, r.fingerprint]));
    },
    apply: async (tx, item, ctx) => {
      // A later run keeps this year (transitionYear); a skipped row holds it in its own decision.
      const { transition_year: year } = item.row.detail;
      // Under the row being applied: TRANSITION-YEAR is no plan row, so it does not count as one the run handled.
      if (year !== undefined) {
        await recordRepairDecision(tx, ctx, { key: TRANSITION_YEAR_KEY, decision: 'apply', amount: null, detail: { transition_year: year } }, item.row.key);
      }
      if (item.row.key === ACCRUAL_KEY) return applyAccrual(tx, item, ctx);
      const [invoiceId] = invoiceIdsOf([item]);
      return invoiceId ? applyInvoice(tx, invoiceId, item, ctx) : applyNote(tx, noteIdsOf([item])[0], item, ctx);
    },
  };
}

// ---- undo ----

const specOf = (item: RepairItemRecord): UndoSpec => undoSpec.parse(item.undo);

/** The Invoice's cost journal again, under the next free number of its family. */
async function repost(tx: Tx, old: CostJournal, operatorId: string, now: Date): Promise<string> {
  const { journal } = await postJournal(tx, {
    date: old.date, narration: old.narration ?? old.entryNumber, entryNumber: await documentJournalNumber(tx, old.entryNumber), lines: old.items.map((l) => ({ ...l, description: l.description ?? undefined })),
    sourceType: old.sourceType ?? 'SYSTEM_DOC', sourceKey: old.sourceKey, createdBy: operatorId, accountRule: DOCUMENT_RULE, partyRule: 'off', now,
  });
  return journal.id;
}

/**
 * `void-journal`: the notes lose the journals of the run and wait again, or go back to their Invoice, whose cost
 * journal is posted again. `restore-columns`: the first accrued month. Refused once a note was billed, returned,
 * closed or cancelled since, or a month was accrued.
 */
export const transitionUndo: UndoHandlers = {
  'void-journal': {
    periods: async (tx, item): Promise<PeriodRef[]> => {
      const { journalIds, voided } = specOf(item);
      return tx.journalEntry.findMany({ where: { id: { in: [...journalIds, ...voided.map((v) => v.journalId)] } }, select: { date: true, fiscalYearId: true } });
    },
    lock: (tx, items) => {
      const specs = items.map(specOf);
      const invoiceIds = items.filter((i) => i.entityType === 'SalesInvoice').map((i) => i.entityId);
      return lockDocuments(tx, invoiceIds, specs.flatMap((s) => s.noteIds), specs.flatMap((s) => s.voided.map((v) => v.journalId)));
    },
    current: (tx, item) => {
      const { noteIds, journalIds, voided } = specOf(item);
      return stateOf(tx, noteIds, [...voided.map((v) => v.journalId), ...journalIds]);
    },
    undo: async (tx, item, { operatorId, approvalRef, now }) => {
      const { noteIds, voided } = specOf(item);
      const trail = cancelTrail(operatorId, `Pembatalan jurnal peralihan (${approvalRef})`);
      for (const id of noteIds) await voidNoteCostInTx(tx, id, trail);
      if (item.entityType === 'DeliveryOrder') return;
      await tx.deliveryOrder.updateMany({ where: { id: { in: noteIds } }, data: { costPostedBy: 'INVOICE' } });
      for (const old of await loadJournals(tx, { id: { in: voided.map((v) => v.journalId) } })) {
        const id = await repost(tx, old, operatorId, now);
        const noteId = voided.find((v) => v.journalId === old.id)?.noteId;
        if (noteId) await tx.deliveryOrder.update({ where: { id: noteId }, data: { cogsJournalId: id } });
      }
    },
  },
  'restore-columns': {
    periods: async () => [],
    lock: async (tx) => { await tx.$queryRaw`SELECT id FROM company_settings WHERE slug = 'default' FOR UPDATE`; },
    current: async (tx) => ({ from: (await accrualStart(tx))?.from ?? null }),
    undo: async (tx, item) => {
      await assertAccrualStartFree(tx, (item.after as { from: string }).from, null);
      await tx.companySettings.update({ where: { id: item.entityId }, data: { deliveryAccrualFrom: null } });
    },
  },
};
