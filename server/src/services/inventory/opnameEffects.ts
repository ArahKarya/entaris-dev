/**
 * The stock and the journal of a posted count. One movement per line; only the journal is split: what
 * production shrinkage explains goes to cost of goods sold, a shortage above it to the inventory loss
 * account and a surplus above it to inventory variance (rules 15 and 25).
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import type { JournalLineInput } from '../../utils/journalLineRules';
import { DOCUMENT_RULE } from '../ledger/accountGuard';
import { postJournal } from '../ledger/postJournal';
import { cogsAccountFor, postableMappedAccount } from '../ledger/systemRoleAccounts';
import { OPNAME_REFERENCE_TYPE } from '../stockOpnameList';
import { COUNT_LOSS_ROLE, splitCountDifference, type CountSplit } from './countSplit';
import { postInbound, postOutbound } from './inventoryLedger';
import { inventoryAccountFor } from './itemAccount';
import type { LockedItem } from './stockLocks';
import { assertVarianceAccountUsable } from './varianceAccount';

type Tx = Prisma.TransactionClient;

export interface EffectLine {
  itemId: string;
  /** Counted minus book, never 0 here. */
  difference: Decimal;
  /** The part of it above the normal limit, with the same sign. */
  aboveQty: Decimal;
  /** Value of a surplus; a shortage is valued by the ledger. */
  totalValue: Decimal;
}

interface OpnameEffectsInput {
  opnameId: string;
  opnameNumber: string;
  date: Date;
  fiscalYearId: string;
  userId: string;
  warehouseId: string;
  items: Map<string, LockedItem>;
  lines: readonly EffectLine[];
}

interface CountAccounts { normal: string | null; shortage: string | null; surplus: string | null }

/** Raw consigned goods and by-products at Rp 0 post nothing. */
const carriesValue = ({ stockValue, averageCost }: LockedItem): boolean => !stockValue.isZero() || !averageCost.isZero();

/** Only the accounts these lines post to, so a count without a surplus, or of goods without value, does not need the roles mapped. */
async function countAccounts(tx: Tx, all: readonly EffectLine[], items: Map<string, LockedItem>): Promise<CountAccounts> {
  const lines = all.filter((l) => carriesValue(items.get(l.itemId)!));
  const normal = lines.some((l) => !l.difference.equals(l.aboveQty));
  const shortage = lines.some((l) => l.aboveQty.lt(0));
  const surplus = lines.some((l) => l.aboveQty.gt(0));
  return {
    normal: normal ? (await cogsAccountFor(tx)).id : null,
    shortage: shortage ? (await postableMappedAccount(tx, COUNT_LOSS_ROLE)).id : null,
    surplus: surplus ? (await assertVarianceAccountUsable(tx)).id : null,
  };
}

/** DR `debitId` / CR `creditId` of a positive amount, or the other way round of a negative one. */
function pair(debitId: string, creditId: string, amount: Decimal, description: string): JournalLineInput[] {
  if (amount.isZero()) return [];
  const [dr, cr] = amount.gt(0) ? [debitId, creditId] : [creditId, debitId];
  const value = amount.abs().toString();
  return [
    { accountId: dr, debit: value, credit: 0, description },
    { accountId: cr, debit: 0, credit: value, description },
  ];
}

async function itemInventoryAccount(tx: Tx, item: LockedItem): Promise<string> {
  const accountId = await inventoryAccountFor(tx, item);
  if (!accountId) throw new BusinessError('Akun Persediaan belum dipetakan di Akun Sistem.');
  return accountId;
}

export interface PostedLine extends Pick<CountSplit, 'normalValue' | 'aboveValue'> {
  itemId: string;
  movementId: string;
  unitCost: Decimal;
  value: Decimal;
}

/**
 * The count's stock and value through the value ledger (E3-R6), dated the count date, then its journal
 * JV-<opname> of the same amounts:
 * - a surplus line: AdjustmentIn at |difference| x the average;
 * - a shortage line: AdjustmentOut valued by the ledger from the book.
 * The movement names the account of the larger part as its offset. Returns the posted lines.
 */
export async function postOpnameEffects(tx: Tx, i: OpnameEffectsInput): Promise<PostedLine[]> {
  const accounts = await countAccounts(tx, i.lines, i.items);
  const journalLines: JournalLineInput[] = [];
  const posted: PostedLine[] = [];
  const base = {
    date: i.date, fiscalYearId: i.fiscalYearId, createdById: i.userId, warehouseId: i.warehouseId,
    referenceType: OPNAME_REFERENCE_TYPE, referenceId: i.opnameId, referenceNumber: i.opnameNumber,
  };

  for (const line of i.lines) {
    const item = i.items.get(line.itemId)!;
    const surplus = line.difference.gt(0);
    const quantity = line.difference.abs();
    const limitQty = line.difference.minus(line.aboveQty).abs();
    const aboveAccount = surplus ? accounts.surplus : accounts.shortage;
    const notes = `Stok opname ${i.opnameNumber}: ${item.name}`;
    const row = { ...base, itemId: item.id, quantity, notes, offsetAccountId: line.aboveQty.abs().gt(limitQty) ? aboveAccount : accounts.normal };
    const movement = surplus
      ? await postInbound(tx, { ...row, movementType: 'AdjustmentIn', value: line.totalValue })
      : await postOutbound(tx, { ...row, movementType: 'AdjustmentOut' });
    const { normalValue, aboveValue } = splitCountDifference({ difference: line.difference, value: movement.valueDelta, limitQty });
    posted.push({ itemId: item.id, movementId: movement.movement.id, unitCost: movement.unitCost, value: movement.valueDelta.abs(), normalValue, aboveValue });

    const label = `${surplus ? 'Surplus' : 'Defisit'} stok ${item.name}`;
    const inventory = await itemInventoryAccount(tx, item);
    if (accounts.normal) journalLines.push(...pair(inventory, accounts.normal, normalValue, `${label}: ${i.opnameNumber}`));
    if (aboveAccount) journalLines.push(...pair(inventory, aboveAccount, aboveValue, `${label} di atas batas wajar: ${i.opnameNumber}`));
  }

  if (journalLines.length > 0) {
    await postJournal(tx, {
      date: i.date,
      narration: `Penyesuaian stok opname: ${i.opnameNumber}`,
      lines: journalLines,
      sourceType: 'SYSTEM_DOC',
      createdBy: i.userId,
      // The cancel finds and voids the count's journal by this number (findDocumentJournals).
      entryNumber: `JV-${i.opnameNumber}`,
      accountRule: DOCUMENT_RULE,
      partyRule: 'off',
      expectFiscalYearId: i.fiscalYearId,
    });
  }
  return posted;
}
