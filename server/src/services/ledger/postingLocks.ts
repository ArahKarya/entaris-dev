import type { Prisma } from '@prisma/client';
import { startOfBusinessDay } from '../../utils/businessDate';
import { lockDocumentSeries } from '../../utils/documentNumber';
import { lockAccounts } from '../coa/accountStructure';
import { lockArAccounts } from './postJournal';

/**
 * The account locks of a transaction that posts more than one journal, taken once before the first of
 * them (lock order in services/inventory/stockLocks.ts): AR, the JV series of `seriesDay`'s month, then
 * every other account in id order. Leave `seriesDay` out when all journals have fixed numbers. Call it
 * after the document and item locks and before the first row that names an account (a stock movement, a
 * document or journal line: the foreign key share-locks the account row), with the accounts of all
 * journals the transaction will post or void.
 */
export async function lockPostingAccounts(
  tx: Prisma.TransactionClient,
  { seriesDay, accountIds }: { seriesDay?: string; accountIds: Iterable<string> },
): Promise<void> {
  const ids = [...new Set(accountIds)];
  await lockArAccounts(tx, ids);
  if (seriesDay !== undefined) await lockDocumentSeries(tx, 'JV', startOfBusinessDay(seriesDay));
  await lockAccounts(tx, ids);
}
