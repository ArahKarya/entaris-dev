// The one way a repair script changes the value of an item's stock (plan step 11 §2.3): a Revaluation
// row and its journal, posted together and linked, so the value book and the ledger move by the same
// amount. One journal per item: stock_movements.journal_entry_id is unique.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { assertPeriodOpen } from '../../utils/periodGuard';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { linkMovementJournal, postRevaluation } from '../inventory/inventoryLedger';
import { revaluationSplit } from '../inventory/inventoryValueMath';
import { lockInventoryRows } from '../inventory/stockLocks';
import { sourceKeys } from '../ledger/journalSource';
import { cogsAccountFor, postableMappedAccount } from '../ledger/systemRoleAccounts';
import { missingMappingError } from '../systemAccounts';
import {
  claimRepairKey, inventoryAccountsAmong, inventoryRefusal, postRepairJournal, repairDate,
  type PostedRepairJournal, type RepairContext, type RepairJournalInput, type RepairJournalLine,
} from './repairJournal';

type Tx = Prisma.TransactionClient;

/** stock_movements.reference_type of the value rows of repair scripts. */
export const REPAIR_REVALUATION_REFERENCE = 'RepairRevaluation';

export const REPAIR_REVALUATION_NO_EFFECT = 'REPAIR_REVALUATION_NO_EFFECT';

export interface RepairRevaluationInput
  extends Pick<RepairJournalInput, 'kind' | 'id' | 'date' | 'narration' | 'origin' | 'plCounterApproved' | 'createdBy' | 'now'> {
  itemId: string;
  /** + raises the value of the stock, - lowers it (2 decimals, not 0). */
  delta: Decimal.Value;
  /** Takes the other side of `delta`. Never an inventory account: only `itemId` has a value row. */
  counter: { accountId: string; partyId?: string | null };
  /** reference_id of the value row; default the run. */
  referenceId?: string | null;
}

export interface PostedRepairRevaluation extends PostedRepairJournal {
  /** The value row, for the undo (reverseMovement, then voidRepairJournal). */
  movementId: string;
  /** What the stock value moved by. */
  toInventory: Decimal;
  /** The part of `delta` stock could not take: the goods are gone. */
  toCogs: Decimal;
}

/** A positive amount debits the account, a negative one credits it. */
const lineOf = (accountId: string, amount: Decimal, partyId?: string | null): RepairJournalLine =>
  ({ accountId, partyId, ...(amount.isNegative() ? { credit: amount.neg() } : { debit: amount }) });

/**
 * Moves the value of one item by `delta` against `counter`. What stock cannot take (revaluationSplit:
 * nothing on hand, or a decrease past the stock value) goes to COGS, or to retained earnings when the
 * error comes from a closed year. A counter that is that same account is netted; when nothing is left
 * to post the correction is refused (REPAIR_REVALUATION_NO_EFFECT). A refusal of postRepairJournal
 * comes after the value row is written: the caller's transaction rolls back as a whole.
 *
 * Lock order (inventory/stockLocks.ts): items, then numbers, then accounts. A transaction that
 * revalues several items locks all of them first.
 */
export async function repairRevaluation(tx: Tx, ctx: RepairContext, input: RepairRevaluationInput): Promise<PostedRepairRevaluation> {
  const delta = new Decimal(input.delta);
  const existing = await claimRepairKey(tx, sourceKeys.repair(ctx.script, input.kind, input.id));
  if (existing) {
    const row = await tx.stockMovement.findFirstOrThrow({ where: { journalEntryId: existing.journalId }, select: { id: true, valueDelta: true } });
    const toInventory = new Decimal(row.valueDelta.toString());
    return { ...existing, movementId: row.id, toInventory, toCogs: delta.minus(toInventory) };
  }

  const date = repairDate(input);
  const fiscalYear = await assertPeriodOpen(tx, { date }, 'jurnal');
  const item = (await lockInventoryRows(tx, { itemIds: [input.itemId] })).items.get(input.itemId);
  if (!item) throw new BusinessError('Item stok tidak ditemukan.');
  const inventoryAccountId = await inventoryAccountFor(tx, item);
  if (!inventoryAccountId) throw missingMappingError('INVENTORY');

  if ((await inventoryAccountsAmong(tx, [input.counter.accountId])).size > 0) {
    const { accountNumber, name } = await tx.account.findUniqueOrThrow({ where: { id: input.counter.accountId } });
    throw inventoryRefusal(`${accountNumber} ${name}`);
  }

  const { toInventory, toCogs } = revaluationSplit(item.currentStock, item.stockValue, delta);
  const rest = toCogs.isZero()
    ? null
    : input.origin?.closed ? await postableMappedAccount(tx, 'RETAINED_EARNINGS') : await cogsAccountFor(tx);
  const sameAccount = rest?.id === input.counter.accountId;
  const lines = [
    lineOf(inventoryAccountId, toInventory),
    ...(rest && !sameAccount ? [lineOf(rest.id, toCogs)] : []),
    lineOf(input.counter.accountId, sameAccount ? toInventory.neg() : delta.neg(), input.counter.partyId),
  ].filter((l) => !new Decimal(l.debit ?? l.credit ?? 0).isZero());
  if (lines.length === 0) {
    throw new BusinessError(`Stok ${item.name} sudah habis, jadi tidak ada nilai persediaan yang bisa dikoreksi.`, REPAIR_REVALUATION_NO_EFFECT);
  }

  const { movement } = await postRevaluation(tx, {
    itemId: item.id, date, fiscalYearId: fiscalYear.id, createdById: input.createdBy, delta,
    referenceType: REPAIR_REVALUATION_REFERENCE, referenceId: input.referenceId ?? ctx.runId ?? null, referenceNumber: ctx.script,
    notes: input.narration,
  });
  const posted = await postRepairJournal(tx, ctx, {
    kind: input.kind, id: input.id, date, narration: input.narration, origin: input.origin,
    plCounterApproved: input.plCounterApproved, lines, allowInventory: 'value-book', createdBy: input.createdBy, now: input.now,
  });
  await linkMovementJournal(tx, movement.id, posted.journalId);
  return { ...posted, movementId: movement.id, toInventory, toCogs };
}
