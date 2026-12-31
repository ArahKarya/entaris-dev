/**
 * Posts a sales return of goods that are not billed yet (services/salesReturnDeliveryPlan.ts), in the caller's
 * transaction:
 * - one journal on the return date, DR inventory (+ DR PPN Keluaran for goods given away) / CR the account the
 *   note's cost was debited to; no Retur Penjualan, no receivable. None when nothing goes back in value;
 * - an In through the value ledger per restocked line;
 * - the note's billing state and its month-end accrual, which now see the smaller rest.
 * Lock order (services/inventory/stockLocks.ts): note -> items -> numbers -> accounts.
 */
import type { Prisma } from '@prisma/client';
import { logger } from '../lib/logger';
import { generateDocumentNumber } from '../utils/documentNumber';
import { businessDay } from '../utils/periodGuard';
import { accrualLockIds } from './accrual/accrualLocks';
import { isFreeGoodsNote, noteCostAccountIds, postWaitingCostsInTx, type NoteType } from './deliveryCost';
import { syncDeliveryBillingInTx } from './deliveryBillingSync';
import { lockInventoryRows } from './inventory/stockLocks';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { postJournal } from './ledger/postJournal';
import { postableMappedAccount } from './ledger/systemRoleAccounts';
import { refreshDeliveryAccrualInTx } from './revenueAccrual';
import { planDeliveryReturnInTx, type DeliveryReturnPlan } from './salesReturnDeliveryPlan';
import type { DeliveryReturnInput } from './salesReturnPlan';
import { lockReturnAccounts, restockReturnLinesInTx, type RestockedValue } from './salesReturnRestock';

type Tx = Prisma.TransactionClient;

/**
 * Number of the cost journal, as on the note: JV-COGS-<return> gives back cost of goods sold (the cost reports
 * read that family), JV-<return> gives back a sample, donation or replacement.
 */
const journalNumber = (type: NoteType, returnNumber: string): string => (isFreeGoodsNote(type) ? `JV-${returnNumber}` : `JV-COGS-${returnNumber}`);

function createReturn(tx: Tx, plan: DeliveryReturnPlan, body: DeliveryReturnInput, returnNumber: string, userId: string) {
  return tx.salesReturn.create({
    data: {
      returnNumber, date: plan.date, partyId: plan.note.partyId, deliveryOrderId: plan.note.id, status: 'Submitted',
      subtotal: 0, taxAmount: plan.taxAmount.toFixed(2), pphAmount: 0, totalReturn: 0, arReducedAmount: 0, creditCreatedAmount: 0,
      buyerNoteNumber: body.buyerNoteNumber || null, reason: body.reason || null, notes: body.notes || null,
      fiscalYearId: plan.fiscalYearId, createdBy: userId, submittedAt: new Date(),
      items: {
        create: plan.lines.map((l) => ({
          deliveryOrderItemId: l.deliveryOrderItemId, inventoryItemId: l.inventoryItemId, warehouseId: l.warehouseId, accountId: l.costAccountId,
          itemName: l.itemName, quantity: l.quantity, unit: l.unit, rate: 0, amount: 0, taxAmount: l.taxAmount.toFixed(2),
          restock: l.restock, unitCostLoaded: l.unitCostLoaded,
        })),
      },
    },
    include: { items: true },
  });
}

async function postReturnJournal(tx: Tx, plan: DeliveryReturnPlan, back: RestockedValue, taxAccountId: string | null, doc: { returnNumber: string; userId: string }) {
  if (back.total.isZero() && plan.taxAmount.isZero()) return;
  const { returnNumber, userId } = doc;
  const { note } = plan;
  await postJournal(tx, {
    date: plan.date,
    narration: `Retur Surat Jalan ${note.doNumber}: ${returnNumber} - ${note.customerName}`,
    entryNumber: journalNumber(note.noteType, returnNumber),
    lines: [
      ...[...back.inventory].map(([accountId, { amount, names }]) => ({
        accountId, debit: amount.toFixed(2), credit: 0, description: `Persediaan masuk (retur) ${names.join(', ')}: ${returnNumber}`,
      })),
      ...(taxAccountId ? [{ accountId: taxAccountId, debit: plan.taxAmount.toFixed(2), credit: 0, description: `PPN Keluaran (retur): ${returnNumber}` }] : []),
      { accountId: plan.lines[0]!.costAccountId, debit: 0, credit: back.total.plus(plan.taxAmount).toFixed(2), description: `Balik biaya Surat Jalan ${note.doNumber}: ${returnNumber}` },
    ],
    sourceType: 'SYSTEM_DOC',
    createdBy: userId,
    accountRule: DOCUMENT_RULE,
    partyRule: 'off',
    expectFiscalYearId: plan.fiscalYearId,
  });
}

/** Returns the id of the posted return. */
export async function submitDeliveryReturnInTx(tx: Tx, body: DeliveryReturnInput, userId: string): Promise<string> {
  const plan = await planDeliveryReturnInTx(tx, body, { lock: true });
  const { note } = plan;
  const restocked = plan.lines.filter((l) => l.restock);
  const { items: lockedItems } = await lockInventoryRows(tx, {
    itemIds: restocked.map((l) => l.inventoryItemId!),
    pairs: restocked.map((l) => ({ itemId: l.inventoryItemId!, warehouseId: l.warehouseId! })),
  });
  const returnNumber = await generateDocumentNumber(tx, 'RN', plan.date, plan.fiscalYearId);
  const taxAccountId = plan.taxAmount.isZero() ? null : (await postableMappedAccount(tx, 'TAX_OUTPUT')).id;
  const waitingAccounts = plan.costWaiting ? await noteCostAccountIds(tx, note.noteType, await itemsOf(tx, note.id)) : [];
  await lockReturnAccounts(tx, {
    date: plan.date, restocked, givesCredit: false,
    accountIds: [
      ...plan.lines.map((l) => l.costAccountId), ...waitingAccounts, ...(taxAccountId ? [taxAccountId] : []),
      ...await accrualLockIds(tx, [note.id], businessDay(plan.date)),
    ],
    settles: [...lockedItems.values()].some((item) => item.currentStock.lt(0)),
  });
  await postWaitingCostsInTx(tx, [note.id], userId);

  const created = await createReturn(tx, plan, body, returnNumber, userId);
  const idOfLine = new Map(created.items.map((i) => [i.deliveryOrderItemId, i.id]));
  const back = await restockReturnLinesInTx(tx, restocked.map((l) => ({ ...l, returnItemId: idOfLine.get(l.deliveryOrderItemId)! })), {
    id: created.id, returnNumber, date: plan.date, fiscalYearId: plan.fiscalYearId, userId,
  });
  await postReturnJournal(tx, plan, back, taxAccountId, { returnNumber, userId });
  await syncDeliveryBillingInTx(tx, [note.id]);
  await refreshDeliveryAccrualInTx(tx, [note.id], { fromDay: businessDay(plan.date), byPerson: true, actorId: userId });

  logger.info(
    { returnId: created.id, returnNumber, deliveryOrder: note.doNumber, noteType: note.noteType, stockValue: back.total.toFixed(2), taxAmount: plan.taxAmount.toFixed(2) },
    'Sales return before billing submitted',
  );
  return created.id;
}

async function itemsOf(tx: Tx, noteId: string): Promise<string[]> {
  const lines = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: noteId }, select: { inventoryItemId: true } });
  return lines.flatMap((l) => l.inventoryItemId ?? []);
}
