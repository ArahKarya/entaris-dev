/** The totals of an asset import: what the server compares, and the control totals the user types. */
import type { ParsedImportRow } from './fixed-asset-utils';
import type { RoleAccounts } from './useRoleAccounts';

export interface ImportTotalRow {
  accountId: string;
  accountNumber: string;
  name: string;
  kind: 'COST' | 'ACCUM';
  ledger: number;
  registered: number;
  disposedWithoutJournal: number;
  controlTotal: number | null;
  inFile: number;
  difference: number | null;
}

/** An asset disposed of without a journal, taken for part of the ledger until that is decided. */
export interface OpenDisposal {
  assetId: string;
  assetNumber: string;
  name: string;
  disposedOn: string | null;
  cost: number;
  accumulated: number;
}

/** Answer of POST /fixed-assets/import/check. */
export interface ImportCheck {
  ready: boolean;
  count: number;
  openingDay: string | null;
  accounts: ImportTotalRow[];
  notInFile: ImportTotalRow[];
  openDisposals: OpenDisposal[];
  derivedMonths: Array<{ row: number; name: string; remainingMonths: number }>;
  warnings: Array<{ row: number; message: string }>;
}

export interface ControlAccount {
  id: string;
  label: string;
}

/** Control total per account; null or absent = not typed yet. */
export type ControlTotals = Readonly<Record<string, number | null>>;

/** Every account the rows touch: the asset accounts, then the accumulated depreciation accounts. */
export function controlAccounts(rows: readonly ParsedImportRow[], roles: RoleAccounts): ControlAccount[] {
  const used = new Set(rows.flatMap((r) => [r.assetAccountId, r.accumulatedDepAccountId]));
  return [...roles.asset, ...roles.accumulated].filter((a) => used.has(a.id)).map((a) => ({ id: a.id, label: `${a.accountNumber} ${a.name}` }));
}

/** Only what was typed: the server names the accounts still missing. */
export const controlPayload = (accounts: readonly ControlAccount[], totals: ControlTotals) => ({
  controlTotals: accounts.flatMap(({ id }) => {
    const amount = totals[id];
    return typeof amount === 'number' ? [{ accountId: id, amount }] : [];
  }),
});
