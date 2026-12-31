// Closing what a delivery note will not bill, and reopening it (rule 28; plan section 1.3 point 4). Both are
// dated rows, because the accrual of an earlier month must see the rest as it was then.
//
// Lock order: the note, then every account once (AR first), as services/inventory/stockLocks.ts tells.
import type { Prisma } from '@prisma/client';
import type Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { voidJournalByIdInTx } from '../utils/journalCancel';
import type { JournalLineInput } from '../utils/journalLineRules';
import { accrualLockIds } from './accrual/accrualLocks';
import { dayIsOpen, monthOf } from './accrual/accrualMonths';
import { syncDeliveryBillingInTx } from './deliveryBillingSync';
import { noteCostRoleAccount } from './deliveryCost';
import { planRestClose, planRestReopen, type RestClosePlan, type RestReopenPlan } from './deliveryRestRules';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { sourceKeys } from './ledger/journalSource';
import { lockPostingAccounts } from './ledger/postingLocks';
import { postJournal } from './ledger/postJournal';
import { postableMappedAccount } from './ledger/systemRoleAccounts';
import { refreshDeliveryAccrualInTx } from './revenueAccrual';

type Tx = Prisma.TransactionClient;

export { REST_REASON_MIN } from './deliveryRestRules';

export const REST_CLOSE_KINDS = ['SHORT', 'NOT_CHARGED'] as const;
/** SHORT: less was received, no journal. NOT_CHARGED: received but not billed, its VAT stays due. */
export type RestCloseKind = (typeof REST_CLOSE_KINDS)[number];

export interface CloseRestInput {
  deliveryOrderId: string;
  kind: RestCloseKind;
  reason: string;
  /** YYYY-MM-DD. */
  day: string;
  /** Default: the whole rest of every line. */
  lines?: ReadonlyArray<{ deliveryOrderItemId: string; quantity: Decimal.Value }>;
}

export interface ReopenRestInput {
  closureId: string;
  reason: string;
  /** YYYY-MM-DD. */
  day: string;
}

export interface RestClosureResult {
  closureId: string;
  /** Journal of the VAT that stays due, or of its opposite on a reopening; null when none was posted. */
  journalId: string | null;
}

const dateColumn = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const lockNote = (tx: Tx, noteId: string) => tx.$queryRaw`SELECT id FROM delivery_orders WHERE id = ${noteId} FOR UPDATE`;

interface VatJournal {
  day: string;
  entryNumber: string;
  sourceKey: string;
  narration: string;
  lines: JournalLineInput[];
}

async function postVatJournal(tx: Tx, { day, ...entry }: VatJournal, actorId: string): Promise<string> {
  const { journal } = await postJournal(tx, {
    ...entry, date: new Date(day), sourceType: 'SYSTEM_DOC', createdBy: actorId, accountRule: DOCUMENT_RULE, partyRule: 'off',
  });
  return journal.id;
}

/** DR cost of goods sold / CR output VAT for the VAT of goods received and not charged. */
async function closingVatJournal(tx: Tx, { note, vat, day }: RestClosePlan, no: number): Promise<VatJournal | null> {
  if (vat.isZero()) return null;
  const [cost, tax] = [await noteCostRoleAccount(tx, 'SALES'), await postableMappedAccount(tx, 'TAX_OUTPUT')];
  const label = `PPN sisa tidak ditagih: ${note.doNumber}`;
  return {
    day, entryNumber: `JV-TSJ-${note.doNumber}-${no}`, sourceKey: sourceKeys.deliveryCloseVat(note.id, no), narration: `${label} - ${note.customer.name}`,
    lines: [
      { accountId: cost.id, debit: vat.toFixed(2), credit: 0, description: label },
      { accountId: tax.id, debit: 0, credit: vat.toFixed(2), description: label },
    ],
  };
}

export async function closeDeliveryRestInTx(tx: Tx, input: CloseRestInput, actorId: string): Promise<RestClosureResult> {
  await lockNote(tx, input.deliveryOrderId);
  const plan = await planRestClose(tx, input);
  const { note, day } = plan;
  const no = (note.restClosures.at(-1)?.no ?? 0) + 1;
  const journal = await closingVatJournal(tx, plan, no);
  await lockPostingAccounts(tx, { accountIds: [...(journal?.lines ?? []).map((l) => l.accountId), ...(await accrualLockIds(tx, [note.id], day))] });

  const closure = await tx.deliveryRestClosure.create({
    data: {
      deliveryOrderId: note.id, no, kind: plan.kind, reason: plan.reason, closedDay: dateColumn(day), closedBy: actorId,
      vatJournalId: journal && (await postVatJournal(tx, journal, actorId)),
      lines: { create: plan.lines.map((l) => ({ deliveryOrderItemId: l.deliveryOrderItemId, quantity: l.quantity.toFixed(3) })) },
    },
  });
  await syncDeliveryBillingInTx(tx, [note.id]);
  await refreshDeliveryAccrualInTx(tx, [note.id], { fromDay: day, byPerson: true, actorId });
  return { closureId: closure.id, journalId: closure.vatJournalId };
}

/**
 * Takes the VAT back by voiding its journal within the open month of the closing, else by the opposite on the
 * reopening day: the closing still counts at the ends of the months in between, so nothing would replace it there.
 */
async function takeVatBack(tx: Tx, { note, closure, day }: RestReopenPlan, voidIt: boolean, actorId: string): Promise<string | null> {
  const posted = closure.vatJournal;
  if (!posted || posted.status === 'Cancelled') return null;
  if (voidIt) {
    await voidJournalByIdInTx(tx, posted.id, 'jurnal');
    return null;
  }
  const label = `Pembalik PPN sisa tidak ditagih: ${note.doNumber}`;
  return postVatJournal(tx, {
    day, entryNumber: `JV-TSJ-${note.doNumber}-${closure.no}-B`, sourceKey: sourceKeys.deliveryCloseVatBack(note.id, closure.no),
    narration: `${label} - ${note.customer.name}`,
    lines: posted.items.map((l) => ({ accountId: l.accountId, debit: l.credit.toFixed(2), credit: l.debit.toFixed(2), description: label })),
  }, actorId);
}

export async function reopenDeliveryRestInTx(tx: Tx, input: ReopenRestInput, actorId: string): Promise<RestClosureResult> {
  const target = await tx.deliveryRestClosure.findUnique({ where: { id: input.closureId }, select: { deliveryOrderId: true } });
  if (!target) throw new BusinessError('Penutupan sisa tidak ditemukan di Surat Jalan ini.');
  await lockNote(tx, target.deliveryOrderId);
  const plan = await planRestReopen(tx, target.deliveryOrderId, input);
  const { note, closure, day, reason } = plan;
  await lockPostingAccounts(tx, { accountIds: [...(closure.vatJournal?.items ?? []).map((l) => l.accountId), ...(await accrualLockIds(tx, [note.id], day))] });

  const closedDay = closure.closedDay.toISOString().slice(0, 10);
  const voidIt = monthOf(closedDay) === monthOf(day) && await dayIsOpen(tx, closedDay, true);
  const reopenVatJournalId = await takeVatBack(tx, plan, voidIt, actorId);
  await tx.deliveryRestClosure.update({
    where: { id: closure.id }, data: { reopenedDay: dateColumn(day), reopenedBy: actorId, reopenReason: reason, reopenVatJournalId },
  });
  await syncDeliveryBillingInTx(tx, [note.id]);
  await refreshDeliveryAccrualInTx(tx, [note.id], { fromDay: day, byPerson: true, actorId });
  return { closureId: closure.id, journalId: reopenVatJournalId };
}
