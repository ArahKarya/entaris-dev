// The one way a repair script changes the value of an item's stock (plan step 11 §2.3): a Revaluation
// row and its journal, posted together and linked, so the value book and the ledger move by the same
// amount. One journal per item: stock_movements.journal_entry_id is unique.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { assertPeriodOpen, holdFiscalYear } from '../../utils/periodGuard';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { linkMovementJournal, postRevaluation } from '../inventory/inventoryLedger';
import { revaluationSplit } from '../inventory/inventoryValueMath';
import { lockInventoryRows } from '../inventory/stockLocks';
import { sourceKeys } from '../ledger/journalSource';
import { cogsAccountFor, postableMappedAccount } from '../ledger/systemRoleAccounts';
import { missingMappingError } from '../systemAccounts';
import {
  claimRepairKey, inventoryAccountsAmong, inventoryRefusal, originClosed, postRepairJournal, repairDate,
  type PostedRepairJournal, type RepairContext, type RepairJournalInput, type RepairJournalLine,
} from './repairJournal';

type Tx = Prisma.TransactionClient;

/** stock_movements.reference_type of the value rows of repair scripts. */
export const REPAIR_REVALUATION_REFERENCE = 'RepairRevaluation';

export const REPAIR_REVALUATION_NO_EFFECT = 'REPAIR_REVALUATION_NO_EFFECT';
export const REPAIR_REVALUATION_CHANGED = 'REPAIR_REVALUATION_CHANGED';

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

interface RevaluationParts {
  /** What the stock value moves by. */
  toInventory: Decimal;
  /** The part of `delta` stock cannot take: the goods are gone. On COGS, or on retained earnings for a closed year. */
  toCogs: Decimal;
}

export interface PostedRepairRevaluation extends PostedRepairJournal, RevaluationParts {
  /** The value row, for the undo (reverseMovement, then voidRepairJournal). */
  movementId: string;
}

export interface RepairRevaluationPlan extends RevaluationParts {
  itemName: string;
  lines: RepairJournalLine[];
}

/** A positive amount debits the account, a negative one credits it. */
const lineOf = (accountId: string, amount: Decimal, partyId?: string | null): RepairJournalLine =>
  ({ accountId, partyId, ...(amount.isNegative() ? { credit: amount.neg() } : { debit: amount }) });

/**
 * The journal a revaluation posts for the stock as it is now. Takes no lock and writes nothing, so the
 * dry-run shows the lines the apply posts; checkRepairJournal (with allowInventory 'value-book') says
 * whether they would be refused.
 *
 * What stock cannot take (revaluationSplit: nothing on hand, or a decrease past the stock value) goes
 * to COGS, or to retained earnings when the error comes from a closed year. The counter line always
 * carries the whole `delta`, so the journal shows what was approved. When stock takes nothing and the
 * counter is that same account there is nothing to post (REPAIR_REVALUATION_NO_EFFECT).
 */
export async function planRepairRevaluation(
  tx: Tx, input: Pick<RepairRevaluationInput, 'itemId' | 'delta' | 'counter' | 'origin'>,
): Promise<RepairRevaluationPlan> {
  const delta = new Decimal(input.delta);
  const item = await tx.inventoryItem.findUnique({
    where: { id: input.itemId }, select: { name: true, accountId: true, currentStock: true, stockValue: true },
  });
  if (!item) throw new BusinessError('Item stok tidak ditemukan.');
  const inventoryAccountId = await inventoryAccountFor(tx, item);
  if (!inventoryAccountId) throw missingMappingError('INVENTORY');

  if ((await inventoryAccountsAmong(tx, [input.counter.accountId])).size > 0) {
    const { accountNumber, name } = await tx.account.findUniqueOrThrow({ where: { id: input.counter.accountId } });
    throw inventoryRefusal(`${accountNumber} ${name}`);
  }

  const closed = await originClosed(tx, input.origin);
  const { toInventory, toCogs } = revaluationSplit(item.currentStock.toString(), item.stockValue.toString(), delta);
  const rest = toCogs.isZero() ? null : closed ? await postableMappedAccount(tx, 'RETAINED_EARNINGS') : await cogsAccountFor(tx);
  if (toInventory.isZero() && (!rest || rest.id === input.counter.accountId)) {
    throw new BusinessError(`Stok ${item.name} sudah habis, jadi tidak ada nilai persediaan yang bisa dikoreksi.`, REPAIR_REVALUATION_NO_EFFECT);
  }
  const lines = [
    ...(toInventory.isZero() ? [] : [lineOf(inventoryAccountId, toInventory)]),
    ...(rest ? [lineOf(rest.id, toCogs)] : []),
    lineOf(input.counter.accountId, delta.neg(), input.counter.partyId),
  ];
  return { itemName: item.name, lines, toInventory, toCogs };
}

/**
 * The correction posted before under this key, as it was posted. Refused when the row now names another
 * item, amount or counter: returning it would report a posting that does not exist.
 */
async function postedRevaluation(tx: Tx, journal: PostedRepairJournal, input: RepairRevaluationInput): Promise<PostedRepairRevaluation> {
  const delta = new Decimal(input.delta);
  const row = await tx.stockMovement.findFirst({ where: { journalEntryId: journal.journalId }, select: { id: true, itemId: true, valueDelta: true } });
  const toInventory = new Decimal(row?.valueDelta.toString() ?? 0);
  const counter = await tx.journalItem.findMany({
    where: { journalEntryId: journal.journalId, accountId: input.counter.accountId, partyId: input.counter.partyId ?? null },
    select: { debit: true, credit: true },
  });
  const sameSide = toInventory.isZero() || toInventory.isNegative() === delta.isNegative();
  if (row?.itemId !== input.itemId || !sameSide || !counter.some((i) => delta.neg().eq(i.debit.minus(i.credit).toString()))) {
    throw new BusinessError(
      `Koreksi nilai ini sudah diposting lewat jurnal ${journal.entryNumber} dengan item, jumlah, atau lawan yang berbeda. Undo run itu dulu, lalu jalankan koreksi yang baru.`,
      REPAIR_REVALUATION_CHANGED,
    );
  }
  return { ...journal, movementId: row.id, toInventory, toCogs: delta.minus(toInventory) };
}

/**
 * Moves the value of one item by `delta` against `counter`, with the lines of planRepairRevaluation. A
 * refusal of postRepairJournal comes after the value row is written: the caller's transaction rolls
 * back as a whole.
 *
 * Lock order (inventory/stockLocks.ts): items, then numbers, then accounts. A transaction that
 * revalues several items locks all of them first.
 */
export async function repairRevaluation(tx: Tx, ctx: RepairContext, input: RepairRevaluationInput): Promise<PostedRepairRevaluation> {
  const existing = await claimRepairKey(tx, sourceKeys.repair(ctx.script, input.kind, input.id));
  if (existing) return postedRevaluation(tx, existing, input);

  const date = repairDate(input);
  const fiscalYear = await assertPeriodOpen(tx, { date }, 'jurnal');
  if (input.origin) await holdFiscalYear(tx, input.origin.fiscalYearId, 'jurnal');
  await lockInventoryRows(tx, { itemIds: [input.itemId] });
  const { lines, toInventory, toCogs } = await planRepairRevaluation(tx, input);

  const { movement } = await postRevaluation(tx, {
    itemId: input.itemId, date, fiscalYearId: fiscalYear.id, createdById: input.createdBy, delta: input.delta,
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
