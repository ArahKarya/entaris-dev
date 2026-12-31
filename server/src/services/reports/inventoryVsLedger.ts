// Laporan > Persediaan vs Buku Besar (rule 24): per inventory account the ledger, the value book and what explains
// the gap. Figures of the one finder, inventoryGlCheck; reads only.
import type { Prisma, PrismaClient } from '@prisma/client';
import { findInventoryGlDiffs, type InventoryGlDiff } from '../inventory/inventoryGlCheck';

type Db = Prisma.TransactionClient | PrismaClient;

export interface InventoryVsLedgerRow {
  /** null on the total. */
  accountId: string | null;
  accountNumber: string;
  name: string;
  gl: number;
  bookValue: number;
  /** Cost of Surat Jalan without a journal at that date, `leftOut` included. */
  notJournaled: number;
  /** The part of `notJournaled` on lines an old Invoice left out of the note it billed. */
  leftOut: number;
  /** gl - bookValue - notJournaled. */
  other: number;
}

export interface InventoryVsLedger {
  asOf: string;
  accounts: InventoryVsLedgerRow[];
  total: InventoryVsLedgerRow;
}

const toRow = (diff: InventoryGlDiff): InventoryVsLedgerRow => ({
  accountId: diff.accountId, accountNumber: diff.accountNumber, name: diff.name,
  gl: diff.gl.toNumber(), bookValue: diff.bookValue.toNumber(),
  notJournaled: diff.doUninvoiced.plus(diff.doLeftOut).toNumber(), leftOut: diff.doLeftOut.toNumber(),
  other: diff.difference.minus(diff.doLeftOut).toNumber(),
});

/** At the end of `day` (YYYY-MM-DD); `lt` is the instant after it. */
export async function inventoryVsLedger(db: Db, { day, lt }: { day: string; lt: Date }, accountIds?: readonly string[]): Promise<InventoryVsLedger> {
  const { accounts, total } = await findInventoryGlDiffs(db, { asOf: lt, ...(accountIds && { accountIds }) });
  return { asOf: day, accounts: accounts.map(toRow), total: toRow(total) };
}
